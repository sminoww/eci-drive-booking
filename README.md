# ECI DRIVE, API de reservation de creneaux

NestJS 11 + MySQL 8, sans ORM : les transactions et les verrous sont explicites dans le code.

Le probleme traite : deux clients qui reservent le meme creneau vehicule au meme moment ne doivent produire qu'une seule reservation confirmee, et un paiement notifie plusieurs fois ne doit jamais etre compte deux fois.

## Lancer

Prerequis : Node 22.9+ et Docker Desktop lance.

```bash
npm install
docker compose up -d                  # MySQL 8.4, schema charge automatiquement (~20 s au 1er demarrage)
cp .env.example .env                  # Windows : copy .env.example .env
npm run build
npm start                             # charge .env tout seul
```

Dans un 2e terminal :

```bash
npm run test:race                     # 50 requetes simultanees par defaut
node scripts/race-test.mjs 200        # ou plus
```

Si `npm start` affiche `ECONNREFUSED` ou `Access denied`, MySQL n'a pas fini de demarrer : attendre 20 s et relancer.

Sans Docker : `mysql -u root < sql/schema.sql`, puis `DB_SOCKET=/var/run/mysqld/mysqld.sock` si MySQL tourne en local.

## Endpoints

| Methode | Route | Role |
|---|---|---|
| POST | `/vehicles` | `{ name }` |
| POST | `/slots` | `{ vehicleId, startsAt, endsAt, priceCents }` |
| GET | `/slots?vehicleId=` | creneaux + disponibilite |
| POST | `/bookings` | `{ slotId, customerEmail, idempotencyKey }` : 201 cree, 200 rejeu, 409 pris |
| GET | `/bookings/:id` | |
| POST | `/bookings/:id/cancel` | refuse (409) si deja payee |
| POST | `/payments/webhook` | `{ eventId, bookingId, type, amountCents }` |

## Comment la double reservation est empechee

Deux couches, chacune suffisante seule :

1. **Verrou applicatif** (`src/bookings/bookings.ts`) : la transaction commence par `SELECT ... FROM slots WHERE id = ? FOR UPDATE`. Toutes les requetes sur ce creneau passent une par une. La suivante, une fois le verrou obtenu, voit (en READ COMMITTED) la resa commitee par la precedente et repond 409.
2. **Contrainte en base** (`sql/schema.sql`) : MySQL n'a pas d'index unique partiel, donc une colonne generee `active_slot_id = IF(status <> 'cancelled', slot_id, NULL)` porte un `UNIQUE`. Les resas annulees valent NULL et ne bloquent rien. Si un futur code oublie le verrou, la base refuse quand meme (`ER_DUP_ENTRY`, renvoye en 409).

Une resa est d'abord `pending_payment` avec un blocage de 10 min (`HOLD_MINUTES`). Un blocage expire est libere par la reservation suivante, dans la meme transaction, sous le meme verrou. Pas de cron necessaire.

## Idempotence

- **Cote client** : `idempotencyKey` (UUID genere par la borne ou l'app). Rejouer la requete renvoie la meme resa en 200. Meme cle avec un autre contenu = 409. Le cas du double clic concurrent est gere : la requete qui attendait le verrou retrouve sa propre resa au lieu de prendre un 409.
- **Cote paiement** : `payment_events.event_id` en cle primaire, insere en premier dans la transaction. Une notif rejouee (meme en parallele) est detectee et renvoie le resultat d'origine en 200, pour que le PSP arrete de reessayer.

## Reconciliation paiement

| Cas | Resultat |
|---|---|
| paiement ok, resa en attente | `confirmed` |
| paiement ok, resa annulee (creneau parti a un autre) | `refund_required` |
| 2e paiement distinct sur une resa deja payee | `refund_required` (client debite deux fois) |
| montant different du prix | `amount_mismatch`, resa non confirmee |
| remboursement d'une resa payee | resa `cancelled`, creneau libere |

`refund_required` et `amount_mismatch` restent tracés dans `payment_events.outcome` : c'est la liste de travail pour le support.

## Ce que verifie `scripts/race-test.mjs`

1. N clients differents, meme creneau, en parallele : exactement une 201, N-1 x 409
2. 20 requetes avec la meme cle : une seule resa, 1 x 201 + 19 x 200
3. Meme webhook x10 en parallele : traite une seule fois
4. 2e paiement distinct : `refund_required`
5. Resa payee non annulable directement, remboursement, creneau de nouveau reservable

## Hors perimetre (a faire en prod)

- verification de signature des webhooks (Stripe : `constructEvent` sur le body brut)
- auth et roles (client / borne / admin)
- migrations versionnees (ici un seul `schema.sql`)
- emission effective des remboursements vers le PSP (ici seulement marques `refund_required`)
