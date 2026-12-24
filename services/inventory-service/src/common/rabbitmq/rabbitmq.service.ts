import { Injectable, OnModuleInit, OnModuleDestroy, Inject } from '@nestjs/common';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { Logger } from 'winston';
import * as amqplib from 'amqplib';

const EXCHANGE = 'microservices.events';
const DEAD_LETTER_EXCHANGE = 'microservices.dead-letter';
const DEAD_LETTER_QUEUE = 'dead-letter-queue';
const RECONNECT_DELAY_MS = 2_000;

/**
 * Every service declares every queue. An event published before a consumer has started
 * waits in that consumer's queue instead of being dropped by the exchange.
 */
const QUEUES = {
  'payment-service-queue': ['order.created'],
  'inventory-service-queue': ['order.created'],
  'notification-service-queue': [
    'payment.completed',
    'payment.failed',
    'inventory.reserved',
    'inventory.out_of_stock',
  ],
};

export interface EventMessage {
  /** Stays the same when the event is sent again, so a consumer can recognise a repeat. */
  eventId: string;
  eventType: string;
  timestamp: string;
  correlationId: string;
  payload: Record<string, any>;
}

type Handlers = Record<string, (event: EventMessage) => Promise<void>>;

@Injectable()
export class RabbitMQService implements OnModuleInit, OnModuleDestroy {
  private connection: Awaited<ReturnType<typeof amqplib.connect>>;
  /** Null while the broker cannot be reached. */
  private channel: amqplib.ConfirmChannel | null = null;
  private subscription: { queue: keyof typeof QUEUES; handlers: Handlers } | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopping = false;

  constructor(@Inject(WINSTON_MODULE_PROVIDER) private readonly logger: Logger) {}

  async onModuleInit() {
    await this.connect();
  }

  async onModuleDestroy() {
    this.stopping = true;
    clearTimeout(this.reconnectTimer);
    if (this.channel) await this.connection.close();
  }

  private async connect(): Promise<void> {
    const connection = await amqplib.connect(
      process.env.RABBITMQ_URL || 'amqp://admin:admin123@localhost:5672',
    );
    connection.on('error', (error) => this.logFailure('RabbitMQ connection error', error));
    connection.on('close', () => this.reconnectLater());

    try {
      const channel = await connection.createConfirmChannel();
      // An error closes the channel but leaves the connection open. Closing both starts a clean reconnect.
      channel.on('error', (error) => {
        this.logFailure('RabbitMQ channel error', error);
        connection.close().catch(() => undefined);
      });
      await this.declareQueues(channel);
      await channel.prefetch(10);

      this.connection = connection;
      this.channel = channel;
      if (this.subscription) await this.consume(channel);
    } catch (error) {
      await connection.close().catch(() => undefined);
      throw error;
    }
    this.logger.info('Connected to RabbitMQ', { context: 'RabbitMQService' });
  }

  private reconnectLater() {
    this.channel = null;
    if (this.stopping || this.reconnectTimer) return;

    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      try {
        await this.connect();
      } catch (error) {
        this.logFailure('Could not reconnect to RabbitMQ', error);
        this.reconnectLater();
      }
    }, RECONNECT_DELAY_MS);
  }

  private async declareQueues(channel: amqplib.ConfirmChannel) {
    await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
    await channel.assertExchange(DEAD_LETTER_EXCHANGE, 'fanout', { durable: true });
    await channel.assertQueue(DEAD_LETTER_QUEUE, { durable: true });
    await channel.bindQueue(DEAD_LETTER_QUEUE, DEAD_LETTER_EXCHANGE, '');

    for (const [queue, routingKeys] of Object.entries(QUEUES)) {
      await channel.assertQueue(queue, { durable: true, deadLetterExchange: DEAD_LETTER_EXCHANGE });
      for (const routingKey of routingKeys) {
        await channel.bindQueue(queue, EXCHANGE, routingKey);
      }
    }
  }

  /** Resolves once the broker has stored the event in at least one queue. */
  async publish(event: EventMessage): Promise<void> {
    const channel = this.channel;
    if (!channel) throw new Error('RabbitMQ is not connected');

    let returned = false;
    const onReturn = (message: amqplib.Message) => {
      if (message.properties.messageId === event.eventId) returned = true;
    };
    channel.on('return', onReturn);
    try {
      await new Promise<void>((resolve, reject) => {
        channel.publish(
          EXCHANGE,
          event.eventType,
          Buffer.from(JSON.stringify(event)),
          { mandatory: true, persistent: true, messageId: event.eventId, contentType: 'application/json' },
          (error) => (error ? reject(error) : resolve()),
        );
      });
    } finally {
      channel.off('return', onReturn);
    }
    if (returned) throw new Error(`No queue accepted ${event.eventType}`);
  }

  async subscribe(queue: keyof typeof QUEUES, handlers: Handlers): Promise<void> {
    this.subscription = { queue, handlers };
    if (this.channel) await this.consume(this.channel);
  }

  private async consume(channel: amqplib.ConfirmChannel) {
    const { queue, handlers } = this.subscription;

    await channel.consume(queue, async (message) => {
      if (!message) return;
      try {
        await handlers[message.fields.routingKey](JSON.parse(message.content.toString()));
        // After a lost connection the broker delivers the message again on the new channel.
        if (this.channel === channel) channel.ack(message);
      } catch (error) {
        this.logFailure(`Could not process ${message.fields.routingKey}`, error);
        // One more attempt, then the message waits in the dead-letter queue.
        if (this.channel === channel) channel.nack(message, false, !message.fields.redelivered);
      }
    });
  }

  private logFailure(message: string, error: unknown) {
    this.logger.error(message, {
      context: 'RabbitMQService',
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
