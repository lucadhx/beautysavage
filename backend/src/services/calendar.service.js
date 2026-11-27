import mongoose from 'mongoose';
import { BookingSchedule } from '../models/BookingSchedule.model.js';
import { CalendarEvent } from '../models/CalendarEvent.model.js';
import { Cart } from '../models/Cart.model.js';
import { CommerceProduct, PRODUCT_STATUS } from '../models/CommerceProduct.model.js';
import { CommerceSale } from '../models/CommerceSale.model.js';
import { ApiError } from '../utils/ApiError.js';
import { emitAndDispatch } from './events/domainEvent.service.js';
import { emitAppointmentBooked, ensureCustomerForBooking } from './commerceCustomer.service.js';
import { bookingDurationMinutes } from './bookingDuration.js';
import { bookableFrom, sequenceBookableFrom } from './bookingNotice.js';
import { loadSequence, sequenceMinutes, sequenceSegments } from './bookingSequence.js';
import { withCalendarLock } from './calendarLock.js';
import { logger } from '../utils/logger.js';
import { normaliserException, regleEffective } from './dayOverrides.js';

const DEFAULT_WEEKLY = [
  { weekday: 1, enabled: true, ranges: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }] },
  { weekday: 2, enabled: true, ranges: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }] },
  { weekday: 3, enabled: true, ranges: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }] },
  { weekday: 4, enabled: true, ranges: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }] },
  { weekday: 5, enabled: true, ranges: [{ start: '09:00', end: '12:00' }, { start: '14:00', end: '18:00' }] },
  { weekday: 6, enabled: true, ranges: [{ start: '09:00', end: '13:00' }] },
  { weekday: 7, enabled: false, ranges: [] },
];

function asDate(value, label) {
  const date = new Date(value);
  if (!value || Number.isNaN(date.getTime())) throw ApiError.badRequest(`${label} invalide`);
  return date;
}

function assertRange(startsAt, endsAt, maxDays = Infinity) {
  if (endsAt <= startsAt) throw ApiError.badRequest('La fin doit être après le début');
  // Une période sans borne (« de 2026 à 2200 ») gelait le serveur : chaque jour
  // de l'intervalle est calculé créneau par créneau sur le fil unique de Node.
  if ((endsAt - startsAt) / 86_400_000 > maxDays) {
    throw ApiError.badRequest(`Période trop longue (${maxDays} jours au plus).`, { code: 'RANGE_TOO_LONG' });
  }
}
/** La vitrine demande un mois (+ marges) ; le Manager, au plus une année. */
const MAX_AVAILABILITY_DAYS = 62;
const MAX_EVENTS_DAYS = 400;

function publicEvent(event, extra = {}) {
  return {
    id: String(event._id ?? event.id),
    type: event.type,
    title: event.title,
    productId: event.productId ? String(event.productId) : null,
    saleId: event.saleId ? String(event.saleId) : null,
    lineId: event.lineId || '',
    customerSnapshot: event.customerSnapshot || {},
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    timezone: event.timezone || 'Europe/Paris',
    status: event.status,
    paymentSnapshot: event.paymentSnapshot || {},
    optionsSnapshot: event.optionsSnapshot || [],
    notes: event.notes || '',
    cancellation: event.cancellation || {},
    source: event.source || {},
    ...extra,
  };
}

/**
 * Les plages réelles d'une session : un bloc par jour. Une session d'avant
 * (sans `days`) n'a qu'un bloc, de son début à sa fin.
 */
export function sessionBlocks(session) {
  const days = (session?.days || []).filter((d) => d?.startsAt && d?.endsAt);
  if (days.length) return days.map((d) => ({ startsAt: new Date(d.startsAt), endsAt: new Date(d.endsAt) }));
  return session?.startsAt && session?.endsAt ? [{ startsAt: new Date(session.startsAt), endsAt: new Date(session.endsAt) }] : [];
}

/** Identifiant d'événement d'une session (préfixe commun à tous ses jours). */
export function sessionEventId(productId, sessionId) {
  return `${productId}:${sessionId}`;
}

function sameSession(eventId, ignoreId) {
  return Boolean(ignoreId) && (eventId === ignoreId || String(eventId).startsWith(`${ignoreId}:`));
}

export async function generatedFormationEvents(from, to) {
  const products = await CommerceProduct.find({
    kind: 'IN_PERSON_TRAINING',
    'sessions.startsAt': { $lt: to },
    'sessions.endsAt': { $gt: from },
  }).lean();
  return products.flatMap((product) => (product.sessions || [])
    .filter((session) => session.startsAt && session.endsAt && new Date(session.startsAt) < to && new Date(session.endsAt) > from)
    .flatMap((session) => {
      const blocks = sessionBlocks(session);
      return blocks
        .map((block, index) => ({ block, index }))
        .filter(({ block }) => block.startsAt < to && block.endsAt > from)
        .map(({ block, index }) => ({
          id: blocks.length > 1 ? `${sessionEventId(product._id, session._id)}:${index + 1}` : sessionEventId(product._id, session._id),
          type: 'FORMATION_SESSION',
          title: blocks.length > 1 ? `${product.title} · jour ${index + 1}/${blocks.length}` : product.title,
          productId: String(product._id),
          saleId: null,
          lineId: '',
          customerSnapshot: {},
          startsAt: block.startsAt,
          endsAt: block.endsAt,
          timezone: 'Europe/Paris',
          status: session.status === 'CANCELLED' ? 'CANCELLED' : 'SCHEDULED',
          paymentSnapshot: {
            totalCents: product.price?.amountCents || 0,
            paidCents: 0,
            depositCents: 0,
            balanceDueCents: product.price?.amountCents || 0,
            currency: 'EUR',
          },
          notes: `${session.reservedCount || 0}/${session.capacity || 0} inscrit(s)`,
          cancellation: { reason: session.cancellationReason || '' },
          source: { generatedFrom: 'commerceProduct.sessions', sessionId: String(session._id), dayIndex: index + 1, dayCount: blocks.length },
          capacity: session.capacity || 0,
          reservedCount: session.reservedCount || 0,
          sessionId: String(session._id),
          slotGroupId: session.slotGroupId ? String(session.slotGroupId) : null,
          dayIndex: index + 1,
          dayCount: blocks.length,
          location: product.training?.location || '',
        }));
    }));
}

