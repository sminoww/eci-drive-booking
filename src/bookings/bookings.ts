import {
  Body, ConflictException, Controller, Get, HttpCode, Injectable, Module,
  NotFoundException, Param, ParseIntPipe, Post, Res,
} from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsEmail, IsInt, IsString, Length, Min } from 'class-validator';
import { Response } from 'express';
import { PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { Db, isDuplicateKey } from '../db/database';

class CreateBookingDto {
  @Type(() => Number) @IsInt() @Min(1) slotId: number;
  @IsEmail() customerEmail: string;
  /** Genere par le client (UUID). Un retry reseau renvoie la meme resa au lieu d'en creer une 2e. */
  @IsString() @Length(8, 64) idempotencyKey: string;
}

export interface Booking {
  id: number;
  slotId: number;
  customerEmail: string;
  status: 'pending_payment' | 'confirmed' | 'cancelled';
  idempotencyKey: string;
  holdExpiresAt: Date;
}

const BOOKING_COLS = `id, slot_id AS slotId, customer_email AS customerEmail, status,
  idempotency_key AS idempotencyKey, hold_expires_at AS holdExpiresAt`;

@Injectable()
export class BookingsService {
  private readonly holdMinutes = Number(process.env.HOLD_MINUTES ?? 10);

  constructor(private readonly db: Db) {}

  /**
   * Cree une resa en attente de paiement. Garanties :
   *  - deux requetes simultanees sur le meme creneau : une seule passe, l'autre prend 409
   *  - meme idempotencyKey rejouee : on renvoie la resa existante (pas de doublon)
   */
  async create(dto: CreateBookingDto): Promise<{ booking: Booking; replayed: boolean }> {
    const existing = await this.findByKey(dto.idempotencyKey);
    if (existing) return this.replay(existing, dto);

    try {
      const result = await this.db.transaction(async (conn) => {
        // 1. Verrou exclusif sur la ligne du creneau. Toute autre transaction qui
        //    veut reserver CE creneau attend ici jusqu'a notre COMMIT/ROLLBACK.
        const [slots] = await conn.execute<RowDataPacket[]>(
          'SELECT id FROM slots WHERE id = ? FOR UPDATE', [dto.slotId],
        );
        if (slots.length === 0) throw new NotFoundException(`Creneau ${dto.slotId} introuvable`);

        // 1b. On a peut-etre attendu le verrou derriere une requete du MEME client
        //     (double clic, retry reseau). Si sa resa vient d'etre commitee, on la renvoie
        //     au lieu de repondre "creneau pris" a celui qui l'a pris.
        const [mine] = await conn.execute<RowDataPacket[]>(
          `SELECT ${BOOKING_COLS} FROM bookings WHERE idempotency_key = ?`, [dto.idempotencyKey],
        );
        if (mine.length > 0) return { booking: mine[0] as Booking, replayed: true };

        // 2. Libere les blocages expires (client parti sans payer).
        await conn.execute(
          `UPDATE bookings SET status = 'cancelled'
           WHERE slot_id = ? AND status = 'pending_payment' AND hold_expires_at <= NOW(3)`,
          [dto.slotId],
        );

        // 3. Creneau deja pris ? (lecture apres verrou, en READ COMMITTED : on voit
        //    forcement la resa commitee par la transaction qui nous a fait attendre)
        const [active] = await conn.execute<RowDataPacket[]>(
          `SELECT id FROM bookings WHERE active_slot_id = ?`, [dto.slotId],
        );
        if (active.length > 0) throw new ConflictException('Creneau deja reserve');

        // 4. Insertion. La contrainte uq_one_active_booking_per_slot sert de filet
        //    si un autre chemin de code oublie le verrou.
        const [r] = await conn.execute<ResultSetHeader>(
          `INSERT INTO bookings (slot_id, customer_email, idempotency_key, hold_expires_at)
           VALUES (?, ?, ?, NOW(3) + INTERVAL ? MINUTE)`,
          [dto.slotId, dto.customerEmail, dto.idempotencyKey, this.holdMinutes],
        );
        return { booking: await this.getById(r.insertId, conn), replayed: false };
      });
      return result.replayed ? this.replay(result.booking, dto) : result;
    } catch (err) {
      // Course sur la meme idempotencyKey (double clic) : l'autre requete a gagne.
      if (isDuplicateKey(err, 'uq_idempotency_key')) {
        const winner = await this.findByKey(dto.idempotencyKey);
        if (winner) return this.replay(winner, dto);
      }
      if (isDuplicateKey(err, 'uq_one_active_booking_per_slot')) {
        throw new ConflictException('Creneau deja reserve');
      }
      throw err;
    }
  }

  async cancel(id: number): Promise<Booking> {
    return this.db.transaction(async (conn) => {
      const booking = await this.getById(id, conn, true);
      if (booking.status === 'confirmed') {
        // Une resa payee s'annule via un remboursement (webhook payment.refunded),
        // pour que l'etat en base reste aligne avec le PSP.
        throw new ConflictException('Resa payee : passer par un remboursement');
      }
      await conn.execute(`UPDATE bookings SET status = 'cancelled' WHERE id = ?`, [id]);
      return this.getById(id, conn);
    });
  }

  async getById(id: number, conn?: PoolConnection, forUpdate = false): Promise<Booking> {
    const runner = conn ?? this.db.pool;
    const [rows] = await runner.execute<RowDataPacket[]>(
      `SELECT ${BOOKING_COLS} FROM bookings WHERE id = ? ${forUpdate ? 'FOR UPDATE' : ''}`, [id],
    );
    if (rows.length === 0) throw new NotFoundException(`Resa ${id} introuvable`);
    return rows[0] as Booking;
  }

  private async findByKey(key: string): Promise<Booking | null> {
    const [rows] = await this.db.pool.execute<RowDataPacket[]>(
      `SELECT ${BOOKING_COLS} FROM bookings WHERE idempotency_key = ?`, [key],
    );
    return (rows[0] as Booking) ?? null;
  }

  /** Meme cle mais payload different = erreur client, pas un retry. */
  private replay(b: Booking, dto: CreateBookingDto) {
    if (b.slotId !== dto.slotId || b.customerEmail !== dto.customerEmail) {
      throw new ConflictException('idempotencyKey deja utilisee avec un autre contenu');
    }
    return { booking: b, replayed: true };
  }
}

@Controller('bookings')
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Post()
  async create(@Body() dto: CreateBookingDto, @Res({ passthrough: true }) res: Response) {
    const { booking, replayed } = await this.bookings.create(dto);
    res.status(replayed ? 200 : 201);
    return booking;
  }

  @Get(':id') get(@Param('id', ParseIntPipe) id: number) {
    return this.bookings.getById(id);
  }

  @Post(':id/cancel') @HttpCode(200)
  cancel(@Param('id', ParseIntPipe) id: number) {
    return this.bookings.cancel(id);
  }
}

@Module({ controllers: [BookingsController], providers: [BookingsService], exports: [BookingsService] })
export class BookingsModule {}
