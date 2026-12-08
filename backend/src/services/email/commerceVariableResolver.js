import { Customer } from '../../models/Customer.model.js';
import { configuredSiteUrl } from '../../utils/siteOrigin.js';
import { CommerceSale } from '../../models/CommerceSale.model.js';
import { SystemConfiguration } from '../../models/SystemConfiguration.model.js';
import { getSingleton } from '../../utils/singleton.js';
import { EmailVariableResolverError } from './emailVariableResolvers.js';
import { EMAIL_DELIVERY_ERROR_CODES as D } from '../../utils/emailTemplateConstants.js';

const euro = (amountCents = 0) => ({
  amount: Number(amountCents || 0),
  currency: 'EUR',
});

async function customerVariables(customerId) {
  const customer = await Customer.findById(customerId).lean();
  if (!customer) {
    throw new EmailVariableResolverError(D.UNKNOWN_RESOLVER, 'Client introuvable pour cet e-mail.');
  }
  return {
    clientFirstName: customer.firstName || 'cliente',
    clientLastName: customer.lastName || '',
    clientEmail: customer.email,
  };
}


/**
 * UNE LIGNE DE COMMANDE DANS L'E-MAIL — un pack liste les formations auxquelles
 * il donne accès (lues dans l'instantané de la vente, telles que payées).
 */
function saleLineHtml(line) {
  const title = escapeHtml(line.productSnapshot?.title || 'Article');
  if (line.productSnapshot?.kind === 'TRAINING_PACK') {
    const items = (line.productSnapshot?.pack?.items || []).map((item) => `<li>${escapeHtml(item.title)}</li>`).join('');
    return `<li>${title}${items ? `<br><span style="color:#71717a;">Accès aux formations :</span><ul>${items}</ul>` : ''}</li>`;
  }
  return `<li>${title} x ${line.quantity || 1}</li>`;
}

export async function resolveCustomerEmailVerification({ event }) {
  const vars = await customerVariables(event?.entityId || event?.payloadSafe?.customerId);
  return {
    ...vars,
    verificationCode: event.payloadSafe.verificationPin,
    // Le bouton de l'e-mail confirme en un clic : la page lit le code (et l'adresse,
    // à laquelle le code est lié) et le valide seule.
    actionUrl: await customerAccountUrl(`/verification-email?code=${encodeURIComponent(event.payloadSafe.verificationPin)}&email=${encodeURIComponent(vars.clientEmail || '')}`),
    expiresAt: event.payloadSafe.expiresAt,
  };
}

export async function resolveCustomerPasswordReset({ event }) {
  return {
    ...(await customerVariables(event?.entityId || event?.payloadSafe?.customerId)),
    actionUrl: event.payloadSafe.actionUrl,
    expiresAt: event.payloadSafe.expiresAt,
  };
}

export async function resolveSaleConfirmationClient({ event }) {
  const sale = await CommerceSale.findById(event?.entityId || event?.payloadSafe?.saleId).lean();
  if (!sale) {
    throw new EmailVariableResolverError(D.UNKNOWN_RESOLVER, 'Vente introuvable pour la confirmation client.');
  }
  const itemsHtml = (sale.lines || [])
    .map(saleLineHtml)
    .join('');
  return {
    ...(await customerVariables(sale.customerId)),
    saleId: String(sale._id),
    saleNumber: sale.saleNumber,
    itemsHtml: `<ul>${itemsHtml}</ul>`,
    totalAmount: euro(sale.totalCents),
    // Rendez-vous ou formation sur place : l'e-mail met l'adresse en évidence.
    hasVenue: (sale.lines || []).some((l) => l.serviceBooking?.startsAt || l.bookingSnapshot?.startsAt || l.sessionId || ['SERVICE', 'IN_PERSON_TRAINING'].includes(l.productSnapshot?.kind)) ? 'oui' : '',
    ...(await stripeInvoiceLink(sale)),
    paymentStatus: 'Payé',
  };
}

/**
 * « VOIR MA FACTURE » = LA FACTURE STRIPE, jamais le site.
 *
 * Stripe annonce l'encaissement avant d'avoir fini d'émettre la facture : si
 * elle n'est pas encore lisible, on demande à être REJOUÉ (quelques secondes
 * plus tard elle l'est). Une commande réglée sans Stripe (carte cadeau seule,
 * prestation gratuite) n'a pas de facture Stripe : le bouton disparaît.
 */