export async function getSchedule() {
  return BookingSchedule.findOneAndUpdate(
    { singleton: 'global' },
    { $setOnInsert: { singleton: 'global', timezone: 'Europe/Paris', slotStepMinutes: 15, weeklyHours: DEFAULT_WEEKLY } },
    { new: true, upsert: true }
  ).lean();
}

export async function saveSchedule(payload) {
  const weeklyHours = Array.isArray(payload.weeklyHours) ? payload.weeklyHours : DEFAULT_WEEKLY;
  return BookingSchedule.findOneAndUpdate(
    { singleton: 'global' },
    {
      $set: {
        timezone: payload.timezone || 'Europe/Paris',
        slotStepMinutes: Number(payload.slotStepMinutes || 15),
        weeklyHours,
        // Les journées exceptionnelles ne passent PAS par ici : elles ont leurs
        // routes (`setDayException`). Les réécrire avec la copie que la fenêtre
        // des horaires a chargée effacerait une journée ouverte entre-temps.
        // Absents du formulaire des horaires : on garde l'existant (les effacer à chaque enregistrement supprimait ces réglages).
        ...(Array.isArray(payload.reminders) ? { reminders: payload.reminders } : {}),
        ...(payload.noShowPolicy && typeof payload.noShowPolicy === 'object' ? { noShowPolicy: payload.noShowPolicy } : {}),
      },
    },
    { new: true, upsert: true, runValidators: true }
  ).lean();
}

/**
 * OUVRIR OU FERMER UNE JOURNÉE PRÉCISE — sans toucher aux horaires classiques.
 * Une seule exception par date : la nouvelle remplace l'ancienne.
 */
export async function setDayException(date, payload = {}) {
  const exception = normaliserException(date, payload);
  await getSchedule();
  await BookingSchedule.updateOne({ singleton: 'global' }, { $pull: { exceptions: { date: exception.date } } });
  return BookingSchedule.findOneAndUpdate(
    { singleton: 'global' },
    { $push: { exceptions: { $each: [exception], $sort: { date: 1 } } } },
    { new: true, runValidators: true },
  ).lean();
}

/** La journée revient à ses horaires classiques. */
export async function clearDayException(date) {
  await getSchedule();
  return BookingSchedule.findOneAndUpdate(
    { singleton: 'global' },
    { $pull: { exceptions: { date: String(date || '').trim() } } },
    { new: true },
  ).lean();
}

export async function listEvents(query = {}) {
  const from = asDate(query.from || new Date(Date.now() - 7 * 86400_000), 'Date de debut');
  const to = asDate(query.to || new Date(Date.now() + 30 * 86400_000), 'Date de fin');
  assertRange(from, to, MAX_EVENTS_DAYS);
  const stored = await CalendarEvent.find({
    startsAt: { $lt: to },
    endsAt: { $gt: from },
    ...activeHoldFilter(),
  }).sort({ startsAt: 1 }).lean();
  const generated = await generatedFormationEvents(from, to);
  const { pendingSeatsBySession, slotGroupIdsForSessions } = await import('./trainingSlotGroup.service.js');
  // Réservations confirmées / paiements en cours : le formulaire de session dit
  // si une alternative reste possible sur ce créneau.
  const withSeats = [...new Set(generated.filter((e) => e.reservedCount > 0).map((e) => e.sessionId))];
  const pending = await pendingSeatsBySession(withSeats);
  for (const e of generated) {
    const held = Number(pending.get(String(e.sessionId))?.seats || 0);
    e.pendingCount = held;
    e.bookedCount = Math.max(0, Number(e.reservedCount || 0) - held);
  }
  // Créneaux partagés : le planning empile les sessions d'un même groupe.
  const grouped = generated.filter((e) => e.slotGroupId).map((e) => e.sessionId);
  if (grouped.length) {
    const states = await slotGroupIdsForSessions(grouped);
    for (const e of generated) {
      const state = states.get(String(e.sessionId));
      if (state) Object.assign(e, { slotGroupId: state.groupId, slotGroupStatus: state.status, slotGroupHeld: state.held });
      else if (e.slotGroupId) e.slotGroupId = null;
    }
  }
  return [...(await withLiveIdentity(stored)).map((e) => publicEvent(e, { productSummary: e.productSummary, options: e.options || [], optionsTotalCents: e.optionsTotalCents || 0, ...(e.holdExpiresAt ? { holdExpiresAt: e.holdExpiresAt } : {}) })), ...generated].sort((a, b) => new Date(a.startsAt) - new Date(b.startsAt));
}

