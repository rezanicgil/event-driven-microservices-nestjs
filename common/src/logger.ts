import { WinstonModule } from 'nest-winston';
import { format, transports } from 'winston';

const line = format.printf(({ timestamp, level, message, context, ...meta }) => {
  const details = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
  return `${timestamp} [${context || 'Application'}] ${level}: ${message}${details}`;
});
const json = format.combine(format.timestamp(), format.json());

export const loggerModule = () =>
  WinstonModule.forRoot({
    transports: [
      new transports.Console({ format: format.combine(format.timestamp(), format.colorize(), line) }),
      new transports.File({ filename: 'logs/error.log', level: 'error', format: json }),
      new transports.File({ filename: 'logs/combined.log', format: json }),
    ],
  });
