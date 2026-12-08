/**
 * ANNULATION PAR LA CLIENTE — l'institut est prévenu par e-mail.
 *
 * Base en mémoire. Vérifie : l'événement `appointment.cancelled_by_customer`
 * naît quand la cliente annule depuis son espace client (rendez-vous et session
 * de formation), jamais quand l'institut annule lui-même ; l'action vise le
 * modèle APPOINTMENT_CANCELLED_ADMIN, aux comptes ADMIN, réponse à la cliente ;
 * le contenu (cliente, téléphone, délai, remboursement, lien planning).
 */
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
process.env.ENV = 'TEST';
process.env.MONGODB_URI = mongod.getUri();
process.env.DB_TEST = 'rdv_annule_admin_test';
process.env.DB_PROD = 'rdv_annule_admin_prod';
process.env.JWT_SECRET = 'test-secret-jwt';
process.env.INTEGRATED_API_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.NGROK_API_URL = 'http://127.0.0.1:1';
process.env.CORS_ORIGINS = 'https://testbeauty.example.test,https://manager.testbeauty.example.test';

let pass = 0;
let fail = 0;
const check = (n, c, detail = '') => {
  if (c) { pass += 1; console.log(`  ✓ ${n}`); } else { fail += 1; console.error(`  ✗ ${n}${detail ? ` — ${detail}` : ''}`); }
};

const { connectDatabase, disconnectDatabase } = await import('../config/db.js');
await connectDatabase();
const { CalendarEvent } = await import('../models/CalendarEvent.model.js');
const { CommerceProduct } = await import('../models/CommerceProduct.model.js');
const { CommerceSale } = await import('../models/CommerceSale.model.js');
const { Customer } = await import('../models/Customer.model.js');
const { DomainEvent } = await import('../models/DomainEvent.model.js');
const calendar = await import('../services/calendar.service.js');
const agenda = await import('../services/customerAgenda.service.js');
const { resolveAppointmentCancelledAdmin } = await import('../services/email/commerceVariableResolver.js');
const { actionsForEvent, validateActionRegistry } = await import('../utils/domainEventActionRegistry.js');
const usage = await import('../utils/projectEmailTemplateUsage.js');

const cliente = await Customer.create({ email: 'annule@example.test', password: 'motdepasse-1', emailVerified: true, firstName: 'Léa', lastName: 'Martin', phone: '0612345678' });
const pose = await CommerceProduct.create({ slug: 'pose-gel', title: 'Pose gel', kind: 'SERVICE', status: 'PUBLISHED', price: { amountCents: 4500 }, durationMinutes: 60, bookingRules: { freeCancelHours: 48 } });
const DAY = 86_400_000;
const at = (days, hour = 9) => { const d = new Date(Date.now() + days * DAY); d.setUTCHours(hour, 0, 0, 0); return d; };
const rdv = (extra = {}) => CalendarEvent.create({
  type: 'SERVICE_BOOKING', status: 'SCHEDULED', title: 'Pose gel', productId: pose._id,
  startsAt: at(5), endsAt: new Date(at(5).getTime() + 3_600_000),
  customerSnapshot: { customerId: String(cliente._id), email: cliente.email, name: 'Léa Martin' },
  ...extra,
});
const notices = async (entityId) => DomainEvent.find({ type: 'appointment.cancelled_by_customer', entityId: String(entityId) }).lean();

console.log('\n1. Déclaration');
{
  const [action] = actionsForEvent('appointment.cancelled_by_customer');
  check('action vers APPOINTMENT_CANCELLED_ADMIN, aux ADMIN, réponse à la cliente',
    action?.enabled === true && action.templateId === 'APPOINTMENT_CANCELLED_ADMIN' && action.recipientResolver === 'ADMIN_EMAILS' && action.replyToVariable === 'clientEmail',
    JSON.stringify(action));
  check('registre d’actions cohérent', validateActionRegistry().length === 0, validateActionRegistry().join(' | '));
  check('modèle déclaré au Panel par la projection d’usage', usage.declaredTemplateCodes().includes('APPOINTMENT_CANCELLED_ADMIN'));
}