/**
 * LE PLANNING DIT QUI VIENT — et ce qu'elle a réservé.
 *
 * Le nom figé au moment de la réservation était souvent l'e-mail (les clientes
 * ne donnaient pas leur nom). Il est relu sur la fiche cliente à l'affichage :
 * une cliente qui complète son profil apparaît aussitôt sous son prénom et son
 * nom, rendez-vous passés compris. La description courte de la prestation
 * (sous-titre, sinon le début de la description) accompagne le titre — deux
 * prestations de même nom se distinguent par elle.
 */
async function withLiveIdentity(events) {
  const { Customer } = await import('../models/Customer.model.js');
  const { richTextToPlain } = await import('../utils/richText.js');
  const customerIds = [...new Set(events.map((e) => String(e.customerSnapshot?.customerId || '')).filter((v) => mongoose.isValidObjectId(v)))];
  const productIds = [...new Set(events.map((e) => String(e.productId || '')).filter((v) => mongoose.isValidObjectId(v)))];
  const saleIds = [...new Set(events.map((e) => String(e.saleId || '')).filter((v) => mongoose.isValidObjectId(v)))];
  const [customers, products, sales] = await Promise.all([
    customerIds.length ? Customer.find({ _id: { $in: customerIds } }).select('firstName lastName phone email').lean() : [],
    productIds.length ? CommerceProduct.find({ _id: { $in: productIds } }).select('subtitle description options').lean() : [],
    saleIds.length ? CommerceSale.find({ _id: { $in: saleIds } }).select('lines._id lines.optionsSnapshot lines.optionsTotalCents').lean() : [],
  ]);
  const byCustomer = new Map(customers.map((c) => [String(c._id), c]));
  const byProduct = new Map(products.map((p) => [String(p._id), p]));
  const byLine = new Map(sales.flatMap((sale) => (sale.lines || []).map((line) => [`${sale._id}:${line._id}`, line])));
  return events.map((e) => {
    const c = byCustomer.get(String(e.customerSnapshot?.customerId || ''));
    const p = byProduct.get(String(e.productId || ''));
    const line = byLine.get(`${e.saleId}:${e.lineId}`);
    const name = c ? [c.firstName, c.lastName].map((v) => String(v || '').trim()).filter(Boolean).join(' ') : '';
    return {
      ...e,
      customerSnapshot: {
        ...(e.customerSnapshot || {}),
        ...(name ? { name } : {}),
        ...(c?.phone && !e.customerSnapshot?.phone ? { phone: c.phone } : {}),
      },
      productSummary: p ? (String(p.subtitle || '').trim() || richTextToPlain(p.description || '', { maxLength: 220 })) : '',
      // LES OPTIONS PRISES — lues sur la ligne de vente (prix payé, photographié au paiement) ;
      // le temps ajouté et la description viennent de la fiche, quand l'option y existe encore.
      // Rendez-vous posé à la main : ses suppléments enregistrés au Manager.
      ...(line ? optionsOfLine(line, p) : optionsOfLine({ optionsSnapshot: e.optionsSnapshot || [] }, p)),
    };
  });
}

function optionsOfLine(line, product) {
  const taken = Array.isArray(line?.optionsSnapshot) ? line.optionsSnapshot : [];
  if (!taken.length) return { options: [], optionsTotalCents: 0 };
  const byKey = new Map((product?.options || []).map((o) => [String(o.key), o]));
  const options = taken.map((o) => {
    const current = byKey.get(String(o.key));
    return {
      key: String(o.key || ''),
      label: String(o.label || current?.label || 'Option'),
      priceCents: Number(o.priceCents || 0),
      extraMinutes: Number(current?.extraMinutes || 0),
      description: String(current?.description || ''),
    };
  });
  return { options, optionsTotalCents: Number(line.optionsTotalCents ?? options.reduce((sum, o) => sum + o.priceCents, 0)) };
}

export function minutesOf(value) {
  const [h, m] = String(value || '00:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

/**
 * L'HEURE DE L'INSTITUT, PAS CELLE DU SERVEUR.
 *
 * Les horaires d'ouverture (« 09:00 - 12:00 ») sont des heures de PARIS. Le
 * calcul utilisait l'heure locale du processus : juste sur le poste de
 * développement, fausse sur le serveur (UTC), où le premier créneau d'un matin
 * tombait à 11 h, heure de Paris, et le dernier après la fermeture. Tout est
 * désormais calculé dans le fuseau du planning (`schedule.timezone`).
 */
function zonedParts(date, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(date).map((part) => [part.type, part.value]));
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour), minute: Number(parts.minute) };
}

/** Heure murale (jour du calendrier + minutes depuis minuit) dans `timeZone` -> instant UTC. */
export function zonedWallTime(year, month, day, minutes, timeZone) {
  const guess = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  let instant = guess;
  // Deux passes : la seconde corrige un changement d'heure (été / hiver) le jour même.
  for (let pass = 0; pass < 2; pass += 1) {
    const p = zonedParts(new Date(instant), timeZone);
    const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - instant;
    instant = guess - offset;
  }
  return new Date(instant);
}

/**
 * LA DURÉE À CHERCHER. Quand la vitrine nomme la prestation (et ses options),
 * c'est la fiche qui fait foi — la même règle que l'ajout au panier et le
 * paiement (`bookingDuration.js`). Le nombre de minutes envoyé par le
 * navigateur n'est qu'un repli pour les appels qui ne nomment rien.
 */
async function availabilityProduct(query) {
  if (!query.productId || !mongoose.isValidObjectId(query.productId)) return null;
  return CommerceProduct.findOne({ _id: query.productId, status: PRODUCT_STATUS.PUBLISHED })
    .select('title durationMinutes options bookingRules').lean();
}

