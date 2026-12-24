import { Module } from '@nestjs/common';
import { databaseModule, loggerModule, MetricsModule, RabbitMQModule } from '@order-workflow/common';
import { PaymentsModule } from './payments/payments.module';
import { RedisModule } from './redis/redis.module';

@Module({
  imports: [
    loggerModule(),
    databaseModule('payment', 5433),
    RabbitMQModule,
    MetricsModule,
    RedisModule,
    PaymentsModule,
  ],
})
export class AppModule {}
