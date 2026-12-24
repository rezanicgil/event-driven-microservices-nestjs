import { Injectable, OnModuleInit, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { Logger } from 'winston';
import { randomUUID } from 'node:crypto';
import { Product } from './entities/product.entity';
import { Reservation, ReservationStatus } from './entities/reservation.entity';
import { StockDecision } from './entities/stock-decision.entity';
import { EventMessage, RabbitMQService } from '../common/rabbitmq/rabbitmq.service';
import { MetricsService } from '../common/metrics/metrics.service';

const ROUTING_KEYS = {
  ORDER_CREATED: 'order.created',
  ORDER_CANCELLED: 'order.cancelled',
  INVENTORY_RESERVED: 'inventory.reserved',
  INVENTORY_OUT_OF_STOCK: 'inventory.out_of_stock',
};

interface OrderedItem {
  productId: string;
  productName: string;
  quantity: number;
}

class OutOfStockError extends Error {
  constructor(readonly details: Record<string, unknown>) {
    super('Out of stock');
  }
}

@Injectable()
export class InventoryService implements OnModuleInit {
  constructor(
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(Reservation)
    private readonly reservationRepository: Repository<Reservation>,
    @Inject(WINSTON_MODULE_PROVIDER)
    private readonly logger: Logger,
    private readonly dataSource: DataSource,
    private readonly rabbitMQService: RabbitMQService,
    private readonly metricsService: MetricsService,
  ) {}

  async onModuleInit() {
    // Seed some products for testing
    await this.seedProducts();

    await this.rabbitMQService.subscribe('inventory-service-queue', {
      [ROUTING_KEYS.ORDER_CREATED]: (event) => this.handleOrderCreated(event),
      [ROUTING_KEYS.ORDER_CANCELLED]: (event) => this.releaseOnce(event),
    });
  }

  private async seedProducts() {
    const existingProducts = await this.productRepository.count();
    if (existingProducts > 0) return;

    const products = [
      { sku: 'PROD-001', name: 'Laptop', quantity: 100, price: 999.99 },
      { sku: 'PROD-002', name: 'Keyboard', quantity: 500, price: 79.99 },
      { sku: 'PROD-003', name: 'Mouse', quantity: 300, price: 29.99 },
      { sku: 'PROD-004', name: 'Monitor', quantity: 50, price: 349.99 },
      { sku: 'PROD-005', name: 'Headphones', quantity: 200, price: 149.99 },
    ];

    for (const product of products) {
      await this.productRepository.save(this.productRepository.create(product));
    }

    this.logger.info('Seeded initial products', { context: 'InventoryService' });
  }

  private async handleOrderCreated(event: EventMessage): Promise<void> {
    const startTime = Date.now();
    this.metricsService.incrementEventsConsumed(ROUTING_KEYS.ORDER_CREATED);
    try {
      const outcome = await this.decideOnce(event);
      // order.created is acknowledged only after this has been confirmed. If the service stops in
      // between, the repeated order.created publishes the stored outcome again.
      await this.rabbitMQService.publish(outcome);
      this.metricsService.incrementEventsPublished(outcome.eventType);

      this.logger.info('Stock decided', {
        context: 'InventoryService',
        orderId: event.payload.orderId,
        outcome: outcome.eventType,
        correlationId: event.correlationId,
      });
    } finally {
      const duration = (Date.now() - startTime) / 1000;
      this.metricsService.observeEventProcessing(ROUTING_KEYS.ORDER_CREATED, duration);
    }
  }

  /** Stock, reservations and the outcome are saved in one transaction, once per order. */
  private decideOnce(event: EventMessage): Promise<EventMessage> {
    const { orderId, items } = event.payload;

    return this.dataSource.transaction(async (tx) => {
      // A second delivery waits here for the first one, inserts nothing and reads its outcome.
      const claim = await tx
        .createQueryBuilder()
        .insert()
        .into(StockDecision)
        .values({ orderId })
        .orIgnore()
        .returning('"orderId"')
        .execute();
      if (claim.raw.length === 0) {
        return (await tx.findOneByOrFail(StockDecision, { orderId })).outcome;
      }

      const answer = (eventType: string, details: Record<string, unknown>): EventMessage => ({
        eventId: randomUUID(),
        eventType,
        timestamp: new Date().toISOString(),
        correlationId: event.correlationId,
        payload: { orderId, ...details },
      });

      let outcome: EventMessage;
      try {
        // A nested transaction is a savepoint. Running out of stock undoes every item of the order.
        const reservations = await tx.transaction((inner) => this.reserve(inner, event, items));
        outcome = answer(ROUTING_KEYS.INVENTORY_RESERVED, {
          reservationId: reservations[0]?.id,
          items: reservations.map(({ productId, quantity }) => ({ productId, quantity })),
        });
      } catch (error) {
        if (!(error instanceof OutOfStockError)) throw error;
        outcome = answer(ROUTING_KEYS.INVENTORY_OUT_OF_STOCK, error.details);
      }
      await tx.update(StockDecision, orderId, { outcome });
      return outcome;
    });
  }

  private async reserve(
    tx: EntityManager,
    event: EventMessage,
    items: OrderedItem[],
  ): Promise<Reservation[]> {
    const lines = [];
    for (const item of items) {
      const product = await tx.findOne(Product, {
        where: [{ name: item.productName }, { sku: item.productId }],
      });
      if (!product) {
        throw new OutOfStockError({
          productId: item.productId,
          requestedQuantity: item.quantity,
          availableQuantity: 0,
        });
      }
      lines.push({ product, quantity: item.quantity });
    }
    // Two orders with the same products take their row locks in the same order, so they cannot deadlock.
    lines.sort((a, b) => a.product.id.localeCompare(b.product.id));

    const reservations: Reservation[] = [];
    for (const { product, quantity } of lines) {
      // The check and the change are one statement, so two orders cannot both take the last unit.
      const update = await tx
        .createQueryBuilder()
        .update(Product)
        .set({ reservedQuantity: () => '"reservedQuantity" + :quantity' })
        .where('id = :id AND quantity - "reservedQuantity" >= :quantity', { id: product.id, quantity })
        .execute();
      if (!update.affected) {
        const current = await tx.findOneByOrFail(Product, { id: product.id });
        throw new OutOfStockError({
          productId: product.id,
          requestedQuantity: quantity,
          availableQuantity: current.availableQuantity,
        });
      }
      reservations.push(
        await tx.save(
          tx.create(Reservation, {
            orderId: event.payload.orderId,
            productId: product.id,
            quantity,
            status: ReservationStatus.ACTIVE,
            correlationId: event.correlationId,
          }),
        ),
      );
    }
    return reservations;
  }

  /**
   * Only active reservations are released, in the same statement that closes them. A repeated
   * order.cancelled finds none left, so the stock comes back once.
   */
  private async releaseOnce(event: EventMessage): Promise<void> {
    this.metricsService.incrementEventsConsumed(ROUTING_KEYS.ORDER_CANCELLED);
    const { orderId } = event.payload;

    const released = await this.dataSource.transaction(async (tx) => {
      const { raw } = await tx
        .createQueryBuilder()
        .update(Reservation)
        .set({ status: ReservationStatus.CANCELLED })
        .where('"orderId" = :orderId AND status = :active', { orderId, active: ReservationStatus.ACTIVE })
        .returning(['productId', 'quantity'])
        .execute();
      const lines: { productId: string; quantity: number }[] = raw;
      // The same lock order as in reserve().
      lines.sort((a, b) => a.productId.localeCompare(b.productId));
      for (const { productId, quantity } of lines) {
        await tx.decrement(Product, { id: productId }, 'reservedQuantity', quantity);
      }
      return lines.length;
    });

    if (released > 0) {
      this.logger.info('Stock released', {
        context: 'InventoryService',
        orderId,
        products: released,
        correlationId: event.correlationId,
      });
    }
  }

  async findAllProducts(): Promise<Product[]> {
    return this.productRepository.find();
  }

  async findProduct(id: string): Promise<Product> {
    return this.productRepository.findOne({ where: { id } });
  }

  async findReservationsByOrder(orderId: string): Promise<Reservation[]> {
    return this.reservationRepository.find({ where: { orderId } });
  }
}