/**
 * LES AUTRES PRESTATIONS DU PANIER DE LA CLIENTE. Elles ne sont pas encore au
 * planning (rien n'est payé), mais elles ne peuvent pas avoir lieu en même temps
 * que la ligne dont elle choisit l'heure. Sans elles, le calendrier proposait
 * l'heure même de sa pédicure pour l'option de cette pédicure.
 */
async function cartBusy(customerId, cartLineId, cartGroupId) {
  /*
    TOUJOURS, dès que la cliente est connue — pas seulement quand elle déplace
    une ligne du panier. Sans quoi la fiche lui proposait l'heure qu'occupait
    déjà son panier ; l'ajout était refusé (« déjà dans votre panier ») et la
    renvoyait au calendrier, en boucle (incident du 5/11 : neuf refus d'affilée
    sur un enchaînement qui attendait d'être payé dans son panier).
  */
  if (!customerId) return [];
  const cart = await Cart.findOne({ customerId }).select('lines._id lines.bookingSnapshot').lean();
  // La ligne (ou l'enchaînement) dont on choisit l'heure ne se bloque pas elle-même.
  const self = (line) => String(line._id) === String(cartLineId || '')
    || (cartGroupId && String(line.bookingSnapshot?.groupId || '') === String(cartGroupId));
  return (cart?.lines || [])
    .filter((line) => !self(line) && line.bookingSnapshot?.startsAt && line.bookingSnapshot?.endsAt)
    .map((line) => ({ startsAt: new Date(line.bookingSnapshot.startsAt), endsAt: new Date(line.bookingSnapshot.endsAt) }));
}

/**
 * UN CRÉNEAU RÉSERVÉ PAR UNE CLIENTE TIENT DANS LES HORAIRES D'OUVERTURE.
 *
 * Les heures proposées viennent de `listAvailability`, mais la réservation
 * arrive par un autre appel : sans ce contrôle, un appel direct posait un
 * rendez-vous payé à 3 h du matin ou un jour fermé. Même règle que le calcul
 * des créneaux (semaine type, journée exceptionnelle).
 * La grille n'est PAS exigée : un enchaînement démarre à la fin d'un soin.
 */
export async function assertWithinOpeningHours(startsAt, endsAt) {
  const schedule = await getSchedule();
  const timeZone = schedule.timezone || 'Europe/Paris';
  const a = zonedParts(startsAt, timeZone);
  const b = zonedParts(new Date(endsAt.getTime() - 1), timeZone);
  const refus = () => ApiError.badRequest('Ce créneau est en dehors des horaires d’ouverture. Choisissez une heure proposée au calendrier.', { code: 'SLOT_OUTSIDE_OPENING_HOURS' });
  if (a.year !== b.year || a.month !== b.month || a.day !== b.day) throw refus();
  const weekday = new Date(Date.UTC(a.year, a.month - 1, a.day)).getUTCDay() || 7;
  const dayRule = regleEffective(schedule, a.year, a.month, a.day, (schedule.weeklyHours || []).find((rule) => rule.weekday === weekday));
  if (!dayRule?.enabled) throw refus();
  const debut = a.hour * 60 + a.minute;
  const fin = debut + Math.round((endsAt - startsAt) / 60_000);
  const dedans = (dayRule.ranges || []).some((r) => debut >= minutesOf(r.start) && fin <= minutesOf(r.end));
  if (!dedans) throw refus();
}

