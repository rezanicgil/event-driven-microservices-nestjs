import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';
import { EventMessage } from '../../common/rabbitmq/rabbitmq.service';

/** An event that was saved together with its order and still has to reach RabbitMQ. */
@Entity('outbox_events')
export class OutboxEvent {
  @PrimaryColumn('uuid')
  id: string;

  @Column('jsonb')
  message: EventMessage;

  @CreateDateColumn()
  createdAt: Date;

  @Index({ where: '"publishedAt" IS NULL' })
  @Column({ type: 'timestamptz', nullable: true })
  publishedAt: Date | null;
}
