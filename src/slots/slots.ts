import { Body, Controller, Get, Injectable, Module, Post, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsDateString, IsInt, IsOptional, IsString, Length, Min } from 'class-validator';
import { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { Db } from '../db/database';

class CreateVehicleDto {
  @IsString() @Length(1, 100) name: string;
}

class CreateSlotDto {
  @Type(() => Number) @IsInt() @Min(1) vehicleId: number;
  @IsDateString() startsAt: string;
  @IsDateString() endsAt: string;
  @Type(() => Number) @IsInt() @Min(0) priceCents: number;
}

class ListSlotsQuery {
  @IsOptional() @Type(() => Number) @IsInt() vehicleId?: number;
}

@Injectable()
export class SlotsService {
  constructor(private readonly db: Db) {}

  async createVehicle(dto: CreateVehicleDto) {
    const [r] = await this.db.pool.execute<ResultSetHeader>('INSERT INTO vehicles (name) VALUES (?)', [dto.name]);
    return { id: r.insertId, name: dto.name };
  }

  async createSlot(dto: CreateSlotDto) {
    const [r] = await this.db.pool.execute<ResultSetHeader>(
      'INSERT INTO slots (vehicle_id, starts_at, ends_at, price_cents) VALUES (?, ?, ?, ?)',
      [dto.vehicleId, new Date(dto.startsAt), new Date(dto.endsAt), dto.priceCents],
    );
    return { id: r.insertId, ...dto };
  }

  /** Creneaux avec leur disponibilite (une resa pending expiree ne bloque plus). */
  async list(vehicleId?: number) {
    const [rows] = await this.db.pool.query<RowDataPacket[]>(
      `SELECT s.id, s.vehicle_id AS vehicleId, s.starts_at AS startsAt, s.ends_at AS endsAt,
              s.price_cents AS priceCents,
              NOT EXISTS (
                SELECT 1 FROM bookings b
                WHERE b.slot_id = s.id
                  AND (b.status = 'confirmed'
                       OR (b.status = 'pending_payment' AND b.hold_expires_at > NOW(3)))
              ) AS available
       FROM slots s
       ${vehicleId ? 'WHERE s.vehicle_id = ?' : ''}
       ORDER BY s.starts_at`,
      vehicleId ? [vehicleId] : [],
    );
    return rows.map((r) => ({ ...r, available: Boolean(r.available) }));
  }
}

@Controller()
export class SlotsController {
  constructor(private readonly slots: SlotsService) {}

  @Post('vehicles') createVehicle(@Body() dto: CreateVehicleDto) {
    return this.slots.createVehicle(dto);
  }

  @Post('slots') createSlot(@Body() dto: CreateSlotDto) {
    return this.slots.createSlot(dto);
  }

  @Get('slots') list(@Query() q: ListSlotsQuery) {
    return this.slots.list(q.vehicleId);
  }
}

@Module({ controllers: [SlotsController], providers: [SlotsService] })
export class SlotsModule {}
