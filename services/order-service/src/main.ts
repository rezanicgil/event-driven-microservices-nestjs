import { ValidationPipe } from '@nestjs/common';
import { startService } from '@order-workflow/common';
import { AppModule } from './app.module';

startService(AppModule, 3001, (app) =>
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true })),
);
