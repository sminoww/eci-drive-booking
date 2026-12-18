import { Body, Controller, HttpCode, Injectable, Module, Post } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsString, Length, Min } from 'class-validator';
import { RowDataPacket } from 'mysql2/promise';
import { BookingsModule, BookingsService } from '../bookings/bookings';
import { Db, isDuplicateKey } from '../db/database';

/**
 * Format simplifie d'une notification PSP (Stripe, Adyen, terminal de la borne...).
 * En prod : verifier la signature du webhook AVANT de lire le body.
 */
class PaymentEventDto {
  @IsString() @Length(1, 100) eventId: string;
  @Type(() => Number) @IsInt() @Min(1) bookingId: number;
  @IsIn(['payment.succeeded', 'payment.refunded']) type: 'payment.succeeded' | 'payment.refunded';
  @Type(() => Number) @IsInt() @Min(0) amountCents: number;
}

type Outcome =
  | 'confirmed'
  | 'refund_required'      // paiement arrive sur une resa perdue ou deja payee : a rembourser
  | 'amount_mismatch'      // montant different du prix du creneau : a verifier a la main
  | 'cancelled_after_refund'
  | 'refund_recorded';

@Injectable()
export class PaymentsService {
  constructor(private readonly db: Db, private readonly bookings: BookingsService) {}

  async handle(evt: PaymentEventDto) {
    try {
      return await this.db.transaction(async (conn) => {
        // 1. On enregistre l'evenement en premier. PK sur event_id : si le PSP renvoie
        //    la meme notif (meme en parallele), la 2e insertion echoue -> on ne retraite rien.
        await conn.execute(
          `INSERT INTO payment_events (event_id, booking_id, type, amount_cents, outcome)
           VALUES (?, ?, ?, ?, 'processing')`,
          [evt.eventId, evt.bookingId, evt.type, evt.amountCents],
        );

        // 2. Verrou sur la resa pour que confirmation / expiration / annulation ne se croisent pas.
        const booking = await this.bookings.getById(evt.bookingId, conn, true);
        const [[slot]] = await conn.execute<RowDataPacket[]>(
          'SELECT price_cents AS priceCents FROM slots WHERE id = ?', [booking.slotId],
        );

        let outcome: Outcome;
        if (evt.type === 'payment.succeeded') {
          if (evt.amountCents !== slot.priceCents) outcome = 'amount_mismatch';
          // Toujours pending = personne n'a pris le creneau (sinon la resa serait cancelled),
          // donc on confirme meme si le blocage a expire de quelques secondes.
          else if (booking.status === 'pending_payment') outcome = 'confirmed';
          // cancelled : le creneau est parti a quelqu'un d'autre.
          // confirmed : 2e paiement different pour la meme resa = client debite deux fois.
          else outcome = 'refund_required';

          if (outcome === 'confirmed') {
            await conn.execute(`UPDATE bookings SET status = 'confirmed' WHERE id = ?`, [booking.id]);
          }
        } else {
          outcome = booking.status === 'confirmed' ? 'cancelled_after_refund' : 'refund_recorded';
          if (outcome === 'cancelled_after_refund') {
            await conn.execute(`UPDATE bookings SET status = 'cancelled' WHERE id = ?`, [booking.id]);
          }
        }

        await conn.execute('UPDATE payment_events SET outcome = ? WHERE event_id = ?', [outcome, evt.eventId]);
        return { eventId: evt.eventId, duplicate: false, outcome, booking: await this.bookings.getById(booking.id, conn) };
      });
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
      // Notification deja traitee : on repond 200 avec le resultat d'origine,
      // sinon le PSP reessaie en boucle.
      const [[prev]] = await this.db.pool.execute<RowDataPacket[]>(
        'SELECT outcome FROM payment_events WHERE event_id = ?', [evt.eventId],
      );
      return { eventId: evt.eventId, duplicate: true, outcome: prev.outcome as Outcome };
    }
  }
}

@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('webhook') @HttpCode(200)
  webhook(@Body() evt: PaymentEventDto) {
    return this.payments.handle(evt);
  }
}

@Module({ imports: [BookingsModule], controllers: [PaymentsController], providers: [PaymentsService] })
export class PaymentsModule {}
