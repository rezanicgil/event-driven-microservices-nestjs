import { Module } from '@nestjs/common';
import { databaseModule, loggerModule, MetricsModule, RabbitMQModule } from '@order-workflow/common';
import { OrdersModule } from './orders/orders.module';

@Module({
  imports: [
    loggerModule(),
    databaseModule('order', 5436),
    RabbitMQModule,
    MetricsModule,
    OrdersModule,
  ],
})
export class AppModule {}
