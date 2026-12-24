import { ConflictException, Injectable, Inject } from '@nestjs/common';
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
import { EventMessage } from '../common/rabbitmq/rabbitmq.service';

const ROUTING_KEY_ORDER_CREATED = 'order.created';

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private readonly orderRepository: Repository<Order>,
    @InjectRepository(OrderItem)
    private readonly orderItemRepository: Repository<OrderItem>,
    @Inject(WINSTON_MODULE_PROVIDER)
    private readonly logger: Logger,
    private readonly dataSource: DataSource,
  ) {}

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
        eventType: ROUTING_KEY_ORDER_CREATED,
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

  async findAll(): Promise<Order[]> {
    return this.orderRepository.find({ relations: ['items'] });
  }

  async findOne(id: string): Promise<Order> {
    return this.orderRepository.findOne({
      where: { id },
      relations: ['items'],
    });
  }

  async updateStatus(id: string, status: OrderStatus): Promise<Order> {
    const order = await this.findOne(id);
    if (!order) {
      return null;
    }

    order.status = status;
    return this.orderRepository.save(order);
  }
}