export async function listAvailability(query = {}, { customerId = null, enforceNotice = false } = {}) {
  const from = asDate(query.from || new Date(), 'Date de debut');
  const to = asDate(query.to || new Date(Date.now() + 14 * 86400_000), 'Date de fin');
  assertRange(from, to, MAX_AVAILABILITY_DAYS);
  // Plusieurs prestations à la suite : la durée cherchée est leur somme.
  const sequence = query.sequence ? await loadSequence(query.sequence) : null;
  const product = sequence ? null : await availabilityProduct(query);
  const durationMinutes = sequence
    ? sequenceMinutes(sequence)
    : product ? bookingDurationMinutes(product, query.optionKeys || query.options || '') : Math.max(5, Number(query.durationMinutes || 60));
  /*
    LE DÉLAI MINIMUM — sur la route publique seulement : la cliente ne se voit
    pas proposer un horaire qu'on lui refuserait (voir bookingNotice.js). Le
    planning de l'institut garde les créneaux de dernière minute.
  */
  const now = new Date();
  const earliest = !enforceNotice ? null : sequence ? sequenceBookableFrom(sequence, now) : product ? bookableFrom(product, now) : now;
  const bufferAfterMinutes = Math.max(0, Number(query.bufferAfterMinutes || 0));
  const schedule = await getSchedule();
  const timeZone = schedule.timezone || 'Europe/Paris';
  const step = Math.max(5, Number(schedule.slotStepMinutes || 15));
  /*
    Une journée de marge AVANT la fenêtre : un rendez-vous qui finit pile à
    son début (« ajouter juste après » cherche à partir de 12:25, fin du
    rendez-vous) n'y déborde pas, et son heure de fin — LE départ cherché —
    disparaissait des heures proposées.
  */
  const events = await listEvents({ from: new Date(from.getTime() - 86400_000).toISOString(), to: to.toISOString() });
  // Sa PROPRE retenue (paiement quitté puis repris) ne ferme pas le créneau à
  // la cliente qui l'a posée : elle doit pouvoir réessayer. Pour toute autre
  // personne, le créneau reste pris jusqu'à l'échéance de la retenue.
  const owner = customerId ? String(customerId) : null;
  const busy = events.filter((event) => event.status !== 'CANCELLED')
    .filter((event) => !(owner && event.status === 'HELD' && String(event.customerSnapshot?.customerId || '') === owner))
    .map((event) => ({ startsAt: new Date(event.startsAt), endsAt: new Date(event.endsAt) }))
    .concat(await cartBusy(owner, query.cartLineId, query.cartGroupId));

  /*
    LA FIN D'UN RENDEZ-VOUS EST UNE HEURE DE DÉPART. La grille part de
    l'ouverture, de `step` en `step` : un soin de 40 min commencé à 14:00 finit
    à 14:40, hors grille — le suivant ne pouvait démarrer qu'à 14:45, cinq
    minutes de trou imposées. Chaque fin de rendez-vous du jour rejoint donc les
    heures proposées.
  */
  const endsByDay = new Map();
  for (const event of busy) {
    const p = zonedParts(event.endsAt, timeZone);
    const key = `${p.year}-${p.month}-${p.day}`;
    endsByDay.set(key, [...(endsByDay.get(key) || []), p.hour * 60 + p.minute]);
  }

  const slots = [];
  const first = zonedParts(from, timeZone);
  const days = Math.ceil((to.getTime() - from.getTime()) / 86400_000) + 1;
  for (let offset = 0; offset <= days; offset += 1) {
    // Le jour du CALENDRIER de l'institut, calculé sans fuseau pour ne jamais sauter un jour.
    const calendarDay = new Date(Date.UTC(first.year, first.month - 1, first.day + offset));
    const [year, month, day] = [calendarDay.getUTCFullYear(), calendarDay.getUTCMonth() + 1, calendarDay.getUTCDate()];
    const weekday = calendarDay.getUTCDay() || 7;
    // Une journée ouverte ou fermée à la main remplace la semaine type, ce jour-là seulement.
    const dayRule = regleEffective(schedule, year, month, day, (schedule.weeklyHours || []).find((rule) => rule.weekday === weekday));
    if (!dayRule?.enabled) continue;
    const dayEnds = endsByDay.get(`${year}-${month}-${day}`) || [];
    for (const range of dayRule.ranges || []) {
      const startMinute = minutesOf(range.start);
      const endMinute = minutesOf(range.end);
      const grid = [];
      for (let minute = startMinute; minute + durationMinutes <= endMinute; minute += step) grid.push(minute);
      const candidates = [...new Set([...grid, ...dayEnds.filter((m) => m > startMinute && m + durationMinutes <= endMinute)])]
        .sort((a, b) => a - b);
      for (const minute of candidates) {
        const startsAt = zonedWallTime(year, month, day, minute, timeZone);
        const endsAt = new Date(startsAt.getTime() + (durationMinutes + bufferAfterMinutes) * 60_000);
        if (startsAt < from || endsAt > to || (earliest && startsAt < earliest)) continue;
        const overlap = busy.some((event) => startsAt < event.endsAt && endsAt > event.startsAt);
        if (!overlap) {
          slots.push({
            startsAt: startsAt.toISOString(),
            endsAt: new Date(startsAt.getTime() + durationMinutes * 60_000).toISOString(),
            reservableEndsAt: endsAt.toISOString(),
            durationMinutes,
            // Enchaînement : l'heure de chaque prestation, l'une après l'autre.
            ...(sequence ? {
              segments: sequenceSegments(startsAt, sequence).map((s) => ({
                productId: s.productId, title: s.title, startsAt: s.startsAt.toISOString(), endsAt: s.endsAt.toISOString(), durationMinutes: s.durationMinutes,
              })),
            } : {}),
          });
        }
      }
    }
  }
  return slots;
}

/**
 * Un créneau RETENU (paiement en cours) occupe le planning jusqu'à son
 * échéance ; passé celle-ci il n'existe plus, même avant le ménage.
 */
export function activeHoldFilter(now = new Date()) {
  return { $or: [{ status: { $ne: 'HELD' } }, { holdExpiresAt: { $gt: now } }] };
}

export async function assertNoOverlap({ startsAt, endsAt, ignoreId = null, ignoreProductId = null, ignoreSaleId = null, ignoreHoldsOf = null, ignoreBlocks = false }) {
  const query = {
    status: { $ne: 'CANCELLED' },
    startsAt: { $lt: endsAt },
    endsAt: { $gt: startsAt },
    ...activeHoldFilter(),
  };
  // Rendez-vous saisi À LA MAIN sur une journée bloquée : l'institut passe outre
  // ses propres blocages, jamais un autre rendez-vous ni une session.
  if (ignoreBlocks) query.type = { $ne: 'MANUAL_BLOCK' };
  // Les retenues de CETTE cliente ne la bloquent pas : elle reprend un
  // paiement qu'elle avait quitté (la nouvelle commande remplacera la retenue).
  if (ignoreHoldsOf) query.$nor = [{ status: 'HELD', 'customerSnapshot.customerId': String(ignoreHoldsOf) }];
  // La retenue de CETTE vente ne gêne pas sa propre confirmation.
  if (ignoreSaleId) query['source.saleId'] = { $ne: String(ignoreSaleId) };
  if (ignoreId && mongoose.isValidObjectId(ignoreId)) query._id = { $ne: ignoreId };
  const conflict = await CalendarEvent.findOne(query).lean();
  if (conflict) {
    throw ApiError.conflict('Ce créneau chevauche déjà un événement du calendrier', {
      code: 'CALENDAR_OVERLAP',
      // L'échéance d'une retenue : la vitrine peut dire « se libère au plus tard à … ».
      conflict: publicEvent(conflict, { holdExpiresAt: conflict.holdExpiresAt || null }),
    });
  }
  const generated = await generatedFormationEvents(startsAt, endsAt);
  const ignoredProduct = ignoreProductId ? String(ignoreProductId) : null;
  const generatedConflict = generated.find((event) => (
    event.status !== 'CANCELLED'
    && !sameSession(event.id, ignoreId)
    && (!ignoredProduct || String(event.productId) !== ignoredProduct)
  ));
  if (generatedConflict) {
    throw ApiError.conflict('Ce créneau chevauche déjà une session de formation', {
      code: 'CALENDAR_OVERLAP',
      conflict: generatedConflict,
    });
  }
}

