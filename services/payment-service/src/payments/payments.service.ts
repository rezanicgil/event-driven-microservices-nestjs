import { Injectable, OnModuleInit, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { Logger } from 'winston';
import { Payment, PaymentStatus } from './entities/payment.entity';
import { EventMessage, RabbitMQService } from '../common/rabbitmq/rabbitmq.service';
import { RedisService } from '../common/redis/redis.service';
import { MetricsService } from '../common/metrics/metrics.service';

const ROUTING_KEYS = {
  ORDER_CREATED: 'order.created',
  ORDER_CANCELLED: 'order.cancelled',
  PAYMENT_COMPLETED: 'payment.completed',
  PAYMENT_FAILED: 'payment.failed',
};

const CACHE_TTL_SECONDS = 3600;
/** The simulated card declines anything above this. */
const CARD_LIMIT = 5_000;

@Injectable()
export class PaymentsService implements OnModuleInit {
  constructor(
    @InjectRepository(Payment)
    private readonly paymentRepository: Repository<Payment>,
    @Inject(WINSTON_MODULE_PROVIDER)
    private readonly logger: Logger,
    private readonly rabbitMQService: RabbitMQService,
    private readonly redisService: RedisService,
    private readonly metricsService: MetricsService,
  ) {}

  async onModuleInit() {
    await this.rabbitMQService.subscribe('payment-service-queue', {
      [ROUTING_KEYS.ORDER_CREATED]: (event) => this.handleOrderCreated(event),
      [ROUTING_KEYS.ORDER_CANCELLED]: (event) => this.refundOnce(event),
    });
  }

  private async handleOrderCreated(event: EventMessage): Promise<void> {
    const startTime = Date.now();
    this.metricsService.incrementEventsConsumed(ROUTING_KEYS.ORDER_CREATED);
    try {
      const payment = await this.payOnce(event);
      await this.publishOutcome(payment);

      this.logger.info('Payment handled', {
        context: 'PaymentsService',
        orderId: payment.orderId,
        paymentId: payment.id,
        status: payment.status,
        correlationId: event.correlationId,
      });
    } finally {
      const duration = (Date.now() - startTime) / 1000;
      this.metricsService.observeEventProcessing(ROUTING_KEYS.ORDER_CREATED, duration);
    }
  }

  /** The unique order ID decides. A repeated event inserts nothing and reads the first payment. */
  private async payOnce(event: EventMessage): Promise<Payment> {
    const { orderId, totalAmount, currency } = event.payload;

    // Simulated processor. A real one would be called with the order ID as its idempotency key,
    // because it cannot take part in this database's transaction.
    const isSuccessful = Number(totalAmount) <= CARD_LIMIT;

    await this.paymentRepository
      .createQueryBuilder()
      .insert()
      .values({
        orderId,
        amount: totalAmount,
        currency,
        status: isSuccessful ? PaymentStatus.COMPLETED : PaymentStatus.FAILED,
        errorMessage: isSuccessful ? null : 'Payment declined by processor',
        correlationId: event.correlationId,
      })
      .orIgnore()
      .execute();

    return this.paymentRepository.findOneByOrFail({ orderId });
  }

  /**
   * order.created is acknowledged only after this has been confirmed. If the service stops in
   * between, the repeated order.created publishes the same outcome with the same event ID.
   */
  private async publishOutcome(payment: Payment): Promise<void> {
    // A refunded payment did complete, so a repeated order.created still gets the first answer.
    const completed = payment.status !== PaymentStatus.FAILED;
    const eventType = completed ? ROUTING_KEYS.PAYMENT_COMPLETED : ROUTING_KEYS.PAYMENT_FAILED;

    await this.rabbitMQService.publish({
      eventId: payment.id,
      eventType,
      timestamp: payment.createdAt.toISOString(),
      correlationId: payment.correlationId,
      payload: completed
        ? {
            orderId: payment.orderId,
            paymentId: payment.id,
            amount: payment.amount,
            currency: payment.currency,
            method: payment.method,
          }
        : { orderId: payment.orderId, reason: payment.errorMessage, errorCode: 'PAYMENT_DECLINED' },
    });
    this.metricsService.incrementEventsPublished(eventType);
  }

  /** A declined or refunded payment has nothing to give back, so only a completed one changes. */
  private async refundOnce(event: EventMessage): Promise<void> {
    this.metricsService.incrementEventsConsumed(ROUTING_KEYS.ORDER_CANCELLED);
    const { orderId } = event.payload;
    const { affected } = await this.paymentRepository.update(
      { orderId, status: PaymentStatus.COMPLETED },
      { status: PaymentStatus.REFUNDED },
    );
    if (affected) {
      this.logger.info('Payment refunded', {
        context: 'PaymentsService',
        orderId,
        correlationId: event.correlationId,
      });
    }
  }

  /** Only a payment that can no longer change is cached. A completed one can still be refunded. */
  async findByOrderId(orderId: string): Promise<Payment | null> {
    const key = `payment:${orderId}`;
    const cached = await this.redisService.getJson<Payment>(key);
    if (cached) return cached;

    const payment = await this.paymentRepository.findOneBy({ orderId });
    const final = payment && payment.status !== PaymentStatus.COMPLETED;
    if (final) await this.redisService.setJson(key, payment, CACHE_TTL_SECONDS);
    return payment;
  }

  async findAll(): Promise<Payment[]> {
    return this.paymentRepository.find();
  }
}
