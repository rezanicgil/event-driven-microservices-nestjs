import 'reflect-metadata';
import { INestApplication, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WINSTON_MODULE_NEST_PROVIDER } from 'nest-winston';

export async function startService(
  module: Type,
  defaultPort: number,
  configure: (app: INestApplication) => void = () => undefined,
): Promise<void> {
  const app = await NestFactory.create(module);
  app.useLogger(app.get(WINSTON_MODULE_NEST_PROVIDER));
  configure(app);
  await app.listen(process.env.PORT || defaultPort);
}