export async function createEvent(payload) {
  // Vérifier puis écrire sous verrou ; l'e-mail de confirmation part une fois le verrou rendu.
  const { event, accountCreated } = await withCalendarLock(() => createEventLocked(payload));
  await emitAppointmentBooked(event, { origin: 'MANAGER' });
  return publicEvent(event.toObject(), { customerAccountCreated: accountCreated });
}

async function createEventLocked(payload) {
  const startsAt = asDate(payload.startsAt, 'Debut');
  /*
    Réservation d'une prestation sans heure de fin : le créneau court sur la
    durée de la fiche prestation, à partir de l'heure choisie.
  */
  const optionsSnapshot = (payload.type || 'MANUAL_BLOCK') === 'SERVICE_BOOKING'
    ? (await resolveBookingOptions(payload.productId, payload.optionKeys)) || []
    : [];
  if (!payload.endsAt && payload.productId && (payload.type || 'MANUAL_BLOCK') === 'SERVICE_BOOKING') {
    const product = await CommerceProduct.findById(payload.productId).select('durationMinutes').lean();
    const extra = optionsSnapshot.reduce((sum, o) => sum + o.extraMinutes, 0);
    const minutes = Math.max(5, Number(product?.durationMinutes || 60)) + extra;
    payload = { ...payload, endsAt: new Date(startsAt.getTime() + minutes * 60_000).toISOString() };
  }
  const endsAt = asDate(payload.endsAt, 'Fin');
  assertRange(startsAt, endsAt);
  const type = payload.type || 'MANUAL_BLOCK';
  await assertNoOverlap({ startsAt, endsAt, ignoreBlocks: type === 'SERVICE_BOOKING' && payload.overBlocks === true });
  const totalCents = Number(payload.paymentSnapshot?.totalCents || 0);
  const paidCents = Number(payload.paymentSnapshot?.paidCents || payload.paymentSnapshot?.depositCents || 0);

  /**
   * RÉSERVATION MANUELLE : l'adresse saisie désigne un compte client, créé
   * s'il n'existe pas. C'est ce qui donne un propriétaire au rendez-vous — son
   * espace client, sa confirmation, et plus tard son message d'annulation.
   */
  const snapshot = { ...(payload.customerSnapshot || {}) };
  let accountCreated = false;
  if (type === 'SERVICE_BOOKING' && snapshot.email) {
    const { customer, created } = await ensureCustomerForBooking({
      email: snapshot.email,
      name: snapshot.name,
      phone: snapshot.phone,
    });
    if (customer) {
      accountCreated = created;
      snapshot.customerId = String(customer._id);
      snapshot.email = customer.email;
      snapshot.name = snapshot.name || [customer.firstName, customer.lastName].filter(Boolean).join(' ') || customer.email;
      snapshot.phone = snapshot.phone || customer.phone || '';
    }
  }

  const event = await CalendarEvent.create({
    type,
    title: payload.title || (type === 'MANUAL_BLOCK' ? 'Blocage manuel' : 'Rendez-vous'),
    productId: payload.productId || null,
    saleId: payload.saleId || null,
    lineId: payload.lineId || '',
    customerSnapshot: snapshot,
    startsAt,
    endsAt,
    status: payload.status || 'SCHEDULED',
    paymentSnapshot: {
      totalCents,
      paidCents,
      depositCents: Number(payload.paymentSnapshot?.depositCents || paidCents || 0),
      balanceDueCents: Math.max(0, totalCents - paidCents),
      balancePaidCents: Number(payload.paymentSnapshot?.balancePaidCents || 0),
      currency: 'EUR',
      balancePaymentMethod: payload.paymentSnapshot?.balancePaymentMethod || '',
    },
    optionsSnapshot,
    notes: payload.notes || '',
    source: payload.source || {},
  });
  return { event, accountCreated };
}

/**
 * LES SUPPLÉMENTS COCHÉS AU MANAGER, relus sur la fiche prestation : libellé,
 * prix et temps ajouté viennent de la fiche, jamais du navigateur. Une clé
 * inconnue ou une option désactivée est ignorée. `keys` absent → null (rien à
 * changer) ; pas de prestation → aucun supplément.
 */
export async function resolveBookingOptions(productId, keys) {
  if (!Array.isArray(keys)) return null;
  if (!productId || !mongoose.isValidObjectId(String(productId))) return [];
  const product = await CommerceProduct.findById(productId).select('options').lean();
  const byKey = new Map((product?.options || []).filter((o) => o.active !== false).map((o) => [String(o.key), o]));
  return [...new Set(keys.map(String))].filter((k) => byKey.has(k)).map((k) => {
    const o = byKey.get(k);
    return { key: k, label: String(o.label || ''), priceCents: Math.max(0, Number(o.priceCents || 0)), extraMinutes: Math.max(0, Number(o.extraMinutes || 0)) };
  });
}