console.log('\n2. Rendez-vous annulé par la cliente');
{
  const e = await rdv();
  const r = await agenda.cancelCustomerAppointment(String(cliente._id), String(e._id));
  const [n] = await notices(e._id);
  check('annulation acceptée', r.cancelled === true && (await CalendarEvent.findById(e._id)).status === 'CANCELLED');
  check('l’institut est prévenu (un seul événement)', (await notices(e._id)).length === 1);
  const p = n?.payloadSafe || {};
  check('… avec prestation, date, délai et montants', p.kind === 'SERVICE' && p.appointmentTitle === 'Pose gel' && p.appointmentStart === at(5).toISOString() && p.onTime === true && p.paidAmount === 0 && p.refundedAmount === 0 && p.refundPercent === 100, JSON.stringify(p));

  const tard = await rdv({ startsAt: at(1), endsAt: new Date(at(1).getTime() + 3_600_000) });
  await agenda.cancelCustomerAppointment(String(cliente._id), String(tard._id));
  check('annulation tardive signalée comme telle', (await notices(tard._id))[0]?.payloadSafe?.onTime === false);
}

console.log('\n3. Annulé par l’institut : pas d’e-mail à l’institut');
{
  const e = await rdv({ startsAt: at(8), endsAt: new Date(at(8).getTime() + 3_600_000) });
  await calendar.cancelEvent(String(e._id), { reason: 'Fermeture exceptionnelle' });
  check('aucun événement « annulé par la cliente »', (await notices(e._id)).length === 0);
  check('la cliente, elle, reste prévenue', (await DomainEvent.countDocuments({ type: 'appointment.cancelled', entityId: String(e._id) })) === 1);
}

console.log('\n4. Session de formation annulée par la cliente');
{
  const start = at(20);
  const formation = await CommerceProduct.create({
    slug: 'formation-gel', title: 'Formation gel', kind: 'IN_PERSON_TRAINING', status: 'PUBLISHED', price: { amountCents: 50000 },
    sessions: [{ startsAt: start, endsAt: new Date(start.getTime() + 7 * 3_600_000), capacity: 4, reservedCount: 1 }],
  });
  const session = formation.sessions[0];
  const sale = await CommerceSale.create({
    saleNumber: 'BS-TEST-ANNUL', customerId: cliente._id, status: 'PAID', totalCents: 50000, idempotencyKey: 'annul-session-1',
    lines: [{ productId: formation._id, productSnapshot: { title: 'Formation gel' }, quantity: 1, unitPriceCents: 50000, totalCents: 50000, sessionId: session._id }],
  });
  const line = sale.lines[0];
  const r = await agenda.cancelCustomerAppointment(String(cliente._id), `session:${sale._id}:${line._id}`);
  const [n] = await notices(sale._id);
  const p = n?.payloadSafe || {};
  check('annulation de session acceptée', r.cancelled === true);
  check('l’institut est prévenu, type « TRAINING », avec la fin de session', p.kind === 'TRAINING' && p.appointmentTitle === 'Formation gel' && p.saleId === String(sale._id) && p.appointmentEnd === new Date(start.getTime() + 7 * 3_600_000).toISOString() && p.paidAmount === 50000, JSON.stringify(p));
}

console.log('\n5. Contenu de l’e-mail');
{
  const base = { kind: 'SERVICE', customerId: String(cliente._id), appointmentTitle: 'Pose gel', appointmentStart: at(5).toISOString(), appointmentEnd: at(5).toISOString(), paidAmount: 2000, refundedAmount: 1000, refundPercent: 50, onTime: false, cancelledAt: new Date().toISOString() };
  const v = await resolveAppointmentCancelledAdmin({ event: { payloadSafe: base } });
  check('cliente, e-mail et téléphone', v.clientName === 'Léa Martin' && v.clientEmail === 'annule@example.test' && v.clientPhone === '0612345678', JSON.stringify(v));
  check('remboursement lisible', v.refundLabel === '10,00 € remboursés sur 20,00 € payés (50 %)', v.refundLabel);
  check('délai tardif lisible', /tardive/.test(v.timingLabel));
  check('lien vers le planning du Manager', /^https?:\/\/[^/]+\/commerce\/calendrier$/.test(v.managerCalendarUrl), v.managerCalendarUrl);
  check('rendez-vous : le créneau est annoncé libre', v.appointmentKind === 'Rendez-vous' && /créneau est de nouveau libre/.test(v.introText));
  const sansPaiement = await resolveAppointmentCancelledAdmin({ event: { payloadSafe: { ...base, paidAmount: 0, refundedAmount: 0 } } });
  check('rien payé : dit clairement', /Rien n’avait été payé/.test(sansPaiement.refundLabel));
  const session = await resolveAppointmentCancelledAdmin({ event: { payloadSafe: { ...base, kind: 'TRAINING', appointmentTitle: 'Formation gel' } } });
  check('session : libellé « Session de formation »', session.appointmentKind === 'Session de formation' && /sa place à la session/.test(session.introText));
}

await disconnectDatabase();
await mongod.stop();
console.log(`\n${pass} réussis, ${fail} échoués`);
process.exit(fail ? 1 : 0);
