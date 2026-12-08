import * as React from 'react';
import { Link } from 'react-router-dom';
import { AnimatePresence, motion, type Variants } from 'framer-motion';
import { ArrowRight, CalendarHeart, Eye, EyeOff, GraduationCap, Receipt } from 'lucide-react';
import { useSiteData } from '@/context/SiteDataContext';
import { resolvePreviewMediaUrl } from '@/lib/media';
import { phoneOk, type Identity } from '@/components/account/IdentityFields';

/**
 * L'ÉCRAN DE CONNEXION BEAUTYSAVAGE — l'institut à gauche, le formulaire à droite.
 *
 * ══ CE QU'ON Y RETROUVE DE LA MARQUE ════════════════════════════════════════
 *
 *   · le noir du menu et le champagne de l'accent, rien d'autre ;
 *   · la photo de l'institut dans une ARCHE — la même forme que le portrait
 *     « Qui suis-je » de l'accueil ;
 *   · l'anneau tracé au pinceau du logo, qui se dessine autour de l'arche.
 *
 * La photo n'est pas écrite ici : c'est l'image de la bannière d'accueil
 * (Manager → Informations), à défaut le portrait « Qui suis-je ». Sans
 * image, l'arche garde le logo sur le noir.
 *
 * ══ TÉLÉPHONE ═══════════════════════════════════════════════════════════════
 *
 * Le panneau noir devient un bandeau court (petite arche + titre) ; le
 * formulaire remonte dessus, arrondi en haut, pour rester visible sans défiler.
 */

const cascade: Variants = {
  hidden: {},
  show: { transition: { staggerChildren: 0.08, delayChildren: 0.2 } },
};
const monte: Variants = {
  hidden: { opacity: 0, y: 18 },
  show: { opacity: 1, y: 0, transition: { duration: 0.7, ease: [0.22, 1, 0.36, 1] } },
};

const ATOUTS = [
  { icone: CalendarHeart, texte: 'Réserver, suivre ou annuler vos rendez-vous' },
  { icone: GraduationCap, texte: 'Suivre vos formations, module après module' },
  { icone: Receipt, texte: 'Retrouver factures et cartes cadeaux' },
];

