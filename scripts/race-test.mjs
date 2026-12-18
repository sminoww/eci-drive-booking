// Test de concurrence contre l'API qui tourne (npm start).
// Usage : node scripts/race-test.mjs [nb_requetes_paralleles]
const BASE = process.env.API_URL ?? 'http://localhost:3000';
const N = Number(process.argv[2] ?? 50);

const post = async (path, body) => {
  const r = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
const count = (arr, f) => arr.filter(f).length;
let failed = 0;
const check = (ok, label) => {
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${label}`);
  if (!ok) failed++;
};
const uid = () => crypto.randomUUID();

const created = await post('/vehicles', { name: `Clio test ${Date.now()}` });
if (created.status !== 201) {
  console.error('API injoignable ou base mal configuree :', created);
  process.exit(2);
}
const vehicle = created.body;
const mkSlot = async (h) =>
  (await post('/slots', {
    vehicleId: vehicle.id,
    startsAt: new Date(Date.now() + h * 3600e3).toISOString(),
    endsAt: new Date(Date.now() + (h + 1) * 3600e3).toISOString(),
    priceCents: 4500,
  })).body;

// 1. N clients differents, meme creneau, au meme instant
const slotA = await mkSlot(24);
const race = await Promise.all(
  Array.from({ length: N }, (_, i) =>
    post('/bookings', { slotId: slotA.id, customerEmail: `client${i}@test.fr`, idempotencyKey: uid() })),
);
console.log(`\n[1] ${N} reservations simultanees sur le creneau ${slotA.id}`);
check(count(race, (r) => r.status === 201) === 1, `une seule 201 (recu ${count(race, (r) => r.status === 201)})`);
check(count(race, (r) => r.status === 409) === N - 1, `${N - 1} refus 409 (recu ${count(race, (r) => r.status === 409)})`);
const winner = race.find((r) => r.status === 201).body;

// 2. Meme client qui spamme le bouton : meme idempotencyKey en parallele
const slotB = await mkSlot(48);
const key = uid();
const spam = await Promise.all(
  Array.from({ length: 20 }, () => post('/bookings', { slotId: slotB.id, customerEmail: 'spam@test.fr', idempotencyKey: key })),
);
const ids = new Set(spam.map((r) => r.body.id));
console.log(`\n[2] 20 requetes avec la meme idempotencyKey`);
check(ids.size === 1 && !ids.has(undefined), `une seule resa creee (ids distincts : ${[...ids].join(',')})`);
check(count(spam, (r) => r.status === 201) === 1 && count(spam, (r) => r.status === 200) === 19, '1 x 201 puis 19 x 200 (rejeu)');

// 3. Notification de paiement envoyee 10 fois en parallele (retry PSP)
const evt = { eventId: `evt_${uid()}`, bookingId: winner.id, type: 'payment.succeeded', amountCents: 4500 };
const hooks = await Promise.all(Array.from({ length: 10 }, () => post('/payments/webhook', evt)));
console.log(`\n[3] meme webhook paiement x10 en parallele`);
check(count(hooks, (r) => r.body.duplicate === false) === 1, 'traite une seule fois');
check(hooks.every((r) => r.status === 200 && r.body.outcome === 'confirmed'), 'toutes les reponses = 200 confirmed');

// 4. Deuxieme paiement DIFFERENT pour la meme resa = client debite deux fois
const second = await post('/payments/webhook', { ...evt, eventId: `evt_${uid()}` });
console.log(`\n[4] 2e paiement distinct sur une resa deja payee`);
check(second.body.outcome === 'refund_required', `outcome = refund_required (recu ${second.body.outcome})`);

// 5. Annulation d'une resa payee refusee, remboursement libere le creneau
const cancel = await post(`/bookings/${winner.id}/cancel`, {});
check(cancel.status === 409, 'annulation directe d\'une resa payee refusee (409)');
const refund = await post('/payments/webhook', { eventId: `evt_${uid()}`, bookingId: winner.id, type: 'payment.refunded', amountCents: 4500 });
check(refund.body.outcome === 'cancelled_after_refund', 'remboursement -> resa annulee');
const rebook = await post('/bookings', { slotId: slotA.id, customerEmail: 'nouveau@test.fr', idempotencyKey: uid() });
check(rebook.status === 201, 'creneau de nouveau reservable apres remboursement');

console.log(failed ? `\n${failed} echec(s)` : '\nTous les tests passent');
process.exit(failed ? 1 : 0);
