import { TypeOrmModule } from '@nestjs/typeorm';

/** Without environment variables the service uses the ports that docker-compose.yml opens. */
export const databaseModule = (name: string, port: number) =>
  TypeOrmModule.forRoot({
    type: 'postgres',
    host: process.env.DATABASE_HOST || 'localhost',
    port: Number(process.env.DATABASE_PORT) || port,
    username: process.env.DATABASE_USER || `${name}_user`,
    password: process.env.DATABASE_PASSWORD || `${name}_pass`,
    database: process.env.DATABASE_NAME || `${name}_db`,
    autoLoadEntities: true,
    synchronize: true, // Only for this demo. A production system would use migrations.
  });