async function stripeInvoiceLink(sale) {
  const paidByStripe = Boolean(sale.stripe?.checkoutSessionId) && Number(sale.stripeAmountCents || 0) > 0;
  if (!paidByStripe) return {};
  const { stripeInvoiceUrl } = await import('../commerce.service.js');
  const url = sale.stripe?.hostedInvoiceUrl || await stripeInvoiceUrl(sale);
  if (!url) {
    throw new EmailVariableResolverError('INVOICE_NOT_READY', `Facture Stripe de ${sale.saleNumber} pas encore émise.`, true);
  }
  return { invoiceUrl: url };
}

export async function resolveGiftCardIssuedClient({ event }) {
  const sale = await CommerceSale.findById(event?.entityId || event?.payloadSafe?.saleId).lean();
  return {
    ...(await customerVariables(event?.payloadSafe?.customerId || sale?.customerId)),
    saleId: event.payloadSafe.saleId,
    saleNumber: event.payloadSafe.saleNumber,
    giftCardCodeMasked: event.payloadSafe.giftCardCodeMasked,
    recipientName: event.payloadSafe.recipientName,
    amount: euro(event.payloadSafe.amount),
    balance: euro(event.payloadSafe.amount),
    ...(event.payloadSafe.giftCardPdfUrl ? { giftCardPdfUrl: event.payloadSafe.giftCardPdfUrl } : {}),
  };
}

export async function resolveAppointmentCancelledClient({ event }) {
  return {
    ...(await customerVariables(event?.payloadSafe?.customerId)),
    serviceName: event.payloadSafe.appointmentTitle,
    appointmentStart: event.payloadSafe.appointmentStart,
    appointmentEnd: event.payloadSafe.appointmentEnd,
    refundAmount: euro(event.payloadSafe.refundedAmount),
    reason: event.payloadSafe.reason || 'Annulation institut',
  };
}

/* -------------------------------------------------------------------------- */
/*  Liens                                                                     */
/* -------------------------------------------------------------------------- */

function originFromCors(predicate) {
  return (process.env.CORS_ORIGINS || '').split(',')
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .find((origin) => origin && origin.startsWith('https://') && predicate(origin)) || '';
}

/** L'espace client de la vitrine — là où la cliente retrouve RDV, formations, factures. */
async function customerAccountUrl(path = '/espace-client') {
  // L'adresse configurée de CETTE instance (recette ou production), jamais une adresse devinée.
  const site = await configuredSiteUrl() || originFromCors((o) => !o.includes('api.') && !o.includes('manager.'));
  return `${site}${path}`;
}

/**
 * Le Manager, pour les messages adressés à l'institut. Même source que les
 * autres liens Manager du projet (configuration réseau) ; à défaut, l'origine
 * Manager déclarée au CORS — jamais une adresse inventée.
 */
async function managerUrl(path) {
  const cfg = await getSingleton(SystemConfiguration);
  const base = (cfg?.network?.managerUrl || originFromCors((o) => o.includes('manager.'))).replace(/\/+$/, '');
  if (!base) {
    throw new EmailVariableResolverError(
      D.UNKNOWN_RESOLVER,
      "L'URL du Manager n'est pas configuree (Configuration systeme -> reseau) : impossible de construire le lien.",
    );
  }
  return `${base}${path}`;
}

async function customerIdentity(customerId) {
  const customer = await Customer.findById(customerId).lean();
  if (!customer) {
    throw new EmailVariableResolverError(D.UNKNOWN_RESOLVER, 'Client introuvable pour cet e-mail.');
  }
  return {
    clientName: [customer.firstName, customer.lastName].filter(Boolean).join(' ') || customer.email,
    clientEmail: customer.email,
  };
}

/* -------------------------------------------------------------------------- */
/*  Rendez-vous, compte, vente, formation                                     */
/* -------------------------------------------------------------------------- */

export async function resolveAppointmentConfirmedClient({ event }) {
  const p = event.payloadSafe;
  return {
    ...(await customerVariables(p.customerId)),
    serviceName: p.appointmentTitle,
    appointmentStart: p.appointmentStart,
    appointmentEnd: p.appointmentEnd,
    paidAmount: euro(p.paidAmount),
    balanceDueAmount: euro(p.balanceDueAmount),
    accountUrl: await customerAccountUrl(),
  };
}

