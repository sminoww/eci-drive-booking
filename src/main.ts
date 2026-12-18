import 'reflect-metadata';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { BookingsModule } from './bookings/bookings';
import { DatabaseModule } from './db/database';
import { PaymentsModule } from './payments/payments';
import { SlotsModule } from './slots/slots';

@Module({ imports: [DatabaseModule, SlotsModule, BookingsModule, PaymentsModule] })
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.enableShutdownHooks();
  const port = Number(process.env.PORT ?? 3000);
  await app.listen(port);
  console.log(`ECI DRIVE booking API sur http://localhost:${port}`);
}
bootstrap();
