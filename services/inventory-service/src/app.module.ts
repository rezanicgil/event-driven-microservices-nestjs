import { Module } from '@nestjs/common';
import { databaseModule, loggerModule, MetricsModule, RabbitMQModule } from '@order-workflow/common';
import { InventoryModule } from './inventory/inventory.module';

@Module({
  imports: [
    loggerModule(),
    databaseModule('inventory', 5434),
    RabbitMQModule,
    MetricsModule,
    InventoryModule,
  ],
})
export class AppModule {}