export async function resolveCustomerAccountCreated({ event }) {
  const training = event?.payloadSafe?.origin === 'MANUAL_TRAINING';
  return {
    ...(await customerVariables(event?.entityId || event?.payloadSafe?.customerId)),
    accountIntro: training
      ? 'Nous avons créé votre espace client pour vous donner accès à votre formation en ligne. Vous y retrouverez aussi vos rendez-vous, vos achats et vos factures.'
      : 'Nous avons créé votre espace client lors de votre réservation. Vous y retrouverez vos rendez-vous, vos achats et vos factures.',
    actionUrl: event.payloadSafe.actionUrl,
    expiresAt: event.payloadSafe.expiresAt,
  };
}

/**
 * FORMATION OFFERTE PAR L'INSTITUT — « Félicitations, vous avez accès à… ».
 * Compte pas encore activé : la cliente est renvoyée d'abord vers l'e-mail
 * « Votre espace client est prêt » (lien pour choisir son mot de passe).
 */
export async function resolveTrainingAccessGrantedClient({ event }) {
  const p = event.payloadSafe;
  const { CommerceProduct } = await import('../../models/CommerceProduct.model.js');
  const product = await CommerceProduct.findById(p.productId).select('title modules').lean();
  const { Company } = await import('../../models/Company.model.js');
  const company = await Company.findOne().select('name').lean().catch(() => null);
  const modules = Array.isArray(product?.modules) ? product.modules.length : 0;
  return {
    ...(await customerVariables(p.customerId)),
    trainingTitle: product?.title || p.trainingTitle,
    instituteName: String(company?.name || '').trim() || 'l’institut',
    moduleCount: modules ? `${modules} module${modules > 1 ? 's' : ''}` : '',
    accountPendingText: p.accountPending
      ? 'Première connexion : choisissez d’abord votre mot de passe grâce au lien de l’e-mail « Votre espace client est prêt », envoyé en même temps que celui-ci.'
      : '',
    trainingUrl: await customerAccountUrl('/espace-client/formations'),
  };
}

export async function resolveSaleAdminNotification({ event }) {
  const sale = await CommerceSale.findById(event?.entityId || event?.payloadSafe?.saleId).lean();
  if (!sale) {
    throw new EmailVariableResolverError(D.UNKNOWN_RESOLVER, 'Vente introuvable pour la notification institut.');
  }
  const itemsHtml = (sale.lines || [])
    .map(saleLineHtml)
    .join('');
  return {
    ...(await customerIdentity(sale.customerId)),
    saleNumber: sale.saleNumber,
    itemsHtml: `<ul>${itemsHtml}</ul>`,
    totalAmount: euro(sale.totalCents),
    managerSaleUrl: await managerUrl(`/commerce/ventes/${sale._id}`),
  };
}

export async function resolveTrainingSubmissionAdmin({ event }) {
  const p = event.payloadSafe;
  return {
    ...(await customerIdentity(p.customerId)),
    trainingTitle: p.trainingTitle,
    attemptLabel: `Tentative n°${p.attempt}`,
    scoreLabel: typeof p.scorePercent === 'number' ? `${p.scorePercent} %` : 'Sans questionnaire note',
    managerSubmissionUrl: await managerUrl(`/commerce/validation-formations/${p.submissionId}`),
  };
}

export async function resolveTrainingDecisionClient({ event }) {
  const p = event.payloadSafe;
  return {
    ...(await customerVariables(p.customerId)),
    trainingTitle: p.trainingTitle,
    // Une validation sans mot de la formatrice laisserait un cadre vide dans l'e-mail.
    comment: p.comment || (event.type === 'training.submission.validated'
      ? 'Bravo pour la qualite de votre travail.'
      : 'Ajustez votre dossier puis renvoyez-le.'),
    accountUrl: await customerAccountUrl('/espace-client/formations'),
  };
}

/**
 * DEMANDE D'AVIS — une prestation, ou plusieurs enchaînées dans le même e-mail.
 * Le lien mène à la page d'avis ; la cliente s'y connecte, et seul son compte
 * peut y répondre.
 */
