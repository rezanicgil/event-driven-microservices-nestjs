import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';
import { EventMessage } from '@order-workflow/common';

/** The one answer an order got: reserved or out of stock. A repeated event finds it here. */
@Entity('stock_decisions')
export class StockDecision {
  @PrimaryColumn('uuid')
  orderId: string;

  @Column('jsonb', { nullable: true })
  outcome: EventMessage;

  @CreateDateColumn()
  createdAt: Date;
}