export function AuthScreen({
  mode,
  retourQuery,
  email,
  password,
  onEmail,
  onPassword,
  onSubmit,
  onForgotten,
  message,
  identity,
  onIdentity,
}: {
  mode: 'login' | 'register';
  retourQuery: string;
  email: string;
  password: string;
  onEmail: (value: string) => void;
  onPassword: (value: string) => void;
  onSubmit: (event: React.FormEvent) => void | Promise<void>;
  onForgotten: () => void;
  message: React.ReactNode;
  /** Prénom, nom, téléphone : demandés à l'inscription (nécessaires pour réserver). */
  identity: Identity;
  onIdentity: (next: Identity) => void;
}) {
  const { data } = useSiteData();
  const backend = data?.network?.backendUrl;
  const company = data?.company;
  const nom = company?.name || 'BeautySavage';
  const logo = resolvePreviewMediaUrl(company?.logos?.header, backend);
  const photo = resolvePreviewMediaUrl(company?.heroImage || company?.about?.image || '', backend);
  const [envoi, setEnvoi] = React.useState(false);
  const connexion = mode === 'login';

  async function soumettre(event: React.FormEvent) {
    setEnvoi(true);
    try { await onSubmit(event); } finally { setEnvoi(false); }
  }

  return (
    <section className="relative min-h-[100svh] pt-16 sm:pt-20 lg:grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" data-testid="auth-screen">
      {/* ── L'institut ─────────────────────────────────────────────────────── */}
      <div
        className="relative overflow-hidden px-5 pb-14 pt-8 sm:px-8 lg:flex lg:items-center lg:justify-center lg:px-12 lg:py-16"
        style={{ background: 'var(--v-menu-background)', color: 'var(--v-menu-foreground)' }}
      >
        {/* Un halo champagne très doux derrière l'arche. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 top-1/2 h-[520px] w-[520px] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-60 blur-3xl"
          style={{ background: 'radial-gradient(circle, color-mix(in srgb, var(--v-accent) 22%, transparent) 0%, transparent 65%)' }}
        />
        <motion.div variants={cascade} initial="hidden" animate="show" className="relative mx-auto flex max-w-md items-center gap-9 lg:block lg:text-center">
          <Arche photo={photo} logo={logo} nom={nom} />
          <div className="min-w-0 lg:mt-16">
            <motion.p variants={monte} className="flex items-center gap-2.5 text-[10px] font-semibold uppercase tracking-[0.26em] sm:text-[11px] lg:justify-center" style={{ color: 'var(--v-accent)' }}>
              <span aria-hidden="true" className="hidden h-px w-6 lg:block" style={{ background: 'var(--v-accent)' }} />
              Espace client
              <span aria-hidden="true" className="hidden h-px w-6 lg:block" style={{ background: 'var(--v-accent)' }} />
            </motion.p>
            <motion.h1 variants={monte} className="mt-2 text-[1.6rem] font-semibold leading-[1.1] sm:text-3xl lg:mt-4 lg:text-[2.6rem]" style={{ fontFamily: 'var(--font-heading)' }}>
              {nom}
            </motion.h1>
            <ul className="mt-8 hidden gap-3.5 text-left lg:mx-auto lg:grid lg:max-w-sm">
              {ATOUTS.map(({ icone: Icone, texte }) => (
                <motion.li key={texte} variants={monte} className="flex items-center gap-3 text-sm" style={{ color: 'color-mix(in srgb, var(--v-menu-foreground) 78%, transparent)' }}>
                  <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full border" style={{ borderColor: 'color-mix(in srgb, var(--v-accent) 45%, transparent)', color: 'var(--v-accent)' }}>
                    <Icone className="h-4 w-4" aria-hidden="true" />
                  </span>
                  {texte}
                </motion.li>
              ))}
            </ul>
          </div>
        </motion.div>
      </div>

      {/* ── Le formulaire ──────────────────────────────────────────────────── */}
      <div className="relative -mt-7 rounded-t-[28px] px-5 pb-16 pt-8 sm:px-8 lg:mt-0 lg:flex lg:items-center lg:justify-center lg:rounded-none lg:px-12 lg:py-16" style={{ background: 'var(--v-background)' }}>
        <motion.div
          initial={{ opacity: 0, y: 28 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.75, delay: 0.15, ease: [0.22, 1, 0.36, 1] }}
          className="mx-auto w-full max-w-[420px]"
        >
          <h2 className="text-[1.75rem] font-semibold leading-tight sm:text-[2rem]" style={{ fontFamily: 'var(--font-heading)' }}>
            {connexion ? 'Connexion' : 'Créer mon compte'}
          </h2>
          <p className="mt-2 text-sm leading-6" style={{ color: 'var(--v-muted-foreground)' }}>
            {connexion
              ? 'Retrouvez vos rendez-vous, vos achats, vos factures et vos formations.'
              : 'Un code de confirmation vous sera envoyé par e-mail.'}
          </p>

          {/* Connexion / inscription : la pastille noire glisse de l'une à l'autre. */}
          <div className="mt-6 grid grid-cols-2 rounded-full p-1" style={{ background: 'var(--v-muted)' }} role="tablist">
            {([['login', 'Se connecter', '/connexion-client'], ['register', 'Créer un compte', '/inscription-client']] as const).map(([cle, libelle, chemin]) => (
              <Link
                key={cle}
                to={`${chemin}${retourQuery}`}
                role="tab"
                aria-selected={mode === cle}
                className="relative rounded-full px-3 py-2.5 text-center text-[13px] font-semibold transition-colors"
                style={{ color: mode === cle ? 'var(--v-menu-foreground)' : 'var(--v-muted-foreground)' }}
              >
                {mode === cle && (
                  <motion.span layoutId="bs-auth-onglet" aria-hidden="true" className="absolute inset-0 rounded-full" style={{ background: 'var(--v-menu-background)' }} transition={{ type: 'spring', stiffness: 420, damping: 36 }} />
                )}
                <span className="relative">{libelle}</span>
              </Link>
            ))}
          </div>

          <AnimatePresence mode="wait" initial={false}>
            <motion.form
              key={mode}
              onSubmit={soumettre}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              transition={{ duration: 0.22 }}
              className="mt-6 grid gap-4"
            >
              {!connexion && (
                <div className="grid gap-4" data-testid="identity-fields">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Champ id="auth-first-name" type="text" label="Prénom" autoComplete="given-name" value={identity.firstName} onChange={(v) => onIdentity({ ...identity, firstName: v })} testId="identity-first-name" />
                    <Champ id="auth-last-name" type="text" label="Nom" autoComplete="family-name" value={identity.lastName} onChange={(v) => onIdentity({ ...identity, lastName: v })} testId="identity-last-name" />
                  </div>
                  <Champ id="auth-phone" type="tel" label="Téléphone" autoComplete="tel" value={identity.phone} onChange={(v) => onIdentity({ ...identity, phone: v })} testId="identity-phone"
                    aide={identity.phone.trim() && !phoneOk(identity.phone) ? 'Un numéro à 10 chiffres au moins.' : ''} />
                </div>
              )}
              <Champ id="auth-email" type="email" label="Adresse e-mail" autoComplete="email" value={email} onChange={onEmail} />
              <Champ
                id="auth-password"
                type="password"
                label={connexion ? 'Mot de passe' : 'Choisissez un mot de passe'}
                autoComplete={connexion ? 'current-password' : 'new-password'}
                value={password}
                onChange={onPassword}
              />
              {connexion && (
                <button type="button" onClick={onForgotten} className="-mt-1 justify-self-end text-xs font-semibold underline-offset-4 hover:underline" style={{ color: 'var(--v-muted-foreground)' }}>
                  Mot de passe oublié ?
                </button>
              )}
              <button
                disabled={envoi}
                className="group mt-1 inline-flex min-h-[54px] items-center justify-between gap-3 rounded-full py-2 pl-6 pr-2 text-sm font-semibold transition-transform duration-300 hover:-translate-y-0.5 disabled:opacity-70"
                style={{ background: 'var(--v-menu-background)', color: 'var(--v-menu-foreground)' }}
              >
                {envoi ? 'Un instant…' : connexion ? 'Me connecter' : 'Créer mon compte'}
                <span className="inline-flex h-10 w-10 items-center justify-center rounded-full transition-transform duration-300 group-hover:translate-x-0.5" style={{ background: 'var(--v-accent)', color: '#111111' }}>
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </span>
              </button>
            </motion.form>
          </AnimatePresence>

          <p className="mt-6 text-center text-sm" style={{ color: 'var(--v-muted-foreground)' }}>
            {connexion ? 'Première visite ? ' : 'Déjà cliente ? '}
            <Link to={`${connexion ? '/inscription-client' : '/connexion-client'}${retourQuery}`} className="font-semibold underline-offset-4 hover:underline" style={{ color: 'var(--v-foreground)' }}>
              {connexion ? 'Créer un compte client' : 'J’ai déjà un compte'}
            </Link>
          </p>

          {message}
        </motion.div>
      </div>
    </section>
  );
}