export async function resolveReviewRequestClient({ event }) {
  const p = event.payloadSafe;
  const titles = p.productTitles || [];
  const many = titles.length > 1;
  const first = titles[0] || 'votre prestation';
  return {
    ...(await customerVariables(p.customerId)),
    subjectLine: p.reminder
      ? `Petit rappel : votre avis sur ${many ? 'vos prestations' : first}`
      : `Comment s’est passée ${many ? 'votre visite' : `votre prestation ${first}`} ?`,
    introText: many
      ? `Merci pour votre visite ! Vous avez enchaîné ${titles.length} prestations : dites-nous ce que vous en avez pensé, une par une. Vos retours nous aident à progresser et guident les prochaines clientes.`
      : 'Merci pour votre confiance ! Dites-nous ce que vous en avez pensé : vos retours nous aident à progresser et guident les prochaines clientes.',
    serviceName: many ? '' : first,
    completedAt: many ? '' : p.completedAt,
    servicesHtml: many ? `<ul>${titles.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>` : '',
    reviewUrl: await customerAccountUrl(`/avis?demande=${encodeURIComponent(p.reviewRequestIds[0])}`),
  };
}

/**
 * RAPPEL AVANT RENDEZ-VOUS OU SESSION — prestation ou formation, date, reste à
 * régler. L'adresse de l'institut est mise en évidence par le rendu (bloc
 * « Adresse de l'institut »). L'objet dit QUAND (« demain », « dans 2 heures ») :
 * c'est ce que la cliente lit dans sa boîte sans ouvrir l'e-mail.
 */
export async function resolveAppointmentReminderClient({ event }) {
  const p = event.payloadSafe;
  const { whenLabel } = await import('../appointmentReminderConfig.js');
  const when = whenLabel(p.appointmentStart, new Date(p.remindedAt || Date.now()));
  const training = p.kind === 'TRAINING';
  const quoi = training ? 'votre session de formation' : 'votre rendez-vous';
  return {
    ...(await customerVariables(p.customerId)),
    appointmentKind: training ? 'session' : 'rendez-vous',
    subjectLine: `Rappel : ${quoi} ${p.appointmentTitle} ${when}`,
    // Texte nu : le rendu de l'institut l'échappe (seules les variables « …Html » passent telles quelles).
    introText: `Petit rappel : ${quoi} « ${p.appointmentTitle} » a lieu ${when}. Nous avons hâte de vous recevoir.`,
    serviceName: p.appointmentTitle,
    appointmentStart: p.appointmentStart,
    appointmentEnd: p.appointmentEnd,
    balanceDueAmount: p.balanceDueAmount > 0 ? euro(p.balanceDueAmount) : '',
    accountUrl: await customerAccountUrl(),
  };
}

/** Créneau partagé attribué : quelle formation est retenue, lesquelles sont retirées. */
export async function resolveSlotGroupAssignedAdmin({ event }) {
  const p = event.payloadSafe;
  const sale = await CommerceSale.findById(p.saleId).select('saleNumber customerId').lean();
  return {
    ...(sale?.customerId ? await customerIdentity(sale.customerId) : { clientName: 'Cliente', clientEmail: '' }),
    winnerTitle: p.winnerTitle,
    withdrawnTitles: (p.withdrawnTitles || []).join(', ') || 'aucune',
    slotStart: p.slotStart,
    saleNumber: sale?.saleNumber || '',
    managerCalendarUrl: await managerUrl('/commerce/calendrier'),
  };
}

/**
 * ANNULATION PAR LA CLIENTE — l'institut apprend qui a annulé, quoi, pour
 * quand, et ce qui a été remboursé : de quoi reproposer le créneau ou rappeler
 * la cliente sans ouvrir le Manager.
 */
