import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

/** The order a client already placed with this Idempotency-Key. A retried request finds it here. */
@Entity('idempotency_keys')
export class IdempotencyKey {
  @PrimaryColumn()
  key: string;

  @Column()
  requestHash: string;

  @Column('uuid', { nullable: true })
  orderId: string;

  @CreateDateColumn()
  createdAt: Date;
}