/**
 * L'ARCHE — la photo de l'institut, cerclée de l'anneau au pinceau du logo.
 * L'anneau se trace une fois à l'arrivée, puis ne bouge plus.
 */
function Arche({ photo, logo, nom }: { photo: string; logo: string; nom: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      transition={{ duration: 0.9, ease: [0.22, 1, 0.36, 1] }}
      className="relative ml-4 w-20 shrink-0 sm:w-24 lg:mx-auto lg:w-[min(280px,56%)]"
    >
      {/* Repère = la boîte de l'arche (100 × 125) : l'anneau est centré sur elle et la déborde, ouvert à droite comme celui du logo. */}
      <svg aria-hidden="true" viewBox="0 0 100 125" className="pointer-events-none absolute inset-0 z-10 h-full w-full overflow-visible">
        <motion.path
          d="M 112.35 26.5 A 72 72 0 1 0 115.25 92.9"
          fill="none"
          stroke="var(--v-accent)"
          strokeWidth="1.15"
          strokeLinecap="round"
          initial={{ pathLength: 0 }}
          animate={{ pathLength: 1 }}
          transition={{ duration: 1.6, delay: 0.35, ease: [0.65, 0, 0.35, 1] }}
        />
        <motion.path
          d="M 109.75 12.36 A 78 78 0 0 0 -23.3 35.82"
          fill="none"
          stroke="var(--v-accent)"
          strokeWidth="0.45"
          strokeLinecap="round"
          opacity={0.5}
          className="hidden lg:block"
          initial={{ pathLength: 0 }}
          animate={{ pathLength: 1 }}
          transition={{ duration: 1.2, delay: 0.9, ease: [0.65, 0, 0.35, 1] }}
        />
      </svg>
      <div className="absolute -inset-1.5 rounded-t-full border sm:-inset-2.5" style={{ borderColor: 'color-mix(in srgb, var(--v-accent) 40%, transparent)' }} aria-hidden="true" />
      <div className="relative aspect-[4/5] overflow-hidden rounded-t-full" style={{ background: '#000' }}>
        {photo ? (
          <motion.img
            src={photo}
            alt=""
            aria-hidden="true"
            className="h-full w-full object-cover object-[70%_center]"
            initial={{ scale: 1.12 }}
            animate={{ scale: 1 }}
            transition={{ duration: 10, ease: 'easeOut' }}
          />
        ) : logo ? (
          <img src={logo} alt={nom} className="h-full w-full object-contain p-4" />
        ) : null}
      </div>
      {photo && logo && (
        <motion.img
          src={logo}
          alt={nom}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.8 }}
          className="absolute -bottom-4 left-1/2 hidden h-16 w-16 -translate-x-1/2 rounded-full object-cover ring-4 lg:block"
          style={{ ['--tw-ring-color' as string]: 'var(--v-menu-background)' }}
        />
      )}
    </motion.div>
  );
}

