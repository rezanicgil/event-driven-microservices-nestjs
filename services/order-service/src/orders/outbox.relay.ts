import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { DataSource, IsNull } from 'typeorm';
import { Logger } from 'winston';
import { MetricsService } from '../common/metrics/metrics.service';
import { RabbitMQService } from '../common/rabbitmq/rabbitmq.service';
import { OutboxEvent } from './entities/outbox-event.entity';

const INTERVAL_MS = 500;
const BATCH_SIZE = 50;

/** Sends saved events to RabbitMQ and marks each one after the broker has confirmed it. */
@Injectable()
export class OutboxRelay implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly dataSource: DataSource,
    private readonly rabbitMQService: RabbitMQService,
    private readonly metricsService: MetricsService,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly logger: Logger,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => this.relayPending(), INTERVAL_MS);
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  private async relayPending(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.dataSource.transaction(async (tx) => {
        // The row lock lets several instances of this service relay without sending the same batch.
        const events = await tx.find(OutboxEvent, {
          where: { publishedAt: IsNull() },
          order: { createdAt: 'ASC' },
          take: BATCH_SIZE,
          lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
        });
        for (const event of events) {
          await this.rabbitMQService.publish(event.message);
          await tx.update(OutboxEvent, event.id, { publishedAt: new Date() });
          this.metricsService.incrementEventsPublished(event.message.eventType);
        }
      });
    } catch (error) {
      // The rows stay pending. If the broker had already taken some of them, they are sent again
      // with the same event ID and the consumers skip them.
      this.logger.warn('Outbox events are still pending', { context: 'OutboxRelay', error: error.message });
    } finally {
      this.running = false;
    }
  }
}
