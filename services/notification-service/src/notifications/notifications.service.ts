import { Injectable, OnModuleInit, Inject } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { Logger } from 'winston';
import { Notification, NotificationType, NotificationStatus } from './entities/notification.entity';
import { EventMessage, RabbitMQService } from '../common/rabbitmq/rabbitmq.service';
import { MetricsService } from '../common/metrics/metrics.service';

const ROUTING_KEYS = {
  PAYMENT_COMPLETED: 'payment.completed',
  PAYMENT_FAILED: 'payment.failed',
  INVENTORY_RESERVED: 'inventory.reserved',
  INVENTORY_OUT_OF_STOCK: 'inventory.out_of_stock',
};

@Injectable()
export class NotificationsService implements OnModuleInit {
  constructor(
    @InjectRepository(Notification)
    private readonly notificationRepository: Repository<Notification>,
    @Inject(WINSTON_MODULE_PROVIDER)
    private readonly logger: Logger,
    private readonly rabbitMQService: RabbitMQService,
    private readonly metricsService: MetricsService,
  ) {}

  async onModuleInit() {
    await this.rabbitMQService.subscribe('notification-service-queue', {
      [ROUTING_KEYS.PAYMENT_COMPLETED]: (event) => this.handlePaymentCompleted(event),
      [ROUTING_KEYS.PAYMENT_FAILED]: (event) => this.handlePaymentFailed(event),
      [ROUTING_KEYS.INVENTORY_RESERVED]: (event) => this.handleInventoryReserved(event),
      [ROUTING_KEYS.INVENTORY_OUT_OF_STOCK]: (event) => this.handleOutOfStock(event),
    });
  }

  private async handlePaymentCompleted(event: EventMessage): Promise<void> {
    this.logger.info('Processing PaymentCompleted event', {
      context: 'NotificationsService',
      orderId: event.payload.orderId,
      correlationId: event.correlationId,
    });

    this.metricsService.incrementEventsConsumed(ROUTING_KEYS.PAYMENT_COMPLETED);

    await this.sendNotification({
      eventId: event.eventId,
      userId: 'user-from-order', // In real app, fetch from order
      orderId: event.payload.orderId,
      type: NotificationType.EMAIL,
      template: 'payment_success',
      content: `Your payment of ${event.payload.amount} ${event.payload.currency} for order ${event.payload.orderId} was successful!`,
      correlationId: event.correlationId,
      triggeredByEvent: ROUTING_KEYS.PAYMENT_COMPLETED,
    });
  }

  private async handlePaymentFailed(event: EventMessage): Promise<void> {
    this.logger.info('Processing PaymentFailed event', {
      context: 'NotificationsService',
      orderId: event.payload.orderId,
      correlationId: event.correlationId,
    });

    this.metricsService.incrementEventsConsumed(ROUTING_KEYS.PAYMENT_FAILED);

    await this.sendNotification({
      eventId: event.eventId,
      userId: 'user-from-order',
      orderId: event.payload.orderId,
      type: NotificationType.EMAIL,
      template: 'payment_failed',
      content: `Your payment for order ${event.payload.orderId} failed. Reason: ${event.payload.reason}`,
      correlationId: event.correlationId,
      triggeredByEvent: ROUTING_KEYS.PAYMENT_FAILED,
    });
  }

  private async handleInventoryReserved(event: EventMessage): Promise<void> {
    this.logger.info('Processing InventoryReserved event', {
      context: 'NotificationsService',
      orderId: event.payload.orderId,
      correlationId: event.correlationId,
    });

    this.metricsService.incrementEventsConsumed(ROUTING_KEYS.INVENTORY_RESERVED);

    await this.sendNotification({
      eventId: event.eventId,
      userId: 'user-from-order',
      orderId: event.payload.orderId,
      type: NotificationType.EMAIL,
      template: 'inventory_reserved',
      content: `Items for your order ${event.payload.orderId} have been reserved and are being prepared for shipment.`,
      correlationId: event.correlationId,
      triggeredByEvent: ROUTING_KEYS.INVENTORY_RESERVED,
    });
  }

  private async handleOutOfStock(event: EventMessage): Promise<void> {
    this.logger.info('Processing OutOfStock event', {
      context: 'NotificationsService',
      orderId: event.payload.orderId,
      correlationId: event.correlationId,
    });

    this.metricsService.incrementEventsConsumed(ROUTING_KEYS.INVENTORY_OUT_OF_STOCK);

    await this.sendNotification({
      eventId: event.eventId,
      userId: 'user-from-order',
      orderId: event.payload.orderId,
      type: NotificationType.EMAIL,
      template: 'out_of_stock',
      content: `Unfortunately, some items in your order ${event.payload.orderId} are out of stock. We will contact you shortly.`,
      correlationId: event.correlationId,
      triggeredByEvent: ROUTING_KEYS.INVENTORY_OUT_OF_STOCK,
    });
  }

  private async sendNotification(data: {
    eventId: string;
    userId: string;
    orderId?: string;
    type: NotificationType;
    template: string;
    content: string;
    correlationId: string;
    triggeredByEvent: string;
  }): Promise<void> {
    // The row is committed only after the message has gone out. A crash in between removes the
    // row, and the repeated event sends the message again.
    await this.notificationRepository.manager.transaction(async (tx) => {
      const inserted = await tx
        .createQueryBuilder()
        .insert()
        .into(Notification)
        .values({ ...data, status: NotificationStatus.SENT })
        .orIgnore()
        .returning('id')
        .execute();
      if (inserted.raw.length === 0) return;

      // Simulated. A real provider would get the event ID as its idempotency key, because a
      // crash after sending and before the commit sends the same message twice.
      this.metricsService.incrementNotificationsSent(data.type, data.template);
      this.logger.info('Notification sent (simulated)', {
        context: 'NotificationsService',
        notificationId: inserted.raw[0].id,
        template: data.template,
        correlationId: data.correlationId,
      });
    });
  }

  async findAll(): Promise<Notification[]> {
    return this.notificationRepository.find({
      order: { createdAt: 'DESC' },
    });
  }

  async findByOrder(orderId: string): Promise<Notification[]> {
    return this.notificationRepository.find({
      where: { orderId },
      order: { createdAt: 'DESC' },
    });
  }
}