/**
 * UN CHAMP ARRONDI DONT L'INTITULÉ SE RANGE EN HAUT — posé au milieu tant que
 * le champ est vide, il remonte dès qu'on y entre ; le contour passe au
 * champagne au focus.
 */
function Champ({
  id, type, label, autoComplete, value, onChange, testId, aide = '',
}: {
  id: string;
  type: 'email' | 'password' | 'text' | 'tel';
  label: string;
  autoComplete: string;
  value: string;
  onChange: (value: string) => void;
  testId?: string;
  /** Une consigne sous le champ, en rouge (valeur refusée). */
  aide?: string;
}) {
  const [visible, setVisible] = React.useState(false);
  const motDePasse = type === 'password';
  return (
    <div>
      <div className="relative">
        <input
          id={id}
          type={motDePasse && visible ? 'text' : type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete}
          inputMode={type === 'tel' ? 'tel' : undefined}
          maxLength={type === 'tel' ? 30 : type === 'text' ? 60 : undefined}
          data-testid={testId}
          aria-invalid={aide ? true : undefined}
          required
          placeholder=" "
          className="peer block h-[58px] w-full rounded-2xl border px-4 pb-2 pt-6 text-[15px] outline-none transition-[border-color,box-shadow] duration-200 focus:border-[color:var(--v-accent)] focus:shadow-[0_0_0_4px_color-mix(in_srgb,var(--v-accent)_22%,transparent)]"
          style={{ borderColor: aide ? '#fca5a5' : 'var(--v-border)', background: 'color-mix(in srgb, var(--v-muted) 55%, var(--v-background))', color: 'var(--v-foreground)', paddingRight: motDePasse ? '3rem' : undefined }}
        />
        <label
          htmlFor={id}
          className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-[15px] transition-all duration-200 peer-focus:top-[14px] peer-focus:text-[11px] peer-focus:font-semibold peer-focus:tracking-[0.04em] peer-[:not(:placeholder-shown)]:top-[14px] peer-[:not(:placeholder-shown)]:text-[11px] peer-[:not(:placeholder-shown)]:font-semibold peer-[:not(:placeholder-shown)]:tracking-[0.04em]"
          style={{ color: 'var(--v-muted-foreground)' }}
        >
          {label}
        </label>
        {motDePasse && (
          <button
            type="button"
            onClick={() => setVisible((v) => !v)}
            aria-label={visible ? 'Masquer le mot de passe' : 'Afficher le mot de passe'}
            className="absolute right-2 top-1/2 inline-flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full"
            style={{ color: 'var(--v-muted-foreground)' }}
          >
            {visible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        )}
      </div>
      {aide && <p className="mt-1.5 pl-1 text-xs" style={{ color: '#b91c1c' }}>{aide}</p>}
    </div>
  );
}