/**
 * LA FICHE D'UNE SESSION DE FORMATION — ce que l'institut doit savoir en
 * cliquant dessus dans le planning : qui vient, combien de places restent, où.
 *
 * Les inscrites sont les lignes PAYÉES qui visent cette session précise ; le
 * compteur de la fiche formation n'est affiché qu'à côté, pour que l'écart
 * éventuel (inscription saisie à la main) reste visible au lieu d'être masqué.
 */
export async function getFormationSession(productId, sessionId) {
  if (!mongoose.isValidObjectId(productId) || !mongoose.isValidObjectId(sessionId)) {
    throw ApiError.badRequest('Session de formation invalide');
  }
  const product = await CommerceProduct.findById(productId).lean();
  const session = product?.sessions?.find((item) => String(item._id) === String(sessionId));
  if (!product || !session) throw ApiError.notFound('Session de formation introuvable');

  const sales = await CommerceSale.find({
    paymentStatus: 'PAID',
    lines: { $elemMatch: { productId: product._id, sessionId: session._id } },
  })
    .populate('customerId', 'email firstName lastName phone')
    .sort({ finalizedAt: 1, createdAt: 1 })
    .lean();

  const participants = sales.flatMap((sale) => (sale.lines || [])
    .filter((line) => String(line.productId) === String(product._id) && String(line.sessionId) === String(session._id))
    .map((line) => {
      const customer = sale.customerId && typeof sale.customerId === 'object' ? sale.customerId : null;
      return {
        customerId: customer ? String(customer._id) : String(sale.customerId || ''),
        name: customer ? [customer.firstName, customer.lastName].filter(Boolean).join(' ') || customer.email : 'Cliente',
        email: customer?.email || '',
        phone: customer?.phone || '',
        seats: Number(line.quantity || 1),
        paidCents: Number(line.totalCents || 0),
        // Inscription à acompte : le prix de la formation et le solde restant.
        totalCents: Number(line.fullTotalCents ?? line.totalCents ?? 0),
        balanceDueCents: Number(line.balanceDueCents || 0),
        saleId: String(sale._id),
        saleNumber: sale.saleNumber,
        registeredAt: sale.finalizedAt || sale.createdAt,
      };
    }));

  const seatsTaken = participants.reduce((sum, row) => sum + row.seats, 0);
  return {
    product: {
      id: String(product._id),
      title: product.title,
      kind: product.kind,
      priceCents: product.price?.amountCents || 0,
      location: product.training?.location || '',
      durationDays: product.training?.durationDays || null,
      formalities: product.training?.formalities || '',
    },
    session: {
      id: String(session._id),
      startsAt: session.startsAt,
      endsAt: session.endsAt,
      status: session.status,
      capacity: Number(session.capacity || 0),
      reservedCount: Number(session.reservedCount || 0),
      cancellationReason: session.cancellationReason || '',
    },
    participants,
    seatsTaken,
    seatsLeft: Math.max(0, Number(session.capacity || 0) - Math.max(seatsTaken, Number(session.reservedCount || 0))),
    revenueCents: participants.reduce((sum, row) => sum + row.paidCents, 0),
    balanceDueCents: participants.reduce((sum, row) => sum + row.balanceDueCents, 0),
    // Créneau partagé : les autres formations proposées sur cette date, et son état.
    slotGroup: await (await import('./trainingSlotGroup.service.js')).describeSlotGroup(session._id),
  };
}

export async function updateEvent(id, payload) {
  return withCalendarLock(() => updateEventLocked(id, payload));
}

async function updateEventLocked(id, payload) {
  const event = await CalendarEvent.findById(id);
  if (!event) throw ApiError.notFound('Événement introuvable');
  // Ce que la cliente connaissait : comparé après coup pour savoir s'il faut la prévenir.
  const before = {
    startsAt: new Date(event.startsAt),
    endsAt: new Date(event.endsAt),
    productId: String(event.productId || ''),
    title: String(event.title || ''),
  };
  const startsAt = payload.startsAt ? asDate(payload.startsAt, 'Debut') : event.startsAt;
  const endsAt = payload.endsAt ? asDate(payload.endsAt, 'Fin') : event.endsAt;
  assertRange(startsAt, endsAt);
  if (event.status !== 'CANCELLED') await assertNoOverlap({ startsAt, endsAt, ignoreId: id, ignoreBlocks: event.type === 'SERVICE_BOOKING' && payload.overBlocks === true });
  event.title = payload.title ?? event.title;
  event.startsAt = startsAt;
  event.endsAt = endsAt;
  if (payload.productId !== undefined) event.productId = payload.productId || null;
  // Suppléments : ceux envoyés, sinon les actuels relus sur la (nouvelle) prestation.
  if (event.type === 'SERVICE_BOOKING' && (payload.optionKeys !== undefined || payload.productId !== undefined)) {
    const keys = Array.isArray(payload.optionKeys) ? payload.optionKeys : (event.optionsSnapshot || []).map((o) => o.key);
    event.optionsSnapshot = (await resolveBookingOptions(event.productId, keys)) || [];
  }
  // Fusion, pas remplacement : le lien au compte client (`customerId`) reste.
  if (payload.customerSnapshot) event.customerSnapshot = { ...(event.customerSnapshot || {}), ...payload.customerSnapshot };
  event.markModified('customerSnapshot');
  event.notes = payload.notes ?? event.notes;
  if (payload.paymentSnapshot) {
    const totalCents = Number(payload.paymentSnapshot.totalCents ?? event.paymentSnapshot.totalCents ?? 0);
    const paidCents = Number(payload.paymentSnapshot.paidCents ?? event.paymentSnapshot.paidCents ?? 0);
    event.paymentSnapshot = {
      ...event.paymentSnapshot,
      ...payload.paymentSnapshot,
      totalCents,
      paidCents,
      // `paidCents` comprend déjà le solde encaissé au salon : ne pas le retirer deux fois.
      balanceDueCents: Math.max(0, totalCents - paidCents),
    };
  }
  const startChanged = event.startsAt.getTime() !== before.startsAt.getTime();
  const endChanged = event.endsAt.getTime() !== before.endsAt.getTime();
  const serviceChanged = String(event.productId || '') !== before.productId || String(event.title || '') !== before.title;
  if (startChanged) event.rescheduledAt = new Date();
  await event.save();
  const customerNotified = await notifyAppointmentUpdated(event, before, { startChanged, endChanged, serviceChanged, notify: payload.notifyCustomer !== false });
  return { ...publicEvent(event.toObject()), customerNotified };
}

