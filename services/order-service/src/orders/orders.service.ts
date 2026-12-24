import { ConflictException, Injectable, Inject, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { Logger } from 'winston';
import { createHash } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import { Order, OrderStatus } from './entities/order.entity';
import { OrderItem } from './entities/order-item.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { IdempotencyKey } from './entities/idempotency-key.entity';
import { OutboxEvent } from './entities/outbox-event.entity';
import { EventMessage, RabbitMQService } from '../common/rabbitmq/rabbitmq.service';
import { MetricsService } from '../common/metrics/metrics.service';

const ROUTING_KEYS = {
  ORDER_CREATED: 'order.created',
  ORDER_CANCELLED: 'order.cancelled',
  PAYMENT_COMPLETED: 'payment.completed',
  PAYMENT_FAILED: 'payment.failed',
  INVENTORY_RESERVED: 'inventory.reserved',
  INVENTORY_OUT_OF_STOCK: 'inventory.out_of_stock',
};

@Injectable()
export class OrdersService implements OnModuleInit {
  constructor(
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,
    @InjectRepository(OrderItem)
    private readonly orderItemRepository: Repository<OrderItem>,
    @Inject(WINSTON_MODULE_PROVIDER)
    private readonly logger: Logger,
    private readonly dataSource: DataSource,
    private readonly rabbitMQService: RabbitMQService,
    private readonly metricsService: MetricsService,
  ) {}

  async onModuleInit() {
    await this.rabbitMQService.subscribe('order-service-queue', {
      [ROUTING_KEYS.PAYMENT_COMPLETED]: (event) => this.recordAnswer(event, { paid: true }),
      [ROUTING_KEYS.PAYMENT_FAILED]: (event) => this.recordAnswer(event, { paid: false }),
      [ROUTING_KEYS.INVENTORY_RESERVED]: (event) => this.recordAnswer(event, { reserved: true }),
      [ROUTING_KEYS.INVENTORY_OUT_OF_STOCK]: (event) => this.recordAnswer(event, { reserved: false }),
    });
  }

  async create(createOrderDto: CreateOrderDto, idempotencyKey?: string): Promise<Order> {
    const correlationId = uuidv4();

    this.logger.info('Creating new order', {
      context: 'OrdersService',
      userId: createOrderDto.userId,
      correlationId,
    });

    const totalAmount = createOrderDto.items.reduce(
      (sum, item) => sum + item.price * item.quantity,
      0,
    );

    const order = this.orderRepository.create({
      userId: createOrderDto.userId,
      totalAmount,
      currency: createOrderDto.currency || 'USD',
      status: OrderStatus.PENDING,
      items: createOrderDto.items.map((item) =>
        this.orderItemRepository.create({
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          price: item.price,
        }),
      ),
    });

    // Both rows are saved or neither is. OutboxRelay sends the event afterwards, so an order
    // is accepted even while RabbitMQ is down.
    const savedOrder = await this.dataSource.transaction(async (tx) => {
      const earlier = idempotencyKey && (await this.claimKey(tx, idempotencyKey, createOrderDto));
      if (earlier) return earlier;

      const saved = await tx.save(order);
      if (idempotencyKey) await tx.update(IdempotencyKey, idempotencyKey, { orderId: saved.id });
      const message: EventMessage = {
        eventId: uuidv4(),
        eventType: ROUTING_KEYS.ORDER_CREATED,
        timestamp: new Date().toISOString(),
        correlationId,
        payload: {
          orderId: saved.id,
          userId: saved.userId,
          items: saved.items.map((item) => ({
            productId: item.productId,
            productName: item.productName,
            quantity: item.quantity,
            price: item.price,
          })),
          totalAmount: saved.totalAmount,
          currency: saved.currency,
        },
      };
      await tx.insert(OutboxEvent, { id: message.eventId, message });
      return saved;
    });

    this.logger.info('Order stored', {
      context: 'OrdersService',
      orderId: savedOrder.id,
      correlationId,
    });

    return savedOrder;
  }

  /** Returns the order this key already placed, or null when the key is new. */
  private async claimKey(tx: EntityManager, key: string, request: CreateOrderDto): Promise<Order | null> {
    const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
    // A second request waits here for the first one, inserts nothing and reads its order.
    const claim = await tx
      .createQueryBuilder()
      .insert()
      .into(IdempotencyKey)
      .values({ key, requestHash })
      .orIgnore()
      .returning('key')
      .execute();
    if (claim.raw.length > 0) return null;

    const first = await tx.findOneByOrFail(IdempotencyKey, { key });
    if (first.requestHash !== requestHash) {
      throw new ConflictException('This Idempotency-Key was used for a different order');
    }
    return tx.findOneOrFail(Order, { where: { id: first.orderId }, relations: ['items'] });
  }

  /**
   * Payment and stock work at the same time, so the order waits for both answers. If one of them
   * is no, order.cancelled tells the other to undo its part: release the stock or refund the payment.
   */
  private async recordAnswer(
    event: EventMessage,
    answer: Partial<Pick<Order, 'paid' | 'reserved'>>,
  ): Promise<void> {
    this.metricsService.incrementEventsConsumed(event.eventType);
    const { orderId } = event.payload;

    const status = await this.dataSource.transaction(async (tx) => {
      // The row lock makes the two answers take turns, so the second one always sees the first.
      const order = await tx.findOne(Order, {
        where: { id: orderId },
        lock: { mode: 'pessimistic_write' },
      });
      // The order was saved before its event was sent, so an unknown ID cannot be an order that is late.
      if (!order) return null;
      // A repeated answer finds the order already decided.
      if (order.status !== OrderStatus.PENDING) return order.status;

      const { paid, reserved } = { ...order, ...answer };
      const decided = paid !== null && reserved !== null;
      const next = !decided ? OrderStatus.PENDING : paid && reserved ? OrderStatus.COMPLETED : OrderStatus.CANCELLED;
      await tx.update(Order, orderId, { paid, reserved, status: next });

      if (next === OrderStatus.CANCELLED) {
        const message: EventMessage = {
          eventId: uuidv4(),
          eventType: ROUTING_KEYS.ORDER_CANCELLED,
          timestamp: new Date().toISOString(),
          correlationId: event.correlationId,
          payload: { orderId },
        };
        await tx.insert(OutboxEvent, { id: message.eventId, message });
      }
      return next;
    });

    this.logger.info(status ? 'Answer recorded' : 'Answer for an unknown order ignored', {
      context: 'OrdersService',
      orderId,
      answer: event.eventType,
      status,
      correlationId: event.correlationId,
    });
  }

  async findAll(): Promise<Order[]> {
    return this.orderRepository.find({ relations: ['items'] });
  }

  async findOne(id: string): Promise<Order> {
    return this.orderRepository.findOne({
      where: { id },
      relations: ['items'],
    });
  }
}
