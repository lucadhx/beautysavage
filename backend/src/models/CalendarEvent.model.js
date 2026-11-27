import mongoose from 'mongoose';

const moneySnapshotSchema = new mongoose.Schema(
  {
    totalCents: { type: Number, default: 0, min: 0 },
    paidCents: { type: Number, default: 0, min: 0 },
    depositCents: { type: Number, default: 0, min: 0 },
    balanceDueCents: { type: Number, default: 0, min: 0 },
    balancePaidCents: { type: Number, default: 0, min: 0 },
    currency: { type: String, default: 'EUR' },
    balancePaymentMethod: { type: String, default: '' },
  },
  { _id: false }
);

const calendarEventSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      enum: ['SERVICE_BOOKING', 'FORMATION_SESSION', 'MANUAL_BLOCK'],
      required: true,
      index: true,
    },
    title: { type: String, required: true, trim: true },
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'CommerceProduct', default: null, index: true },
    saleId: { type: mongoose.Schema.Types.ObjectId, ref: 'CommerceSale', default: null, index: true },
    lineId: { type: String, default: '' },
    customerSnapshot: {
      // Sans ce champ déclaré, Mongoose jetait l'identifiant du client : le
      // rendez-vous ne savait plus à qui écrire (confirmation, annulation).
      customerId: { type: String, default: '' },
      name: { type: String, default: '' },
      email: { type: String, default: '' },
      phone: { type: String, default: '' },
    },
    startsAt: { type: Date, required: true, index: true },
    endsAt: { type: Date, required: true, index: true },
    timezone: { type: String, default: 'Europe/Paris' },
    status: {
      type: String,
      // HELD = créneau RETENU pendant le paiement en ligne (30 min) : il compte
      // comme occupé tant que `holdExpiresAt` n'est pas passé, puis s'efface.
      enum: ['SCHEDULED', 'COMPLETED', 'CANCELLED', 'NO_SHOW', 'HELD'],
      default: 'SCHEDULED',
      index: true,
    },
    holdExpiresAt: { type: Date, default: null },
    paymentSnapshot: { type: moneySnapshotSchema, default: () => ({}) },
    /**
     * SUPPLÉMENTS d'un rendez-vous posé à la main (options de la prestation),
     * relus sur la fiche au moment de l'enregistrement. Un rendez-vous réservé
     * en ligne garde les siens sur sa ligne de vente.
     */
    optionsSnapshot: {
      type: [new mongoose.Schema({
        key: { type: String, required: true },
        label: { type: String, default: '' },
        priceCents: { type: Number, default: 0, min: 0 },
        extraMinutes: { type: Number, default: 0, min: 0 },
      }, { _id: false })],
      default: [],
    },
    notes: { type: String, default: '' },
    /**
     * Dernier déplacement par l'institut. Les rappels se comptent à partir de
     * là (comme d'une réservation) : un « 24 h avant » déjà dépassé pour la
     * nouvelle date ne part pas en rafale juste après l'e-mail de modification.
     */
    rescheduledAt: { type: Date, default: null },
    cancellation: {
      reason: { type: String, default: '' },
      cancelledAt: { type: Date, default: null },
      refundedCents: { type: Number, default: 0, min: 0 },
      refundedAt: { type: Date, default: null },
    },
    source: { type: mongoose.Schema.Types.Mixed, default: {} },
  },
  { timestamps: true }
);

calendarEventSchema.index({ startsAt: 1, endsAt: 1, status: 1 });

export const CalendarEvent = mongoose.model('CalendarEvent', calendarEventSchema);
export default CalendarEvent;