/**
 * RENDEZ-VOUS MODIFIÉ PAR L'INSTITUT — la cliente reçoit un e-mail quand la
 * date, l'heure ou la prestation change (pas pour une note ou un montant).
 * Seulement pour un rendez-vous prestation À VENIR, encore prévu, d'une
 * cliente connue. L'institut peut choisir de ne pas la prévenir (case du
 * Manager). Les rappels, eux, suivent tout seuls : ils sont recalculés à
 * chaque passage depuis la date et la fiche prestation du rendez-vous.
 */
async function notifyAppointmentUpdated(event, before, { startChanged, endChanged, serviceChanged, notify }) {
  const customerId = event.customerSnapshot?.customerId || event.customerSnapshot?.id || event.customerId || null;
  if (!notify || !customerId || event.type !== 'SERVICE_BOOKING' || event.status !== 'SCHEDULED') return false;
  if (!(startChanged || endChanged || serviceChanged)) return false;
  if (event.startsAt.getTime() <= Date.now()) return false;
  const emitted = await emitAndDispatch({
    type: 'appointment.updated',
    entityType: 'CalendarEvent',
    entityId: event._id,
    payloadSafe: {
      calendarEventId: String(event._id),
      customerId: String(customerId),
      appointmentTitle: String(event.title || 'Rendez-vous').slice(0, 180),
      previousTitle: before.title.slice(0, 180),
      appointmentStart: event.startsAt.toISOString(),
      appointmentEnd: event.endsAt.toISOString(),
      previousStart: before.startsAt.toISOString(),
      dateChanged: startChanged,
      serviceChanged,
      updatedAt: new Date().toISOString(),
    },
    idempotencyKey: `appointment-updated:${event._id}:${event.startsAt.getTime()}:${event.endsAt.getTime()}:${String(event.productId || '')}:${Date.now()}`,
  }).catch((err) => { logger.warn(`[rdv modifié] e-mail non émis : ${err.message}`); return null; });
  return Boolean(emitted);
}

export async function cancelEvent(id, payload = {}) {
  const event = await CalendarEvent.findById(id);
  if (!event) throw ApiError.notFound('Événement introuvable');
  event.status = 'CANCELLED';
  event.cancellation = {
    reason: String(payload.reason || '').trim(),
    cancelledAt: new Date(),
    refundedCents: Number(payload.refundedCents || event.cancellation?.refundedCents || 0),
    refundedAt: payload.refundedCents ? new Date() : event.cancellation?.refundedAt || null,
  };
  await event.save();
  const customerId = event.customerSnapshot?.customerId || event.customerSnapshot?.id || event.customerId || null;
  if (customerId) {
    await emitAndDispatch({
      type: 'appointment.cancelled',
      entityType: 'CalendarEvent',
      entityId: event._id,
      payloadSafe: {
        calendarEventId: String(event._id),
        customerId: String(customerId),
        appointmentTitle: event.title || 'Rendez-vous',
        appointmentStart: event.startsAt.toISOString(),
        appointmentEnd: event.endsAt.toISOString(),
        refundedAmount: Number(event.cancellation.refundedCents || 0),
        reason: event.cancellation.reason || '',
        cancelledAt: event.cancellation.cancelledAt.toISOString(),
      },
      idempotencyKey: `appointment-cancelled:${event._id}:${event.cancellation.cancelledAt.getTime()}`,
    });
  }
  return publicEvent(event.toObject());
}

export async function recordBalancePayment(id, payload = {}) {
  const event = await CalendarEvent.findById(id);
  if (!event) throw ApiError.notFound('Événement introuvable');
  const amount = Number(payload.amountCents || 0);
  if (!Number.isFinite(amount) || amount <= 0) throw ApiError.badRequest('Montant invalide');
  const balancePaidCents = Number(event.paymentSnapshot.balancePaidCents || 0) + amount;
  const paidCents = Number(event.paymentSnapshot.paidCents || 0) + amount;
  event.paymentSnapshot.balancePaidCents = balancePaidCents;
  event.paymentSnapshot.paidCents = paidCents;
  event.paymentSnapshot.balanceDueCents = Math.max(0, Number(event.paymentSnapshot.totalCents || 0) - paidCents);
  event.paymentSnapshot.balancePaymentMethod = String(payload.method || event.paymentSnapshot.balancePaymentMethod || 'ON_SITE');
  await event.save();
  return publicEvent(event.toObject());
}
