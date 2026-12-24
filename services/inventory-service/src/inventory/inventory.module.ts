import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { InventoryService } from './inventory.service';
import { InventoryController } from './inventory.controller';
import { Product } from './entities/product.entity';
import { Reservation } from './entities/reservation.entity';
import { StockDecision } from './entities/stock-decision.entity';

@Module({
  imports: [TypeOrmModule.forFeature([Product, Reservation, StockDecision])],
  controllers: [InventoryController],
  providers: [InventoryService],
})
export class InventoryModule {}