export async function resolveAppointmentCancelledAdmin({ event }) {
  const p = event.payloadSafe;
  const customer = await Customer.findById(p.customerId).lean();
  if (!customer) {
    throw new EmailVariableResolverError(D.UNKNOWN_RESOLVER, 'Client introuvable pour cet e-mail.');
  }
  const training = p.kind === 'TRAINING';
  const clientName = [customer.firstName, customer.lastName].filter(Boolean).join(' ') || customer.email;
  const eur = (cents) => new Intl.NumberFormat('fr-FR', { style: 'currency', currency: 'EUR' }).format(Number(cents || 0) / 100).replace(/ | /g, ' ');
  const refundLabel = p.paidAmount > 0
    ? `${eur(p.refundedAmount)} remboursés sur ${eur(p.paidAmount)} payés (${p.refundPercent} %)`
    : 'Rien n’avait été payé en ligne';
  return {
    clientName,
    clientEmail: customer.email,
    clientPhone: customer.phone || '',
    appointmentKind: training ? 'Session de formation' : 'Rendez-vous',
    serviceName: p.appointmentTitle,
    appointmentStart: p.appointmentStart,
    appointmentEnd: p.appointmentEnd,
    cancelledAt: p.cancelledAt,
    timingLabel: p.onTime ? 'Dans les délais' : 'Hors délai (annulation tardive)',
    refundLabel,
    introText: training
      ? `${clientName} a annulé sa place à la session « ${p.appointmentTitle} » depuis son espace client.`
      : `${clientName} a annulé son rendez-vous « ${p.appointmentTitle} » depuis son espace client. Le créneau est de nouveau libre sur le site.`,
    managerCalendarUrl: await managerUrl('/commerce/calendrier'),
  };
}

/** Rendez-vous déplacé ou prestation changée par l'institut : ce qui change, et seulement ça. */
export async function resolveAppointmentUpdatedClient({ event }) {
  const p = event.payloadSafe;
  const titre = p.appointmentTitle;
  const introText = p.dateChanged && p.serviceChanged
    ? `L’institut a déplacé votre rendez-vous et changé sa prestation. Voici votre rendez-vous à jour.`
    : p.dateChanged
      ? `L’institut a déplacé votre rendez-vous « ${titre} ». Voici la nouvelle date.`
      : p.serviceChanged
        ? `L’institut a changé la prestation de votre rendez-vous. Voici votre rendez-vous à jour.`
        : `L’institut a modifié l’horaire de votre rendez-vous « ${titre} ». Voici votre rendez-vous à jour.`;
  return {
    ...(await customerVariables(p.customerId)),
    subjectLine: p.dateChanged ? `Votre rendez-vous ${titre} a été déplacé` : `Votre rendez-vous ${titre} a été modifié`,
    // Texte nu : le rendu de l'institut l'échappe.
    introText,
    serviceName: titre,
    appointmentStart: p.appointmentStart,
    appointmentEnd: p.appointmentEnd,
    // Vides quand rien n'a changé : la ligne n'est alors pas affichée.
    previousStart: p.dateChanged ? p.previousStart : '',
    previousServiceName: p.serviceChanged && p.previousTitle !== titre ? p.previousTitle : '',
    accountUrl: await customerAccountUrl(),
  };
}

export async function resolveSessionRescheduledClient({ event }) {
  const p = event.payloadSafe;
  return {
    ...(await customerVariables(p.customerId)),
    trainingTitle: p.trainingTitle,
    previousStart: p.previousStart,
    newStart: p.newStart,
    newEnd: p.newEnd,
    location: p.location || 'Institut',
    message: p.message || 'Votre place est conservee a la nouvelle date. Si elle ne vous convient pas, repondez a cet e-mail.',
    accountUrl: await customerAccountUrl('/espace-client/formations'),
  };
}

export async function resolveSessionCancelledClient({ event }) {
  const p = event.payloadSafe;
  return {
    ...(await customerVariables(p.customerId)),
    trainingTitle: p.trainingTitle,
    sessionStart: p.sessionStart,
    reason: p.reason,
    refundAmount: euro(p.refundedAmount),
    accountUrl: await customerAccountUrl('/espace-client'),
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export default {
  resolveCustomerEmailVerification,
  resolveCustomerPasswordReset,
  resolveSaleConfirmationClient,
  resolveGiftCardIssuedClient,
  resolveAppointmentCancelledClient,
  resolveAppointmentConfirmedClient,
  resolveCustomerAccountCreated,
  resolveTrainingAccessGrantedClient,
  resolveSaleAdminNotification,
  resolveTrainingSubmissionAdmin,
  resolveTrainingDecisionClient,
  resolveReviewRequestClient,
  resolveAppointmentReminderClient,
  resolveSlotGroupAssignedAdmin,
  resolveAppointmentCancelledAdmin,
  resolveSessionRescheduledClient,
  resolveAppointmentUpdatedClient,
  resolveSessionCancelledClient,
};
