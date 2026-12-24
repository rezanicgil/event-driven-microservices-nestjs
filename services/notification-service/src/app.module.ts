import { Module } from '@nestjs/common';
import { databaseModule, loggerModule, MetricsModule, RabbitMQModule } from '@order-workflow/common';
import { NotificationsModule } from './notifications/notifications.module';

@Module({
  imports: [
    loggerModule(),
    databaseModule('notification', 5435),
    RabbitMQModule,
    MetricsModule,
    NotificationsModule,
  ],
})
export class AppModule {}
