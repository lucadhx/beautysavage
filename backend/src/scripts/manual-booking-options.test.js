/**
 * SUPPLÉMENTS D'UN RENDEZ-VOUS POSÉ À LA MAIN.
 *
 * Demande du 27/11/2026 (reprise de MELINAILS) : en posant un rendez-vous à
 * la main, l'institut ajoute les options de la prestation. Les options de la prestation se cochent à
 * la création et à la modification ; prix, libellé et temps viennent de la
 * fiche. Base en mémoire, rendez-vous sans e-mail client (aucun envoi).
 */
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
process.env.ENV = 'TEST';
process.env.MONGODB_URI = mongod.getUri();
process.env.DB_TEST = 'options_manuelles_test';
process.env.DB_PROD = 'options_manuelles_prod';
process.env.JWT_SECRET = 'test-secret-jwt';
process.env.INTEGRATED_API_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.NGROK_API_URL = 'http://127.0.0.1:1';

let pass = 0;
let fail = 0;
const check = (n, c, detail = '') => {
  if (c) { pass += 1; console.log(`  ✓ ${n}`); } else { fail += 1; console.error(`  ✗ ${n}${detail ? ` — ${detail}` : ''}`); }
};

const { connectDatabase, disconnectDatabase } = await import('../config/db.js');
await connectDatabase();
const { CommerceProduct } = await import('../models/CommerceProduct.model.js');
const calendar = await import('../services/calendar.service.js');

const remplissage = await CommerceProduct.create({
  slug: 'remplissage-gel', title: 'Remplissage gel', kind: 'SERVICE', status: 'PUBLISHED', price: { amountCents: 5500 }, durationMinutes: 75,
  options: [
    { key: 'finition-couleur', label: 'Finition couleur', priceCents: 500, extraMinutes: 15 },
    { key: 'finition-french', label: 'French, babyboomer ou chrome', priceCents: 1000, extraMinutes: 15 },
    { key: 'ancienne', label: 'Option retirée', priceCents: 900, extraMinutes: 0, active: false },
  ],
});
const soin = await CommerceProduct.create({ slug: 'soin', title: 'Soin des mains', kind: 'SERVICE', status: 'PUBLISHED', price: { amountCents: 3000 }, durationMinutes: 30, options: [{ key: 'massage', label: 'Massage', priceCents: 800, extraMinutes: 10 }] });

const DAY = 86_400_000;
const at = (days, hour) => { const d = new Date(Date.now() + days * DAY); d.setUTCHours(hour, 0, 0, 0); return d.toISOString(); };

console.log('\n1. Création avec supplément');
const e = await calendar.createEvent({
  type: 'SERVICE_BOOKING', title: 'Remplissage gel', productId: String(remplissage._id), startsAt: at(6, 8),
  customerSnapshot: { name: 'Caroline' }, optionKeys: ['finition-couleur', 'inconnue', 'ancienne', 'finition-couleur'],
  paymentSnapshot: { totalCents: 6000, paidCents: 3000, paymentMethod: 'CASH' },
});
check('Finition couleur enregistrée seule (inconnue, désactivée et doublon ignorés)', e.optionsSnapshot.length === 1 && e.optionsSnapshot[0].key === 'finition-couleur', JSON.stringify(e.optionsSnapshot));
check('prix et temps lus sur la fiche (5 €, 15 min)', e.optionsSnapshot[0].priceCents === 500 && e.optionsSnapshot[0].extraMinutes === 15 && e.optionsSnapshot[0].label === 'Finition couleur');
check('sans heure de fin : 75 + 15 min', (new Date(e.endsAt) - new Date(e.startsAt)) / 60000 === 90);
check('acompte 30 € conservé', e.paymentSnapshot.paidCents === 3000);

console.log('\n2. Modification');
let u = await calendar.updateEvent(e.id, { optionKeys: ['finition-couleur', 'finition-french'], notifyCustomer: false });
check('ajout de la French', u.optionsSnapshot.map((o) => o.key).join(',') === 'finition-couleur,finition-french');
u = await calendar.updateEvent(e.id, { notes: 'Rose poudré', notifyCustomer: false });
check('autre modification : suppléments conservés', u.optionsSnapshot.length === 2);
u = await calendar.updateEvent(e.id, { productId: String(remplissage._id), notifyCustomer: false });
check('même prestation renvoyée : suppléments conservés', u.optionsSnapshot.length === 2);
u = await calendar.updateEvent(e.id, { productId: String(soin._id), title: 'Soin des mains', notifyCustomer: false });
check('autre prestation : ses suppléments ne s’appliquent pas', u.optionsSnapshot.length === 0);
u = await calendar.updateEvent(e.id, { productId: String(soin._id), optionKeys: ['massage'], notifyCustomer: false });
check('… et les siens se cochent', u.optionsSnapshot.length === 1 && u.optionsSnapshot[0].label === 'Massage');
u = await calendar.updateEvent(e.id, { optionKeys: [], notifyCustomer: false });
check('tout décocher', u.optionsSnapshot.length === 0);

console.log('\n3. Garde-fous');
const libre = await calendar.createEvent({ type: 'SERVICE_BOOKING', title: 'Libre', startsAt: at(6, 12), endsAt: at(6, 13), optionKeys: ['finition-couleur'] });
check('rendez-vous libre (sans prestation) : aucun supplément', libre.optionsSnapshot.length === 0);
const bloc = await calendar.createEvent({ type: 'MANUAL_BLOCK', title: 'Pause', startsAt: at(6, 14), endsAt: at(6, 15), productId: String(remplissage._id), optionKeys: ['finition-couleur'] });
check('blocage : aucun supplément', bloc.optionsSnapshot.length === 0);
const listed = (await calendar.listEvents({ from: at(5, 0), to: at(7, 0) })).find((x) => x.id === e.id);
check('le planning les affiche comme des options prises', Array.isArray(listed?.optionsSnapshot) && Array.isArray(listed?.options));
await calendar.updateEvent(e.id, { productId: String(remplissage._id), optionKeys: ['finition-couleur'], notifyCustomer: false });
const shown = (await calendar.listEvents({ from: at(5, 0), to: at(7, 0) })).find((x) => x.id === e.id);
check('… « Finition couleur 5 € · 15 min », total des options 5 €', shown?.options?.[0]?.label === 'Finition couleur' && shown.options[0].extraMinutes === 15 && shown.optionsTotalCents === 500, JSON.stringify(shown?.options));

await disconnectDatabase();
await mongod.stop();
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail ? 1 : 0);
