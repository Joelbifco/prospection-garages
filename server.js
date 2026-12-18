// ============================================================================
//  App Courriels Garages — serveur local
//  Trouver des garages par zone (OpenStreetMap) et leur envoyer des courriels
//  de partenariat depuis ta propre adresse (ventes@bifco.shop).
//  Aucune clé API requise. Données stockées localement dans le dossier /data.
// ============================================================================

import http from 'node:http';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, copyFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import dnsMod, { promises as dns } from 'node:dns';
import https from 'node:https';
import { demarrerMiseAJourAuto } from './mise-a-jour-auto.js';
import { rediger, etatRepondeur, lireCle, MODELE as MODELE_REPONDEUR } from './repondeur.js';

// Le serveur (DigitalOcean) n'a PAS de route IPv6. Or smtp.hostinger.com /
// imap.hostinger.com répondent parfois en IPv6 (via Cloudflare) : Node essaie
// alors l'IPv6 en premier et l'envoi échoue avec « connect ENETUNREACH …:465 ».
// On force la résolution DNS à préférer l'IPv4 → les connexions SMTP/IMAP passent.
dnsMod.setDefaultResultOrder('ipv4first');

// Filet de sécurité : un serveur qui tourne 24/7 ne doit JAMAIS planter à cause
// d'une seule réponse HTTP malformée (on scrape des milliers de sites web au
// hasard) ou d'un timeout de connexion IMAP. On journalise et on continue —
// sinon chaque site bizarre fait planter l'app et l'accumulation ne finit jamais.
process.on('uncaughtException', (err) => {
  console.error('⚠️  Exception non gérée (ignorée, serveur maintenu en vie) :', err?.message || err);
});
process.on('unhandledRejection', (err) => {
  console.error('⚠️  Rejet de promesse non géré (ignoré) :', err?.message || err);
});
import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = process.env.PORT || 3000;
const APP_UA = 'AppCourrielsGarages/1.0 (prospection B2B; contact via bifco.shop)';

// ---------------------------------------------------------------------------
//  Authentification — activée UNIQUEMENT si la variable APP_PASSWORD est définie
//  (donc jamais en usage local ; obligatoire quand l'app est hébergée en ligne).
// ---------------------------------------------------------------------------
const AUTH_PASSWORD = process.env.APP_PASSWORD || '';
const AUTH_ENABLED = !!AUTH_PASSWORD;
const AUTH_SECRET = process.env.APP_SECRET || AUTH_PASSWORD || 'local-dev-secret';
const AUTH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 jours

function signToken(exp) {
  const h = createHmac('sha256', AUTH_SECRET).update('pg|' + exp).digest('hex');
  return exp + '.' + h;
}
function verifyToken(tok) {
  if (!tok) return false;
  const i = tok.indexOf('.');
  if (i < 0) return false;
  const exp = tok.slice(0, i);
  const h = tok.slice(i + 1);
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  const expected = createHmac('sha256', AUTH_SECRET).update('pg|' + exp).digest('hex');
  try {
    return h.length === expected.length && timingSafeEqual(Buffer.from(h), Buffer.from(expected));
  } catch {
    return false;
  }
}
function parseCookies(req) {
  const out = {};
  const c = req.headers.cookie;
  if (!c) return out;
  for (const part of c.split(';')) {
    const idx = part.indexOf('=');
    if (idx > -1) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}
function isAuthed(req) {
  if (!AUTH_ENABLED) return true;
  return verifyToken(parseCookies(req)['pg_auth']);
}

// ---------------------------------------------------------------------------
//  Emplacement des données — synchronisation OneDrive optionnelle
//  Si le fichier « SYNC-ONEDRIVE.txt » est présent à côté du serveur ET que
//  OneDrive est disponible, les données vivent dans un dossier OneDrive
//  partagé par tous tes ordinateurs (synchronisation automatique).
// ---------------------------------------------------------------------------
const LOCAL_DATA = path.join(__dirname, 'data');
function resolveDataDir() {
  const marker = path.join(__dirname, 'SYNC-ONEDRIVE.txt');
  const oneDrive =
    process.env.OneDrive || process.env.OneDriveConsumer || process.env.OneDriveCommercial;
  if (existsSync(marker) && oneDrive) {
    return path.join(oneDrive, 'Prospection-Garages-Data');
  }
  return LOCAL_DATA;
}
const DATA_DIR = resolveDataDir();
const SYNC_MODE = DATA_DIR !== LOCAL_DATA;

// Migration unique : la première fois qu'on active OneDrive, on copie les
// données locales existantes vers le dossier synchronisé (pour ne rien perdre).
function migrateToSyncIfNeeded() {
  if (!SYNC_MODE) return;
  if (existsSync(DATA_DIR)) return; // dossier synchronisé déjà présent
  if (!existsSync(LOCAL_DATA)) return; // rien à migrer
  mkdirSync(DATA_DIR, { recursive: true });
  for (const f of readdirSync(LOCAL_DATA)) {
    try {
      copyFileSync(path.join(LOCAL_DATA, f), path.join(DATA_DIR, f));
    } catch {
      /* ignore */
    }
  }
  console.log('  🔄  Données copiées vers OneDrive : ' + DATA_DIR);
}
migrateToSyncIfNeeded();

// ---------------------------------------------------------------------------
//  Campagnes : plusieurs sections indépendantes dans la même app.
//  Chaque campagne a son propre dossier de données (contacts, réglages, etc.).
// ---------------------------------------------------------------------------
// 13 campagnes : Garages + 3 villes (Montréal, Québec, Gatineau) × 4 niches
// (auto, construction, transport, commerce). Chaque campagne = 1 ville + 1 niche
// + 1 adresse d'envoi (assignée dans ses réglages). Les niches ne se chevauchent
// pas : chaque campagne accumule ses propres contacts, d'un type d'entreprise
// différent. Les ids « moteurs » et « quebec » sont réutilisés (Montréal Auto et
// Québec Auto) pour conserver les contacts déjà accumulés.
const CAMPAIGNS = [
  { id: 'garages', name: '🔧 Garages', noun: 'garage', nounPl: 'garages', title: 'Prospection Garages' },

  { id: 'moteurs', name: '🚗 Montréal — Auto & garages', noun: 'entreprise', nounPl: 'entreprises', title: 'Montréal — Auto & garages', businesses: true, niche: 'auto', city: 'montreal' },
  { id: 'mtl_construction', name: '🏗️ Montréal — Construction & métiers', noun: 'entreprise', nounPl: 'entreprises', title: 'Montréal — Construction & métiers', businesses: true, niche: 'construction', city: 'montreal' },
  { id: 'mtl_transport', name: '🚛 Montréal — Transport & camionnage', noun: 'entreprise', nounPl: 'entreprises', title: 'Montréal — Transport & camionnage', businesses: true, niche: 'transport', city: 'montreal' },
  { id: 'mtl_commerce', name: '🛒 Montréal — Commerces & restaurants', noun: 'entreprise', nounPl: 'entreprises', title: 'Montréal — Commerces & restaurants', businesses: true, niche: 'commerce', city: 'montreal' },

  { id: 'quebec', name: '🚗 Québec — Auto & garages', noun: 'entreprise', nounPl: 'entreprises', title: 'Québec — Auto & garages', businesses: true, niche: 'auto', city: 'quebec' },
  { id: 'qc_construction', name: '🏗️ Québec — Construction & métiers', noun: 'entreprise', nounPl: 'entreprises', title: 'Québec — Construction & métiers', businesses: true, niche: 'construction', city: 'quebec' },
  { id: 'qc_transport', name: '🚛 Québec — Transport & camionnage', noun: 'entreprise', nounPl: 'entreprises', title: 'Québec — Transport & camionnage', businesses: true, niche: 'transport', city: 'quebec' },
  { id: 'qc_commerce', name: '🛒 Québec — Commerces & restaurants', noun: 'entreprise', nounPl: 'entreprises', title: 'Québec — Commerces & restaurants', businesses: true, niche: 'commerce', city: 'quebec' },

  { id: 'gat_auto', name: '🚗 Gatineau — Auto & garages', noun: 'entreprise', nounPl: 'entreprises', title: 'Gatineau — Auto & garages', businesses: true, niche: 'auto', city: 'gatineau' },
  { id: 'gat_construction', name: '🏗️ Gatineau — Construction & métiers', noun: 'entreprise', nounPl: 'entreprises', title: 'Gatineau — Construction & métiers', businesses: true, niche: 'construction', city: 'gatineau' },
  { id: 'gat_transport', name: '🚛 Gatineau — Transport & camionnage', noun: 'entreprise', nounPl: 'entreprises', title: 'Gatineau — Transport & camionnage', businesses: true, niche: 'transport', city: 'gatineau' },
  { id: 'gat_commerce', name: '🛒 Gatineau — Commerces & restaurants', noun: 'entreprise', nounPl: 'entreprises', title: 'Gatineau — Commerces & restaurants', businesses: true, niche: 'commerce', city: 'gatineau' },

  // 7 déc. 2026 (Joel : « on va commencer à en envoyer partout au Canada ») : garages
  // partenaires hors Québec, courriels en anglais. Créée en mode « trouver seulement »
  // (findOnly) : elle ratisse sans rien envoyer tant qu'elle n'a pas sa propre boîte
  // et que Joel n'a pas approuvé les courriels anglais.
  { id: 'garages_canada', name: '🍁 Canada — Garages partenaires', noun: 'garage', nounPl: 'garages', title: 'Canada — Garages partenaires', langue: 'en' },

  // 16 déc. 2026 (Joel : « une province à la fois par ordre de proximité en respectant la
  // langue ») : acheteurs de l'Ontario, tous secteurs (le courriel est le même pour tous).
  // Remplie par la moisson (outils/moisson, PROVINCE=on), sites en anglais seulement.
  // Créée en « trouver seulement » : rien ne part avant l'OK de Joel sur les courriels.
  { id: 'on_acheteurs', name: '🍁 Ontario — Acheteurs', noun: 'entreprise', nounPl: 'entreprises', title: 'Ontario — Acheteurs', businesses: true, city: 'ontario', langue: 'en' },
];
const DATA_KEYS = ['settings', 'contacts', 'templates', 'sends', 'replies', 'bounces'];

// Contexte « campagne courante » par requête/tâche (sans changer tous les appels).
const campaignCtx = new AsyncLocalStorage();
function currentCampaign() {
  const c = campaignCtx.getStore();
  return CAMPAIGNS.some((x) => x.id === c) ? c : 'garages';
}
// Vrai pour les campagnes qui ciblent « toutes les entreprises » (recherche
// large OpenStreetMap), par opposition aux garages.
function isBusinessCampaign(id = currentCampaign()) {
  const c = CAMPAIGNS.find((x) => x.id === id);
  return !!(c && c.businesses);
}
// Deux sortes de pistes (demande de Joel, 27 nov. 2026) : la campagne « garages »
// cherche des garages PARTENAIRES (installateurs) ; toutes les autres offrent des
// moteurs à des entreprises, donc des ACHETEURS.
function typeCampagne(id = currentCampaign()) {
  return isBusinessCampaign(id) ? 'acheteur' : 'partenaire';
}
// Campagne dont les courriels partent en anglais (hors Québec).
function campagneAnglaise(id = currentCampaign()) {
  const c = CAMPAIGNS.find((x) => x.id === id);
  return !!(c && c.langue === 'en');
}
// La niche (secteur) ciblée par la campagne courante, ex. 'auto', 'construction'.
function campaignNiche(id = currentCampaign()) {
  const c = CAMPAIGNS.find((x) => x.id === id);
  return (c && c.niche) || null;
}
function fileFor(campaign, key) {
  return path.join(DATA_DIR, campaign, key + '.json');
}

// ---------------------------------------------------------------------------
//  PLAFONDS DURS par campagne (PLAN-CANAL-ENVOI.md, 11 sept. 2026)
//  Une boîte de prospection qui dépasse 25-30 envois par jour finit coupée par
//  son hébergeur — c'est ce qui a fermé les 12 boîtes Hostinger le 11 septembre.
//  Ces bornes sont appliquées À LA LECTURE, pas seulement aux valeurs par
//  défaut : sinon les 23 campagnes déjà enregistrées garderaient leurs anciens
//  réglages et le plafond ne servirait à rien.
// ---------------------------------------------------------------------------
const PLAFOND_QUOTIDIEN = 25; // auto.dailyLimit — envois par jour et par campagne
const PLAFOND_WARMUP = 30; // warmup.maxPerDay et sommet de la rampe de réchauffement

const DEFAULTS = {
  settings: {
    smtp: { host: 'smtp.gmail.com', port: 465, secure: true, user: 'partenaires@bifcoshop.com', pass: '' },
    imap: { host: 'imap.hostinger.com', port: 993, user: '', pass: '' }, // user vide = identifiants SMTP
    from: { name: 'Bifco — Partenariats', email: 'partenaires@bifcoshop.com' },
    sendDelayMs: 4000,
    signature: '',
    company: '', // adresse postale (recommandé pour la conformité anti-pourriel)
    replyNotifyEmail: '', // alerte envoyée ici quand un garage répond (hors refus)
    warmup: { enabled: false, startDate: null, maxPerDay: PLAFOND_WARMUP },
    auto: {
      enabled: false,
      templateId: null,
      zones: [],
      zoneIndex: 0,
      radiusKm: 15,
      smallOnly: true,
      scrape: true,
      dailyLimit: PLAFOND_QUOTIDIEN,
      sendHour: 8, // heure locale à laquelle l'envoi quotidien démarre
      weekdaysOnly: true, // n'envoyer que du lundi au vendredi
      accumulateZonesPerDay: 4, // nb de zones ratissées chaque jour pour accumuler
      findOnly: false, // true = trouver/accumuler seulement, sans envoyer automatiquement
      notifyEmail: '', // courriel où prévenir quand tous les garages sont contactés
      allContactedNotified: false,
      lastRunDate: null,
      lastResult: null,
    },
  },
  contacts: [],
  templates: [],
  sends: [],
  replies: [],
  bounces: [],
  brouillons: [], // réponses rédigées par le répondeur (voir repondeur.js)
};

// Migration : ancienne structure plate (data/settings.json…) → data/garages/…
function migrateFlatToGarages() {
  const garagesDir = path.join(DATA_DIR, 'garages');
  if (existsSync(path.join(DATA_DIR, 'settings.json')) && !existsSync(garagesDir)) {
    mkdirSync(garagesDir, { recursive: true });
    for (const key of DATA_KEYS) {
      const flat = path.join(DATA_DIR, key + '.json');
      if (existsSync(flat)) {
        try {
          copyFileSync(flat, fileFor('garages', key));
        } catch {
          /* ignore */
        }
      }
    }
    console.log('  🔁  Anciennes données déplacées vers la campagne « Garages ».');
  }
}

function defaultTemplateFor(campaign) {
  if (isBusinessCampaign(campaign)) {
    return {
      id: randomUUID(),
      name: 'Offre moteurs (défaut)',
      subject: 'Moteurs et transmissions pour {{nom}}',
      body:
        'Bonjour,\n\n' +
        'Bifco vend des moteurs et des transmissions de qualité, à bon prix, pour tous les véhicules.\n\n' +
        'Que votre entreprise ait un véhicule ou toute une flotte, on peut vous fournir rapidement le bon moteur ou la bonne transmission — avec garantie.\n\n' +
        'Besoin d\'un moteur ou d\'une transmission ? Répondez-moi et je vous fais une soumission.\n\n' +
        'Au plaisir,',
      updatedAt: new Date().toISOString(),
    };
  }
  return {
    id: randomUUID(),
    name: 'Invitation partenariat (défaut)',
    subject: 'Partenariat installation moteurs — {{ville}}',
    body:
      'Bonjour,\n\n' +
      "Je m'appelle Samuel Miron de Bifco. Nous cherchons des garages fiables dans la région de {{ville}} " +
      'pour installer nos moteurs auprès de nos clients.\n\n' +
      'Au plaisir,',
    updatedAt: new Date().toISOString(),
  };
}

// Courriels de départ d'une campagne : un seul en français (les relances s'ajoutent dans
// l'app), la série complète pour les acheteurs en anglais.
function defaultTemplatesFor(campaign) {
  if (!(isBusinessCampaign(campaign) && campagneAnglaise(campaign))) return [defaultTemplateFor(campaign)];
  const t = (name, subject, body) => ({ id: randomUUID(), name, subject, body, updatedAt: new Date().toISOString() });
  return [
    t('Engine offer (default)', 'Engines and transmissions for {{nom}}',
      'Hi,\n\n' +
      'Bifco sells quality engines and transmissions, used and new, at a fair price, and we ship to Ontario.\n\n' +
      'Whether your business runs one vehicle or a whole fleet, we can help you find the right engine or transmission, with a warranty.\n\n' +
      'Need one now? Reply with the year, make and model, and I\'ll send you a quote.\n\n' +
      'Best regards,'),
    t('Relance 1 · Follow-up', 'Re: engine or transmission for {{nom}}',
      'Hi,\n\n' +
      'Just a quick follow-up on my last message. Do you have a vehicle that needs an engine or a transmission, now or in the near future?\n\n' +
      'Send me the year, make and model and I\'ll prepare a quote. No obligation.\n\n' +
      'Best regards,'),
    t('Relance 2 · Value', 'A vehicle off the road at {{nom}}?',
      'Hi,\n\n' +
      'A vehicle that sits in the yard costs you money every day. Replacing the engine or the transmission often costs far less than replacing the vehicle.\n\n' +
      'Bifco sells both, with a warranty, and ships to Ontario.\n\n' +
      'Would you like a quote? Just reply "yes".\n\n' +
      'Best regards,'),
    t('Relance 3 · Door open', 'For the day you need an engine or a transmission',
      'Hi,\n\n' +
      'I understand this may not be the right time, and that\'s fine.\n\n' +
      'Keep Bifco in mind: the day one of your vehicles needs an engine or a transmission, write to me and I\'ll send you a quote. No obligation.\n\n' +
      'Best regards,'),
  ];
}

async function ensureData() {
  if (!existsSync(DATA_DIR)) await mkdir(DATA_DIR, { recursive: true });
  migrateFlatToGarages();
  for (const camp of CAMPAIGNS) {
    const dir = path.join(DATA_DIR, camp.id);
    if (!existsSync(dir)) await mkdir(dir, { recursive: true });
    for (const key of DATA_KEYS) {
      const f = fileFor(camp.id, key);
      if (!existsSync(f)) await writeFile(f, JSON.stringify(defaultFor(camp.id, key), null, 2), 'utf8');
    }
    // Modèle par défaut si la campagne n'en a aucun
    await campaignCtx.run(camp.id, async () => {
      const tpls = await load('templates');
      if (tpls.length === 0) {
        await save('templates', defaultTemplatesFor(camp.id));
      }
    });
  }
}

// Mots-clés de recherche par campagne
const GARAGE_QUERIES = ['garage réparation automobile', 'mécanique automobile', 'atelier mécanique'];
// Recherches Google par niche : 3 par niche (chaque recherche × chaque point du
// quadrillage = une requête facturée, donc on reste court).
const NICHE_QUERIES = {
  auto: ['garage mécanique automobile', 'concessionnaire autos usagées', 'pièces et accessoires automobiles'],
  construction: ['entrepreneur en construction', 'entreprise d\'excavation', 'entrepreneur en rénovation'],
  transport: ['entreprise de transport', 'entreprise de camionnage', 'entreprise de déménagement'],
  commerce: ['restaurant', 'épicerie', 'boutique'],
};
const MOTEURS_QUERIES = [
  'concessionnaire automobile',
  'vendeur autos usagées',
  'recycleur pièces automobiles',
  'entreprise de construction',
  'entreprise de transport',
  'entreprise de camionnage',
  'entreprise d\'excavation',
  'entreprise de paysagement',
  'entreprise de déneigement',
  'atelier mécanique',
  'location de véhicules',
];

// Zones ratissées par ville (noms sans accents pour le géocodage).
const ZONES_PAR_VILLE = {
  montreal: [
    'Montreal', 'Laval', 'Longueuil', 'Brossard', 'Saint-Laurent', 'LaSalle',
    'Verdun', 'Lachine', 'Anjou', 'Montreal-Nord', 'Saint-Leonard',
    'Pointe-aux-Trembles', 'Dollard-des-Ormeaux', 'Pointe-Claire', 'Dorval',
    'Repentigny', 'Terrebonne', 'Mascouche', 'Boucherville', 'Saint-Hubert',
    'Chateauguay', 'Vaudreuil-Dorion', 'Blainville', 'Saint-Eustache',
  ],
  quebec: [
    'Quebec', 'Levis', 'Beauport', 'Charlesbourg', 'Sainte-Foy', 'Loretteville',
    'Val-Belair', 'Cap-Rouge', 'Sillery', 'Vanier', 'Ancienne-Lorette',
    'Saint-Augustin-de-Desmaures', 'Boischatel', 'Sainte-Brigitte-de-Laval',
    'Stoneham', 'Shannon', 'Pont-Rouge', 'Donnacona',
  ],
  gatineau: [
    'Gatineau', 'Hull', 'Aylmer', 'Buckingham', 'Masson-Angers', 'Chelsea',
    'Cantley', 'Val-des-Monts', 'L-Ange-Gardien', 'Thurso', 'Papineauville',
    'Montebello', 'Wakefield', 'Gracefield', 'Maniwaki', 'Ripon', 'Low',
  ],
};

function defaultSettingsFor(campaign) {
  const s = structuredClone(DEFAULTS.settings);
  const c = CAMPAIGNS.find((x) => x.id === campaign);
  if (isBusinessCampaign(campaign)) {
    // Campagne « entreprises » : recherche large + accumulation d'abord (findOnly),
    // sans clé Google (recherche gratuite OpenStreetMap). Chaque campagne a UNE
    // niche fixe (définie dans CAMPAIGNS) et ratisse les zones de sa ville.
    s.auto.findOnly = true; // on accumule d'abord ; l'envoi se branche quand l'adresse est prête
    s.auto.smallOnly = false; // toutes les entreprises, pas seulement les petits garages
    s.auto.radiusKm = 12; // rayon léger => recherche gratuite rapide et fiable
    s.auto.accumulateZonesPerDay = 8; // ratisse 8 zones/jour => max de contacts
    s.auto.enabled = true; // le planificateur accumule aux 15 min
    s.auto.search = { queries: MOTEURS_QUERIES, includedType: '' };
    s.googleApiKey = ''; // recherche GRATUITE (OpenStreetMap) — aucune limite
    // Zones de la ville de la campagne.
    s.auto.zones = (c && ZONES_PAR_VILLE[c.city]) ? ZONES_PAR_VILLE[c.city].slice() : [];
    // Les leads (réponses positives) arrivent toujours dans la boîte principale.
    s.replyNotifyEmail = 'ventes@bifco.shop';
    s.auto.notifyEmail = 'ventes@bifco.shop';
    // Serveurs Hostinger par défaut ; l'adresse d'envoi propre à la campagne se
    // branche plus tard dans Réglages (l'accumulation n'en a pas besoin).
    s.smtp = { host: 'smtp.hostinger.com', port: 465, secure: true, user: '', pass: '' };
    s.imap = { host: 'imap.hostinger.com', port: 993 };
    s.from = { name: 'Bifco — Moteurs et Transmissions', email: '' };
    if (c && c.langue === 'en') {
      s.from.name = 'Bifco Engines';
      s.signature = 'Bifco Engines\n(514) 553-7732 | www.bifco.shop';
      s.company = '3995 Boulevard Lite, Laval, Quebec H7E 1A3';
    }
    if (campaign === 'moteurs') {
      // Adresse d'envoi déjà connue pour Montréal Auto.
      s.smtp.user = 'moteurs@bifcobifco.com';
      s.from.email = 'moteurs@bifcobifco.com';
    }
  } else {
    s.auto.search = { queries: GARAGE_QUERIES, includedType: 'car_repair' };
  }
  return s;
}
function defaultFor(campaign, key) {
  return key === 'settings' ? defaultSettingsFor(campaign) : structuredClone(DEFAULTS[key]);
}

async function load(key) {
  const c = currentCampaign();
  const f = fileFor(c, key);
  // ROBUSTE : on ne retombe sur les défauts QUE si le fichier est absent
  // (ENOENT). Un JSON invalide (fichier à demi-écrit par une écriture
  // concurrente) déclenche une PAUSE + nouvel essai, au lieu d'écraser les vrais
  // réglages avec les défauts — c'est ce qui « réinitialisait » des campagnes.
  for (let essai = 0; essai < 4; essai++) {
    let raw;
    try {
      raw = await readFile(f, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return defaultFor(c, key); // fichier absent = normal
      await new Promise((r) => setTimeout(r, 150));
      continue;
    }
    try {
      return JSON.parse(raw);
    } catch {
      await new Promise((r) => setTimeout(r, 150)); // JSON à demi-écrit : on réessaie
    }
  }
  return defaultFor(c, key); // dernier recours (après plusieurs essais)
}
async function save(key, value) {
  const c = currentCampaign();
  const dir = path.join(DATA_DIR, c);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const f = fileFor(c, key);
  // Écriture ATOMIQUE : on écrit dans un fichier temporaire puis on le renomme
  // (le renommage est instantané). Ainsi un lecteur ne tombe JAMAIS sur un
  // fichier à demi-écrit — fini les réglages qui se réinitialisent tout seuls.
  const tmp = f + '.tmp';
  await writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  await rename(tmp, f);
}

// ---------------------------------------------------------------------------
//  Utilitaires HTTP
// ---------------------------------------------------------------------------
function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 5_000_000) reject(new Error('Corps de requête trop volumineux'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('JSON invalide'));
      }
    });
    req.on('error', reject);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function serveStatic(req, res) {
  let rel = decodeURIComponent(req.url.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const full = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!full.startsWith(PUBLIC_DIR) || !existsSync(full)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Introuvable');
  }
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  res.end(readFileSync(full));
}

// ---------------------------------------------------------------------------
//  Recherche de garages : Nominatim (géocodage) + Overpass (annuaire OSM)
// ---------------------------------------------------------------------------
async function fetchWithTimeout(url, opts = {}, ms = 15000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, {
      ...opts,
      signal: ctrl.signal,
      headers: { 'User-Agent': APP_UA, ...(opts.headers || {}) },
    });
  } finally {
    clearTimeout(t);
  }
}

async function geocode(zone) {
  // Toutes nos zones sont au Québec. Sans cette précision, Nominatim renvoie
  // parfois une ville homonyme en France (Laval, Verdun, Longueuil…) et on
  // ratisse alors des entreprises françaises. On force donc le pays (Canada)
  // et on ajoute « Québec, Canada » aux noms qui ne le précisent pas déjà. Les zones des
  // autres provinces (« Kitchener, Ontario ») gardent la leur : y coller « Québec » les
  // rendait introuvables (bogue du 7 au 16 déc. 2026).
  const autreProvince = /,\s*(ontario|new brunswick|nova scotia|prince edward island|newfoundland and labrador|manitoba|saskatchewan|alberta|british columbia)\s*$/i.test(zone);
  const q = /(qu[ée]bec|canada)/i.test(zone) ? zone : zone + (autreProvince ? ', Canada' : ', Québec, Canada');
  const url =
    'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=ca&q=' +
    encodeURIComponent(q);
  const r = await fetchWithTimeout(url, {}, 15000);
  if (!r.ok) throw new Error('Géocodage indisponible (Nominatim ' + r.status + ')');
  const arr = await r.json();
  if (!arr.length) throw new Error('Zone introuvable : « ' + zone + ' »');
  return {
    lat: parseFloat(arr[0].lat),
    lon: parseFloat(arr[0].lon),
    label: arr[0].display_name,
  };
}

async function overpassGarages(lat, lon, radiusKm, includeDealers = false) {
  const R = Math.round(Math.max(1, Math.min(60, radiusKm)) * 1000);
  // Concessionnaires (shop=car) inclus seulement si demandé.
  const dealerLine = includeDealers
    ? `  nwr["shop"="car"](around:${R},${lat},${lon});\n`
    : '';
  const q = `[out:json][timeout:90];
(
  nwr["shop"="car_repair"](around:${R},${lat},${lon});
  nwr["craft"="car_repair"](around:${R},${lat},${lon});
  nwr["shop"="tyres"](around:${R},${lat},${lon});
  nwr["shop"="motorcycle_repair"](around:${R},${lat},${lon});
  nwr["shop"="car_parts"](around:${R},${lat},${lon});
  nwr["service:vehicle:repairs"~"."](around:${R},${lat},${lon});
  nwr["service:vehicle:car_repair"~"."](around:${R},${lat},${lon});
  nwr["service:vehicle:tyres"~"."](around:${R},${lat},${lon});
  nwr["craft"="agricultural_engines"](around:${R},${lat},${lon});
${dealerLine});
out center tags;`;
  return runOverpass(q);
}

// Recherche « toutes entreprises » (gratuit) : commerces, bureaux et métiers
// (construction, etc.) qui ont un site web OU un courriel publié — donc ceux
// pour qui on peut trouver une adresse. Sert la campagne Entreprises.
// Toutes les grandes familles d'entreprises d'OpenStreetMap. L'automatisation
// en ratisse UNE par passage (léger et fiable) et tourne dessus au fil des
// jours pour tout couvrir. La recherche manuelle en prend quelques-unes.
// Niches d'entreprises : chaque campagne cible UN secteur précis (zéro
// chevauchement entre niches). Filtres OpenStreetMap explicites par niche.
const NICHES = {
  auto: {
    label: 'Auto & garages',
    filters: [
      '["shop"~"^(car|car_repair|car_parts|tyres|motorcycle|motorcycle_repair|motorcycle_parts|car_rental|truck|trailer|caravan|atv|snowmobile|boat|hgv|van|bicycle)$"]',
      '["craft"~"^(car_repair|coachbuilder)$"]',
      '["amenity"~"^(car_rental|car_wash|fuel|vehicle_inspection)$"]',
      '["office"="car_leasing"]',
    ],
  },
  construction: {
    label: 'Construction & métiers',
    filters: [
      '["craft"~"^(builder|carpenter|electrician|plumber|roofer|hvac|painter|metal_construction|scaffolder|tiler|plasterer|insulation|stonemason|gardener|joiner|glaziery|floorer|handyman|window_construction|sawmill|door_construction|parquet_layer|chimney_sweeper|paver|well_drilling|blacksmith|locksmith|electronics|heating_engineer|dressmaker|caterer|elevator)$"]',
      '["office"~"^(construction_company|architect|engineer|surveyor)$"]',
      '["shop"~"^(hardware|doityourself|trade|building_materials|paint|flooring|kitchen|bathroom_furnishing|fireplace|garden_centre|doors|windows|tiles|swimming_pool|electrical|plumbing|carpet|bed|tool_hire|glaziery|fencing)$"]',
    ],
  },
  transport: {
    label: 'Transport & camionnage',
    filters: [
      '["office"~"^(logistics|moving_company|courier|forwarding|transport|freight)$"]',
      '["amenity"~"^(driving_school|taxi)$"]',
      '["shop"~"^(trade|storage_rental)$"]',
      '["industrial"="warehouse"]',
    ],
  },
  commerce: {
    label: 'Commerces & restaurants',
    filters: [
      '["amenity"~"^(restaurant|cafe|bar|fast_food|pub|ice_cream|food_court|biergarten|pharmacy|veterinary|marketplace|nightclub|cinema)$"]',
      '["shop"~"^(supermarket|convenience|bakery|butcher|greengrocer|clothes|shoes|jewelry|furniture|electronics|mobile_phone|florist|beauty|hairdresser|optician|books|toys|sports|pet|gift|deli|confectionery|department_store|variety_store|cosmetics|chemist|newsagent|stationery|pastry|wine|alcohol|seafood|cheese|coffee|tea|chocolate|mall|wholesale|general|kiosk|laundry|dry_cleaning|massage|tattoo|travel_agency|funeral_directors|photo|copyshop|outdoor|houseware|watches|music|musical_instrument|art|craft|hobby|games|video_games|farm|dairy|health_food|second_hand|charity|hearing_aids|medical_supply|tobacco|e-cigarette)$"]',
    ],
  },
};

async function overpassBusinesses(lat, lon, radiusKm, nicheKey) {
  // Plafond à 12 km : au-delà, la requête sur une ville dense devient trop
  // lourde pour l'annuaire (expiration). Les zones qui se chevauchent couvrent
  // quand même toute la région. Plafond porté à 45 km pour permettre l'expansion
  // automatique du rayon quand une région à faible densité s'épuise.
  const R = Math.round(Math.max(1, Math.min(45, radiusKm)) * 1000);
  const A = `(around:${R},${lat},${lon})`;
  // Filtres de la niche (sinon large par défaut). On ne garde que les
  // entreprises ayant un site OU un courriel publié (donc joignables).
  const niche = NICHES[nicheKey];
  const filters = niche ? niche.filters : ['["shop"]', '["office"]', '["craft"]'];
  const clauses = [];
  for (const f of filters) {
    for (const has of ['website', 'contact:website', 'email', 'contact:email']) {
      clauses.push(`  nwr${f}["${has}"]${A};`);
    }
  }
  const q = `[out:json][timeout:120];\n(\n${clauses.join('\n')}\n);\nout center tags 3000;`;
  return runOverpass(q, 45000);
}

// Exécute une requête Overpass sur plusieurs miroirs (bascule si l'un tombe).
async function runOverpass(q, timeoutMs = 70000) {
  // overpass.osm.jp retiré (mort en oct. 2026). Les miroirs publics sont souvent
  // surchargés (504/429/500) pendant quelques secondes : on fait DEUX tours, avec
  // une pause entre les deux, au lieu d'abandonner la zone au premier tour.
  const endpoints = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];
  const erreurs = [];
  for (let tour = 0; tour < 2; tour++) {
    if (tour > 0) await sleep(20000);
    for (const ep of endpoints) {
      try {
        const r = await fetchWithTimeout(
          ep,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'data=' + encodeURIComponent(q),
          },
          timeoutMs
        );
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        // Un serveur surchargé peut répondre 200 avec une liste TRONQUÉE et une
        // remarque « runtime error » : la zone semblerait vide alors qu'elle ne
        // l'est pas. On la traite comme un échec et on essaie le miroir suivant.
        if (j.remark && /error|timed out|out of memory/i.test(j.remark)) {
          throw new Error('réponse tronquée');
        }
        return j.elements || [];
      } catch (e) {
        erreurs.push(new URL(ep).host + ' ' + (e.name === 'AbortError' ? 'délai dépassé' : e.message));
      }
    }
  }
  throw new Error('Annuaire indisponible : ' + erreurs.slice(-4).join(', '));
}

function tagEmail(t) {
  return t['email'] || t['contact:email'] || '';
}
function tagWebsite(t) {
  let w = t['website'] || t['contact:website'] || t['url'] || '';
  if (w && !/^https?:\/\//i.test(w)) w = 'http://' + w;
  return w;
}
function tagPhone(t) {
  return t['phone'] || t['contact:phone'] || t['contact:mobile'] || '';
}
function tagAddress(t) {
  const parts = [
    [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' '),
    t['addr:city'],
    t['addr:postcode'],
  ].filter(Boolean);
  return parts.join(', ');
}

// Marques de concessionnaires + grandes chaînes (pour ne garder que les petits garages)
const DEALER_BRANDS = new RegExp(
  '\\b(' +
    // constructeurs automobiles
    'ford|chevrolet|chevy|gmc|buick|cadillac|chrysler|dodge|jeep|ram|toyota|honda|' +
    'hyundai|kia|nissan|infiniti|mazda|subaru|volkswagen|vw|audi|bmw|mercedes|' +
    'lexus|acura|volvo|mitsubishi|porsche|tesla|genesis|lincoln|fiat|alfa|jaguar|' +
    'land ?rover|mini cooper|maserati|bentley|' +
    // mots-clés concessionnaire
    'concessionnaire|dealer|automobiles? (inc|ltée|ltee)|groupe auto|auto ?group|' +
    // grandes chaînes (pas des garages de quartier indépendants)
    'canadian tire|point s|napa|midas|monsieur muffler|monsieur silencieux|speedy|' +
    'mr ?lube|jiffy ?lube|kal ?tire|uniroyal|fountain tire|docteur du pare|' +
    'fix ?auto|carstar|maaco|lebeau|vitroplus|vitro ?plus|ziebart|novus|belron|globocam|' +
    'costco|walmart|petro-?canada|ultramar|esso' +
  ')\\b',
  'i'
);

function isDealerOrChain(name) {
  return DEALER_BRANDS.test(name || '');
}

function normalizeGarage(el) {
  const t = el.tags || {};
  const lat = el.lat ?? el.center?.lat;
  const lon = el.lon ?? el.center?.lon;
  return {
    name: t.name || t.operator || 'Garage sans nom',
    email: tagEmail(t).split(';')[0].trim().toLowerCase(),
    website: tagWebsite(t),
    phone: tagPhone(t),
    city: t['addr:city'] || '',
    address: tagAddress(t),
    lat,
    lon,
  };
}

function normalizeBusiness(el) {
  const g = normalizeGarage(el);
  const t = el.tags || {};
  if (!t.name && !t.operator) g.name = 'Entreprise sans nom';
  return g;
}

// --- Extraction de courriels depuis les sites web -------------------------
const EMAIL_RE = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
const JUNK_EMAIL = /(sentry|wixpress|example\.|@example|exemple\.|@domaine|votredomaine|votre-domaine|yourdomain|domain\.com|email\.com|no-?reply|latofonts|fontawesome|@sentry|googleapis|gstatic|schema\.org|\.png|\.jpg|\.jpeg|\.gif|\.webp|\.svg|@2x|@3x)/i;

function extractEmails(html, siteHost) {
  const found = new Set();
  const matches = html.match(EMAIL_RE) || [];
  for (let m of matches) {
    m = m.toLowerCase().replace(/\.$/, '');
    if (JUNK_EMAIL.test(m)) continue;
    if (m.length > 60) continue;
    found.add(m);
  }
  const arr = [...found];
  // Priorise une adresse du même domaine que le site
  if (siteHost) {
    const dom = siteHost.replace(/^www\./, '');
    arr.sort((a, b) => (b.endsWith(dom) ? 1 : 0) - (a.endsWith(dom) ? 1 : 0));
  }
  return arr;
}

async function fetchHtml(url, ms = 8000) {
  const r = await fetchWithTimeout(url, {}, ms);
  if (!r.ok) return '';
  const ct = r.headers.get('content-type') || '';
  if (!/text|html/i.test(ct)) return '';
  return (await r.text()).slice(0, 500000);
}

// Trouve les vrais liens « contact / nous-joindre / à propos » dans une page
function findContactLinks(html, base) {
  const links = new Set();
  const re = /href\s*=\s*["']([^"'#]+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null && links.size < 6) {
    const href = m[1];
    if (/contact|joindre|coordonn|about|a-?propos|rejoi|nous/i.test(href)) {
      try {
        links.add(new URL(href, base).href);
      } catch {
        /* href invalide */
      }
    }
  }
  return [...links];
}

async function scrapeEmailFromSite(website) {
  let base, host;
  try {
    base = new URL(website);
    host = base.host;
  } catch {
    return '';
  }
  const found = new Set();
  const tried = new Set();

  async function scan(url) {
    if (!url || tried.has(url) || tried.size >= 7) return '';
    tried.add(url);
    try {
      const html = await fetchHtml(url);
      if (!html) return '';
      for (const e of extractEmails(html, host)) found.add(e);
      return html;
    } catch {
      return '';
    }
  }

  // 1) Page d'accueil (souvent le courriel est dans le pied de page)
  const home = await scan(website);

  // 2) Si rien, suivre les vrais liens « contact » + quelques chemins classiques
  if (!found.size) {
    const guessed = ['/contact', '/contactez-nous', '/nous-joindre', '/coordonnees', '/a-propos', '/contact-us']
      .map((p) => {
        try {
          return new URL(p, base).href;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const real = home ? findContactLinks(home, base) : [];
    for (const url of [...real, ...guessed]) {
      await scan(url);
      if (found.size) break;
    }
  }

  if (!found.size) return '';
  const dom = host.replace(/^www\./, '');
  const arr = [...found].sort((a, b) => (b.endsWith(dom) ? 1 : 0) - (a.endsWith(dom) ? 1 : 0));
  return arr[0];
}

async function pool(items, worker, concurrency = 5) {
  const results = new Array(items.length);
  let i = 0;
  async function run() {
    while (i < items.length) {
      const idx = i++;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch {
        results[idx] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

// ---------------------------------------------------------------------------
//  Rendu des modèles de courriel
// ---------------------------------------------------------------------------
function renderTemplate(str, contact) {
  const en = campagneAnglaise();
  // Ville inconnue en anglais : « {{ville}} and area » deviendrait « your area and area ».
  if (en && !contact.city) {
    str = String(str || '')
      .replace(/\{\{\s*ville\s*\}\} and (the surrounding )?area/g, 'your area')
      .replace(/in and around \{\{\s*ville\s*\}\}/g, 'in your area');
  }
  const map = {
    nom: contact.name || (en ? 'your business' : 'Madame, Monsieur'),
    ville: contact.city || (en ? 'your area' : 'votre région'),
    courriel: contact.email || '',
    telephone: contact.phone || '',
    adresse: contact.address || '',
  };
  return String(str || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) =>
    k in map ? map[k] : m
  );
}

function buildEmailBody(bodyText, settings) {
  const sig = settings.signature ? '\n\n' + settings.signature : '';
  const addr = settings.company ? '\n' + settings.company : '';
  // Campagnes anglaises : le pied partait en français (vu le 16 déc. 2026).
  if (campagneAnglaise()) {
    return bodyText + sig +
      '\n\n—\nYou are receiving this email because your business address is published online. ' +
      'To stop receiving our emails, reply with "UNSUBSCRIBE".' + addr;
  }
  const unsub =
    '\n\n—\nVous recevez ce courriel car votre garage figure dans un annuaire public. ' +
    'Pour ne plus être contacté, répondez avec « DÉSABONNEMENT ».' +
    addr;
  return bodyText + sig + unsub;
}

// ---------------------------------------------------------------------------
//  Envoi SMTP
// ---------------------------------------------------------------------------
function makeTransport(settings) {
  const s = settings.smtp;
  if (!s.host || !s.user) throw new Error('SMTP non configuré (voir Réglages)');
  return nodemailer.createTransport({
    host: s.host,
    port: Number(s.port) || 587,
    secure: !!s.secure, // true = 465, false = 587 (STARTTLS)
    auth: { user: s.user, pass: s.pass },
    family: 4, // forcer IPv4 (le serveur n'a pas d'IPv6 → sinon ENETUNREACH)
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
//  Réchauffement : plafond quotidien qui monte progressivement
// ---------------------------------------------------------------------------
function startOfTodayMs() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
}
function todayStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}
function rampCap(day) {
  // La rampe ne dépasse plus PLAFOND_WARMUP : une boîte neuve monte doucement
  // puis s'arrête là, elle ne repart jamais vers les 50/jour d'avant.
  let cap;
  if (day < 7) cap = 10; // semaine 1
  else if (day < 14) cap = 20; // semaine 2
  else cap = PLAFOND_WARMUP; // semaine 3 et au-delà
  return Math.min(cap, PLAFOND_WARMUP);
}
// Boîte qui a fait un envoi. Les envois d'avant les boîtes de renfort (nov. 2026)
// n'ont pas de champ `boite` : ils viennent de la boîte principale de la campagne.
const boiteDuSend = (s, principale) => String(s.boite || principale || '').trim().toLowerCase();
// Envois réussis aujourd'hui. Avec `boite`, seulement ceux de cette boîte-là.
// Une RÉPONSE dans une conversation ouverte ne compte pas (27 nov. 2026) : la
// limite du jour protège la boîte contre le volume à froid, pas contre ça.
function countSentToday(sends, boite, principale) {
  const start = startOfTodayMs();
  let n = 0;
  for (const s of sends) {
    if (s.status !== 'ok' || s.isReply || new Date(s.at).getTime() < start) continue;
    if (boite && boiteDuSend(s, principale) !== boite) continue;
    n++;
  }
  return n;
}
// Quota du jour hors réchauffement, borné par PLAFOND_QUOTIDIEN.
function quotaQuotidien(auto) {
  const voulu = Number((auto || {}).dailyLimit) || PLAFOND_QUOTIDIEN;
  return Math.min(voulu, PLAFOND_QUOTIDIEN);
}

// Courriels envoyés aujourd'hui par la boîte `boite` (identifiant SMTP) depuis
// les AUTRES campagnes que `sauf`.
async function envoyesAujParBoite(boite, sauf) {
  let n = 0;
  for (const c of CAMPAIGNS) {
    if (c.id === sauf) continue;
    const s = await campaignCtx.run(c.id, () => load('settings'));
    const principale = String(s.smtp?.user || '').trim().toLowerCase();
    n += countSentToday(await campaignCtx.run(c.id, () => load('sends')), boite, principale);
  }
  return n;
}

// ---------------------------------------------------------------------------
//  BOÎTES DE RENFORT (nov. 2026, demande de Joel : monter le volume en roulant
//  des lots de boîtes). Un BASSIN de boîtes partagé par toutes les campagnes,
//  en plus de la boîte principale de chacune. Chaque jour, après le lot normal,
//  chaque boîte de renfort envoie son quota là où il reste le plus de contacts
//  neufs. Le contact garde la boîte qui l'a joint : c'est elle qui le relance et
//  c'est dans sa boîte de réception qu'on lit sa réponse.
//  Fichier HORS DÉPÔT (mots de passe) : data/boites-renfort.json
//    { boites: [{ user, pass, depuis, dernierLot, pause, host?, port?, secure?, imapHost?, imapPort? }] }
// ---------------------------------------------------------------------------
const RENFORT_FILE = path.join(DATA_DIR, 'boites-renfort.json');
function lireRenfort() {
  try {
    const j = JSON.parse(readFileSync(RENFORT_FILE, 'utf8'));
    return j && Array.isArray(j.boites) ? j : { boites: [] };
  } catch { return { boites: [] }; }
}
function ecrireRenfort(j) {
  const tmp = RENFORT_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(j, null, 2));
  renameSync(tmp, RENFORT_FILE);
}
// Met à jour UNE boîte du bassin en relisant le fichier (un import peut arriver entre-temps).
function majRenfort(user, champs) {
  const j = lireRenfort();
  const b = j.boites.find((x) => String(x.user).trim().toLowerCase() === user);
  if (!b) return;
  Object.assign(b, champs);
  ecrireRenfort(j);
}
// Quota du jour d'une boîte de renfort : même prudence que les campagnes
// (10/jour la 1re semaine, 20 la 2e, puis le palier de la boîte, 30 → 50).
function capRenfort(b) {
  const debut = new Date((b.depuis || todayStr()) + 'T00:00:00').getTime();
  const jour = Math.max(0, Math.round((startOfTodayMs() - debut) / 86400000));
  return jour < 14 ? rampCap(jour) : palierBoite(b.user);
}
// Envois réussis aujourd'hui, par boîte, toutes campagnes confondues (une seule lecture).
async function envoyesAujParBoites() {
  const debut = startOfTodayMs();
  const n = new Map();
  for (const c of CAMPAIGNS) {
    const s = await campaignCtx.run(c.id, () => load('settings'));
    const principale = String(s.smtp?.user || '').trim().toLowerCase();
    for (const x of await campaignCtx.run(c.id, () => load('sends'))) {
      if (x.status !== 'ok' || x.isReply || new Date(x.at).getTime() < debut) continue;
      const b = boiteDuSend(x, principale);
      n.set(b, (n.get(b) || 0) + 1);
    }
  }
  return n;
}
// Lit un fichier d'export de boîtes (CSV de Mailforge ou liste « adresse, mot de passe »).
// Tolérant : séparateur virgule / point-virgule / tabulation, avec ou sans ligne d'en-tête.
function lireExportBoites(texte) {
  const lignes = String(texte || '').replace(/^﻿/, '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lignes.length) return [];
  const sep = [',', ';', '\t'].sort((a, b) => lignes[0].split(b).length - lignes[0].split(a).length)[0];
  const couper = (l) => {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) {
        if (ch === '"') { if (l[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === sep) { out.push(cur.trim()); cur = ''; } else cur += ch;
    }
    out.push(cur.trim());
    return out;
  };
  const tete = couper(lignes[0]).map((h) => h.toLowerCase());
  const aTete = !tete.some((h) => h.includes('@'));
  const col = (...res) => {
    for (const re of res) {
      const i = tete.findIndex((h) => re.test(h));
      if (i >= 0) return i;
    }
    return -1;
  };
  const boites = [];
  const ajouter = (user, pass, extra = {}) => {
    user = String(user || '').trim().toLowerCase();
    pass = String(pass || '');
    if (!/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/.test(user) || !pass) return;
    if (boites.some((b) => b.user === user)) return;
    const b = { user, pass };
    if (extra.host) { b.host = extra.host; b.port = Number(extra.port) || 587; b.secure = b.port === 465; }
    if (extra.imapHost) { b.imapHost = extra.imapHost; b.imapPort = Number(extra.imapPort) || 993; }
    boites.push(b);
  };
  if (aTete) {
    const iUser = col(/smtp.*(user|login|email)/, /^(email|e-mail|courriel|adresse|username|user|login|mailbox)/, /email|user/);
    const iPass = col(/smtp.*pass/, /^(pass|password|mot de passe|mdp)/, /pass/);
    const iHost = col(/smtp.*(host|server|serveur)/);
    const iPort = col(/smtp.*port/);
    const iImapHost = col(/imap.*(host|server|serveur)/);
    const iImapPort = col(/imap.*port/);
    if (iUser < 0 || iPass < 0) return [];
    for (const l of lignes.slice(1)) {
      const c = couper(l);
      ajouter(c[iUser], c[iPass], { host: iHost >= 0 ? c[iHost] : '', port: iPort >= 0 ? c[iPort] : '', imapHost: iImapHost >= 0 ? c[iImapHost] : '', imapPort: iImapPort >= 0 ? c[iImapPort] : '' });
    }
  } else {
    for (const l of lignes) {
      let c = couper(l).filter(Boolean);
      if (c.length < 2) c = l.split(/\s+/).filter(Boolean);
      const i = c.findIndex((x) => x.includes('@'));
      if (i >= 0) ajouter(c[i], c[i + 1]);
    }
  }
  return boites;
}

// ---------------------------------------------------------------------------
//  MONTÉE PROGRESSIVE PAR BOÎTE (oct. 2026). Une fois réchauffée (14 jours), une
//  boîte part de 30/jour et gagne +5 par semaine jusqu'à 50, SEULEMENT si elle
//  est saine sur les 7 derniers jours :
//    - au moins 50 envois réussis (assez de recul pour juger),
//    - moins de 2 % de rebonds (rebonds IMAP + adresses refusées 5.1.x),
//    - aucune erreur SMTP fatale (compte bloqué, identifiants refusés…).
//  Au-delà de 3 % de rebonds, la boîte REDESCEND à 30 et une alerte part.
//  Paliers dans boites.json (survit aux redémarrages), évalués une fois par jour.
// ---------------------------------------------------------------------------
const PALIER_MIN = PLAFOND_WARMUP; // 30
const PALIER_MAX = 50;
const PALIER_PAS = 5;
const PALIER_JOURS = 7;
const BOITES_FILE = path.join(DATA_DIR, 'boites.json');
function lireBoites() {
  try { return JSON.parse(readFileSync(BOITES_FILE, 'utf8')); } catch { return {}; }
}
// ---------------------------------------------------------------------------
//  Rebonds « mous » et « durs » (27 nov. 2026, « go » de Joel).
//  Un avis de non-remise n'est PAS toujours une adresse morte : la moitié de nos
//  « rebonds » étaient des retards expirés (451 4.4.7) ou des boîtes pleines.
//  - DUR  (adresse inexistante, blocage, raison illisible) : le contact est mis de
//    côté tout de suite et le rebond compte dans la santé de la boîte.
//  - MOU  (retard, boîte pleine) : ne compte pas dans la santé de la boîte, et le
//    contact reste en jeu ; au 2e courriel non livré, il est mis de côté quand même.
// ---------------------------------------------------------------------------
function rebondMou(b) { return !!b && (b.type === 'temporaire' || b.type === 'plein'); }
function rebondDur(b) { return !rebondMou(b); }
const REBONDS_MOUS_MAX = 2; // courriels non livrés (mous) avant la mise de côté
// Nombre de COURRIELS distincts d'un contact qui ont reçu un avis mou. Un même
// courriel reçoit souvent deux avis (« en retard », puis « abandonné ») : ça fait un.
// `tempsEnvois` : dates (ms) des envois réussis au contact, triées.
function courrielsNonLivres(contactId, bounces, tempsEnvois) {
  const vus = new Set();
  for (const b of bounces) {
    if (b.contactId !== contactId || !rebondMou(b)) continue;
    const t = new Date(b.date).getTime();
    let k = -1;
    for (let i = 0; i < tempsEnvois.length; i++) { if (tempsEnvois[i] <= t) k = i; else break; }
    vus.add(k);
  }
  return vus.size;
}
// Microsoft grand public (hotmail, outlook, live, msn) : 23 % de nos courriels n'y
// sont jamais livrés (1,3 % ailleurs). On met ces adresses DE CÔTÉ — rien n'est
// effacé ni marqué — le temps de régler ça avec Mailforge. Pour les remettre en
// envoi : créer le fichier data/microsoft-grand-public.ok (aucun redémarrage).
const MS_GRAND_PUBLIC_RE = /@(hotmail|outlook|live|msn)\.[a-z.]+$/i;
const MS_OK_FILE = path.join(DATA_DIR, 'microsoft-grand-public.ok');
function microsoftMisDeCote() { return !existsSync(MS_OK_FILE); }
// Renvoie un filtre de contacts : faux pour une adresse Microsoft grand public
// tant qu'elles sont mises de côté.
function horsMicrosoft() {
  const pause = microsoftMisDeCote();
  return (c) => !(pause && MS_GRAND_PUBLIC_RE.test(String((c && c.email) || '').trim()));
}
function palierBoite(boite) {
  const b = lireBoites()[String(boite || '').trim().toLowerCase()];
  const p = Number(b && b.palier) || PALIER_MIN;
  return Math.max(PALIER_MIN, Math.min(PALIER_MAX, p));
}
// Santé d'une boîte sur 7 jours, toutes campagnes qui l'utilisent confondues.
async function santeBoite(boite) {
  const depuis = Date.now() - 7 * 86400000;
  let ok = 0, rebonds = 0, fatales = 0;
  for (const c of CAMPAIGNS) {
    const s = await campaignCtx.run(c.id, () => load('settings'));
    const principale = String(s.smtp?.user || '').trim().toLowerCase();
    const sends = await campaignCtx.run(c.id, () => load('sends'));
    for (const x of sends) {
      if (new Date(x.at).getTime() < depuis) continue;
      if (boiteDuSend(x, principale) !== boite) continue; // envoi d'une autre boîte (principale ou renfort)
      if (x.status === 'ok') ok++;
      else if (isFatalSmtpError(x.error)) fatales++;
      else if (DESTINATAIRE_REFUSE_RE.test(String(x.error || ''))) rebonds++;
    }
    const bounces = await campaignCtx.run(c.id, () => load('bounces'));
    // Seulement les rebonds DURS : un retard ou une boîte pleine ne dit rien de la boîte.
    rebonds += bounces.filter((b) => rebondDur(b) && new Date(b.date).getTime() >= depuis && String(b.boite || principale).toLowerCase() === boite).length;
  }
  return { ok, rebonds, fatales, taux: ok ? rebonds / ok : 0 };
}
let derniereEvalPaliers = '';
async function evaluerPaliers() {
  if (derniereEvalPaliers === todayStr()) return;
  derniereEvalPaliers = todayStr();
  const etat = lireBoites();
  const boites = new Map(); // boîte → campagnes
  for (const c of CAMPAIGNS) {
    const s = await campaignCtx.run(c.id, () => load('settings'));
    const b = String(s.smtp?.user || '').trim().toLowerCase();
    if (b) boites.set(b, [...(boites.get(b) || []), c]);
  }
  // Les boîtes de renfort montent et redescendent par paliers comme les autres.
  for (const r of lireRenfort().boites) {
    const b = String(r.user || '').trim().toLowerCase();
    if (b && !boites.has(b)) boites.set(b, [CAMPAIGNS[0]]);
  }
  for (const [b, camps] of boites) {
    const e = etat[b] || (etat[b] = { palier: PALIER_MIN, depuis: todayStr() });
    const sante = await santeBoite(b);
    e.sante = { ...sante, taux: +(sante.taux * 100).toFixed(1), le: todayStr() };
    const jours = Math.round((startOfTodayMs() - new Date(e.depuis + 'T00:00:00').getTime()) / 86400000);
    if (sante.ok >= 30 && sante.taux > 0.03 && e.palier > PALIER_MIN) {
      const avant = e.palier;
      e.palier = PALIER_MIN;
      e.depuis = todayStr();
      console.log(`  ⬇️  Boîte ${b} redescendue à ${PALIER_MIN}/jour (${e.sante.taux} % de rebonds)`);
      try {
        await notifyCampaignProblem(camps[0], `La boîte ${b} redescend de ${avant} à ${PALIER_MIN} courriels/jour : ${e.sante.taux} % de rebonds sur 7 jours (seuil 3 %).`);
      } catch { /* alerte impossible : le palier est quand même abaissé */ }
    } else if (
      jours >= PALIER_JOURS && e.palier < PALIER_MAX &&
      sante.ok >= 50 && sante.taux < 0.02 && sante.fatales === 0
    ) {
      e.palier = Math.min(PALIER_MAX, e.palier + PALIER_PAS);
      e.depuis = todayStr();
      console.log(`  ⬆️  Boîte ${b} montée à ${e.palier}/jour (${sante.ok} envois, ${e.sante.taux} % de rebonds sur 7 j)`);
    }
  }
  try { writeFileSync(BOITES_FILE, JSON.stringify(etat, null, 2)); } catch { /* on réessaiera demain */ }
}

function warmupInfo(settings, sends) {
  const w = settings.warmup || {};
  // Seulement les envois de la boîte PRINCIPALE : ceux des boîtes de renfort ont leur propre quota.
  const principale = String(settings.smtp?.user || '').trim().toLowerCase();
  const usedToday = countSentToday(sends, principale, principale);
  if (!w.enabled) {
    return { enabled: false, cap: Infinity, usedToday, remaining: Infinity, day: 0 };
  }
  const start = w.startDate ? new Date(w.startDate + 'T00:00:00') : new Date();
  const startDay = new Date(start.getFullYear(), start.getMonth(), start.getDate()).getTime();
  const day = Math.max(0, Math.round((startOfTodayMs() - startDay) / 86400000));
  // Réchauffement (14 premiers jours) : rampe 10 → 20 → 30. Ensuite : palier de la boîte.
  const palier = palierBoite(settings.smtp?.user);
  const cap = Math.min(day < 14 ? rampCap(day) : palier, Number(w.maxPerDay) || PALIER_MAX, PALIER_MAX);
  return { enabled: true, cap, usedToday, remaining: Math.max(0, cap - usedToday), day, plafond: palier };
}

// ---------------------------------------------------------------------------
//  Fonctions réutilisables : recherche, import, envoi
// ---------------------------------------------------------------------------
// Traitement commun : filtre (petits garages), dédoublonne, puis extrait les
// courriels depuis les sites web. Utilisé par la recherche OSM ET Google.
async function postProcessGarages(list, zoneStr, { smallOnly = true, scrape = true, maxScrape = 200 } = {}) {
  let excludedBig = 0;
  if (smallOnly) {
    const before = list.length;
    list = list.filter((g) => !isDealerOrChain(g.name));
    excludedBig = before - list.length;
  }
  const seen = new Set();
  list = list.filter((g) => {
    const k = (g.name + '|' + g.address + '|' + g.phone).toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  list.forEach((g) => (g.zone = zoneStr));
  let scraped = 0;
  if (scrape) {
    const targets = list.filter((g) => !g.email && g.website).slice(0, maxScrape);
    await pool(
      targets,
      async (g) => {
        const em = await scrapeEmailFromSite(g.website);
        if (em) {
          g.email = em;
          g.emailSource = 'site';
          scraped++;
        }
      },
      8
    );
  }
  return { list, excludedBig, scraped };
}

// Recherche via OpenStreetMap (gratuit, sans clé)
async function searchGaragesOSM(zone, opts = {}) {
  const geo = await geocode(zone.trim());
  // La campagne Entreprises cherche toutes les entreprises ; les autres,
  // les garages (avec le filtre « petits garages » habituel).
  const businesses = isBusinessCampaign();
  if (businesses) {
    const raw = await overpassBusinesses(geo.lat, geo.lon, Number(opts.radiusKm) || 15, opts.niche || campaignNiche());
    const list = raw.map(normalizeBusiness);
    const r = await postProcessGarages(list, zone.trim(), { ...opts, smallOnly: false });
    return { zone: zone.trim(), center: geo, ...r, source: 'OpenStreetMap' };
  }
  const raw = await overpassGarages(geo.lat, geo.lon, Number(opts.radiusKm) || 15, !(opts.smallOnly ?? true));
  const list = raw.map(normalizeGarage);
  const r = await postProcessGarages(list, zone.trim(), opts);
  return { zone: zone.trim(), center: geo, ...r, source: 'OpenStreetMap' };
}

// Compteur de recherches Google (pour estimer le coût EN DIRECT : Google
// facture ~0,032 $ US par recherche, mais le coût réel n'apparaît qu'après ~24h).
// Réinitialisable via l'API pour suivre le coût d'un ratissage précis.
let googleSearchCount = 0;
let harvestUrgent = false; // campagne en manque critique → Google au-delà de la part du jour (jusqu'au plafond MENSUEL)

// ---------------------------------------------------------------------------
//  PLAFOND GOOGLE (oct. 2026). Le masque de champs demande site web + téléphone :
//  Google facture alors la « Text Search Enterprise », dont seules ~1 000 requêtes
//  par mois sont gratuites (~35 $ US / 1 000 ensuite). Un ratissage complet sans
//  plafond ferait ~3 400 requêtes PAR JOUR. On compte donc chaque requête dans un
//  fichier (survit aux redémarrages) et on refuse au-delà :
//    - du plafond MENSUEL (GOOGLE_PLAFOND_MENSUEL, défaut 1 000 = la part gratuite) ;
//    - d'une part QUOTIDIENNE (plafond ÷ jours du mois), pour étaler sur le mois
//      au lieu de tout brûler le 1er.
//  Au-delà, la recherche repasse automatiquement sur OpenStreetMap (gratuit).
// ---------------------------------------------------------------------------
// Réglage (modifiable depuis l'API, sans redémarrage) : google-config.json
//   plafondMensuel : requêtes max par mois (défaut 1 000 = la part gratuite)
//   joursRemplissage : le plafond du mois peut être consommé en N jours
//     (10 = remplir vite : jusqu'à 1/10 du mois par jour ; 0 = étaler sur le mois)
// Plafond absolu de sécurité : 20 000 requêtes/mois (~665 $ US), quoi qu'on saisisse.
const GOOGLE_PLAFOND_ABSOLU = 20000;
const GOOGLE_USAGE_FILE = path.join(DATA_DIR, 'google-usage.json');
const GOOGLE_CONFIG_FILE = path.join(DATA_DIR, 'google-config.json');
function googleConfig() {
  let c = {};
  try { c = JSON.parse(readFileSync(GOOGLE_CONFIG_FILE, 'utf8')); } catch { /* défauts */ }
  const plafondMensuel = Math.min(
    GOOGLE_PLAFOND_ABSOLU,
    Math.max(0, Number(c.plafondMensuel ?? process.env.GOOGLE_PLAFOND_MENSUEL) || 1000)
  );
  const joursRemplissage = Math.max(0, Math.round(Number(c.joursRemplissage) || 0));
  // campagnes : si la liste n'est pas vide, SEULES ces campagnes utilisent Google
  // (les autres passent par OpenStreetMap). Décision de Joel, 27 nov. 2026 :
  // la part gratuite va à l'auto de Québec et de Gatineau, que le web ne trouve pas.
  const campagnes = Array.isArray(c.campagnes) ? c.campagnes.map(String) : [];
  return { plafondMensuel, joursRemplissage, campagnes };
}
function googlePermis() {
  const { campagnes } = googleConfig();
  return !campagnes.length || campagnes.includes(currentCampaign());
}
function googleUsage() {
  const now = new Date();
  const mois = todayStr().slice(0, 7);
  const { plafondMensuel, joursRemplissage } = googleConfig();
  let u = {};
  try { u = JSON.parse(readFileSync(GOOGLE_USAGE_FILE, 'utf8')); } catch { /* premier usage */ }
  if (u.mois !== mois) u = { mois, total: 0, jour: '', jourTotal: 0 };
  if (u.jour !== todayStr()) { u.jour = todayStr(); u.jourTotal = 0; }
  const joursDuMois = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const partJour = Math.ceil(plafondMensuel / (joursRemplissage || joursDuMois));
  // Mode URGENCE : une campagne à court de contacts peut dépenser Google AU-DELÀ
  // de la part du jour (jusqu'au plafond MENSUEL), pour se refaire une réserve.
  // Hors urgence (affichage des coûts, etc.), comportement inchangé.
  const dispoJour = harvestUrgent ? (plafondMensuel - u.total) : (partJour - u.jourTotal);
  const restant = Math.max(0, Math.min(plafondMensuel - u.total, dispoJour));
  return { u, plafondMensuel, joursRemplissage, partJour, restant, urgence: harvestUrgent };
}
// Réserve UNE requête Google. Faux = plafond atteint (aucune requête envoyée).
function googleReserver() {
  const g = googleUsage();
  if (g.restant <= 0) return false;
  g.u.total++;
  g.u.jourTotal++;
  try { writeFileSync(GOOGLE_USAGE_FILE, JSON.stringify(g.u)); } catch { /* compté en mémoire quand même */ }
  googleSearchCount++;
  return true;
}

// Journal d'événements notables (ratissage d'urgence, etc.) — lu par SIMA pour
// afficher une notification. Liste roulante, hors dépôt (data/).
const EVENEMENTS_FILE = path.join(DATA_DIR, 'evenements.json');
function lireEvenements() {
  try { return JSON.parse(readFileSync(EVENEMENTS_FILE, 'utf8')); } catch { return []; }
}
function enregistrerEvenement(type, message) {
  let liste = lireEvenements();
  liste.push({ at: new Date().toISOString(), type, message });
  if (liste.length > 200) liste = liste.slice(-200);
  try { writeFileSync(EVENEMENTS_FILE, JSON.stringify(liste)); } catch { /* réessaiera */ }
}

// Recherche via Google Places (plus complet — nécessite une clé Google)
async function googlePlacesGarages(lat, lon, radiusKm, apiKey, search) {
  const rKm = Number(radiusKm) || 15;
  const url = 'https://places.googleapis.com/v1/places:searchText';
  const fieldMask =
    'places.displayName,places.websiteUri,places.formattedAddress,places.nationalPhoneNumber,' +
    'places.internationalPhoneNumber,places.location,places.addressComponents,nextPageToken';
  const queries =
    search && Array.isArray(search.queries) && search.queries.length
      ? search.queries
      : GARAGE_QUERIES;
  const includedType = search && 'includedType' in search ? search.includedType : 'car_repair';

  // Quadrillage : une seule requête plafonne à ~60 résultats. En interrogeant
  // plusieurs points (centre + couronne), on couvre toute la zone et on trouve
  // beaucoup plus de garages.
  const points = [{ lat, lon }];
  let subRadius = Math.round(rKm * 1000);
  if (rKm > 8) {
    const n = rKm > 20 ? 5 : 3;
    const ringKm = rKm * 0.6;
    subRadius = Math.round(rKm * 0.55 * 1000);
    for (let i = 0; i < n; i++) {
      const ang = (2 * Math.PI * i) / n;
      const dLat = (ringKm / 111) * Math.cos(ang);
      const dLon = (ringKm / (111 * Math.cos((lat * Math.PI) / 180))) * Math.sin(ang);
      points.push({ lat: lat + dLat, lon: lon + dLon });
    }
  }
  subRadius = Math.min(50000, Math.max(1500, subRadius));

  const byKey = new Map();
  quadrillage: for (const pt of points) {
    for (const q of queries) {
      let pageToken;
      for (let page = 0; page < 1; page++) {
        const body = {
          textQuery: q,
          languageCode: 'fr',
          regionCode: 'CA',
          pageSize: 20,
          locationBias: { circle: { center: { latitude: pt.lat, longitude: pt.lon }, radius: subRadius } },
        };
        if (includedType) body.includedType = includedType;
        if (pageToken) body.pageToken = pageToken;
        // Plafond atteint en cours de zone : on garde ce qui est déjà trouvé.
        if (!googleReserver()) break quadrillage;
        const r = await fetchWithTimeout(
          url,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Goog-Api-Key': apiKey,
              'X-Goog-FieldMask': fieldMask,
            },
            body: JSON.stringify(body),
          },
          20000
        );
        if (!r.ok) {
          const t = await r.text().catch(() => '');
          // Limite quotidienne Google atteinte → message clair
          if (r.status === 429) {
            throw new Error(
              'Limite quotidienne Google atteinte. La recherche Google repart demain (les quotas se réinitialisent chaque nuit). En attendant, tu peux décocher la clé pour utiliser la recherche gratuite.'
            );
          }
          // Problème de clé/config → on arrête net et on prévient
          if (r.status === 400 || r.status === 401 || r.status === 403) {
            throw new Error('Google Places ' + r.status + (t ? ' — ' + t.slice(0, 250) : ''));
          }
          break; // autre erreur ponctuelle : on passe au point suivant
        }
        const j = await r.json();
        for (const pl of j.places || []) {
          const key = (pl.websiteUri || '') + '|' + (pl.displayName?.text || '') + '|' + (pl.formattedAddress || '');
          if (!byKey.has(key)) byKey.set(key, pl);
        }
      }
    }
  }
  return [...byKey.values()].map((pl) => {
    const comps = pl.addressComponents || [];
    const city = (comps.find((c) => (c.types || []).includes('locality')) || {}).longText || '';
    return {
      name: pl.displayName?.text || 'Garage',
      email: '',
      website: pl.websiteUri || '',
      phone: pl.nationalPhoneNumber || pl.internationalPhoneNumber || '',
      city,
      address: pl.formattedAddress || '',
      lat: pl.location?.latitude,
      lon: pl.location?.longitude,
    };
  });
}

async function searchGaragesGoogle(zone, opts = {}, apiKey) {
  const geo = await geocode(zone.trim());
  // Campagnes « entreprises » : les recherches de LEUR niche, pas la liste
  // mélangée MOTEURS_QUERIES (sinon Commerces récolte des entrepreneurs, etc.).
  const niche = isBusinessCampaign() ? campaignNiche() : null;
  const search = niche && NICHE_QUERIES[niche] ? { queries: NICHE_QUERIES[niche], includedType: '' } : opts.search;
  const raw = await googlePlacesGarages(geo.lat, geo.lon, Number(opts.radiusKm) || 15, apiKey, search);
  const r = await postProcessGarages(raw, zone.trim(), opts);
  return { zone: zone.trim(), center: geo, ...r, source: 'Google' };
}

// Aiguilleur : Google si une clé est configurée, sinon OpenStreetMap
async function searchGarages(zone, opts = {}) {
  const settings = await load('settings');
  const key = settings.googleApiKey && String(settings.googleApiKey).trim();
  const withSearch = { ...opts, search: opts.search || settings.auto?.search };
  // Google seulement s'il reste de la part gratuite du jour ; sinon OpenStreetMap.
  if (key && googlePermis() && googleUsage().restant > 0) return searchGaragesGoogle(zone, withSearch, key);
  return searchGaragesOSM(zone, withSearch);
}

// Ne garde que les adresses dont le domaine peut RECEVOIR du courriel (a un MX) —
// évite d'ajouter des adresses invalides qui rebondiraient et abîmeraient la
// réputation. Résultat mis en cache par domaine (une seule vérif DNS par domaine).
const mxCache = new Map();
async function domainDeliverable(domain) {
  if (!domain) return false;
  if (mxCache.has(domain)) return mxCache.get(domain);
  let ok = false;
  try {
    ok = (await dns.resolveMx(domain)).length > 0;
  } catch {
    ok = false;
  }
  mxCache.set(domain, ok);
  return ok;
}
// Comme domainDeliverable, mais distingue un verdict SÛR (« ce domaine n'a pas
// de serveur de courriel ») d'une panne DNS passagère. On ne marque jamais un
// contact « invalide » sur un simple échec de résolution : ce serait perdre un
// bon contact à cause d'un SERVFAIL de trois secondes.
async function verdictMx(domain) {
  if (!domain) return 'sans-mx';
  if (mxCache.has(domain)) return mxCache.get(domain) ? 'ok' : 'sans-mx';
  try {
    const ok = (await dns.resolveMx(domain)).length > 0;
    mxCache.set(domain, ok);
    return ok ? 'ok' : 'sans-mx';
  } catch (e) {
    const code = e && e.code;
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'NXDOMAIN') {
      mxCache.set(domain, false); // le domaine n'existe pas → verdict sûr
      return 'sans-mx';
    }
    return 'inconnu'; // timeout, SERVFAIL… on n'en conclut rien, on laisse passer
  }
}

// ---------------------------------------------------------------------------
//  Vérification d'adresse en TEMPS RÉEL — MillionVerifier
//  Le MX ne voit que le DOMAINE : gmail.com existe toujours, mais la BOÎTE
//  « jean@gmail.com » peut être morte → rebond. MillionVerifier teste la boîte
//  elle-même (ce que le MX ne peut pas faire) : c'est ça qui fait tomber les
//  rebonds sous 2 % et laisse les boîtes monter à 50/jour toutes seules.
//  • Clé rangée HORS DÉPÔT dans data/millionverifier.json (jamais sur GitHub).
//  • Appelée seulement au moment d'ENVOYER → on ne paie que les adresses qu'on
//    contacte vraiment, pas les milliers en réserve.
//  • Résultat mis en CACHE sur le contact (c.mvVerdict) → une adresse n'est
//    jamais revérifiée, donc jamais repayée.
//  • En panne (réseau, crédits épuisés) : « inconnu » → on NE BLOQUE PAS, on
//    laisse l'envoi se faire comme avant. Jamais de bon contact perdu à tort.
//  • Dormant tant qu'aucune clé active n'est présente : comportement inchangé.
// ---------------------------------------------------------------------------
const MV_FILE = path.join(DATA_DIR, 'millionverifier.json');
function lireMvConfig() {
  try { return JSON.parse(readFileSync(MV_FILE, 'utf8')); } catch { return {}; }
}
function mvActif() {
  const c = lireMvConfig();
  return !!(c.actif && c.apiKey);
}
const mvCache = new Map(); // email → verdict, pour la durée du process
// GET JSON via le module https de Node. On n'utilise PAS fetch ici : l'API
// MillionVerifier déclenche une AssertionError d'undici (« false == true » dans
// Parser.finish) à la fin de la connexion, émise hors de la chaîne await donc
// non rattrapable par try/catch. Le module https, lui, termine proprement.
function mvGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, (r) => {
      let data = '';
      r.setEncoding('utf8');
      r.on('data', (ch) => { data += ch; });
      r.on('end', () => { try { resolve(JSON.parse(data)); } catch (err) { reject(err); } });
      r.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 15000, () => { req.destroy(new Error('timeout')); });
  });
}
// Verdicts : 'valide' | 'invalide' | 'risque' | 'inconnu' | 'off'
async function verifierAdresse(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) return 'invalide';
  if (mvCache.has(e)) return mvCache.get(e);
  const cfg = lireMvConfig();
  if (!cfg.actif || !cfg.apiKey) return 'off';
  let verdict = 'inconnu';
  try {
    const url = 'https://api.millionverifier.com/api/v3/?api=' + encodeURIComponent(cfg.apiKey)
      + '&email=' + encodeURIComponent(e) + '&timeout=10';
    const j = await mvGetJson(url, 15000);
    const result = String(j.result || '').toLowerCase();
    if (result === 'ok') verdict = 'valide';
    else if (result === 'invalid' || result === 'disposable') verdict = 'invalide';
    else if (result === 'catch_all' || result === 'unknown') verdict = 'risque'; // ambigu → on laisse passer
    else verdict = 'inconnu'; // error, crédits épuisés… → on ne bloque pas
  } catch { verdict = 'inconnu'; } // panne réseau/API → fail open
  mvCache.set(e, verdict);
  return verdict;
}
// Solde de crédits (pour l'interface). Ne révèle JAMAIS la clé.
async function mvCredits() {
  const cfg = lireMvConfig();
  if (!cfg.apiKey) return null;
  try {
    const j = await mvGetJson('https://api.millionverifier.com/api/v3/credits?api=' + encodeURIComponent(cfg.apiKey), 10000);
    return Number(j.credits);
  } catch { return null; }
}

async function keepDeliverable(items) {
  const out = [];
  for (const it of items) {
    const email = (it.email || '').trim().toLowerCase();
    const domain = email.split('@')[1];
    if (domain && (await domainDeliverable(domain))) out.push(it);
  }
  return out;
}

// Enregistre le total de contacts du jour (un point par jour) pour tracer la
// courbe de croissance. Met à jour l'entrée du jour si elle existe déjà.
function recordDailyCount(settings, total, added) {
  settings.history = Array.isArray(settings.history) ? settings.history : [];
  const today = todayStr();
  const last = settings.history[settings.history.length - 1];
  if (last && last.date === today) {
    last.total = total;
    last.added = (last.added || 0) + (added || 0);
  } else {
    settings.history.push({ date: today, total, added: added || 0 });
  }
  if (settings.history.length > 400) settings.history = settings.history.slice(-400);
}

// Ajoute des garages à la liste de contacts (dédoublonnage par courriel). Mute `contacts`.
function importItems(items, contacts) {
  const byEmail = new Map(contacts.filter((c) => c.email).map((c) => [c.email, c]));
  let added = 0,
    skipped = 0;
  for (const it of items) {
    const email = (it.email || '').trim().toLowerCase();
    if (!email || byEmail.has(email)) {
      skipped++;
      continue;
    }
    const c = {
      id: randomUUID(),
      name: it.name || '',
      email,
      phone: it.phone || '',
      website: it.website || '',
      city: it.city || '',
      zone: it.zone || '',
      address: it.address || '',
      source: it.emailSource === 'site' ? 'site web' : 'annuaire',
      status: 'nouveau',
      notes: '',
      addedAt: new Date().toISOString(),
    };
    contacts.push(c);
    byEmail.set(email, c);
    added++;
  }
  return { added, skipped };
}

// Envoie le courriel à une liste de contacts déjà plafonnée. Mute `sends` et `contacts`.
// Erreur SMTP « fatale » : inutile d'insister sur les 49 contacts suivants, le
// compte est bloqué / les identifiants sont refusés / le serveur est injoignable.
// Insister ne fait qu'aggraver le blocage (ex. « too many AUTH commands »).
const FATAL_SMTP_RE =
  /outbound sending is disabled|sending is disabled|too many auth|invalid login|authentication failed|missing credentials|\b535\b|\b554 5\.7\.1\b|EAUTH|ECONNREFUSED|ENOTFOUND|ENETUNREACH|ETIMEDOUT|ECONNRESET/i;
function isFatalSmtpError(e) {
  return FATAL_SMTP_RE.test(String((e && e.message) || e || ''));
}
// Refus DÉFINITIF du destinataire (adresse mal formée, boîte inexistante) :
// réessayer ne sert à rien. Avant, le contact restait « nouveau », repassait en
// tête de file chaque matin et échouait 3 fois par jour (« 501 5.1.3 Bad
// recipient address syntax » tous les jours ouvrables depuis fin septembre).
const DESTINATAIRE_REFUSE_RE =
  /\b5\.1\.[0-9]\b|bad recipient|all recipients were rejected|user unknown|no such user|mailbox (unavailable|not found)|recipient address rejected/i;
function isRecipientRejected(e) {
  const m = String((e && e.message) || e || '');
  return !isFatalSmtpError(e) && DESTINATAIRE_REFUSE_RE.test(m);
}

async function deliverToContacts(settings, tpl, targets, sends, contacts, reprise = false) {
  const transport = makeTransport(settings);
  const fromLine = settings.from.name
    ? `"${settings.from.name}" <${settings.from.email}>`
    : settings.from.email;

  // ANTI-DOUBLON : jamais deux fois le MÊME modèle au même garage.
  // On mémorise les couples (garage + modèle) déjà envoyés avec succès.
  const alreadySent = new Set(
    sends
      .filter((s) => s.status === 'ok' && s.templateId === tpl.id && s.contactId)
      // Re-relance voulue : le même modèle peut resservir après RERELANCE_JOURS.
      .filter((s) => !reprise || Date.now() - new Date(s.at).getTime() < RERELANCE_JOURS * 86400000)
      .map((s) => s.contactId)
  );

  const results = [];
  let skippedDuplicate = 0;
  let skippedInvalid = 0;
  let skippedNoMx = 0; // domaine sans serveur de courriel → écarté sans envoi
  let skippedMv = 0; // boîte morte détectée par MillionVerifier → écartée sans envoi
  let rejetes = 0; // adresses refusées par le serveur (5.1.x) → marquées invalides
  let fatal = ''; // message de l'erreur fatale qui a interrompu le lot (vide = aucun)
  for (let i = 0; i < targets.length; i++) {
    const c = targets[i];
    if (c.status === 'invalide') {
      skippedInvalid++;
      continue; // mauvaise adresse (a rebondi) → jamais d'envoi
    }
    if (alreadySent.has(c.id)) {
      skippedDuplicate++;
      continue; // ce garage a déjà reçu ce modèle → on ne renvoie pas
    }
    // MX avant l'envoi. Les contacts accumulés AVANT l'ajout du filtre à
    // l'import n'ont jamais été vérifiés : leur domaine peut avoir disparu.
    // Un rebond coûte cher en réputation — bien plus qu'un contact perdu.
    const verdict = await verdictMx(String(c.email || '').split('@')[1]);
    if (verdict === 'sans-mx') {
      const k = contacts.findIndex((x) => x.id === c.id);
      if (k >= 0) contacts[k].status = 'invalide';
      skippedNoMx++;
      continue;
    }
    // Vérification de la BOÎTE (MillionVerifier). Uniquement si la clé est active
    // ET si ce contact n'a jamais été vérifié (cache → jamais repayé). Le MX est
    // déjà passé : on ne dépense un crédit que sur une adresse vraiment envoyable.
    if (mvActif() && !c.mvVerdict) {
      const vd = await verifierAdresse(c.email);
      const k = contacts.findIndex((x) => x.id === c.id);
      if (vd === 'invalide') {
        if (k >= 0) { contacts[k].status = 'invalide'; contacts[k].mvVerdict = vd; contacts[k].mvLe = todayStr(); }
        skippedMv++;
        continue; // boîte morte → jamais d'envoi (c'est ça qui tue les rebonds)
      }
      if (vd !== 'off' && k >= 0) { contacts[k].mvVerdict = vd; contacts[k].mvLe = todayStr(); }
    }
    const subject = renderTemplate(tpl.subject, c);
    const text = buildEmailBody(renderTemplate(tpl.body, c), settings);
    const rec = {
      id: randomUUID(),
      contactId: c.id,
      templateId: tpl.id, // pour reconnaître ce qui a déjà été envoyé
      to: c.email,
      name: c.name,
      zone: c.zone || c.city || '',
      subject,
      status: 'ok',
      error: '',
      at: new Date().toISOString(),
      boite: String(settings.smtp?.user || '').trim().toLowerCase(), // boîte qui envoie (principale ou renfort)
    };
    // Envoi avec REPRISE automatique : si ça échoue (ex. petit blip du tunnel
    // relais SIMA), on réessaie jusqu'à 3 fois avec une courte pause avant
    // d'abandonner. Évite les 9/10 quand une connexion saute.
    for (let essai = 1; essai <= 3; essai++) {
      try {
        const info = await transport.sendMail({ from: fromLine, to: c.email, subject, text });
        rec.messageId = info.messageId || '';
        rec.status = 'ok';
        rec.error = '';
        const idx = contacts.findIndex((x) => x.id === c.id);
        if (idx >= 0 && contacts[idx].status === 'nouveau') contacts[idx].status = 'contacté';
        break;
      } catch (e) {
        rec.status = 'erreur';
        rec.error = e.message;
        if (isFatalSmtpError(e)) {
          fatal = e.message;
          break; // pas de 2e ni 3e essai : le compte est bloqué ou refusé
        }
        if (isRecipientRejected(e)) {
          // Adresse refusée pour de bon → mise à l'écart, plus jamais retentée.
          const k = contacts.findIndex((x) => x.id === c.id);
          if (k >= 0) contacts[k].status = 'invalide';
          rejetes++;
          break;
        }
        if (essai < 3) await sleep(2500); // pause avant de réessayer
      }
    }
    if (rec.status === 'ok') alreadySent.add(c.id); // évite un doublon dans le même lot
    results.push(rec);
    sends.push(rec);
    if (fatal) {
      // ARRÊT DU LOT : on n'essaie pas les contacts suivants, ils restent
      // « nouveau » et partiront quand le compte sera rétabli.
      console.log(`  ⛔  Lot interrompu après ${results.length} tentative(s) — erreur fatale SMTP : ${fatal}`);
      break;
    }
    if (i < targets.length - 1 && settings.sendDelayMs > 0) {
      await sleep(Number(settings.sendDelayMs) || 0);
    }
  }
  return { results, skippedDuplicate, skippedInvalid, skippedNoMx, skippedMv, rejetes, fatal };
}

// ---------------------------------------------------------------------------
//  Automatisation quotidienne — DEUX phases SÉPARÉES, dans cet ordre :
//    1) ENVOI    (runSendOnce)   : RAPIDE (SMTP seulement). Tourne pour les 13
//       campagnes AVANT tout ratissage, pour qu'aucune ne reste à 0 le matin.
//    2) RATISSAGE (runHarvestOnce): LENT (Google/OSM). Tourne ENSUITE, sans
//       jamais retarder l'envoi. Le verrou `autoBusy` ne protège QUE le ratissage
//       (partie qui sature le CPU) ; l'envoi n'est donc plus jamais bloqué par lui.
// ---------------------------------------------------------------------------
let autoBusy = false;

// --- Phase 1 : ENVOI du lot quotidien (nouveaux + relances) ----------------
// RE-RELANCES (18 déc. 2026, Joel : les jours sans contact neuf, « relance ceux qui ont
// déjà été relancés avec un courriel de relance »). Un contact qui a fini sa série de
// relances en reçoit une autre, seulement quand il ne reste AUCUN contact neuf, après
// 30 jours de silence au moins, et jamais plus de 6 relances en tout (les plaintes de
// pourriel feraient bloquer les boîtes).
const RERELANCE_JOURS = 30;
const RELANCES_MAX = 6;

// Contacts à relancer, les plus anciens d'abord. Avec `boite`, seulement ceux
// dont le DERNIER courriel est parti de cette boîte (une relance vient toujours
// du même expéditeur que le premier courriel). `reprises` = re-relances seulement.
function ciblesRelances(contacts, sends, templates, auto, boite, principale, reprises = false) {
  const relTpls = templates.filter((t) => /relance/i.test(t.name || ''));
  if (!relTpls.length) return [];
  const delaiMs = (reprises ? RERELANCE_JOURS : Math.max(0, Number(auto.relanceDelaiJours ?? 3))) * 86400000;
  const now = Date.now();
  const finis = new Set(['nouveau', 'répondu', 'invalide', 'partenaire']);
  const pasMicrosoft = horsMicrosoft();
  const parContact = new Map();
  for (const s of sends) {
    if (s.status !== 'ok' || !s.contactId) continue;
    if (!parContact.has(s.contactId)) parContact.set(s.contactId, []);
    parContact.get(s.contactId).push(s);
  }
  const cibles = [];
  for (const c of contacts) {
    if (!c.email || finis.has(c.status)) continue; // pas contacté, ou terminé
    if (c.segment === 'desabonne' || c.segment === 'pas-interesse') continue; // jamais un refus
    if (!pasMicrosoft(c)) continue; // hotmail/outlook/live mis de côté
    const envois = parContact.get(c.id) || [];
    const nb = envois.length;
    if (nb < 1) continue; // pas contacté
    let relTpl;
    if (reprises) {
      if (nb <= relTpls.length || nb > RELANCES_MAX) continue; // série pas finie, ou maximum atteint
      relTpl = relTpls[(nb - 1) % relTpls.length]; // la série recommence au premier modèle
    } else {
      if (nb > relTpls.length) continue; // relances finies
      relTpl = relTpls[nb - 1]; // 1 courriel reçu → 1re relance, etc.
      if (!relTpl || envois.some((s) => s.templateId === relTpl.id)) continue;
    }
    let der = envois[0];
    for (const s of envois) if (new Date(s.at).getTime() > new Date(der.at).getTime()) der = s;
    const dernier = new Date(der.at).getTime();
    if (now - dernier < delaiMs) continue; // trop tôt pour relancer ce contact
    if (boite && boiteDuSend(der, principale) !== boite) continue; // joint par une autre boîte
    cibles.push({ c, relTpl, dernier });
  }
  cibles.sort((a, b) => a.dernier - b.dernier);
  return cibles;
}

// Une boîte de RENFORT envoie pour la campagne courante : contacts neufs, ou
// (mode « relances ») les relances des contacts qu'elle a elle-même joints.
// Mêmes modèles, même signature, mêmes vérifications que la boîte principale ;
// seuls l'expéditeur et le compte SMTP changent.
async function envoyerParRenfort(b, max, relancesSeulement = false, reprises = false) {
  const settings = await load('settings');
  const auto = settings.auto || {};
  const templates = await load('templates');
  const tpl = templates.find((t) => t.id === auto.templateId) || templates[0];
  if (!tpl || max <= 0) return { ok: 0, tentes: 0, fatal: '' };
  const contacts = await load('contacts');
  const sends = await load('sends');
  const user = String(b.user).trim().toLowerCase();
  const principale = String(settings.smtp?.user || '').trim().toLowerCase();
  const sb = {
    ...settings,
    smtp: { ...settings.smtp, user: b.user, pass: b.pass, ...(b.host ? { host: b.host, port: Number(b.port) || 587, secure: !!b.secure } : {}) },
    from: { ...settings.from, email: b.user },
  };
  let ok = 0, tentes = 0, fatal = '', touche = false;
  if (!relancesSeulement) {
    const pasMicrosoft = horsMicrosoft();
    const cibles = contacts.filter((c) => c.email && c.status === 'nouveau' && c.segment !== 'desabonne' && pasMicrosoft(c)).slice(0, max);
    if (cibles.length) {
      touche = true;
      const out = await deliverToContacts(sb, tpl, cibles, sends, contacts);
      ok += out.results.filter((r) => r.status === 'ok').length;
      tentes += out.results.length - (out.rejetes || 0);
      fatal = out.fatal || '';
    }
  } else {
    const parTpl = new Map();
    for (const x of ciblesRelances(contacts, sends, templates, auto, user, principale, reprises).slice(0, max)) {
      if (!parTpl.has(x.relTpl.id)) parTpl.set(x.relTpl.id, { tpl: x.relTpl, cs: [] });
      parTpl.get(x.relTpl.id).cs.push(x.c);
    }
    for (const grp of parTpl.values()) {
      touche = true;
      const out = await deliverToContacts(sb, grp.tpl, grp.cs, sends, contacts, reprises);
      ok += out.results.filter((r) => r.status === 'ok').length;
      tentes += out.results.length - (out.rejetes || 0);
      if (out.fatal) { fatal = out.fatal; break; }
    }
  }
  if (touche) {
    await save('sends', sends);
    await save('contacts', contacts);
  }
  return { ok, tentes, fatal };
}

// Lot quotidien des boîtes de RENFORT (après le lot normal des campagnes, dans
// le même passage). Une fois par jour et par boîte, en semaine, à partir de 8 h.
// Chaque boîte vide son quota dans la campagne active qui a le plus de contacts
// neufs, puis relance ses propres contacts s'il lui reste du quota.
// Une erreur fatale (compte bloqué, mot de passe refusé) met LA BOÎTE en pause,
// pas la campagne.
async function runRenfortOnce() {
  const actives = lireRenfort().boites.filter((b) => b.user && b.pass && !b.pause && b.dernierLot !== todayStr());
  if (!actives.length) return { skipped: 'rien-a-faire' };
  const now = new Date();
  if (now.getDay() === 0 || now.getDay() === 6) return { skipped: 'weekend' };
  if (now.getHours() < 8) return { skipped: 'before-hour' };
  // Campagnes qui ont fait leur lot aujourd'hui (donc actives, pas en pause).
  const enMarche = [];
  for (const c of CAMPAIGNS) {
    const a = (await campaignCtx.run(c.id, () => load('settings'))).auto || {};
    if (a.enabled && !a.findOnly && a.lastSendDate === todayStr()) enMarche.push(c);
  }
  if (!enMarche.length) return { skipped: 'aucune-campagne-partie' };
  const bilan = { boites: 0, envoyes: 0, relances: 0, pauses: 0 };
  for (const b of actives) {
    const user = String(b.user).trim().toLowerCase();
    let reste = Math.max(0, capRenfort(b) - (await envoyesAujParBoite(user, null)));
    let envoyes = 0, relances = 0, fatal = '';
    let aSec = false; // plus un seul contact neuf dans les campagnes en marche
    for (let tour = 0; tour < 3 && reste > 0 && !fatal; tour++) {
      let cible = null;
      for (const c of enMarche) {
        const cs = await campaignCtx.run(c.id, () => load('contacts'));
        const n = cs.filter((x) => x.email && x.status === 'nouveau' && x.segment !== 'desabonne').filter(horsMicrosoft()).length;
        if (n > 0 && (!cible || n > cible.n)) cible = { c, n };
      }
      if (!cible) { aSec = true; break; }
      const r = await campaignCtx.run(cible.c.id, () => envoyerParRenfort(b, reste));
      envoyes += r.ok;
      reste -= r.ok;
      fatal = r.fatal || '';
      if (!r.tentes) break; // rien d'envoyable dans cette campagne (adresses écartées) : on n'insiste pas
    }
    // Relances normales partout d'abord ; puis, à sec seulement, les re-relances.
    for (const reprises of aSec ? [false, true] : [false]) {
      for (const c of enMarche) {
        if (reste <= 0 || fatal) break;
        const r = await campaignCtx.run(c.id, () => envoyerParRenfort(b, reste, true, reprises));
        relances += r.ok;
        reste -= r.ok;
        fatal = r.fatal || '';
      }
    }
    const champs = { dernierLot: todayStr(), dernierResultat: { le: todayStr(), envoyes, relances } };
    if (fatal) {
      champs.pause = { at: new Date().toISOString(), raison: fatal.slice(0, 200) };
      bilan.pauses++;
      console.log(`  ⏸️  Boîte de renfort ${user} mise en pause : ${fatal}`);
      try { await notifyCampaignProblem(CAMPAIGNS[0], `La boîte de renfort ${user} est mise en pause : ${fatal}. Corrige-la puis clique « Reprendre » dans Réglages → Boîtes de renfort.`); } catch { /* alerte impossible */ }
    }
    majRenfort(user, champs);
    bilan.boites++;
    bilan.envoyes += envoyes;
    bilan.relances += relances;
  }
  return bilan;
}

async function runSendOnce(force = false) {
  let settings = await load('settings');
  // REPRISE PLANIFIÉE : une campagne en pause (findOnly) peut porter une date
  // `auto.repriseLe` (AAAA-MM-JJ). Ce jour-là, elle se réactive d'elle-même avec
  // un réchauffement qui repart de 10/jour. Sert à relancer les campagnes une à
  // une, à l'avance, sans qu'on ait à revenir le faire à la main.
  const ar = settings.auto || {};
  if (ar.repriseLe && ar.findOnly && todayStr() >= ar.repriseLe) {
    const frais = await load('settings');
    frais.auto = {
      ...(frais.auto || {}),
      enabled: true,
      findOnly: false,
      echecsTotauxConsecutifs: 0,
      pauseAuto: null,
      repriseFaite: frais.auto.repriseLe,
      repriseLe: null,
    };
    frais.warmup = { ...(frais.warmup || {}), enabled: true, startDate: todayStr() };
    await save('settings', frais);
    console.log(`  ▶️  [${currentCampaign()}] Reprise planifiée : envoi réactivé (réchauffement depuis 10/jour)`);
    settings = frais;
  }
  const auto = settings.auto || {};
  if (!force && !auto.enabled) return { skipped: 'disabled' };
  if (!force && auto.lastSendDate === todayStr()) return { skipped: 'sent-today' };
  const sendHour = Number(auto.sendHour ?? 8);
  if (!force && new Date().getHours() < sendHour) return { skipped: 'before-hour' };
  const dow = new Date().getDay(); // 0=dim, 6=sam
  if (!force && (auto.weekdaysOnly ?? true) && (dow === 0 || dow === 6)) return { skipped: 'weekend' };
  if (auto.findOnly) return { skipped: 'find-only' };

  const templates = await load('templates');
  const tpl = templates.find((t) => t.id === auto.templateId) || templates[0];
  if (!tpl) return { skipped: 'no-template' };

  const contacts = await load('contacts');
  const sends = await load('sends');
  const wu = warmupInfo(settings, sends);
  // Boîte PRINCIPALE de la campagne. Les envois des boîtes de renfort ne comptent
  // pas dans son quota (elles ont le leur, voir runRenfortOnce).
  const boite = String(settings.smtp?.user || '').trim().toLowerCase();
  let remaining = wu.enabled
    ? wu.remaining
    : Math.max(0, quotaQuotidien(auto) - countSentToday(sends, boite, boite));
  // Plafond PAR BOÎTE, toutes campagnes confondues : plusieurs campagnes peuvent
  // partager la même boîte d'envoi. Sans ce calcul, chacune envoyait ses 30 et
  // une même boîte atteignait 60 courriels par jour.
  if (boite) {
    const parAutres = await envoyesAujParBoite(boite, currentCampaign());
    remaining = Math.min(remaining, Math.max(0, palierBoite(boite) - parAutres - countSentToday(sends, boite, boite)));
  }

  // Jamais aux désabonnés : un contact « desabonne » est verrouillé en envoi,
  // même s'il est encore « nouveau » ou re-ratissé plus tard (demande de Joel, 9 nov 2026).
  const pasMicrosoft = horsMicrosoft(); // hotmail/outlook/live mis de côté (27 nov. 2026)
  const isNew = (c) => c.email && c.status === 'nouveau' && c.segment !== 'desabonne' && pasMicrosoft(c);
  // Part réservée aux RELANCES (7 déc. 2026, Joel : « relancer parfois les garages qui
  // n'ont pas répondu ») : auto.partRelances (0 à 0,8) du quota va aux relances quand il
  // y a des contacts à relancer, même s'il reste des nouveaux. 0 = ancien comportement.
  const partRel = Math.min(0.8, Math.max(0, Number(auto.partRelances || 0)));
  let reserveRel = 0;
  if (partRel > 0) {
    const nbRel = ciblesRelances(contacts, sends, templates, auto, boite, boite).length;
    reserveRel = Math.min(nbRel, Math.floor(remaining * partRel));
  }
  const targets = contacts.filter(isNew).slice(0, Math.max(0, remaining - reserveRel));
  let results = [];
  let fatal = '';
  let rejetes = 0; // adresses refusées : la faute du contact, pas de la boîte
  let ecarteesMv = 0; // boîtes mortes attrapées par MillionVerifier (jamais envoyées)
  if (targets.length) {
    const out = await deliverToContacts(settings, tpl, targets, sends, contacts);
    results = out.results;
    fatal = out.fatal || '';
    rejetes += out.rejetes || 0;
    ecarteesMv += out.skippedMv || 0;
  }
  const ok = results.filter((r) => r.status === 'ok').length;

  // === RELANCES ===
  // S'il reste du quota du jour après les NOUVEAUX contacts, on envoie des
  // RELANCES aux contacts déjà joints qui n'ont pas répondu (modèle « Relance »
  // différent, une seule fois chacun, avec un délai entre chaque). Ça garde
  // l'envoi productif quand une campagne n'a plus de nouveaux contacts.
  let relancesOk = 0, relancesTentes = 0;
  const resteQuota = Math.max(0, remaining - ok); // quota restant (envois réussis)
  if (resteQuota > 0 && !fatal) { // compte bloqué → pas de relances non plus
    const relTpls = templates.filter((t) => /relance/i.test(t.name || ''));
    if (relTpls.length) {
      // Seulement les contacts que la boîte PRINCIPALE a joints : ceux d'une boîte
      // de renfort sont relancés par elle (même expéditeur du début à la fin).
      const cibles = ciblesRelances(contacts, sends, templates, auto, boite, boite);
      // Plus aucun contact neuf : on complète avec ceux qui ont fini leur série.
      if (cibles.length < resteQuota && !contacts.some(isNew)) {
        for (const x of ciblesRelances(contacts, sends, templates, auto, boite, boite, true)) cibles.push({ ...x, reprise: true });
      }
      const parTpl = new Map();
      for (const x of cibles.slice(0, resteQuota)) {
        const cle = x.relTpl.id + (x.reprise ? '|reprise' : '');
        if (!parTpl.has(cle)) parTpl.set(cle, { tpl: x.relTpl, cs: [], reprise: !!x.reprise });
        parTpl.get(cle).cs.push(x.c);
      }
      for (const grp of parTpl.values()) {
        relancesTentes += grp.cs.length;
        const out = await deliverToContacts(settings, grp.tpl, grp.cs, sends, contacts, grp.reprise);
        relancesOk += out.results.filter((r) => r.status === 'ok').length;
        rejetes += out.rejetes || 0;
        ecarteesMv += out.skippedMv || 0;
        if (out.fatal) { fatal = out.fatal; break; }
      }
    }
  }

  // Notification : plus aucun garage « nouveau » → tous contactés → temps des relances
  let allContactedNotified = auto.allContactedNotified;
  const stillNew = contacts.filter(isNew).length;
  if (stillNew === 0 && contacts.length >= 25 && !allContactedNotified) {
    try {
      await notifyAllContacted(settings, contacts, await load('replies'));
      allContactedNotified = true;
    } catch { /* notification échouée, on réessaiera au prochain passage */ }
  } else if (stillNew > 0) {
    allContactedNotified = false;
  }

  // ÉCHEC TOTAL : on a TENTÉ des envois mais AUCUN n'a réussi (compte bloqué,
  // identifiants refusés, tunnel tombé…).
  // RÈGLE (depuis le 11 sept. 2026) : UN SEUL lot par jour, réussi ou non.
  // L'ancienne « auto-réparation » relançait un nouveau lot de 50 à chaque
  // passage de 15 min : des centaines de connexions refusées par heure, ce qui
  // a fait bloquer TOUT le compte Hostinger. Après 2 jours d'échec total
  // consécutifs, la campagne se met d'elle-même en pause (findOnly) et alerte.
  // Une adresse refusée (5.1.x) prouve que la boîte FONCTIONNE : elle ne compte
  // pas comme tentative échouée, sinon un seul mauvais contact pouvait mettre
  // toute la campagne en pause au bout de 2 jours.
  const tentes = results.length + relancesTentes - rejetes;
  const reussis = ok + relancesOk;
  const echecComplet = tentes > 0 && reussis === 0;

  const envoiResult = {
    at: new Date().toISOString(),
    sent: reussis,
    relances: relancesOk,
    failed: results.length - ok,
    template: tpl.name,
    echecComplet,
    boitesMortes: ecarteesMv || undefined, // adresses mortes écartées par MillionVerifier
    fatal: fatal || undefined,
  };
  await save('sends', sends);
  await save('contacts', contacts);
  // Sauvegarde SÛRE : relire la version COURANTE et n'écraser QUE nos champs
  // (l'utilisateur a pu changer un réglage pendant l'envoi).
  let pauseAuto = null;
  try {
    const frais = await load('settings');
    frais.auto = frais.auto || {};
    frais.auto.lastRunDate = todayStr(); // il a bien TENTÉ aujourd'hui (surveillance)
    frais.auto.lastSendDate = todayStr(); // un seul lot par jour, même en cas d'échec
    frais.auto.allContactedNotified = allContactedNotified;
    frais.auto.lastResult = { ...(frais.auto.lastResult || {}), ...envoiResult };
    if (echecComplet) {
      frais.auto.echecsTotauxConsecutifs = (Number(frais.auto.echecsTotauxConsecutifs) || 0) + 1;
      if (frais.auto.echecsTotauxConsecutifs >= 2) {
        frais.auto.findOnly = true; // PAUSE automatique de l'envoi (le ratissage continue)
        pauseAuto = {
          at: envoiResult.at,
          raison: `${frais.auto.echecsTotauxConsecutifs} échecs totaux consécutifs — ${fatal || 'aucun envoi réussi'}`,
        };
        frais.auto.pauseAuto = pauseAuto;
      }
    } else if (tentes > 0) {
      frais.auto.echecsTotauxConsecutifs = 0;
    }
    await save('settings', frais);
  } catch { /* on réessaiera au prochain passage */ }
  if (pauseAuto) {
    envoiResult.pauseAuto = pauseAuto;
    console.log(`  ⏸️  [${currentCampaign()}] Envoi mis en PAUSE automatiquement : ${pauseAuto.raison}`);
    try {
      const camp = CAMPAIGNS.find((x) => x.id === currentCampaign()) || { name: currentCampaign() };
      await notifyCampaignProblem(
        camp,
        `Envoi mis en PAUSE automatiquement (${pauseAuto.raison}). ` +
          'Corrige le compte courriel puis décoche « trouver seulement » dans Auto pour reprendre.'
      );
    } catch { /* alerte impossible (tout est bloqué) : le gardien SIMA prendra le relais */ }
  }
  return envoiResult;
}

// --- Phase 2 : RATISSAGE (accumulation de nouveaux contacts) ----------------
async function runHarvestOnce(force = false) {
  if (autoBusy) return { skipped: 'busy' };
  const settings = await load('settings');
  const auto = settings.auto || {};
  // Le ratissage tourne EN TOUT TEMPS, même quand l'envoi est en pause
  // (auto.enabled=false ou findOnly) : c'est justement pendant une pause qu'il
  // faut remplir la réserve. Avant, les campagnes coupées le 11 sept. 2026 ont
  // cessé de ratisser pendant un mois. Seul `auto.harvestOff` l'arrête.
  if (!force && auto.harvestOff) return { skipped: 'harvest-off' };
  if (!force && auto.lastHarvestDate === todayStr()) return { skipped: 'harvested-today' };
  const zones = Array.isArray(auto.zones) ? auto.zones.filter((z) => z && z.trim()) : [];
  if (!zones.length) return { skipped: 'no-zones' };

  autoBusy = true;
  try {
    const contacts = await load('contacts');
    // URGENCE : si cette campagne est à court de contacts frais, on DÉBRIDE Google
    // (dépense au-delà de la part du jour, jusqu'au plafond mensuel) pour la refaire.
    const reserveFraiche = contacts.filter((c) => c.email && c.status === 'nouveau').filter(horsMicrosoft()).length;
    const seuilUrgence = Number(auto.seuilReserveUrgence) || 100;
    const aUneCle = !!(settings.googleApiKey && String(settings.googleApiKey).trim());
    harvestUrgent = aUneCle && googlePermis() && reserveFraiche < seuilUrgence;
    // ACCUMULATION : chaque jour, on ratisse PLUSIEURS zones et on garde TOUS les
    // courriels trouvés (pour bâtir une grande réserve), en s'arrêtant proprement
    // si Google atteint sa limite quotidienne.
    const searched = [];
    let totalAdded = 0;
    let quotaHit = false;
    const perDay = Math.max(1, Math.min(zones.length, Number(auto.accumulateZonesPerDay ?? 4)));
    let zi = auto.zoneIndex || 0;
    for (let k = 0; k < perDay; k++) {
      const zone = zones[zi % zones.length];
      zi++;
      try {
        const { list } = await searchGarages(zone, {
          radiusKm: auto.radiusKm || 25,
          smallOnly: auto.smallOnly !== false,
          scrape: auto.scrape !== false,
        });
        const r = importItems(await keepDeliverable(list.filter((g) => g.email)), contacts);
        totalAdded += r.added;
        searched.push(`${zone} (+${r.added})`);
      } catch (e) {
        if (/quotidienne|429|RESOURCE_EXHAUSTED/i.test(e.message)) {
          quotaHit = true;
          searched.push(`${zone} (limite Google — reprend demain)`);
          break;
        }
        // On garde la raison : « (erreur) » seul ne permettait aucun diagnostic.
        searched.push(`${zone} (erreur : ${String(e.message || e).slice(0, 80)})`);
      }
    }
    settings.auto = settings.auto || {};
    settings.auto.zoneIndex = zi % zones.length;

    // « Région épuisée » : quand un tour complet de toutes les zones n'ajoute
    // plus AUCUN nouveau contact, on ÉLARGIT automatiquement le rayon (par
    // paliers de 8 km, jusqu'à 45 km) pour continuer à trouver des entreprises
    // dans les régions à faible densité (Québec, Gatineau).
    settings.auto.cycleAdded = (settings.auto.cycleAdded || 0) + totalAdded;
    settings.auto.cycleZonesDone = (settings.auto.cycleZonesDone || 0) + perDay;
    if (settings.auto.cycleZonesDone >= zones.length) {
      const cycleAdded = settings.auto.cycleAdded;
      settings.auto.cycleZonesDone = 0;
      settings.auto.cycleAdded = 0;
      if (cycleAdded === 0) {
        const cur = Number(settings.auto.radiusKm) || 12;
        const MAX_RAYON = 45;
        if (cur < MAX_RAYON) {
          settings.auto.radiusKm = Math.min(MAX_RAYON, cur + 8); // on élargit la zone
          settings.auto.harvestNotified = false;
          searched.push(`région épuisée → rayon élargi à ${settings.auto.radiusKm} km`);
        } else if (auto.findOnly && contacts.length >= 25 && !settings.auto.harvestNotified) {
          // Rayon maximal atteint et toujours rien de neuf → vraiment épuisé.
          try {
            await notifyHarvestComplete(settings, contacts);
          } catch {
            /* notification échouée, on réessaiera */
          }
          settings.auto.harvestNotified = true;
        }
      } else {
        settings.auto.harvestNotified = false;
      }
    }

    await save('contacts', contacts);
    // Sauvegarde SÛRE : relire la version COURANTE et n'écraser QUE nos champs.
    try {
      const frais = await load('settings');
      frais.auto = frais.auto || {};
      for (const k of ['zoneIndex', 'cycleAdded', 'cycleZonesDone', 'radiusKm', 'harvestNotified']) {
        frais.auto[k] = settings.auto[k];
      }
      frais.auto.lastHarvestDate = todayStr();
      frais.auto.lastResult = {
        ...(frais.auto.lastResult || {}),
        added: totalAdded,
        zonesSearched: searched,
        note: [
          `+${totalAdded} garages ajoutés à la réserve`,
          quotaHit ? 'limite Google atteinte (reprend demain)' : '',
        ].filter(Boolean).join(' · '),
      };
      recordDailyCount(frais, contacts.length, totalAdded); // historique sur la version fraîche
      // Ratissage d'URGENCE déclenché : on note l'événement pour SIMA (1×/jour/campagne).
      if (harvestUrgent && frais.auto.urgenceNotifiee !== todayStr()) {
        frais.auto.urgenceNotifiee = todayStr();
        const nomCamp = (CAMPAIGNS.find((x) => x.id === currentCampaign()) || {}).name || currentCampaign();
        enregistrerEvenement('ratissage-urgence',
          `« ${nomCamp} » à court de contacts (${reserveFraiche}) → ratissage Google boosté (+${totalAdded} ce passage).`);
        console.log(`  🚨  [${currentCampaign()}] Réserve basse (${reserveFraiche}) → Google débridé (+${totalAdded})`);
      }
      await save('settings', frais);
    } catch {
      recordDailyCount(settings, contacts.length, totalAdded);
      await save('settings', settings);
    }
    return { added: totalAdded, zonesSearched: searched };
  } catch (e) {
    return { error: e.message };
  } finally {
    autoBusy = false;
    harvestUrgent = false; // ne jamais laisser le mode urgence « collé » entre deux passages
  }
}

// ---------------------------------------------------------------------------
//  Entonnoir (funnel) : classe les leads par région et par stade
// ---------------------------------------------------------------------------
const FUNNEL_STAGES = [
  { key: 'nouveau', label: 'Nouveau', hint: '0 courriel' },
  { key: 'contacte1', label: '1er courriel', hint: '1 courriel envoyé' },
  { key: 'relance', label: 'Relancé', hint: '2 courriels' },
  { key: 'multi', label: 'Multi-relance', hint: '3 courriels ou +' },
  { key: 'repondu', label: 'A répondu', hint: 'réponse reçue' },
  { key: 'partenaire', label: 'Partenaire', hint: 'converti' },
  { key: 'invalide', label: 'Adresse invalide', hint: 'courriel qui a rebondi (mis à l\'écart)' },
];

function contactStage(contact, emailsSent) {
  if (contact.status === 'invalide') return 'invalide';
  if (contact.status === 'partenaire') return 'partenaire';
  if (contact.status === 'répondu') return 'repondu';
  if (emailsSent >= 3) return 'multi';
  if (emailsSent === 2) return 'relance';
  if (emailsSent === 1) return 'contacte1';
  return 'nouveau';
}

function buildFunnel(contacts, sends) {
  const sentByContact = {};
  for (const s of sends) {
    if (s.status === 'ok' && s.contactId)
      sentByContact[s.contactId] = (sentByContact[s.contactId] || 0) + 1;
  }
  const enriched = contacts.map((c) => {
    const emailsSent = sentByContact[c.id] || 0;
    return { ...c, emailsSent, stage: contactStage(c, emailsSent) };
  });
  const totals = {};
  for (const st of FUNNEL_STAGES) totals[st.key] = 0;
  const regionMap = {};
  for (const c of enriched) {
    const region = (c.zone || c.city || '—').trim() || '—';
    if (!regionMap[region]) {
      regionMap[region] = { region, total: 0, byStage: {} };
      for (const st of FUNNEL_STAGES) regionMap[region].byStage[st.key] = 0;
    }
    regionMap[region].byStage[c.stage]++;
    regionMap[region].total++;
    totals[c.stage]++;
  }
  return {
    stages: FUNNEL_STAGES,
    totals,
    regions: Object.values(regionMap).sort((a, b) => b.total - a.total),
    contacts: enriched,
  };
}

// ---------------------------------------------------------------------------
//  Classement des réponses : deux sortes de « non » (demande de Joel, 9 nov 2026),
//  parce qu'elles n'ont PAS les mêmes droits :
//   - REFUS FERME (désabonnement) : la personne retire son consentement. On ne
//     lui réécrit JAMAIS — ni relance, ni autre offre (loi C-28/CASL + la
//     réputation des boîtes d'envoi en dépend). → segment « desabonne » (verrouillé).
//   - REFUS MOU (« non merci, pas intéressé ») : un non du moment. On le garde,
//     on lui répond poliment, et on pourra le relancer en douceur plus tard. → « pas-interesse ».
//  Au niveau module : utilisés par checkReplies ET par le reclassement initial.
// On n'analyse QUE les mots de la personne, pas le fil cité en dessous : notre
// propre courriel (avec son pied « pour vous désabonner… ») s'y retrouve sinon
// et ferait passer presque tout le monde pour un désabonnement (bug du 9 nov :
// 201 faux désabonnés). premierBout coupe au début de la citation.
function premierBout(texte) {
  const t = String(texte || '').normalize('NFC');
  const seps = [
    /\n\s*>/,                          // lignes citées « > »
    /\nLe\s.{0,80}a\s+écrit\s*:/i,     // « Le … a écrit : »
    /\nOn\s.{0,80}\swrote\s*:/i,       // « On … wrote: »
    /\n-{2,}\s*Original Message\s*-{2,}/i,
    /\n\s*De\s*:/,                     // en-tête cité « De : »
    /\n\s*From\s*:/i,
    /\n\s*Envoyé\s*:/i,
    /\n_{5,}/,                         // ligne de soulignés Outlook
  ];
  let coupe = t.length;
  for (const re of seps) { const m = t.match(re); if (m && m.index < coupe) coupe = m.index; }
  return t.slice(0, coupe);
}
// REFUS FERME (désabonnement) : opt-out explicite → verrouillé. Tokens stricts
// (pas de « stop » nu, trop courant) pour éviter les faux positifs.
// Élargi le 7 déc. 2026 (demande de Joel) : « Desabonement » (un seul n), « REMOVE THIS
// EMAIL », « enlever nos coordonnées », « arrêtez de nous écrire » passaient à travers.
const isHardOptOut = (t) =>
  /d[ée]sabon|retir[ez].{0,12}(moi|nous|mon courriel|mon adresse|de (votre|la) liste)|ne plus .{0,25}(écrire|contacter|recevoir|courriel|mail|message)|unsubscribe|opt[- ]?out|stop (emailing|e-mailing|contacting|sending)|(do not|don.?t) (email|e-mail|contact) (me|us)|take (me|us) off|remove (me|my|this|our|us)\b.{0,30}(list|e-?mail|address|contact)|enlev(er|ez|e) .{0,20}(coordonn|courriel|adresse|liste)|supprim(er|ez) .{0,20}(coordonn|courriel|adresse|liste)|(arr[êe]t(er|ez)|cessez) de nous (écrire|contacter|envoyer|solliciter)/i.test(premierBout(t));
// REFUS MOU (« non merci, pas intéressé ») : relançable plus tard.
// Élargi le 7 déc. 2026 : « pas de véhicule », « aucun besoin », « négatif », « non applicable »,
// « we don't use engines », « nous ne faisons pas de mécanique », « Non » tout court.
const isSoftNo = (t) =>
  /non,? merci|pas int[ée]ress|aucun int[ée]r[êe]t|ne .{0,25}int[ée]resse pas|not interested|no,? thank|aucun besoin|pas (de |le )?besoin|n.avons (pas )?besoin|besoin de rien|pas de besoins?|(pas|aucun|aucune) (de )?(v[ée]hicule|flotte|camion)|n.avons (pas|aucun) (de )?v[ée]hicule|n[ée]gatif|non applicable|pas applicable|(don.?t|do not) (use|need|have) (any |an? )?(engines?|vehicles?|trucks?|fleet|this|it)\b|ne f[ae]i?(sons|s|t) pas (de |la )?m[ée]canique|pas vraiment besoin|et non un garage|faisons affaire avec|transf[ée]r[ée] [àa] qui de droit|aucune id[ée]e|croise les doigts|not for this business|pour le moment,? non|pas pour le moment|^\s*non\s*[.!\n]|^\s*non\s*$/i.test(premierBout(t));
// Un refus (dur OU mou) n'est pas une piste à signaler.
const isRejection = (t) => isHardOptOut(t) || isSoftNo(t);
// Accusés de réception de service à la clientèle et liens douteux (7 déc. 2026) : ce ne
// sont pas des pistes (Reitmans « Acknowledgement Email - Case », « documents partagés »…).
const estAccuseAuto = (subject, text) =>
  /(acknowledg(e)?ment email|courriel de confirmation|nous confirmons (la )?(bonne )?r[ée]ception|bien re[çc]u votre (message|courriel|demande)|merci de nous avoir (écrit|contact[ée]s?)|nous vous r[ée]pondrons (dès|dans|le plus)|\bcase \d{5,}|demande \d{6,}|r[ée]f[ée]rence ?: ?\d{6,}|votre proposition rel[èe]ve|documents? partag[ée]s|vous a donn[ée] acc[èe]s|nous avons trouv[ée] quelques articles|ferm[ée]s? pour (les )?vacances|en vacances|vacances d.[ée]t[ée]|closed for .{0,20}holiday|en raison de la nature de votre demande|changement de courriel|adresse courriel a chang|\b(case|ticket|dossier)\s*(#|no|n°|:)?\s*\d{5,}|\s-\s\d{7,}\s*$|d[ée]lai de 24 ?(à|-) ?48|ci-joint les renseignements)/im.test(
    `${subject || ''}\n${premierBout(text || '').slice(0, 900)}`,
  );

// ---------------------------------------------------------------------------
//  Leads : repérer le NUMÉRO d'un garage intéressé pour qu'un humain le rappelle
// ---------------------------------------------------------------------------
// But de la prospection : trouver des partenaires installateurs ET/OU leur vendre
// des moteurs. Dans les deux cas, ce qu'on veut c'est le CONTACT — pas vendre par
// courriel (ça brûlerait les boîtes). On extrait le téléphone depuis les SEULS mots
// de la personne (premierBout coupe le fil cité, donc notre propre pied de courriel
// n'est jamais analysé).
function extraireTelephone(texte) {
  const p = premierBout(texte);
  // Numéro nord-américain AVEC séparateur (point, tiret, espace, parenthèses). Le
  // séparateur obligatoire évite d'attraper un ID de 10 chiffres collés (no de
  // commande, référence d'article d'un autorépondeur…). Le lookbehind/lookahead
  // empêche de piger au milieu d'une suite plus longue de chiffres.
  const avecSep = p.match(/(?<!\d)(?:\+?1[\s.\-]?)?\(?\d{3}\)?[\s.\-]\d{3}[\s.\-]\d{4}(?!\d)/);
  if (avecSep) return avecSep[0].replace(/\s+/g, ' ').trim();
  // 10 chiffres collés SEULEMENT s'ils suivent un mot-clé « téléphone » explicite.
  const colle = p.match(/(?:t[ée]l|cell|phone|t[ée]l[ée]phone|num[ée]ro|joindre|rejoindre|contact|appel)\D{0,12}(?<!\d)(\d{10})(?!\d)/i);
  if (colle) return colle[1];
  return null;
}
// Numéro en main pour ce contact : d'abord dans sa réponse, sinon le téléphone déjà
// récolté au ratissage (champ de données fiable → on lui fait confiance tel quel).
function numeroDuContact(contact, text) {
  const t = extraireTelephone(text);
  if (t) return t;
  const p = (contact && contact.phone ? String(contact.phone) : '').trim();
  if (p && p.replace(/\D/g, '').length >= 10) return p;
  return '';
}
// Réponse auto UNIQUE quand un garage intéressé n'a pas laissé de numéro. Générique
// (« L'équipe Bifco »), « vous », courte, ouverte au partenariat COMME à la vente.
// Ne donne JAMAIS de prix : ça, ça se règle au téléphone avec un humain.
const REPONSE_DEMANDE_NUMERO =
  'Bonjour,\n\n' +
  'Parfait, merci de votre intérêt ! Quel est le meilleur numéro pour vous joindre ? ' +
  'Un conseiller de Bifco vous rappelle rapidement pour vos besoins en moteurs et transmissions — ' +
  'installation comme achat.\n\n' +
  'Au plaisir,\nL\'équipe Bifco';
const REPONSE_DEMANDE_NUMERO_EN =
  'Hi,\n\n' +
  'Great, thank you for your interest! What is the best phone number to reach you? ' +
  'A Bifco advisor will call you back about engines and transmissions.\n\n' +
  'Best regards,\nThe Bifco team';

// Reclassement UNIQUE des réponses déjà reçues (demande de Joel, 9 nov 2026) :
// les « non merci » / désabonnements lus AVANT l'ajout du classement n'avaient pas
// de segment. On les range une seule fois (marqueur-fichier), sur TOUTES les
// campagnes. Idempotent : ne rétrograde jamais un désabonné, ne touche qu'aux
// contacts sans segment pour le refus mou.
async function reclasserSegmentsV1() {
  // v2 : AUTORITAIRE — recalcule le segment depuis les vrais mots de la personne
  // (premierBout) et corrige les faux « desabonne » du premier passage buggé.
  const marqueur = path.join(DATA_DIR, 'reclassement-segments-v2.done');
  if (existsSync(marqueur)) return;
  const bilan = { pasInteresse: 0, desabonne: 0, corrige: 0 };
  for (const camp of CAMPAIGNS) {
    try {
      await campaignCtx.run(camp.id, async () => {
        const [replies, contacts] = await Promise.all([load('replies'), load('contacts')]);
        if (!contacts.length) return;
        const parContact = new Map();
        for (const r of replies) {
          if (!r.contactId) continue;
          if (!parContact.has(r.contactId)) parContact.set(r.contactId, []);
          parContact.get(r.contactId).push(r);
        }
        let change = false;
        for (const c of contacts) {
          const rs = parContact.get(c.id);
          if (!rs) continue; // pas de réponse → on ne touche à rien
          let voulu = null;
          if (rs.some((r) => isHardOptOut(r.text))) voulu = 'desabonne';
          else if (rs.some((r) => isSoftNo(r.text))) voulu = 'pas-interesse';
          const actuel = c.segment || null;
          if (actuel !== voulu) {
            if (actuel === 'desabonne' && voulu !== 'desabonne') bilan.corrige++;
            if (voulu) c.segment = voulu; else delete c.segment;
            change = true;
            if (voulu === 'desabonne') bilan.desabonne++;
            if (voulu === 'pas-interesse') bilan.pasInteresse++;
          }
        }
        if (change) await save('contacts', contacts);
      });
    } catch (e) {
      console.error(`  ⚠  Reclassement ${camp.id} : ${e.message}`);
    }
  }
  try { await writeFile(marqueur, new Date().toISOString(), 'utf8'); } catch {}
  console.log(`  🗂️  Reclassement v2 : ${bilan.desabonne} désabonné(s), ${bilan.pasInteresse} « pas intéressé », ${bilan.corrige} faux désabonnés corrigés.`);
}

// Rattrapage UNIQUE des leads « à rappeler » (demande de Joel, 10 nov 2026) :
// la détection de numéro a été ajoutée au flux des réponses APRÈS coup. Tous les
// garages déjà intéressés AVEC un numéro (dans un ancien courriel ou récolté au
// ratissage) n'ont jamais été versés dans « À rappeler ». On le fait une seule
// fois (marqueur-fichier), sur TOUTES les campagnes. Idempotent et prudent :
//   - ne touche QUE les contacts sans aRappeler ni rappelFait ;
//   - jamais un refus (désabonné / pas intéressé) ;
//   - exige une vraie réponse intéressée (ni auto, ni refus) ET un numéro.
async function rattrapageLeadsV1() {
  const marqueur = path.join(DATA_DIR, 'rattrapage-leads-v1.done');
  if (existsSync(marqueur)) return;
  let total = 0;
  for (const camp of CAMPAIGNS) {
    try {
      await campaignCtx.run(camp.id, async () => {
        const [replies, contacts] = await Promise.all([load('replies'), load('contacts')]);
        if (!contacts.length) return;
        const parContact = new Map();
        for (const r of replies) {
          if (!r.contactId) continue;
          if (!parContact.has(r.contactId)) parContact.set(r.contactId, []);
          parContact.get(r.contactId).push(r);
        }
        let change = false;
        for (const c of contacts) {
          if (c.aRappeler || c.rappelFait) continue;            // déjà traité
          if (c.segment === 'desabonne' || c.segment === 'pas-interesse') continue; // jamais un refus
          const rs = parContact.get(c.id);
          if (!rs || !rs.length) continue;
          // au moins une réponse VRAIMENT intéressée (ni auto, ni refus)
          const interessees = rs
            .filter((r) => !r.auto && !isRejection(r.text || ''))
            .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
          if (!interessees.length) continue;
          // numéro : dans le texte d'une réponse intéressée, sinon le téléphone récolté
          let tel = '';
          let src = interessees[0];
          for (const r of interessees) {
            const t = extraireTelephone(r.text || '');
            if (t) { tel = t; src = r; break; }
          }
          if (!tel) tel = numeroDuContact(c, '');              // repli : c.phone récolté
          if (!tel) continue;
          c.aRappeler = { tel, depuis: src.date || null, sujet: src.subject || '' };
          change = true;
          total++;
        }
        if (change) await save('contacts', contacts);
      });
    } catch (e) {
      console.error(`  ⚠  Rattrapage leads ${camp.id} : ${e.message}`);
    }
  }
  try { await writeFile(marqueur, new Date().toISOString(), 'utf8'); } catch {}
  console.log(`  📞  Rattrapage leads : ${total} garage(s) versé(s) dans « À rappeler ».`);
}

// Nettoyage UNIQUE du 7 déc. 2026 (demande de Joel) : avec les filtres élargis
// (isHardOptOut, isSoftNo, estAccuseAuto), on retire de « À rappeler » les contacts
// dont AUCUNE réponse n'est une vraie piste (refus, désabonnement, accusé de réception).
// Rien n'est effacé : l'ancienne fiche passe dans c.aRappelerRetire. Les désabonnements
// manqués deviennent « desabonne » (jamais rétrogradé). Les accusés de réception sont
// marqués auto (r.autoReclasse) pour ne plus compter comme des réponses.
async function nettoyageLeadsV3() {
  const marqueur = path.join(DATA_DIR, 'nettoyage-leads-v3.done');
  if (existsSync(marqueur)) return;
  const bilan = { retires: 0, desabonnes: 0, pasInteresse: 0, accuses: 0 };
  const maintenant = new Date().toISOString();
  for (const camp of CAMPAIGNS) {
    try {
      await campaignCtx.run(camp.id, async () => {
        const [replies, contacts] = await Promise.all([load('replies'), load('contacts')]);
        let chgR = false;
        for (const r of replies) {
          if (!r.auto && estAccuseAuto(r.subject, r.text)) {
            r.auto = true;
            r.autoReclasse = maintenant;
            chgR = true;
            bilan.accuses++;
          }
        }
        if (chgR) await save('replies', replies);
        if (!contacts.length) return;
        const parContact = new Map();
        const aRepondu = new Set(); // au moins une réponse, même automatique
        for (const r of replies) {
          if (!r.contactId) continue;
          aRepondu.add(r.contactId);
          if (r.auto) continue;
          if (!parContact.has(r.contactId)) parContact.set(r.contactId, []);
          parContact.get(r.contactId).push(r);
        }
        let chgC = false;
        for (const c of contacts) {
          const rs = parContact.get(c.id) || [];
          if (rs.some((r) => isHardOptOut(r.text)) && c.segment !== 'desabonne') {
            c.segment = 'desabonne';
            chgC = true;
            bilan.desabonnes++;
          } else if (!c.segment && rs.some((r) => isSoftNo(r.text))) {
            c.segment = 'pas-interesse';
            chgC = true;
            bilan.pasInteresse++;
          }
          // Un contact sans aucune réponse (remis à la main par « refaire ») n'est jamais retiré.
          if (c.aRappeler && !c.rappelFait && aRepondu.has(c.id)) {
            // une vraie piste : ni refus, ni réponse vide (seulement notre courriel cité)
            const vraie = rs.some((r) => !isRejection(r.text || '') && premierBout(r.text || '').trim().length >= 2);
            if (!vraie || c.segment === 'desabonne') {
              c.aRappelerRetire = { ...c.aRappeler, le: maintenant, raison: 'refus, désabonnement ou réponse automatique (nettoyage du 7 déc. 2026)' };
              delete c.aRappeler;
              chgC = true;
              bilan.retires++;
            }
          }
        }
        if (chgC) await save('contacts', contacts);
      });
    } catch (e) {
      console.error(`  ⚠  Nettoyage leads ${camp.id} : ${e.message}`);
    }
  }
  try { await writeFile(marqueur, JSON.stringify({ le: maintenant, ...bilan }), 'utf8'); } catch {}
  console.log(`  🧹  Nettoyage leads v3 : ${bilan.retires} retiré(s) de « À rappeler », ${bilan.desabonnes} désabonné(s), ${bilan.pasInteresse} pas intéressé(s), ${bilan.accuses} accusé(s) de réception.`);
}

// Tous les leads « à rappeler » (pas encore rappelés), toutes campagnes confondues.
// Partagé par /api/leads/tous (SIMA), le flux calendrier .ics et /rappels.json.
async function tousLesLeads() {
  const out = [];
  for (const c of CAMPAIGNS) {
    const ls = await campaignCtx.run(c.id, async () => {
      const contacts = await load('contacts');
      return contacts
        .filter((x) => x.aRappeler && !x.rappelFait)
        .map((x) => ({
          campagne: c.id,
          campagneNom: c.name,
          type: typeCampagne(c.id), // 'acheteur' ou 'partenaire'
          contactId: x.id,
          name: x.name || '',
          email: x.email || '',
          tel: x.aRappeler.tel,
          sujet: x.aRappeler.sujet || '',
          depuis: x.aRappeler.depuis || null,
          zone: x.zone || x.city || '',
        }));
    });
    out.push(...ls);
  }
  out.sort((a, b) => new Date(a.depuis || 0) - new Date(b.depuis || 0));
  return out;
}
// Les pistes DÉJÀ rappelées, toutes campagnes confondues (les 200 plus récentes).
async function tousLesRappeles() {
  const out = [];
  for (const c of CAMPAIGNS) {
    const ls = await campaignCtx.run(c.id, async () => {
      const contacts = await load('contacts');
      return contacts
        .filter((x) => x.rappelFait)
        .map((x) => ({
          campagne: c.id,
          campagneNom: c.name,
          type: typeCampagne(c.id),
          contactId: x.id,
          name: x.name || '',
          email: x.email || '',
          tel: (x.rappelInfo && x.rappelInfo.tel) || x.phone || '',
          sujet: (x.rappelInfo && x.rappelInfo.sujet) || '',
          zone: x.zone || x.city || '',
          quand: x.rappelFait,
          par: x.rappelePar || '',
        }));
    });
    out.push(...ls);
  }
  out.sort((a, b) => new Date(b.quand) - new Date(a.quand));
  return out.slice(0, 200);
}

// ---------------------------------------------------------------------------
//  Performance de CHAQUE boîte d'envoi (demande de Joel, 27 nov. 2026) : les
//  boîtes principales des campagnes ET les boîtes de renfort, côte à côte.
//  Une réponse, une piste ou un rebond va à la boîte qui a écrit au contact en
//  dernier avant l'événement (les envois d'avant nov. 2026 n'ont pas de champ
//  `boite` : ils viennent de la boîte principale de la campagne).
// ---------------------------------------------------------------------------
async function performanceBoites(jours) {
  const depuis = jours ? Date.now() - jours * 86400000 : 0;
  const dans = (d) => !!d && new Date(d).getTime() >= depuis;
  const debutAuj = startOfTodayMs();
  const paliers = lireBoites();
  const renfort = new Map(lireRenfort().boites.map((b) => [String(b.user || '').trim().toLowerCase(), b]));
  const B = new Map();
  const raisons = {};  // type de rebond → nombre, sur la période
  const exemples = {}; // type → quelques phrases de serveurs, pour comprendre
  let remis = 0;      // contacts remis en jeu (écartés à tort par un rebond mou)
  let microsoft = 0;  // adresses hotmail/outlook/live encore en jeu, mises de côté
  const fiche = (b) => {
    if (!B.has(b)) {
      B.set(b, {
        boite: b, categorie: renfort.has(b) ? 'renfort' : 'campagne', principaleDe: [], campagnes: new Set(),
        quotaJour: 0, envoyesAuj: 0, envois: 0, joints: new Set(), repondants: new Set(), rebonds: 0, bloques: 0,
        retards: 0, pistes: 0, premierEnvoi: null, pause: '', jourRodage: null,
      });
    }
    return B.get(b);
  };
  for (const camp of CAMPAIGNS) {
    await campaignCtx.run(camp.id, async () => {
      const [settings, contacts, sends, replies, bounces] = await Promise.all([
        load('settings'), load('contacts'), load('sends'), load('replies'), load('bounces'),
      ]);
      const principale = String(settings.smtp?.user || '').trim().toLowerCase();
      if (principale) {
        const f = fiche(principale);
        f.principaleDe.push(camp.name);
        const wu = warmupInfo(settings, sends);
        f.quotaJour += wu.enabled ? Number(wu.cap) : quotaQuotidien(settings.auto);
        if (wu.enabled) f.jourRodage = f.jourRodage == null ? wu.day : Math.min(f.jourRodage, wu.day);
        const a = settings.auto || {};
        if (!a.enabled) f.pause = f.pause || 'envoi automatique éteint';
        else if (a.findOnly) f.pause = f.pause || 'recherche seulement';
        else if (a.pauseAuto) f.pause = f.pause || 'pause automatique';
      }
      const parContact = new Map(); // contact → envois réussis, du plus vieux au plus récent
      for (const s of sends) {
        const b = boiteDuSend(s, principale);
        if (!b) continue;
        if (s.status !== 'ok') {
          // Destinataire refusé à l'envoi : c'est un rebond, comme dans santeBoite.
          if (dans(s.at) && DESTINATAIRE_REFUSE_RE.test(String(s.error || ''))) {
            fiche(b).rebonds++;
            raisons.adresse = (raisons.adresse || 0) + 1;
          }
          continue;
        }
        const f = fiche(b);
        const t = new Date(s.at).getTime();
        if (t >= debutAuj && !s.isReply) f.envoyesAuj++; // une réponse ne compte pas dans le quota
        if (s.isReply || !s.contactId) continue;
        if (!f.premierEnvoi || s.at < f.premierEnvoi) f.premierEnvoi = s.at;
        if (!parContact.has(s.contactId)) parContact.set(s.contactId, []);
        parContact.get(s.contactId).push({ t, b });
        if (!dans(s.at)) continue;
        f.envois++;
        f.joints.add(camp.id + '|' + s.contactId);
        f.campagnes.add(camp.name);
      }
      for (const l of parContact.values()) l.sort((x, y) => x.t - y.t);
      // Boîte qui a écrit au contact en dernier avant `quand` (sinon sa première).
      const boiteDe = (contactId, quand) => {
        const l = parContact.get(contactId);
        if (!l || !l.length) return '';
        const t = quand ? new Date(quand).getTime() : Infinity;
        let b = l[0].b;
        for (const e of l) { if (e.t <= t) b = e.b; else break; }
        return b;
      };
      for (const r of replies) {
        if (r.auto || !r.contactId || !dans(r.date)) continue;
        const b = boiteDe(r.contactId, r.date);
        if (b) fiche(b).repondants.add(camp.id + '|' + r.contactId);
      }
      for (const x of bounces) {
        if (!dans(x.date)) continue;
        const b = String(x.boite || principale).trim().toLowerCase();
        if (!b) continue;
        const f = fiche(b);
        // Rebonds = les DURS seulement (comme la santé de la boîte) ; les retards et
        // boîtes pleines sont comptés à part.
        if (rebondDur(x)) f.rebonds++; else f.retards++;
        const ty = x.type || 'nonLu'; // nonLu = rebond d'avant la lecture des raisons
        raisons[ty] = (raisons[ty] || 0) + 1;
        if (ty === 'bloque') f.bloques++;
        if (x.raison && (exemples[ty] = exemples[ty] || []).length < 6 && !exemples[ty].includes(x.raison)) exemples[ty].push(x.raison);
      }
      for (const c of contacts) {
        if (c.remisLe) remis++;
        if (c.email && (c.status === 'nouveau' || c.status === 'contacté') && MS_GRAND_PUBLIC_RE.test(String(c.email).trim())) microsoft++;
        // Piste = réponse non négative avec un numéro (à rappeler, ou déjà rappelée).
        const quand = (c.aRappeler && c.aRappeler.depuis) || c.rappelFait;
        if (!(c.aRappeler || c.rappelFait)) continue;
        if (depuis && !dans(quand)) continue;
        const b = boiteDe(c.id, quand);
        if (b) fiche(b).pistes++;
      }
    });
  }
  const auj = todayStr();
  const boites = [...B.values()].map((f) => {
    const r = renfort.get(f.boite);
    let jour = f.jourRodage;
    if (r) {
      f.quotaJour = capRenfort(r);
      if (r.pause) f.pause = typeof r.pause === 'string' ? r.pause : 'en pause';
      const d0 = r.depuis ? new Date(r.depuis + 'T00:00:00').getTime() : NaN;
      jour = Number.isFinite(d0) ? Math.max(0, Math.round((new Date(auj + 'T00:00:00').getTime() - d0) / 86400000)) : null;
    }
    const tauxRebond = f.envois ? +((100 * f.rebonds) / f.envois).toFixed(1) : 0;
    const joints = f.joints.size;
    const reponses = f.repondants.size;
    let etat = 'saine';
    if (f.pause) etat = 'pause';
    else if (f.envois >= 30 && tauxRebond > 3) etat = 'rebonds';
    else if (jour != null && jour < 14) etat = 'rodage';
    else if (f.envois >= 30 && tauxRebond >= 2) etat = 'surveiller';
    return {
      boite: f.boite, categorie: f.categorie,
      campagnes: f.principaleDe.length ? f.principaleDe : [...f.campagnes],
      quotaJour: f.quotaJour, envoyesAuj: f.envoyesAuj,
      palier: (paliers[f.boite] && paliers[f.boite].palier) || null,
      envois: f.envois, joints, reponses,
      tauxReponse: joints ? +((100 * reponses) / joints).toFixed(1) : 0,
      rebonds: f.rebonds, bloques: f.bloques, retards: f.retards, tauxRebond, pistes: f.pistes,
      premierEnvoi: f.premierEnvoi, jourRodage: jour, etat, pause: f.pause || '',
    };
  });
  const rang = { campagne: 0, renfort: 1 };
  boites.sort((a, b) => rang[a.categorie] - rang[b.categorie] || b.envois - a.envois || a.boite.localeCompare(b.boite));
  const somme = (liste) => {
    const t = { boites: liste.length, quotaJour: 0, envoyesAuj: 0, envois: 0, joints: 0, reponses: 0, rebonds: 0, bloques: 0, retards: 0, pistes: 0 };
    for (const b of liste) for (const k of ['quotaJour', 'envoyesAuj', 'envois', 'joints', 'reponses', 'rebonds', 'bloques', 'retards', 'pistes']) t[k] += b[k];
    t.tauxReponse = t.joints ? +((100 * t.reponses) / t.joints).toFixed(1) : 0;
    t.tauxRebond = t.envois ? +((100 * t.rebonds) / t.envois).toFixed(1) : 0;
    return t;
  };
  return {
    jours, boites, raisons, exemples,
    remis, microsoft: { misDeCote: microsoftMisDeCote(), contacts: microsoft },
    categories: {
      campagne: somme(boites.filter((b) => b.categorie === 'campagne')),
      renfort: somme(boites.filter((b) => b.categorie === 'renfort')),
    },
    total: somme(boites),
  };
}

// ---------------------------------------------------------------------------
//  Raison d'un rebond (27 nov. 2026). Jusqu'ici tout avis de non-remise comptait
//  comme « adresse invalide ». Or un serveur peut aussi nous BLOQUER (réputation,
//  politique antipourriel), avoir une boîte pleine, ou seulement prévenir d'un
//  retard : ce n'est pas la même chose, et ça ne se corrige pas pareil.
//  Types : 'adresse' | 'bloque' | 'plein' | 'temporaire' | 'inconnu'.
// ---------------------------------------------------------------------------
function raisonRebond(texte) {
  const t = String(texte || '').replace(/\r/g, '').slice(0, 30000);
  // Code d'état étendu (ex. 5.1.1). Les gardes évitent de piger dans une adresse IP.
  const m =
    t.match(/(?:status|diagnostic-code)\s*:[^\n]{0,80}?(?<![\d.])([245]\.\d{1,2}\.\d{1,3})(?![\d.])/i) ||
    t.match(/\b[45]\d\d[ -]#?([45]\.\d{1,2}\.\d{1,3})(?![\d.])/) ||
    t.match(/(?<![\d.])([45]\.\d{1,2}\.\d{1,3})(?![\d.])/);
  const code = m ? m[1] : '';
  // Phrase du serveur distant. Le 2e motif exige un vrai code SMTP suivi d'un code
  // étendu ou d'un mot : il ne prend pas un numéro de téléphone (« 514 553-… »).
  const d =
    t.match(/diagnostic-code\s*:\s*([^\n]{0,300}(?:\n[ \t]+[^\n]{0,300}){0,3})/i) ||
    t.match(/\b([45][0-5]\d[ -](?:#?\d\.\d{1,2}\.\d{1,3}\b|[A-Za-z<])[^\n]{0,280})/);
  const raison = d
    ? d[1].replace(/\s+/g, ' ').replace(/[a-z0-9._%+-]+@[a-z0-9.-]+/gi, '…').trim().slice(0, 180)
    : '';
  let type = 'inconnu';
  if (/^4\./.test(code)) type = 'temporaire';
  else if (/^5\.7\./.test(code)) type = 'bloque';
  else if (code === '5.2.2') type = 'plein';
  else if (/^5\.1\./.test(code) || code === '5.2.1' || /^5\.4\./.test(code)) type = 'adresse';
  if (type === 'inconnu') {
    // Pas de code parlant (ou 5.0.0 / 5.5.0) : on lit la phrase, sinon le début du message.
    const z = (raison || t.slice(0, 3000)).toLowerCase();
    if (/spam|block|blacklist|blocklist|reputation|policy|denied|banned|dnsbl|spamhaus|unsolicited|junk|not authorized|s3140|s3150/.test(z)) type = 'bloque';
    else if (/user unknown|unknown user|no such user|does(n't| not) exist|invalid recipient|recipient not found|unknown recipient|mailbox not found|mailbox unavailable|no mailbox|address rejected|n'existe pas|introuvable|account.{0,20}(disabled|deactivated|inactive)|no longer (valid|available|in use)/.test(z)) type = 'adresse';
    else if (/quota|mailbox (is )?full|pleine/.test(z)) type = 'plein';
    else if (/delay|retard|temporar|try again|will (be )?retr/.test(z)) type = 'temporaire';
  }
  return { type, code, raison };
}

// Dates des envois réussis par contact (triées) et contacts refusés à l'envoi.
function indexEnvois(sends) {
  const tempsEnvois = new Map();
  const refuseALEnvoi = new Set();
  for (const s of sends) {
    if (!s.contactId) continue;
    if (s.status === 'ok') {
      if (!tempsEnvois.has(s.contactId)) tempsEnvois.set(s.contactId, []);
      tempsEnvois.get(s.contactId).push(new Date(s.at).getTime());
    } else if (DESTINATAIRE_REFUSE_RE.test(String(s.error || ''))) refuseALEnvoi.add(s.contactId);
  }
  for (const l of tempsEnvois.values()) l.sort((a, b) => a - b);
  return { tempsEnvois, refuseALEnvoi };
}

// Remise en jeu des contacts écartés À TORT (27 nov. 2026, « go » de Joel) : marqués
// « invalide » alors que tous leurs avis sont MOUS (retard, boîte pleine) et qu'un
// seul de leurs courriels n'a pas été livré. On ne touche pas à ceux qui ont une
// autre raison d'être écartés (boîte morte selon MillionVerifier, adresse refusée à
// l'envoi, jamais joints), ni deux fois au même contact (si quelqu'un l'écarte à la
// main ensuite, on respecte ça). Mute `contacts` ; renvoie le nombre de remis.
function remettreEcartesATort(contacts, bounces, { tempsEnvois, refuseALEnvoi }) {
  const avis = new Map(); // contact → ses rebonds
  for (const b of bounces) {
    if (!b.contactId) continue;
    if (!avis.has(b.contactId)) avis.set(b.contactId, []);
    avis.get(b.contactId).push(b);
  }
  let remis = 0;
  for (const c of contacts) {
    if (c.status !== 'invalide' || c.remisLe) continue;
    const l = avis.get(c.id);
    if (!l || !l.every((b) => b.type && rebondMou(b))) continue; // un rebond dur, ou pas encore relu
    if (c.mvVerdict === 'invalide' || refuseALEnvoi.has(c.id)) continue;
    const envois = tempsEnvois.get(c.id) || [];
    if (!envois.length) continue; // jamais joint : écarté pour une autre raison (pas de MX…)
    if (courrielsNonLivres(c.id, bounces, envois) >= REBONDS_MOUS_MAX) continue;
    c.status = 'contacté';
    c.remisLe = todayStr();
    remis++;
  }
  return remis;
}

// Passage UNIQUE au démarrage (marqueur-fichier) : remet tout de suite en jeu les
// contacts déjà écartés à tort, sans attendre la prochaine lecture de chaque boîte.
async function remiseRebondsMousV1() {
  const marqueur = path.join(DATA_DIR, 'remise-rebonds-mous-v1.done');
  if (existsSync(marqueur)) return;
  let total = 0;
  for (const camp of CAMPAIGNS) {
    try {
      await campaignCtx.run(camp.id, async () => {
        const [contacts, bounces, sends] = await Promise.all([load('contacts'), load('bounces'), load('sends')]);
        if (!contacts.length || !bounces.length) return;
        const n = remettreEcartesATort(contacts, bounces, indexEnvois(sends));
        if (n) { await save('contacts', contacts); total += n; }
      });
    } catch (e) {
      console.error(`  ⚠  Remise des rebonds mous ${camp.id} : ${e.message}`);
    }
  }
  try { await writeFile(marqueur, new Date().toISOString(), 'utf8'); } catch {}
  console.log(`  ↩️  Rebonds mous : ${total} contact(s) remis en jeu (retard ou boîte pleine, pas une adresse morte).`);
}

// ---------------------------------------------------------------------------
//  Réponses : lire la boîte Gmail (IMAP) et repérer les garages qui ont répondu
// ---------------------------------------------------------------------------
// `renfort` (facultatif) : lire la boîte de réception d'une boîte de RENFORT au
// lieu de la boîte principale, pour les contacts de la campagne courante.
async function checkReplies(renfort) {
  const settings = await load('settings');
  // Identifiants IMAP DISTINCTS du SMTP : quand l'envoi passe par un relais
  // (Brevo, boîtes dédiées…), l'identifiant SMTP n'est pas celui de la boîte où
  // arrivent les réponses. Repli sur le SMTP si le bloc IMAP est vide.
  const user = renfort ? renfort.user : (settings.imap?.user || '').trim() || settings.smtp?.user;
  const pass = renfort ? renfort.pass : (settings.imap?.user || '').trim() ? settings.imap?.pass : settings.smtp?.pass;
  if (!user || !pass) throw new Error('Compte courriel non configuré (voir Réglages)');
  // Défaut Hostinger : les boîtes de Bifco sont chez Hostinger (relayées par le
  // tunnel SIMA, cf. /etc/hosts qui mappe imap.hostinger.com -> 127.0.0.1).
  const host = (renfort && renfort.imapHost) || settings.imap?.host || 'imap.hostinger.com';
  const port = Number((renfort && renfort.imapPort) || settings.imap?.port) || 993;

  const client = new ImapFlow({ host, port, secure: true, auth: { user, pass }, logger: false });
  client.on('error', () => {}); // timeout/déconnexion IMAP : on ignore, ne pas planter
  const [contacts, replies, bounces, sendsLus] = await Promise.all([
    load('contacts'),
    load('replies'),
    load('bounces'),
    load('sends'),
  ]);
  const idxEnvois = indexEnvois(sendsLus);
  const { tempsEnvois } = idxEnvois;
  const byEmail = new Map(contacts.filter((c) => c.email).map((c) => [c.email.toLowerCase(), c]));
  const seen = new Set(replies.map((r) => r.messageId).filter(Boolean));
  const seenBounce = new Set(bounces.map((b) => b.messageId).filter(Boolean));
  // Rebonds déjà notés AVANT qu'on en lise la raison (27 nov. 2026) : on les relit
  // petit à petit, tant que l'avis est encore dans la boîte (90 jours).
  const sansRaison = new Map(bounces.filter((b) => b.messageId && !b.type).map((b) => [b.messageId, b]));
  const aRelire = [];
  const RELIRE_MAX = 60; // par passage et par boîte
  const matches = [];
  const bounceCandidates = [];
  let bounceHits = 0;
  const interesting = []; // réponses qui ne sont PAS un refus → à signaler
  const besoinDemande = []; // leads intéressés SANS numéro → réponse auto (si activée)

  // isHardOptOut / isSoftNo / isRejection : définis au niveau module (voir plus haut).

  const isBounce = (from, subject) => {
    const f = (from || '').toLowerCase();
    const s = (subject || '').toLowerCase();
    return (
      /mailer-daemon|postmaster|mail delivery (subsystem|system)/.test(f) ||
      /delivery status notification|undeliverable|undelivered|returned to sender|delivery (has )?failed|mail delivery failed|failure notice|adresse.*introuvable|n'a pas pu être remis/.test(s)
    );
  };

  // Courriel AUTOMATIQUE (absence/out-of-office, accusé de réception, autorépondeur,
  // no-reply) : NE doit PAS compter comme une vraie réponse ni comme une piste, et ne
  // doit pas faire passer le contact à « répondu » (il reste à contacter/relancer).
  const isAutoReply = (subject, text, from, headers) => {
    const s = (subject || '').toLowerCase();
    const t = (text || '').toLowerCase().slice(0, 900);
    const f = (from || '').toLowerCase();
    const hget = (k) => {
      try {
        const v = headers && headers.get ? headers.get(k) : undefined;
        return (typeof v === 'string' ? v : (v && v.value) || '').toString().toLowerCase();
      } catch {
        return '';
      }
    };
    // En-têtes standards des messages automatiques (RFC 3834 + usage courant)
    if (/auto-replied|auto-generated|auto-notified/.test(hget('auto-submitted'))) return true;
    if (/auto_reply|bulk|junk|list/.test(hget('precedence'))) return true;
    if (hget('x-autoreply') || hget('x-autorespond') || hget('x-auto-response-suppress')) return true;
    if (/no-?reply@|donotreply@|do-not-reply@|ne-?pas-?repondre@|noreply@|postmaster@|mailer-daemon@/.test(f)) return true;
    // Sujets / corps typiques (FR + EN)
    const rx =
      /(r[ée]ponse automatique|message automatique|réponse automatisée|absence du bureau|hors du bureau|je suis (actuellement )?absent|actuellement absent|en cong[ée]|en vacances|de retour le|out of office|out-of-office|automatic reply|auto[- ]?reply|autoresponder|accus[ée] de r[ée]ception|nous avons (bien )?re[çc]u votre|votre (courriel|message|demande) a (bien )?[ée]t[ée] re[çc]u|we (have )?received your (message|email|inquiry|request)|thank you for (contacting|your (email|message)|reaching out)|this is an automated|automated (response|message)|ne pas r[ée]pondre à ce (courriel|message)|do not reply to this)/i;
    return rx.test(s) || rx.test(t) || estAccuseAuto(subject, text);
  };

  await client.connect();
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const since = new Date(Date.now() - 90 * 86400000); // 90 derniers jours
      let uids = [];
      try {
        uids = await client.search({ since }, { uid: true });
      } catch {
        uids = [];
      }
      if (uids && uids.length) {
        for await (const msg of client.fetch(uids, { envelope: true }, { uid: true })) {
          const env = msg.envelope || {};
          const fromAddr = ((env.from && env.from[0] && env.from[0].address) || '').toLowerCase();
          const contact = byEmail.get(fromAddr);
          const messageId = env.messageId || 'uid-' + msg.uid;
          if (contact && !seen.has(messageId)) {
            seen.add(messageId);
            matches.push({ uid: msg.uid, env, contact, messageId, fromAddr });
          } else if (!contact && isBounce(fromAddr, env.subject) && !seenBounce.has(messageId)) {
            seenBounce.add(messageId);
            bounceCandidates.push({ uid: msg.uid, env, messageId });
          } else if (!contact && sansRaison.has(messageId) && aRelire.length < RELIRE_MAX) {
            aRelire.push({ uid: msg.uid, rec: sansRaison.get(messageId) });
            sansRaison.delete(messageId);
          }
        }
      }
      // Réponses
      for (const m of matches) {
        let text = '';
        let headers = null;
        try {
          const full = await client.fetchOne(m.uid, { source: true }, { uid: true });
          const parsed = await simpleParser(full.source);
          text = (parsed.text || '').trim().slice(0, 4000);
          headers = parsed.headers;
        } catch {
          /* pas de texte lisible */
        }
        const auto = isAutoReply(m.env.subject, text, m.fromAddr, headers);
        const rec = {
          id: randomUUID(),
          contactId: m.contact.id,
          from: m.fromAddr,
          name: m.contact.name || '',
          subject: (m.env.subject || '').slice(0, 200),
          date: m.env.date ? new Date(m.env.date).toISOString() : new Date().toISOString(),
          text,
          messageId: m.messageId,
          auto, // courriel automatique (absence, accusé de réception…) → ignoré comme piste
        };
        replies.push(rec);
        // Un courriel automatique n'est PAS une piste et ne change PAS le statut du
        // contact (il pourra donc être relancé normalement).
        if (!auto && !isRejection(text)) interesting.push({ ...rec, phone: m.contact.phone || '' });
        const idx = contacts.findIndex((c) => c.id === m.contact.id);
        if (idx >= 0 && contacts[idx].status !== 'partenaire' && !auto) {
          contacts[idx].status = 'répondu';
          // Classement en liste (segment). Le désabonnement l'emporte et se
          // VERROUILLE : on ne le rétrograde jamais à « pas-interesse ».
          if (isHardOptOut(text)) contacts[idx].segment = 'desabonne';
          else if (isSoftNo(text) && contacts[idx].segment !== 'desabonne') contacts[idx].segment = 'pas-interesse';
          // Lead : réponse intéressée (ni refus, ni auto). On vise le CONTACT.
          if (!isRejection(text)) {
            const tel = numeroDuContact(contacts[idx], text);
            if (tel) {
              // Numéro en main → À RAPPELER par un humain, aucune réponse auto.
              if (!contacts[idx].aRappeler && !contacts[idx].rappelFait) {
                contacts[idx].aRappeler = { tel, depuis: rec.date, sujet: rec.subject };
              }
            } else if (!contacts[idx].demandeNumeroEnvoyee && !contacts[idx].aRappeler && !contacts[idx].rappelFait) {
              // Pas de numéro → on demandera le meilleur contact, une seule fois.
              besoinDemande.push(m.contact.id);
            }
          }
        }
      }
      // Rebonds (mauvaises adresses) → marquer le garage « invalide »
      for (const bc of bounceCandidates) {
        let body = '';
        let pourquoi = { type: 'inconnu', code: '', raison: '' };
        try {
          const full = await client.fetchOne(bc.uid, { source: true }, { uid: true });
          const parsed = await simpleParser(full.source);
          body = ((parsed.text || '') + ' ' + (parsed.html || '')).toLowerCase();
          // La raison se trouve dans le texte lisible ou dans la partie « delivery-status ».
          pourquoi = raisonRebond((parsed.text || '') + '\n' + full.source.toString('utf8'));
        } catch {
          /* illisible */
        }
        let hit = null;
        for (const [email, contact] of byEmail) {
          if (email && body.includes(email)) {
            hit = contact;
            break;
          }
        }
        if (hit) {
          bounces.push({
            id: randomUUID(),
            contactId: hit.id,
            email: hit.email,
            name: hit.name || '',
            date: bc.env.date ? new Date(bc.env.date).toISOString() : new Date().toISOString(),
            messageId: bc.messageId,
            boite: renfort ? String(renfort.user).trim().toLowerCase() : undefined, // rebond reçu par une boîte de renfort
            type: pourquoi.type, // 'adresse' | 'bloque' | 'plein' | 'temporaire' | 'inconnu'
            code: pourquoi.code,
            raison: pourquoi.raison,
          });
          // Mise de côté : tout de suite pour un rebond DUR ; pour un rebond MOU
          // (retard, boîte pleine), seulement au 2e courriel non livré.
          const idx = contacts.findIndex((c) => c.id === hit.id);
          const nonLivres = courrielsNonLivres(hit.id, bounces, tempsEnvois.get(hit.id) || []);
          if (idx >= 0 && (rebondDur(pourquoi) || nonLivres >= REBONDS_MOUS_MAX)) contacts[idx].status = 'invalide';
          bounceHits++;
        }
      }
      // Rattrapage : la raison des rebonds notés avant le 27 nov. 2026. On ne change
      // RIEN d'autre (ni le contact, ni les comptes) : on ajoute seulement le pourquoi.
      for (const r of aRelire) {
        try {
          const full = await client.fetchOne(r.uid, { source: true }, { uid: true });
          const parsed = await simpleParser(full.source);
          const pq = raisonRebond((parsed.text || '') + '\n' + full.source.toString('utf8'));
          r.rec.type = pq.type;
          r.rec.code = pq.code;
          r.rec.raison = pq.raison;
        } catch {
          /* illisible : on réessaiera au prochain passage */
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  // Vaut aussi pour les vieux rebonds, au fur et à mesure que leur raison est relue.
  const remis = remettreEcartesATort(contacts, bounces, idxEnvois);
  if (remis) console.log(`  ↩️  ${currentCampaign()} : ${remis} contact(s) remis en jeu (rebond mou, pas une adresse morte)`);
  await Promise.all([save('replies', replies), save('contacts', contacts), save('bounces', bounces)]);

  // Réponse auto « donnez-nous votre meilleur numéro » aux leads SANS numéro.
  // INTERRUPTEUR (défaut OFF = mode rodage) : tant que settings.auto.demandeNumeroActif
  // n'est pas true, on n'envoie RIEN — les leads sans numéro restent visibles dans
  // « À traiter » et peuvent être relancés à la main. Une seule demande par contact.
  if (besoinDemande.length && settings.auto?.demandeNumeroActif) {
    const contacts2 = await load('contacts');
    let chg = false;
    for (const cid of besoinDemande) {
      const c = contacts2.find((x) => x.id === cid);
      if (!c || c.demandeNumeroEnvoyee || c.aRappeler || c.rappelFait) continue;
      if (c.segment === 'desabonne' || c.segment === 'pas-interesse') continue; // jamais un refus
      try {
        await sendReplyTo(cid, campagneAnglaise() ? REPONSE_DEMANDE_NUMERO_EN : REPONSE_DEMANDE_NUMERO, { sansSignature: true });
        c.demandeNumeroEnvoyee = new Date().toISOString();
        chg = true;
      } catch {
        /* échec d'envoi : on réessaiera au prochain passage */
      }
    }
    if (chg) await save('contacts', contacts2);
  }

  // Alerte : réponses potentiellement intéressées (hors refus) → courriel à l'utilisateur
  const notifyTo = (settings.replyNotifyEmail || '').trim();
  if (interesting.length && notifyTo) {
    try {
      await notifyPositiveReplies(settings, notifyTo, interesting);
    } catch {
      /* alerte échouée, on réessaiera au prochain passage */
    }
  }
  // Répondeur : met en file les réponses qui attendent un brouillon (sans bloquer ici).
  try { await repondeurPlanifier(); } catch (e) { console.error('  ⚠  Répondeur (file) :', String(e.message).slice(0, 120)); }
  return { new: matches.length, newBounces: bounceHits, total: replies.length };
}

// Prochain créneau à l'heure pile, du lundi au vendredi entre 8h et 17h (heure locale du serveur = Est)
function nextWorkSlot(offsetSlots = 0) {
  const t = new Date();
  t.setMinutes(0, 0, 0);
  t.setHours(t.getHours() + 1);
  for (let i = 0; i < 500; i++) {
    const day = t.getDay();
    const h = t.getHours();
    if (day >= 1 && day <= 5 && h >= 8 && h < 17) break;
    if (day === 0 || day === 6 || h >= 17) {
      t.setDate(t.getDate() + 1);
      t.setHours(8, 0, 0, 0);
    } else if (h < 8) {
      t.setHours(8, 0, 0, 0);
    } else {
      t.setHours(t.getHours() + 1);
    }
  }
  // décale de 30 min par piste pour éviter les chevauchements dans un même lot
  t.setMinutes(t.getMinutes() + 30 * offsetSlots);
  return t;
}

function icsStamp(d) {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
}
function icsEscape(s) {
  return String(s || '').replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
}

// Construit une invitation calendrier (iCalendar) « Contacter ce garage »
function buildCallICS(reply, organizer, attendee) {
  const start = nextWorkSlot(reply._slot || 0);
  const end = new Date(start.getTime() + 30 * 60000);
  const extrait = (reply.text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  const desc = [
    `Garage : ${reply.name || reply.from}`,
    `Courriel : ${reply.from}`,
    reply.phone ? `Téléphone : ${reply.phone}` : '',
    '',
    `Sa réponse : « ${extrait} »`,
    '',
    'Répondre dans l\'app : http://137.184.167.254:3000',
  ]
    .filter((l) => l !== undefined)
    .join('\n');
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Bifco//Prospection Garages//FR',
    'CALSCALE:GREGORIAN',
    'METHOD:REQUEST',
    'BEGIN:VEVENT',
    `UID:lead-${reply.id}@bifco`,
    `DTSTAMP:${icsStamp(new Date())}`,
    `DTSTART:${icsStamp(start)}`,
    `DTEND:${icsStamp(end)}`,
    `SUMMARY:${icsEscape('📞 Contacter ' + (reply.name || reply.from) + ' (partenaire potentiel)')}`,
    `DESCRIPTION:${icsEscape(desc)}`,
    `ORGANIZER;CN=Bifco:mailto:${organizer}`,
    `ATTENDEE;CN=${icsEscape(attendee)};RSVP=TRUE:mailto:${attendee}`,
    'STATUS:CONFIRMED',
    'BEGIN:VALARM',
    'TRIGGER:-PT15M',
    'ACTION:DISPLAY',
    'DESCRIPTION:Rappel',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
}

// Envoie une alerte + une invitation calendrier pour chaque piste (réponse hors refus)
async function notifyPositiveReplies(settings, to, replies) {
  const transport = makeTransport(settings);
  const fromLine = settings.from.name
    ? `"${settings.from.name}" <${settings.from.email}>`
    : settings.from.email;
  for (let i = 0; i < replies.length; i++) {
    const r = replies[i];
    r._slot = i;
    const extrait = (r.text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const ics = buildCallICS(r, settings.from.email, to);
    await transport.sendMail({
      from: fromLine,
      to,
      // Alerte « répondable » (demande de Joel, 7 déc. 2026) : répondre à l'alerte
      // depuis ventes@ écrit directement au client, plus à notre boîte d'envoi.
      replyTo: r.from || undefined,
      subject: `🔥 À contacter : ${r.name || r.from}`,
      text:
        'Bonjour,\n\n' +
        '↩️ Répondre à ce courriel écrit directement au client.\n\n' +
        'Un garage vient de répondre — piste à contacter :\n\n' +
        `Garage : ${r.name || r.from}\n` +
        `Courriel : ${r.from}\n` +
        (r.phone ? `Téléphone : ${r.phone}\n` : '') +
        `\nSa réponse : « ${extrait} »\n\n` +
        '📅 Un rappel a été ajouté à ton calendrier Google (à contacter, en heures de travail).\n\n' +
        'Réponds-lui aussi dans l\'app : http://137.184.167.254:3000\n\n' +
        '— App Prospection Garages',
      icalEvent: { method: 'REQUEST', content: ics },
    });
  }
}

// Répondre à un garage (envoi SMTP dans le même fil, hors plafond de réchauffement)
async function sendReplyTo(contactId, body, opts = {}) {
  const [settings, contacts, replies, sends] = await Promise.all([
    load('settings'),
    load('contacts'),
    load('replies'),
    load('sends'),
  ]);
  const contact = contacts.find((c) => c.id === contactId);
  if (!contact || !contact.email) throw new Error('Contact introuvable');
  // La réponse part de la boîte qui a écrit au contact en dernier (27 nov. 2026).
  // Avant, elle partait toujours de la boîte principale : un contact joint par une
  // boîte de renfort recevait la réponse d'une adresse à laquelle il n'avait jamais écrit.
  const principale = String(settings.smtp?.user || '').trim().toLowerCase();
  let boite = principale;
  let dernierEnvoi = null;
  for (const s of sends) {
    if (s.contactId !== contactId || s.status !== 'ok' || s.isReply) continue;
    if (!dernierEnvoi || new Date(s.at) > new Date(dernierEnvoi.at)) dernierEnvoi = s;
  }
  if (dernierEnvoi) boite = boiteDuSend(dernierEnvoi, principale);
  let envoi = settings;
  if (boite && boite !== principale) {
    const b = lireRenfort().boites.find((x) => String(x.user || '').trim().toLowerCase() === boite);
    if (b) {
      envoi = {
        ...settings,
        smtp: { ...settings.smtp, user: b.user, pass: b.pass, ...(b.host ? { host: b.host, port: Number(b.port) || 587, secure: !!b.secure } : {}) },
        from: { ...settings.from, email: b.user },
      };
    } else boite = principale; // boîte de renfort retirée depuis : on répond de la principale
  }
  const transport = makeTransport(envoi);
  const fromLine = envoi.from.name
    ? `"${envoi.from.name}" <${envoi.from.email}>`
    : envoi.from.email;
  const last = replies
    .filter((r) => r.contactId === contactId)
    .sort((a, b) => new Date(b.date) - new Date(a.date))[0];
  let subject = last?.subject || 'Votre message';
  if (!/^\s*re\s*:/i.test(subject)) subject = 'Re : ' + subject;
  const sig = (!opts.sansSignature && settings.signature) ? '\n\n' + settings.signature : '';
  const info = await transport.sendMail({
    from: fromLine,
    to: contact.email,
    subject,
    text: body + sig,
    inReplyTo: last?.messageId || undefined,
    references: last?.messageId || undefined,
  });
  sends.push({
    id: randomUUID(),
    contactId,
    to: contact.email,
    name: contact.name,
    zone: contact.zone || contact.city || '',
    subject,
    status: 'ok',
    error: '',
    at: new Date().toISOString(),
    messageId: info.messageId || '',
    isReply: true,
    boite, // boîte qui a répondu (principale ou renfort)
    texte: String(body).slice(0, 4000), // gardé pour relire le fil (et pour le répondeur)
    ...(opts.auto ? { auto: true } : {}), // envoyée par le répondeur, sans relecture
  });
  await save('sends', sends);
  return { ok: true };
}

// ---------------------------------------------------------------------------
//  Répondeur (27 nov. 2026, demande de Joel) : Claude rédige la réponse aux
//  personnes qui répondent à nos courriels. Voir repondeur.js pour les consignes.
//  Réglage dans data/repondeur.json : { "mode": "brouillon" | "auto" | "off" }.
//    - brouillon (défaut) : il écrit, RIEN ne part ; on relit dans l'onglet Réponses.
//    - auto : il envoie lui-même (à n'allumer qu'avec l'OK de Joel).
//  Sans clé dans data/cle-api.txt, il ne fait rien.
// ---------------------------------------------------------------------------
const REPONDEUR_FILE = path.join(DATA_DIR, 'repondeur.json');
const CLE_API_FILE = path.join(DATA_DIR, 'cle-api.txt');
const REPONDEUR_JOURS = 14;   // on ne rédige que pour les réponses des 14 derniers jours
const REPONDEUR_AUTO_MAX = 2; // réponses automatiques par conversation ; ensuite, un humain
const REPONDEUR_ESSAIS = 3;   // essais en cas de panne (réseau, quota)
function repondeurConfig() {
  let c = {};
  try { c = JSON.parse(readFileSync(REPONDEUR_FILE, 'utf8')) || {}; } catch { /* absent = défauts */ }
  const mode = ['off', 'brouillon', 'auto'].includes(c.mode) ? c.mode : 'brouillon';
  return { mode, maxParJour: Math.max(1, Math.min(200, Number(c.maxParJour) || 40)) };
}
const repondeurCompte = { jour: '', n: 0 }; // rédactions du jour (plafond de dépense)
function repondeurFaitAuj() {
  if (repondeurCompte.jour !== todayStr()) { repondeurCompte.jour = todayStr(); repondeurCompte.n = 0; }
  return repondeurCompte.n;
}

// Le fil d'un contact, du plus ancien au plus récent (nos courriels + ses réponses).
function filConversation(contact, { sends, templates, settings, replies }) {
  const nous = sends
    .filter((s) => s.contactId === contact.id && s.status === 'ok')
    .map((s) => {
      const tpl = templates.find((t) => t.id === s.templateId);
      let corps = '(texte non conservé)';
      if (s.isReply) corps = s.texte || '(réponse envoyée de l\'app, texte non conservé)';
      else if (tpl) corps = buildEmailBody(renderTemplate(tpl.body, contact), settings);
      return { at: s.at, sens: 'envoye', subject: s.subject || (tpl ? renderTemplate(tpl.subject, contact) : ''), corps };
    });
  const lui = replies
    .filter((r) => r.contactId === contact.id && !r.auto)
    .map((r) => ({ at: r.date, sens: 'recu', subject: r.subject || '', corps: r.text || '' }));
  return [...nous, ...lui].sort((a, b) => new Date(a.at) - new Date(b.at)).slice(-10);
}

// Un brouillon vient d'être envoyé (par quelqu'un, ou par le répondeur en mode auto).
async function brouillonsEnvoyes(contactId, par) {
  const brouillons = await load('brouillons');
  let change = false;
  for (const b of brouillons) {
    if (b.contactId !== contactId || !['brouillon', 'humain'].includes(b.etat)) continue;
    b.etat = 'envoye';
    b.envoyeLe = new Date().toISOString();
    b.par = par;
    change = true;
  }
  if (change) await save('brouillons', brouillons);
}

// Rédige (une fois) la réponse au message `messageId` de la campagne courante.
async function repondeurTraiter(messageId) {
  const conf = repondeurConfig();
  const cle = lireCle(CLE_API_FILE);
  if (conf.mode === 'off' || !cle) return;
  const [replies, contacts, sends, templates, settings] = await Promise.all([
    load('replies'), load('contacts'), load('sends'), load('templates'), load('settings'),
  ]);
  const r = replies.find((x) => x.messageId === messageId);
  const contact = r && contacts.find((c) => c.id === r.contactId);
  if (!r || !contact || !contact.email || contact.segment) return; // jamais à un refus ni à un désabonné
  const camp = CAMPAIGNS.find((c) => c.id === currentCampaign());
  const autos = sends.filter((s) => s.isReply && s.auto && s.status === 'ok' && s.contactId === contact.id).length;
  let resultat;
  if (autos >= REPONDEUR_AUTO_MAX) {
    resultat = { action: 'humain', texte: '', raison: `déjà ${autos} réponses automatiques dans cette conversation` };
  } else {
    if (repondeurFaitAuj() >= conf.maxParJour) return; // plafond du jour : on reprendra demain
    repondeurCompte.n++;
    try {
      resultat = await rediger({
        cle,
        campagne: camp ? camp.name : currentCampaign(),
        type: typeCampagne(),
        contact: { nom: contact.name || '', ville: contact.city || contact.zone || '', aLaisseUnNumero: !!(contact.aRappeler || contact.rappelFait) },
        fil: filConversation(contact, { sends, templates, settings, replies }),
      });
    } catch (e) {
      resultat = { action: 'erreur', texte: '', raison: String((e && e.message) || e).slice(0, 200) };
    }
  }
  const brouillons = await load('brouillons');
  let rec = brouillons.find((b) => b.replyId === messageId);
  if (!rec) { rec = { id: randomUUID(), contactId: contact.id, replyId: messageId, date: r.date }; brouillons.push(rec); }
  Object.assign(rec, {
    etat: resultat.action === 'repondre' ? 'brouillon' : resultat.action, // brouillon | humain | erreur
    texte: resultat.texte || '',
    raison: resultat.raison || '',
    recherches: resultat.recherches || [],
    jetons: resultat.jetons || null,
    majLe: new Date().toISOString(),
    essais: (rec.essais || 0) + 1,
  });
  await save('brouillons', brouillons);
  if (resultat.action === 'erreur') console.error(`  ⚠  Répondeur ${currentCampaign()} : ${resultat.raison}`);
  else console.log(`  🤖  Répondeur ${currentCampaign()} : ${rec.etat === 'brouillon' ? 'brouillon prêt' : 'à un humain'} — ${String(rec.raison).slice(0, 90)}`);
  if (resultat.action === 'repondre' && conf.mode === 'auto') {
    try {
      await sendReplyTo(contact.id, resultat.texte, { auto: true });
      await brouillonsEnvoyes(contact.id, 'répondeur');
    } catch (e) {
      console.error(`  ⚠  Répondeur ${currentCampaign()} : envoi impossible, le brouillon reste à relire (${String(e.message).slice(0, 100)})`);
    }
  }
}

// File d'attente : une rédaction à la fois, toutes campagnes confondues.
let fileRepondeur = Promise.resolve();
const repondeurEnFile = new Set();
function repondeurMettreEnFile(campagne, messageId) {
  const k = campagne + '|' + messageId;
  if (repondeurEnFile.has(k)) return;
  repondeurEnFile.add(k);
  fileRepondeur = fileRepondeur
    .then(() => campaignCtx.run(campagne, () => repondeurTraiter(messageId)))
    .catch((e) => console.error('  ⚠  Répondeur :', String((e && e.message) || e).slice(0, 160)))
    .finally(() => repondeurEnFile.delete(k));
}

// Repère, dans la campagne courante, les réponses qui attendent un brouillon : la
// dernière VRAIE réponse de chaque contact (ni automatique, ni refus), récente,
// à laquelle on n'a pas encore répondu. Appelé après chaque lecture des boîtes.
async function repondeurPlanifier() {
  if (repondeurConfig().mode === 'off' || !lireCle(CLE_API_FILE)) return 0;
  const [replies, contacts, sends, brouillons] = await Promise.all([
    load('replies'), load('contacts'), load('sends'), load('brouillons'),
  ]);
  const depuis = Date.now() - REPONDEUR_JOURS * 86400000;
  const parId = new Map(contacts.map((c) => [c.id, c]));
  const faits = new Map(brouillons.map((b) => [b.replyId, b]));
  const derniere = new Map(); // contact → sa dernière vraie réponse
  for (const r of replies) {
    if (r.auto || !r.contactId || !r.messageId) continue;
    const d = derniere.get(r.contactId);
    if (!d || new Date(r.date) > new Date(d.date)) derniere.set(r.contactId, r);
  }
  let n = 0;
  for (const r of derniere.values()) {
    if (new Date(r.date).getTime() < depuis) continue;
    const c = parId.get(r.contactId);
    if (!c || !c.email || c.segment || c.status === 'invalide') continue;
    const b = faits.get(r.messageId);
    if (b && !(b.etat === 'erreur' && (b.essais || 1) < REPONDEUR_ESSAIS)) continue; // déjà rédigé
    if (sends.some((s) => s.isReply && s.status === 'ok' && s.contactId === r.contactId && new Date(s.at) >= new Date(r.date))) continue; // déjà répondu
    repondeurMettreEnFile(currentCampaign(), r.messageId);
    n++;
  }
  return n;
}

// Prévient l'utilisateur par courriel quand tous les garages ont été contactés
async function notifyAllContacted(settings, contacts, replies) {
  const to = (settings.auto?.notifyEmail || settings.from?.email || settings.smtp?.user || '').trim();
  if (!to) return;
  const transport = makeTransport(settings);
  const total = contacts.length;
  const replied = new Set(replies.map((r) => r.contactId)).size;
  const fromLine = settings.from.name
    ? `"${settings.from.name}" <${settings.from.email}>`
    : settings.from.email;
  await transport.sendMail({
    from: fromLine,
    to,
    subject: '🎉 Tous les garages ont été contactés — place aux relances !',
    text:
      'Bonjour,\n\n' +
      `Bonne nouvelle : les ${total} garages de ta réserve ont maintenant tous reçu un premier courriel.\n` +
      `${replied} garage(s) t'ont déjà répondu.\n\n` +
      "C'est le moment idéal pour lancer les relances (avec un modèle différent).\n\n" +
      'Ouvre ton app : http://137.184.167.254:3000\n\n' +
      '— App Prospection Garages',
  });
}

// Prévient par courriel quand une campagne « trouver seulement » a épuisé ses
// zones (un tour complet n'ajoute plus aucun nouveau contact). Envoi via le
// compte Garages (Gmail) qui fonctionne — la campagne Entreprises n'a pas
// encore de mot de passe SMTP (adresse neuve).
async function notifyHarvestComplete(settings, contacts) {
  const to = (settings.auto?.notifyEmail || 'ventes@bifco.shop').trim();
  if (!to) return;
  const gset = await campaignCtx.run('garages', () => load('settings'));
  if (!gset.smtp?.host || !gset.smtp?.pass) return; // pas de compte d'envoi prêt
  const transport = makeTransport(gset);
  const fromLine = gset.from?.name ? `"${gset.from.name}" <${gset.from.email}>` : gset.from?.email;
  const nbZones = (settings.auto?.zones || []).length;
  await transport.sendMail({
    from: fromLine,
    to,
    subject: '✅ Zones Entreprises épuisées — tous les contacts trouvés !',
    text:
      'Bonjour,\n\n' +
      "Bonne nouvelle : l'app a fini de ratisser tes zones d'entreprises.\n" +
      `Ta réserve compte maintenant ${contacts.length} entreprises avec courriel.\n\n` +
      `Un tour complet des ${nbZones} zones n'ajoute plus de nouveaux contacts — la région est couverte.\n\n` +
      "Prochaines étapes possibles : ajouter d'autres régions, ou (après réchauffement de l'adresse) commencer les envois.\n\n" +
      'Ouvre ton app : http://137.184.167.254:3000\n\n' +
      '— App Prospection Entreprises',
  });
}

// ---------------------------------------------------------------------------
//  Gardien de livraison : vérifie que chaque adresse d'envoi est bien
//  « scellée » (SPF/DKIM/DMARC/MX cohérents avec le fournisseur réellement
//  utilisé) et prévient par courriel dès qu'un problème apparaît — sur
//  n'importe quelle campagne, présente ou future.
// ---------------------------------------------------------------------------
function detectProvider(host) {
  const h = (host || '').toLowerCase();
  if (h.includes('gmail') || h.includes('google'))
    return { name: 'Google / Gmail', spf: '_spf.google.com', dkim: { type: 'txt', sels: ['google'] } };
  if (h.includes('hostinger'))
    return {
      name: 'Hostinger',
      spf: '_spf.mail.hostinger.com',
      dkim: { type: 'cname', sels: ['hostingermail-a', 'hostingermail-b', 'hostingermail-c'] },
    };
  if (h.includes('outlook') || h.includes('office365') || h.includes('protection.outlook'))
    return {
      name: 'Outlook / Microsoft',
      spf: 'spf.protection.outlook.com',
      dkim: { type: 'cname', sels: ['selector1', 'selector2'] },
    };
  if (h.includes('sendgrid'))
    return { name: 'SendGrid', spf: 'sendgrid.net', dkim: { type: 'cname', sels: ['s1', 's2'] } };
  if (h.includes('mailgun'))
    return { name: 'Mailgun', spf: 'mailgun.org', dkim: { type: 'txt', sels: ['smtp', 'k1', 'mx'] } };
  if (h.includes('brevo') || h.includes('sendinblue'))
    return { name: 'Brevo', spf: 'spf.brevo.com', dkim: { type: 'txt', sels: ['brevo1', 'brevo2', 'mail'] } };
  if (h.includes('amazonses') || h.includes('amazon'))
    return { name: 'Amazon SES', spf: 'amazonses.com', dkim: { type: 'txt', sels: [] } };
  return { name: host || 'inconnu', spf: null, dkim: null };
}

async function checkDeliverability(settings) {
  const from = (settings.from?.email || settings.smtp?.user || '').trim().toLowerCase();
  const domain = from.split('@')[1] || '';
  const host = settings.smtp?.host || '';
  const res = { from, domain, host, provider: '', configured: false, problems: [], ok: true };
  if (!domain || !host) return res; // pas encore configuré => on ne vérifie pas
  res.configured = true;
  const prov = detectProvider(host);
  res.provider = prov.name;
  const txtOf = async (name) => {
    try {
      return (await dns.resolveTxt(name)).map((a) => a.join(''));
    } catch {
      return [];
    }
  };
  let mx = [];
  try {
    mx = await dns.resolveMx(domain);
  } catch {
    /* pas de MX */
  }
  if (!mx.length)
    res.problems.push(
      `Réception : aucun serveur de courriel (MX) sur ${domain} — l'adresse ne peut pas recevoir de courriels (rebonds).`
    );
  const spf = (await txtOf(domain)).find((t) => /^v=spf1/i.test(t)) || '';
  if (!spf) res.problems.push(`SPF manquant sur ${domain}.`);
  else if (prov.spf && !spf.includes(prov.spf))
    res.problems.push(
      `SPF incohérent : tu envoies via ${prov.name}, mais le SPF de ${domain} ne l'autorise pas.`
    );
  const dmarc = (await txtOf('_dmarc.' + domain)).find((t) => /^v=DMARC1/i.test(t)) || '';
  // DMARC = simple recommandation (non bloquant) : on le note mais on n'alerte pas.
  res.recommendations = res.recommendations || [];
  if (!dmarc) res.recommendations.push(`DMARC manquant sur ${domain} (recommandé, non bloquant).`);
  if (prov.dkim && prov.dkim.sels.length) {
    let dkimOk = false;
    for (const sel of prov.dkim.sels) {
      const n = `${sel}._domainkey.${domain}`;
      try {
        if (prov.dkim.type === 'cname') {
          if ((await dns.resolveCname(n)).length) {
            dkimOk = true;
            break;
          }
        } else if ((await txtOf(n)).length) {
          dkimOk = true;
          break;
        }
      } catch {
        /* sélecteur absent */
      }
    }
    if (!dkimOk) res.problems.push(`DKIM manquant pour ${prov.name} sur ${domain}.`);
  }
  res.ok = res.problems.length === 0;
  return res;
}

// Trouve une campagne dont le SMTP fonctionne pour envoyer l'alerte.
async function firstWorkingSmtp() {
  for (const c of CAMPAIGNS) {
    const s = await campaignCtx.run(c.id, () => load('settings'));
    if (s.smtp?.host && s.smtp?.pass) return s;
  }
  return null;
}

async function notifyDeliverabilityProblem(campaign, res) {
  const gset = await firstWorkingSmtp();
  if (!gset) return;
  const to = (gset.auto?.notifyEmail || 'ventes@bifco.shop').trim();
  const transport = makeTransport(gset);
  const fromLine = gset.from?.name ? `"${gset.from.name}" <${gset.from.email}>` : gset.from?.email;
  await transport.sendMail({
    from: fromLine,
    to,
    subject: `⚠️ Problème de livraison courriel — ${res.from}`,
    text:
      'Bonjour,\n\n' +
      `Le gardien de livraison a détecté un problème sur l'adresse d'envoi ${res.from} (campagne « ${campaign.name} ») :\n\n` +
      res.problems.map((p) => '  • ' + p).join('\n') +
      "\n\nTant que ce n'est pas corrigé, ces courriels risquent de tomber dans les pourriels.\n\n" +
      'Ouvre ton app pour vérifier les réglages : http://137.184.167.254:3000\n\n' +
      '— Gardien de livraison',
  });
}

// Vérifie toutes les campagnes et n'alerte QUE lorsqu'un nouveau problème
// apparaît (évite de renvoyer un courriel chaque jour pour le même souci).
async function checkAllDeliverabilityAndAlert() {
  for (const c of CAMPAIGNS) {
    await campaignCtx.run(c.id, async () => {
      const settings = await load('settings');
      const res = await checkDeliverability(settings);
      if (!res.configured) return;
      const sig = res.ok ? '' : res.problems.join('|');
      const candidate = settings.deliverabilityCandidate || '';
      // On n'alerte que si le MÊME problème est vu 2 fois de suite (évite les
      // fausses alertes pendant qu'un changement DNS se propage encore).
      if (!res.ok && sig === candidate && sig !== (settings.deliverabilitySig || '')) {
        try {
          await notifyDeliverabilityProblem(c, res);
          settings.deliverabilitySig = sig;
        } catch {
          /* réessaiera au prochain passage */
        }
      } else if (res.ok) {
        settings.deliverabilitySig = '';
      }
      settings.deliverabilityCandidate = sig; // mémorise pour la prochaine vérif
      await save('settings', settings);
    });
  }
}

// ---------------------------------------------------------------------------
//  Gardien de campagne : prévient par courriel si une campagne en mode envoi
//  s'arrête (n'a pas tourné aujourd'hui) ou si tous ses envois échouent.
// ---------------------------------------------------------------------------
async function notifyCampaignProblem(campaign, message) {
  const gset = await firstWorkingSmtp();
  if (!gset) return;
  const to = (gset.auto?.notifyEmail || 'ventes@bifco.shop').trim();
  const transport = makeTransport(gset);
  const fromLine = gset.from?.name ? `"${gset.from.name}" <${gset.from.email}>` : gset.from?.email;
  await transport.sendMail({
    from: fromLine,
    to,
    subject: `⚠️ Problème d'envoi — campagne « ${campaign.name} »`,
    text:
      'Bonjour,\n\n' +
      `Le gardien a détecté un problème avec l'envoi automatique de la campagne « ${campaign.name} » :\n\n` +
      '  • ' +
      message +
      '\n\nÀ vérifier : le serveur tourne-t-il ? Le compte courriel de la campagne est-il toujours valide ?\n\n' +
      'Ouvre ton app : http://137.184.167.254:3000\n\n' +
      '— Gardien de campagne',
  });
}

// Alerte « crédits de vérification bas » (MillionVerifier) — FILET si l'auto-top-up
// échoue (carte expirée/refusée). Au plus une alerte par jour.
let derniereVerifMv = '';
async function notifyMvLowCredits(credits, seuil) {
  const gset = await firstWorkingSmtp();
  if (!gset) return;
  const to = (gset.auto?.notifyEmail || 'ventes@bifco.shop').trim();
  const transport = makeTransport(gset);
  const fromLine = gset.from?.name ? `"${gset.from.name}" <${gset.from.email}>` : gset.from?.email;
  await transport.sendMail({
    from: fromLine,
    to,
    subject: `⚠️ Vérification des adresses — plus que ${credits} crédits`,
    text:
      'Bonjour,\n\n' +
      `Il reste ${credits} crédits de vérification MillionVerifier (seuil d'alerte : ${seuil}).\n\n` +
      "Normalement l'auto-top-up recharge tout seul. Si tu reçois ce courriel, c'est qu'il n'a " +
      'PAS rechargé (carte expirée ou refusée ?). À 0 crédit, les courriels repartent SANS ' +
      'vérification et les rebonds reviennent.\n\n' +
      'Recharge : https://app.millionverifier.com/topup\n\n' +
      '— Gardien de campagne',
  });
}
async function checkMvCreditsAndAlert() {
  if (!mvActif()) return;
  if (derniereVerifMv === todayStr()) return; // une vérif (et au plus une alerte) par jour
  derniereVerifMv = todayStr();
  const credits = await mvCredits();
  if (credits == null) return;
  const seuil = Number(lireMvConfig().seuilAlerte) || 1000;
  if (credits >= seuil) return;
  try { await notifyMvLowCredits(credits, seuil); } catch (e) { console.log('  ⚠️  Alerte crédits MV non envoyée :', e.message); }
  console.log(`  🔔  Crédits MillionVerifier bas : ${credits} (seuil ${seuil}) — alerte envoyée`);
}

async function checkCampaignHealthAndAlert() {
  const now = new Date();
  const dow = now.getDay();
  const hour = now.getHours();
  for (const c of CAMPAIGNS) {
    await campaignCtx.run(c.id, async () => {
      const settings = await load('settings');
      const auto = settings.auto || {};
      if (!auto.enabled || auto.findOnly) return; // seulement les campagnes qui envoient
      const isWeekday = dow >= 1 && dow <= 5;
      const sendHour = Number(auto.sendHour ?? 8);
      const lr = auto.lastResult;
      let problem = null;
      if (isWeekday && hour >= sendHour + 4 && auto.lastRunDate !== todayStr()) {
        problem = "L'envoi automatique n'a pas tourné aujourd'hui (serveur arrêté ou app fermée ?).";
      } else if (
        lr &&
        typeof lr.at === 'string' &&
        lr.at.slice(0, 10) === todayStr() &&
        (lr.sent || 0) === 0 &&
        (lr.failed || 0) > 0
      ) {
        problem = `Tous les envois du jour ont échoué (${lr.failed}) — le compte courriel a peut-être un souci.`;
      }
      const sig = problem ? todayStr() + '|' + problem : '';
      if (problem && sig !== (auto.healthSig || '')) {
        try {
          await notifyCampaignProblem(c, problem);
          settings.auto.healthSig = sig;
          await save('settings', settings);
        } catch {
          /* réessaiera */
        }
      } else if (!problem && auto.healthSig) {
        settings.auto.healthSig = '';
        await save('settings', settings);
      }
    });
  }
}

// ---------------------------------------------------------------------------
//  Routes API
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
//  RÉSULTATS : de l'envoi jusqu'à la vente (oct. 2026)
//  - ventes.json (global) : ventes importées du tableur « Ventes Internes »
//    (script Google outils/ventes-vers-prospection.gs) + ventes saisies à la main.
//  - Attribution automatique : même courriel, sinon même domaine d'entreprise
//    (hors Gmail/Hotmail…), avec un courriel de prospection envoyé AVANT la vente.
//  - Sur chaque contact : c.interesse / c.soumission (dates ISO), marqués à la main.
//  - resultats-config.json : jeton du script + coûts mensuels (pour le rendement).
// ---------------------------------------------------------------------------
const VENTES_FILE = path.join(DATA_DIR, 'ventes.json');
const RESULTATS_CONFIG_FILE = path.join(DATA_DIR, 'resultats-config.json');
const COURRIELS_GRAND_PUBLIC = new Set([
  'gmail.com', 'gmail.ca', 'hotmail.com', 'hotmail.ca', 'hotmail.fr', 'outlook.com', 'outlook.fr',
  'live.com', 'live.ca', 'msn.com', 'yahoo.com', 'yahoo.ca', 'yahoo.fr', 'ymail.com', 'icloud.com',
  'me.com', 'aol.com', 'videotron.ca', 'videotron.net', 'bell.net', 'sympatico.ca', 'cgocable.ca',
  'cogeco.ca', 'globetrotter.net', 'telus.net', 'shaw.ca', 'rogers.com', 'protonmail.com', 'proton.me',
]);
function lireJson(f, defaut) {
  try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return defaut; }
}
function ecrireJson(f, v) {
  const tmp = f + '.tmp';
  writeFileSync(tmp, JSON.stringify(v, null, 2));
  renameSync(tmp, f); // atomique : jamais de fichier à demi écrit
}
function resultatsConfig() {
  const c = lireJson(RESULTATS_CONFIG_FILE, {});
  let change = false;
  if (!c.jeton) { c.jeton = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, ''); change = true; }
  if (c.mailforgeMensuel == null) { c.mailforgeMensuel = 45; change = true; } // 15 boîtes × 3 $
  if (c.serveurMensuel == null) { c.serveurMensuel = 12; change = true; }
  if (c.autresMensuel == null) { c.autresMensuel = 0; change = true; }
  if (c.millionverifierMensuel == null) { c.millionverifierMensuel = 35; change = true; } // vérif adresses (~10k/mois × 0,0035 $)
  if (change) ecrireJson(RESULTATS_CONFIG_FILE, c);
  return c;
}
// Jeton du calendrier d'abonnement (.ics) : secret dans l'URL, car Google Agenda
// ne peut pas envoyer d'en-tête quand il s'abonne. Généré une fois, hors dépôt.
const CALENDRIER_CONFIG_FILE = path.join(DATA_DIR, 'calendrier-config.json');
function calendrierConfig() {
  const c = lireJson(CALENDRIER_CONFIG_FILE, {});
  if (!c.jeton) {
    c.jeton = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
    ecrireJson(CALENDRIER_CONFIG_FILE, c);
  }
  return c;
}
// Date du jour en AAAAMMJJ dans le fuseau du Québec (peu importe le fuseau du serveur).
function jourQuebec(d = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(d).reduce((o, x) => (o[x.type] = x.value, o), {});
  return `${p.year}${p.month}${p.day}`;
}
// (icsEscape est déjà défini plus haut — échappe , ; \ et les sauts de ligne.)
// Construit le calendrier .ics : UN rappel tout-la-journée aujourd'hui qui liste
// les garages à rappeler (choix de Joel : « un rappel par jour »).
function construireICS(leads) {
  const jour = jourQuebec();
  const dj = new Date(Date.UTC(+jour.slice(0, 4), +jour.slice(4, 6) - 1, +jour.slice(6, 8)));
  const demain = new Date(dj.getTime() + 86400000);
  const ymd = (x) => `${x.getUTCFullYear()}${String(x.getUTCMonth() + 1).padStart(2, '0')}${String(x.getUTCDate()).padStart(2, '0')}`;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Bifco//Prospection//FR',
    'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Garages à rappeler — Bifco',
    'X-WR-TIMEZONE:America/Toronto', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  if (leads.length) {
    const lignes = leads.map((l) => {
      const nom = l.name || l.email || 'Garage';
      const zone = l.zone ? ` (${l.zone})` : '';
      const camp = l.campagneNom ? ` — ${l.campagneNom}` : '';
      return `• ${nom}${zone} : ${l.tel}${camp}`;
    });
    const desc = `${leads.length} garage(s) intéressé(s) à rappeler aujourd'hui :\n\n${lignes.join('\n')}\n\nOuvre l'app prospection → onglet « 📞 À rappeler » pour cocher au fur et à mesure.`;
    L.push('BEGIN:VEVENT', `UID:rappels-${jour}@bifco.prospection`, `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${ymd(dj)}`, `DTEND;VALUE=DATE:${ymd(demain)}`,
      `SUMMARY:📞 ${leads.length} garage(s) à rappeler`, `DESCRIPTION:${icsEscape(desc)}`,
      'TRANSP:TRANSPARENT', 'END:VEVENT');
  }
  L.push('END:VCALENDAR');
  // Pliage des lignes à 75 octets, comme l'exige la norme iCalendar.
  return L.map((ligne) => {
    if (ligne.length <= 75) return ligne;
    let out = ligne.slice(0, 75), reste = ligne.slice(75);
    while (reste.length) { out += '\r\n ' + reste.slice(0, 74); reste = reste.slice(74); }
    return out;
  }).join('\r\n') + '\r\n';
}
const extraireCourriels = (t) =>
  [...new Set((String(t || '').toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || []))];
// Montant lu dans du texte libre (« 2000$ cash », « 2500 plus livraison »,
// « 2,450.00 », « 1 250 $ ») : on garde le PREMIER montant. Au-delà de 100 000 $,
// c'est une erreur de lecture (plusieurs nombres collés) : 0.
const montantNombre = (v) => {
  if (typeof v === 'number') return v > 0 && v < 100000 ? v : 0;
  const m = String(v || '').match(/\d{1,3}(?:[  ,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?/);
  if (!m) return 0;
  let s = m[0].replace(/[  ]/g, '');
  // « 2,450.00 » / « 3,000 » : virgule = milliers ; « 975,50 » : virgule = décimales
  if (/,\d{3}(\D|$)/.test(s)) s = s.replace(/,(?=\d{3}(\D|$))/g, '');
  s = s.replace(',', '.');
  const n = parseFloat(s);
  return Number.isFinite(n) && n > 0 && n < 100000 ? n : 0;
};
const venteAnnulee = (v) => /annul|cancel|rembours/i.test(String(v.statut || ''));

// Index de tous les contacts prospectés (13 campagnes) : par courriel et par domaine.
async function indexProspects() {
  const parCourriel = new Map();
  const parDomaine = new Map();
  for (const camp of CAMPAIGNS) {
    await campaignCtx.run(camp.id, async () => {
      const [contacts, sends] = await Promise.all([load('contacts'), load('sends')]);
      const envoisPar = new Map();
      for (const s of sends) {
        if (s.status !== 'ok' || !s.contactId || s.isReply) continue;
        if (!envoisPar.has(s.contactId)) envoisPar.set(s.contactId, []);
        envoisPar.get(s.contactId).push({ at: s.at, templateId: s.templateId });
      }
      for (const c of contacts) {
        const envois = (envoisPar.get(c.id) || []).sort((a, b) => new Date(a.at) - new Date(b.at));
        if (!envois.length || !c.email) continue;
        const p = { campagne: camp.id, contactId: c.id, nom: c.name || '', email: c.email, envois };
        const e = c.email.toLowerCase();
        parCourriel.set(e, [...(parCourriel.get(e) || []), p]);
        const d = e.split('@')[1];
        if (d && !COURRIELS_GRAND_PUBLIC.has(d)) parDomaine.set(d, [...(parDomaine.get(d) || []), p]);
      }
    });
  }
  return { parCourriel, parDomaine };
}
// Attribue une vente à la prospection (ou null). Dernier courriel reçu AVANT la vente.
function attribuerVente(v, idx) {
  const quand = new Date(v.date || 0).getTime();
  const essayer = (cands, methode) => {
    let best = null;
    for (const p of cands || []) {
      const avant = p.envois.filter((e) => new Date(e.at).getTime() <= quand);
      if (!avant.length) continue;
      const dernier = avant[avant.length - 1];
      if (!best || new Date(dernier.at) > new Date(best.dernierEnvoi)) {
        best = {
          methode, campagne: p.campagne, contactId: p.contactId, nom: p.nom, email: p.email,
          premierEnvoi: avant[0].at, dernierEnvoi: dernier.at, modeleId: avant[0].templateId,
        };
      }
    }
    return best;
  };
  for (const e of v.courriels || []) {
    const a = essayer(idx.parCourriel.get(e), 'même courriel');
    if (a) return a;
  }
  for (const e of v.courriels || []) {
    const d = e.split('@')[1];
    if (!d || COURRIELS_GRAND_PUBLIC.has(d)) continue;
    const a = essayer(idx.parDomaine.get(d), 'même entreprise (domaine)');
    if (a) return a;
  }
  if (/prospection/i.test(String(v.sourceVente || ''))) return { methode: 'source déclarée « prospection »' };
  return null;
}
async function reattribuerVentes() {
  const store = lireJson(VENTES_FILE, { ventes: [] });
  const idx = await indexProspects();
  for (const v of store.ventes) if (v.source !== 'manuel') v.attribution = attribuerVente(v, idx);
  ecrireJson(VENTES_FILE, store);
  return store;
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  // --- Authentification ---
  if (p === '/api/authstate' && method === 'GET') {
    return sendJSON(res, 200, { authEnabled: AUTH_ENABLED, authed: isAuthed(req) });
  }
  if (p === '/api/login' && method === 'POST') {
    const body = await readBody(req);
    if (AUTH_ENABLED && typeof body.password === 'string') {
      const a = Buffer.from(body.password);
      const b = Buffer.from(AUTH_PASSWORD);
      const ok = a.length === b.length && timingSafeEqual(a, b);
      if (ok) {
        const exp = Date.now() + AUTH_TTL_MS;
        res.setHeader(
          'Set-Cookie',
          `pg_auth=${signToken(exp)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${AUTH_TTL_MS / 1000}`
        );
        return sendJSON(res, 200, { ok: true });
      }
    }
    return sendJSON(res, 200, { ok: false, error: 'Mot de passe incorrect' });
  }
  if (p === '/api/logout' && method === 'POST') {
    res.setHeader('Set-Cookie', 'pg_auth=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    return sendJSON(res, 200, { ok: true });
  }
  // --- Réception des ventes du tableur (script Google) : jeton au lieu du cookie ---
  // Le script n'envoie que : facture, date, montant, coût, courriels du client,
  // source et statut. Jamais de nom, de téléphone ni d'adresse.
  if (p === '/api/ventes/import' && method === 'POST') {
    const conf = resultatsConfig();
    const recu = Buffer.from(String(req.headers['x-ventes-jeton'] || ''));
    const attendu = Buffer.from(conf.jeton);
    if (recu.length !== attendu.length || !timingSafeEqual(recu, attendu)) {
      return sendJSON(res, 401, { error: 'Jeton invalide' });
    }
    const body = await readBody(req);
    const lignes = Array.isArray(body.ventes) ? body.ventes.slice(0, 5000) : [];
    const store = lireJson(VENTES_FILE, { ventes: [] });
    // Le script envoie un instantané complet (400 jours) : on REMPLACE les ventes
    // du tableur au lieu d'empiler (sinon une correction créerait des doublons).
    if (body.remplacer) store.ventes = store.ventes.filter((v) => v.source !== 'tableur');
    const cle = (v) => (v.facture ? 'f:' + v.facture : 'd:' + v.date + '|' + v.montant + '|' + (v.courriels || []).join(','));
    const parCle = new Map(store.ventes.filter((v) => v.source !== 'manuel').map((v) => [cle(v), v]));
    let ajoutees = 0, maj = 0;
    for (const l of lignes) {
      const v = {
        source: 'tableur',
        facture: String(l.facture || '').trim().slice(0, 40),
        date: l.date ? new Date(l.date).toISOString() : null,
        montant: montantNombre(l.montant),
        cout: montantNombre(l.cout),
        courriels: extraireCourriels((l.courriels || []).join(' ')),
        sourceVente: String(l.sourceVente || '').slice(0, 60),
        statut: String(l.statut || '').slice(0, 60),
      };
      if (!v.date || !v.montant) continue;
      const k = cle(v);
      const ex = parCle.get(k);
      if (ex) { Object.assign(ex, v); maj++; }
      else { v.id = randomUUID(); store.ventes.push(v); parCle.set(k, v); ajoutees++; }
    }
    store.derniereImport = { at: new Date().toISOString(), recues: lignes.length, ajoutees, maj };
    ecrireJson(VENTES_FILE, store);
    const apres = await reattribuerVentes();
    const attribuees = apres.ventes.filter((v) => v.attribution && !venteAnnulee(v)).length;
    return sendJSON(res, 200, { ok: true, recues: lignes.length, ajoutees, maj, attribuees });
  }

  // Toutes les autres routes API exigent d'être connecté (si l'auth est activée)
  if (AUTH_ENABLED && !isAuthed(req)) {
    return sendJSON(res, 401, { error: 'Non authentifié' });
  }

  // --- Liste des campagnes (sections) ---
  if (p === '/api/campaigns' && method === 'GET') {
    return sendJSON(res, 200, { campaigns: CAMPAIGNS, current: currentCampaign() });
  }

  // --- Tableau de bord : récap des 13 campagnes en UN seul appel (pour SIMA) ---
  if (p === '/api/tableau' && method === 'GET') {
    const lignes = [];
    let tot = { total: 0, nouveaux: 0, contactes: 0, repondu: 0, envoyesAuj: 0 };
    for (const c of CAMPAIGNS) {
      const l = await campaignCtx.run(c.id, async () => {
        const [contacts, sends, settings] = await Promise.all([
          load('contacts'), load('sends'), load('settings'),
        ]);
        const avecEmail = contacts.filter((x) => x.email);
        const nouveaux = avecEmail.filter((x) => x.status === 'nouveau').length;
        const repondu = avecEmail.filter((x) => x.status === 'répondu').length;
        const total = avecEmail.length;
        const contactes = total - nouveaux;
        const wu = warmupInfo(settings, sends);
        const cap = wu.enabled ? Number(wu.cap) : quotaQuotidien(settings.auto);
        const envoyesAuj = Number(wu.usedToday) || 0;
        const auto = settings.auto || {};
        const envoiActif = !!auto.enabled && !auto.findOnly;
        return {
          id: c.id, nom: c.name, total, nouveaux, contactes, repondu,
          envoyesAuj, cap, envoiActif,
          reserveJours: cap > 0 ? Math.floor(nouveaux / cap) : null,
        };
      });
      lignes.push(l);
      tot.total += l.total; tot.nouveaux += l.nouveaux; tot.contactes += l.contactes;
      tot.repondu += l.repondu; tot.envoyesAuj += l.envoyesAuj;
    }
    return sendJSON(res, 200, { at: new Date().toISOString(), campagnes: lignes, totaux: tot });
  }

  // --- Leads « À rappeler » de TOUTES les campagnes (consommé par SIMA) ---
  // SIMA lit ça et en fait des notifications « Rappeler [garage] au [numéro] ».
  if (p === '/api/leads/tous' && method === 'GET') {
    const out = await tousLesLeads();
    return sendJSON(res, 200, { at: new Date().toISOString(), leads: out });
  }

  // --- Performance : comparer les COURRIELS (modèles) et les SECTEURS (niches) ---
  //  Sur les 13 campagnes : combien de contacts joints, combien ont répondu, et
  //  le taux de réponse — décliné par modèle de courriel et par secteur.
  if (p === '/api/performance' && method === 'GET') {
    const SECTEURS = {
      garages: '🔧 Garages (national)',
      auto: '🚗 Auto & garages',
      construction: '🏗️ Construction & métiers',
      transport: '🚛 Transport & camionnage',
      commerce: '🛒 Commerces & restaurants',
      tous: '🍁 Tous secteurs (hors Québec)',
    };
    const parModele = {};   // nom modèle -> { envois, joints:Set, repondus }
    const parSecteur = {};  // clé niche  -> { joints, repondus, envois }
    const parCampagne = [];
    const rc = (m, k) => (m[k] = m[k] || { envois: 0, joints: 0, repondus: 0 });

    for (const c of CAMPAIGNS) {
      const secteur = c.niche || (c.businesses ? 'tous' : 'garages');
      const stat = await campaignCtx.run(c.id, async () => {
        const [contacts, sends, templates] = await Promise.all([
          load('contacts'), load('sends'), load('templates'),
        ]);
        const nomTpl = new Map(templates.map((t) => [t.id, t.name || 'Sans nom']));
        // Modèles reçus (envois OK) par contact + comptage des envois par modèle.
        const recusPar = new Map(); // contactId -> Set(nom modèle)
        let envoisCampagne = 0;
        for (const s of sends) {
          if (s.status !== 'ok' || !s.contactId) continue;
          const nom = nomTpl.get(s.templateId) || 'Modèle supprimé';
          const m = parModele[nom] || (parModele[nom] = { envois: 0, joints: new Set(), repondus: 0 });
          m.envois++;
          envoisCampagne++;
          if (!recusPar.has(s.contactId)) recusPar.set(s.contactId, new Set());
          recusPar.get(s.contactId).add(nom);
        }
        let joints = 0, repondus = 0;
        for (const contact of contacts) {
          const modeles = recusPar.get(contact.id);
          if (!modeles) continue; // jamais joint
          joints++;
          const aRepondu = contact.status === 'répondu';
          if (aRepondu) repondus++;
          for (const nom of modeles) {
            const m = parModele[nom];
            m.joints.add(c.id + ':' + contact.id);
            if (aRepondu) m.repondus++;
          }
        }
        return { joints, repondus, envois: envoisCampagne };
      });

      const s = rc(parSecteur, secteur);
      s.joints += stat.joints; s.repondus += stat.repondus; s.envois += stat.envois;
      parCampagne.push({
        id: c.id, nom: c.name, secteur: SECTEURS[secteur] || secteur,
        joints: stat.joints, repondus: stat.repondus, envois: stat.envois,
        taux: stat.joints ? +(100 * stat.repondus / stat.joints).toFixed(1) : 0,
      });
    }

    const modeles = Object.entries(parModele)
      .filter(([nom]) => nom !== 'Modèle supprimé') // courriel effacé : pas comparable
      .map(([nom, m]) => ({
        nom, envois: m.envois, joints: m.joints.size, repondus: m.repondus,
        taux: m.joints.size ? +(100 * m.repondus / m.joints.size).toFixed(1) : 0,
      })).sort((a, b) => b.taux - a.taux || b.repondus - a.repondus);

    const secteurs = Object.entries(parSecteur).map(([cle, s]) => ({
      cle, nom: SECTEURS[cle] || cle, envois: s.envois, joints: s.joints, repondus: s.repondus,
      taux: s.joints ? +(100 * s.repondus / s.joints).toFixed(1) : 0,
    })).sort((a, b) => b.taux - a.taux || b.repondus - a.repondus);

    parCampagne.sort((a, b) => b.taux - a.taux || b.repondus - a.repondus);
    return sendJSON(res, 200, { at: new Date().toISOString(), modeles, secteurs, campagnes: parCampagne });
  }

  // --- Suivi du coût Google (compteur de recherches, estimation en direct) ---
  if (p === '/api/google-usage' && method === 'GET') {
    const PRIX = 0.035; // $ US par requête au-delà de la part gratuite (Text Search Enterprise, approx.)
    const g = googleUsage();
    return sendJSON(res, 200, {
      searches: googleSearchCount, // depuis le dernier démarrage
      mois: g.u.mois,
      ceMois: g.u.total,
      aujourdhui: g.u.jourTotal,
      plafondMensuel: g.plafondMensuel,
      joursRemplissage: g.joursRemplissage,
      campagnes: googleConfig().campagnes,
      partJour: g.partJour,
      restantAujourdhui: g.restant,
      estimatedUsd: +(Math.max(0, g.u.total - 1000) * PRIX).toFixed(2), // 1 000 gratuites / mois
    });
  }
  // --- RÉSULTATS : marquer un contact (intéressé / soumission / vendu) ---
  // { contactId, etape: 'interesse'|'soumission'|'vente', montant?, cout?, note?, annuler? }
  if (p === '/api/resultats/marquer' && method === 'POST') {
    const body = await readBody(req);
    const contacts = await load('contacts');
    const c = contacts.find((x) => x.id === body.contactId);
    if (!c) return sendJSON(res, 404, { error: 'Contact introuvable' });
    if (body.etape === 'interesse' || body.etape === 'soumission') {
      if (body.annuler) delete c[body.etape];
      else c[body.etape] = new Date().toISOString();
      await save('contacts', contacts);
      return sendJSON(res, 200, { ok: true });
    }
    if (body.etape === 'vente') {
      const store = lireJson(VENTES_FILE, { ventes: [] });
      if (body.annuler) {
        store.ventes = store.ventes.filter((v) => !(v.source === 'manuel' && v.id === body.venteId));
      } else {
        const montant = montantNombre(body.montant);
        if (!montant) return sendJSON(res, 400, { error: 'Montant requis' });
        const sends = await load('sends');
        const envois = sends.filter((s) => s.status === 'ok' && s.contactId === c.id && !s.isReply)
          .sort((a, b) => new Date(a.at) - new Date(b.at));
        store.ventes.push({
          id: randomUUID(), source: 'manuel', date: new Date().toISOString(),
          montant, cout: montantNombre(body.cout), note: String(body.note || '').slice(0, 200),
          courriels: c.email ? [c.email] : [],
          attribution: {
            methode: 'saisie manuelle', campagne: currentCampaign(), contactId: c.id, nom: c.name || '',
            email: c.email, premierEnvoi: envois[0]?.at || null,
            dernierEnvoi: envois[envois.length - 1]?.at || null, modeleId: envois[0]?.templateId || null,
          },
        });
        c.soumission = c.soumission || new Date().toISOString();
        c.interesse = c.interesse || new Date().toISOString();
        await save('contacts', contacts);
      }
      ecrireJson(VENTES_FILE, store);
      return sendJSON(res, 200, { ok: true });
    }
    return sendJSON(res, 400, { error: 'Étape inconnue' });
  }

  // --- RÉSULTATS : tableau de bord complet (13 campagnes) ---
  // ?jours=30 (0 = depuis le début)
  if (p === '/api/resultats' && method === 'GET') {
    const jours = Math.max(0, Number(url.searchParams.get('jours') ?? 30) || 0);
    const depuis = jours ? Date.now() - jours * 86400000 : 0;
    const dans = (d) => d && new Date(d).getTime() >= depuis;
    const conf = resultatsConfig();
    const store = lireJson(VENTES_FILE, { ventes: [] });
    const ventesOk = store.ventes.filter((v) => v.attribution && v.attribution.campagne && !venteAnnulee(v) && dans(v.date));
    const parModele = new Map(); // nom du modèle → compteurs
    const mod = (nom) => {
      if (!parModele.has(nom)) parModele.set(nom, { modele: nom, envois: 0, joints: 0, reponses: 0, ventes: 0, ca: 0 });
      return parModele.get(nom);
    };
    const campagnes = [];
    let premierEnvoiGlobal = Infinity;
    for (const camp of CAMPAIGNS) {
      const r = await campaignCtx.run(camp.id, async () => {
        const [contacts, sends, replies, templates] = await Promise.all([
          load('contacts'), load('sends'), load('replies'), load('templates'),
        ]);
        const nomModele = new Map(templates.map((t) => [t.id, t.name]));
        const premierModele = new Map(); // contact → 1er modèle reçu
        const joints = new Set();
        let envois = 0;
        for (const s of sends.slice().sort((a, b) => new Date(a.at) - new Date(b.at))) {
          if (s.status !== 'ok' || s.isReply || !s.contactId) continue;
          premierEnvoiGlobal = Math.min(premierEnvoiGlobal, new Date(s.at).getTime());
          if (!premierModele.has(s.contactId)) premierModele.set(s.contactId, nomModele.get(s.templateId) || 'Modèle supprimé');
          if (!dans(s.at)) continue;
          envois++;
          joints.add(s.contactId);
          mod(nomModele.get(s.templateId) || 'Modèle supprimé').envois++;
        }
        for (const cid of joints) mod(premierModele.get(cid) || 'Modèle supprimé').joints++;
        const repondants = new Set(replies.filter((x) => !x.auto && x.contactId && dans(x.date)).map((x) => x.contactId));
        for (const cid of repondants) mod(premierModele.get(cid) || 'Modèle supprimé').reponses++;
        const v = ventesOk.filter((x) => x.attribution.campagne === camp.id);
        for (const x of v) {
          const m = mod(premierModele.get(x.attribution.contactId) || nomModele.get(x.attribution.modeleId) || 'Modèle supprimé');
          m.ventes++;
          m.ca += x.montant;
        }
        const ca = v.reduce((t, x) => t + x.montant, 0);
        const marge = v.reduce((t, x) => t + (x.cout ? x.montant - x.cout : 0), 0);
        return {
          id: camp.id, nom: camp.name, envois, joints: joints.size, reponses: repondants.size,
          interesses: contacts.filter((c) => dans(c.interesse)).length,
          soumissions: contacts.filter((c) => dans(c.soumission)).length,
          ventes: v.length, ca: Math.round(ca), marge: Math.round(marge),
        };
      });
      campagnes.push(r);
    }
    const tot = campagnes.reduce((t, c) => {
      for (const k of ['envois', 'joints', 'reponses', 'interesses', 'soumissions', 'ventes', 'ca', 'marge']) t[k] = (t[k] || 0) + c[k];
      return t;
    }, {});
    // Coûts : abonnements mensuels × durée de la période + Google du mois en cours.
    const g = googleUsage();
    const googleMois = Math.max(0, g.u.total - 1000) * 0.035;
    const moisPeriode = jours ? jours / 30 : Math.max(1, (Date.now() - premierEnvoiGlobal) / (30 * 86400000));
    const fixe = (Number(conf.mailforgeMensuel) || 0) + (Number(conf.serveurMensuel) || 0) + (Number(conf.millionverifierMensuel) || 0) + (Number(conf.autresMensuel) || 0);
    const cout = Math.round(fixe * moisPeriode + googleMois);
    const nonAttribuees = store.ventes.filter((v) => v.source !== 'manuel' && !v.attribution && dans(v.date)).length;
    return sendJSON(res, 200, {
      jours, campagnes, total: tot,
      couts: { mensuelFixe: fixe, googleMois: Math.round(googleMois), periode: cout, config: { mailforgeMensuel: conf.mailforgeMensuel, serveurMensuel: conf.serveurMensuel, autresMensuel: conf.autresMensuel } },
      rendement: cout ? +((tot.marge || tot.ca) / cout).toFixed(2) : null,
      modeles: [...parModele.values()].filter((m) => m.envois || m.ventes).sort((a, b) => b.envois - a.envois),
      ventes: ventesOk.sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 200).map((v) => ({
        id: v.id, date: v.date, montant: v.montant, cout: v.cout || 0, facture: v.facture || '', source: v.source,
        sourceVente: v.sourceVente || '', note: v.note || '', methode: v.attribution.methode,
        campagne: (CAMPAIGNS.find((c) => c.id === v.attribution.campagne) || {}).name || '',
        nom: v.attribution.nom || '', premierEnvoi: v.attribution.premierEnvoi,
      })),
      importTableur: { ...(store.derniereImport || {}), nonAttribuees, totalImportees: store.ventes.filter((v) => v.source === 'tableur').length },
    });
  }
  // Coûts mensuels (pour le rendement) + jeton du script tableur
  if (p === '/api/resultats/config' && method === 'GET') {
    return sendJSON(res, 200, resultatsConfig());
  }
  if (p === '/api/resultats/config' && method === 'POST') {
    const body = await readBody(req);
    const c = resultatsConfig();
    for (const k of ['mailforgeMensuel', 'serveurMensuel', 'autresMensuel', 'millionverifierMensuel']) {
      if (body[k] != null) c[k] = Math.max(0, Number(body[k]) || 0);
    }
    ecrireJson(RESULTATS_CONFIG_FILE, c);
    return sendJSON(res, 200, { ok: true });
  }

  // Budget mensuel TOTAL de la prospection (consommé par SIMA).
  // Fixes (Mailforge, serveur, MillionVerifier, autres) + Google du mois (variable).
  if (p === '/api/couts' && method === 'GET') {
    const conf = resultatsConfig();
    const g = googleUsage();
    const requetes = Number(g && g.u && g.u.total) || 0;
    const google = Math.round(Math.max(0, requetes - 1000) * 0.035);
    const mailforge = Number(conf.mailforgeMensuel) || 0;
    const serveur = Number(conf.serveurMensuel) || 0;
    const millionverifier = Number(conf.millionverifierMensuel) || 0;
    const autres = Number(conf.autresMensuel) || 0;
    const total = mailforge + serveur + millionverifier + autres + google;
    return sendJSON(res, 200, {
      mois: (g && g.u && g.u.mois) || new Date().toISOString().slice(0, 7),
      devise: 'USD',
      postes: { mailforge, serveur, millionverifier, autres, google },
      googleRequetes: requetes,
      total,
    });
  }

  // Profit par période (semaine / mois / global) pour SIMA : « est-ce que je fais
  // de l'argent ? ». ATTENTION : le CA vient des ventes ATTRIBUÉES à la prospection
  // (peu nombreuses, attribution imparfaite) → c'est un indicateur, pas la compta.
  if (p === '/api/profit' && method === 'GET') {
    const conf = resultatsConfig();
    const g = googleUsage();
    const googleMois = Math.max(0, (Number(g && g.u && g.u.total) || 0) - 1000) * 0.035;
    const fixe = (Number(conf.mailforgeMensuel) || 0) + (Number(conf.serveurMensuel) || 0)
      + (Number(conf.millionverifierMensuel) || 0) + (Number(conf.autresMensuel) || 0);
    const store = lireJson(VENTES_FILE, { ventes: [] });
    const attribuees = store.ventes.filter((v) => v.attribution && v.attribution.campagne && !venteAnnulee(v));
    function bloc(jours) {
      const depuis = jours ? Date.now() - jours * 86400000 : 0;
      const v = attribuees.filter((x) => x.date && new Date(x.date).getTime() >= depuis);
      const ca = Math.round(v.reduce((t, x) => t + (Number(x.montant) || 0), 0));
      const marge = Math.round(v.reduce((t, x) => t + (x.cout ? (Number(x.montant) || 0) - Number(x.cout) : 0), 0));
      let frac;
      if (jours) frac = jours / 30;
      else {
        const first = v.length ? Math.min(...v.map((x) => new Date(x.date).getTime())) : Date.now();
        frac = Math.max(1, (Date.now() - first) / (30 * 86400000));
      }
      const cout = Math.round(fixe * frac + googleMois * (jours ? Math.min(1, jours / 30) : 1));
      // Net HONNÊTE = marge (CA − coût des pièces) − coûts de prospection.
      return { ventes: v.length, ca, marge, cout, net: Math.round(marge - cout) };
    }
    return sendJSON(res, 200, {
      devise: 'USD',
      semaine: bloc(7),
      mois: bloc(30),
      global: bloc(0),
      postesMois: {
        mailforge: Number(conf.mailforgeMensuel) || 0,
        serveur: Number(conf.serveurMensuel) || 0,
        millionverifier: Number(conf.millionverifierMensuel) || 0,
        autres: Number(conf.autresMensuel) || 0,
        google: Math.round(googleMois),
      },
    });
  }

  // Événements notables (ratissage d'urgence, etc.) — lus par SIMA pour notifier.
  if (p === '/api/evenements' && method === 'GET') {
    let liste = lireEvenements();
    const depuis = Number(url.searchParams.get('depuis')) || 0;
    if (depuis) liste = liste.filter((e) => new Date(e.at).getTime() > depuis);
    return sendJSON(res, 200, { evenements: liste.slice(-50) });
  }

  // Paliers d'envoi par boîte (montée progressive 30 → 50) et santé sur 7 jours.
  if (p === '/api/boites' && method === 'GET') {
    return sendJSON(res, 200, { min: PALIER_MIN, max: PALIER_MAX, pas: PALIER_PAS, joursEntrePaliers: PALIER_JOURS, boites: lireBoites() });
  }

  // Performance de chaque boîte (principales + renfort). ?jours=30 (0 = depuis le début)
  if (p === '/api/boites/performance' && method === 'GET') {
    const jours = Math.max(0, Number(url.searchParams.get('jours') ?? 30) || 0);
    return sendJSON(res, 200, await performanceBoites(jours));
  }

  // --- Boîtes de RENFORT (bassin partagé par toutes les campagnes) ---
  // Les mots de passe n'en ressortent jamais : seulement « présent / absent ».
  if (p === '/api/renfort' && method === 'GET') {
    const auj = await envoyesAujParBoites();
    const boites = lireRenfort().boites.map((b) => {
      const user = String(b.user).trim().toLowerCase();
      return {
        user,
        depuis: b.depuis || '',
        quotaJour: capRenfort(b),
        envoyesAuj: auj.get(user) || 0,
        dernierLot: b.dernierLot || '',
        dernierResultat: b.dernierResultat || null,
        pause: b.pause || null,
        test: b.test || null,
        motDePasse: !!b.pass,
      };
    });
    return sendJSON(res, 200, { boites, quotaTotal: boites.filter((b) => !b.pause).reduce((t, b) => t + b.quotaJour, 0) });
  }
  if (p === '/api/renfort/import' && method === 'POST') {
    const body = await readBody(req);
    const lues = lireExportBoites(body.texte);
    if (!lues.length) return sendJSON(res, 200, { ok: false, message: 'Aucune boîte reconnue. Il faut une adresse et un mot de passe par ligne (fichier d\'export, ou « adresse, mot de passe »).' });
    const principales = new Set();
    for (const c of CAMPAIGNS) {
      const s = await campaignCtx.run(c.id, () => load('settings'));
      const u = String(s.smtp?.user || '').trim().toLowerCase();
      if (u) principales.add(u);
    }
    const j = lireRenfort();
    let ajoutees = 0, misesAJour = 0;
    const ignorees = [];
    for (const b of lues) {
      if (principales.has(b.user)) { ignorees.push(b.user); continue; } // déjà la boîte principale d'une campagne
      const ex = j.boites.find((x) => String(x.user).trim().toLowerCase() === b.user);
      if (ex) { Object.assign(ex, b); misesAJour++; }
      else { j.boites.push({ ...b, depuis: todayStr() }); ajoutees++; }
    }
    ecrireRenfort(j);
    return sendJSON(res, 200, { ok: true, lues: lues.length, ajoutees, misesAJour, ignorees });
  }
  // Tester la connexion d'une boîte (ou de toutes) : rien n'est envoyé.
  if (p === '/api/renfort/tester' && method === 'POST') {
    const body = await readBody(req);
    const s = await load('settings');
    const resultats = [];
    for (const b of lireRenfort().boites) {
      const user = String(b.user).trim().toLowerCase();
      if (body.user && String(body.user).trim().toLowerCase() !== user) continue;
      let ok = true, message = 'Connexion réussie';
      try {
        await makeTransport({ smtp: { ...s.smtp, user: b.user, pass: b.pass, ...(b.host ? { host: b.host, port: Number(b.port) || 587, secure: !!b.secure } : {}) } }).verify();
      } catch (e) { ok = false; message = String(e && e.message).slice(0, 160); }
      majRenfort(user, { test: { ok, message, le: new Date().toISOString() } });
      resultats.push({ user, ok, message });
    }
    return sendJSON(res, 200, { ok: true, resultats });
  }
  // Lancer tout de suite le lot du jour des boîtes de renfort (mêmes garde-fous que
  // le passage automatique : une fois par jour et par boîte, quotas, jours ouvrables).
  if (p === '/api/renfort/lancer' && method === 'POST') {
    if (tickBusy) return sendJSON(res, 200, { ok: false, message: 'Un envoi automatique est déjà en cours. Réessaie dans quelques minutes.' });
    tickBusy = true;
    tickSince = Date.now();
    try {
      return sendJSON(res, 200, { ok: true, resultat: await runRenfortOnce() });
    } finally {
      tickBusy = false;
    }
  }
  // Mettre une boîte en pause / la reprendre / la retirer du bassin.
  if (p === '/api/renfort/etat' && method === 'POST') {
    const body = await readBody(req);
    const user = String(body.user || '').trim().toLowerCase();
    const j = lireRenfort();
    const i = j.boites.findIndex((x) => String(x.user).trim().toLowerCase() === user);
    if (i < 0) return sendJSON(res, 404, { error: 'Boîte introuvable' });
    if (body.action === 'retirer') j.boites.splice(i, 1);
    else if (body.action === 'pause') j.boites[i].pause = { at: new Date().toISOString(), raison: 'Mise en pause à la main' };
    else if (body.action === 'reprendre') delete j.boites[i].pause;
    else return sendJSON(res, 400, { error: 'Action inconnue' });
    ecrireRenfort(j);
    return sendJSON(res, 200, { ok: true });
  }
  // Régler le budget Google sans redémarrer : { plafondMensuel, joursRemplissage }
  if (p === '/api/google-usage/plafond' && method === 'POST') {
    const body = await readBody(req);
    const cur = googleConfig();
    const next = {
      plafondMensuel: Math.min(GOOGLE_PLAFOND_ABSOLU, Math.max(0, Math.round(Number(body.plafondMensuel ?? cur.plafondMensuel) || 0))),
      joursRemplissage: Math.max(0, Math.round(Number(body.joursRemplissage ?? cur.joursRemplissage) || 0)),
      campagnes: Array.isArray(body.campagnes) ? body.campagnes.map(String) : cur.campagnes,
    };
    writeFileSync(GOOGLE_CONFIG_FILE, JSON.stringify(next));
    const g = googleUsage();
    return sendJSON(res, 200, { ok: true, ...next, partJour: g.partJour, restantAujourdhui: g.restant });
  }
  if (p === '/api/google-usage/reset' && method === 'POST') {
    googleSearchCount = 0;
    return sendJSON(res, 200, { ok: true, searches: 0 });
  }

  // --- MillionVerifier : vérification d'adresse en temps réel ---
  // GET  → état (actif, clé présente, solde de crédits) SANS jamais exposer la clé.
  // POST → enregistre/active la clé (data/millionverifier.json, hors dépôt) et
  //        la teste tout de suite via le solde de crédits.
  if (p === '/api/millionverifier' && method === 'GET') {
    const cfg = lireMvConfig();
    // Avance réelle : adresses « nouveau » déjà vérifiées (prêtes à envoyer) vs
    // encore en attente de vérification, toutes campagnes confondues.
    let pretes = 0, enAttente = 0;
    if (cfg.apiKey) {
      for (const c of CAMPAIGNS) {
        try {
          const cs = await campaignCtx.run(c.id, () => load('contacts'));
          for (const x of cs) {
            if (!x.email || x.status !== 'nouveau') continue;
            if (x.mvVerdict) pretes++; else enAttente++;
          }
        } catch { /* campagne illisible : on l'ignore */ }
      }
    }
    return sendJSON(res, 200, {
      actif: !!cfg.actif,
      aUneClef: !!cfg.apiKey,
      credits: cfg.apiKey ? await mvCredits() : null,
      pretes,
      enAttente,
    });
  }
  if (p === '/api/millionverifier' && method === 'POST') {
    const body = await readBody(req);
    const cur = lireMvConfig();
    const next = {
      apiKey: (body.apiKey != null ? String(body.apiKey).trim() : cur.apiKey) || '',
      actif: body.actif != null ? !!body.actif : !!cur.actif,
    };
    writeFileSync(MV_FILE, JSON.stringify(next));
    const credits = next.apiKey ? await mvCredits() : null;
    return sendJSON(res, 200, {
      ok: true,
      actif: next.actif,
      aUneClef: !!next.apiKey,
      credits,
      cleValide: credits != null, // le solde a répondu → la clé fonctionne
    });
  }

  // --- Gardien de livraison : état SPF/DKIM/DMARC/MX de la campagne courante ---
  if (p === '/api/deliverability' && method === 'GET') {
    const dl = await checkDeliverability(await load('settings'));
    return sendJSON(res, 200, dl);
  }

  // --- Historique quotidien du nombre de contacts (graphique de croissance) ---
  if (p === '/api/history' && method === 'GET') {
    const settings = await load('settings');
    return sendJSON(res, 200, { history: Array.isArray(settings.history) ? settings.history : [] });
  }

  // --- État général ---
  if (p === '/api/state' && method === 'GET') {
    const [settings, contacts, sends] = await Promise.all([
      load('settings'),
      load('contacts'),
      load('sends'),
    ]);
    return sendJSON(res, 200, {
      smtpConfigured: !!(settings.smtp.host && settings.smtp.user),
      contacts: contacts.length,
      sends: sends.length,
      syncMode: SYNC_MODE,
      dataDir: DATA_DIR,
      googleActive: !!(settings.googleApiKey && String(settings.googleApiKey).trim()),
    });
  }

  // --- Réglages ---
  if (p === '/api/settings' && method === 'GET') {
    const s = await load('settings');
    const masked = structuredClone(s);
    masked.smtp.pass = s.smtp.pass ? '********' : '';
    masked.imap = { ...(s.imap || {}) };
    masked.imap.pass = s.imap?.pass ? '********' : '';
    masked.googleApiKey = s.googleApiKey ? '********' : '';
    return sendJSON(res, 200, masked);
  }
  if (p === '/api/settings' && method === 'POST') {
    const body = await readBody(req);
    const cur = await load('settings');
    const next = {
      ...cur,
      ...body,
      smtp: { ...cur.smtp, ...(body.smtp || {}) },
      imap: { ...(cur.imap || {}), ...(body.imap || {}) },
      from: { ...cur.from, ...(body.from || {}) },
      warmup: { ...(cur.warmup || {}), ...(body.warmup || {}) },
      auto: { ...(cur.auto || {}), ...(body.auto || {}) },
    };
    // Ne pas écraser le mot de passe si l'utilisateur laisse le masque
    if (body.smtp && (body.smtp.pass === '********' || body.smtp.pass === undefined)) {
      next.smtp.pass = cur.smtp.pass;
    }
    if (body.imap && (body.imap.pass === '********' || body.imap.pass === undefined)) {
      next.imap.pass = cur.imap?.pass || '';
    }
    // Ne jamais effacer l'adresse d'envoi (smtp.user / from.email) par du vide
    // quand une adresse existe déjà : le formulaire Réglages n'est rempli qu'au
    // clic sur l'onglet, donc un enregistrement du seul mot de passe (champ
    // adresse vide à l'écran) blanchirait l'adresse. On la conserve.
    if (body.smtp && !String(body.smtp.user || '').trim() && cur.smtp && cur.smtp.user) {
      next.smtp.user = cur.smtp.user;
    }
    if (body.from && !String(body.from.email || '').trim() && cur.from && cur.from.email) {
      next.from.email = cur.from.email;
    }
    // Idem pour la clé Google (masque = on garde l'existante)
    if (body.googleApiKey === '********' || body.googleApiKey === undefined) {
      next.googleApiKey = cur.googleApiKey || '';
    }
    // Au moment où l'on active le réchauffement, on fixe le jour de départ
    if (next.warmup.enabled && !next.warmup.startDate) {
      next.warmup.startDate = todayStr();
    }
    await save('settings', next);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/warmup' && method === 'GET') {
    const [settings, sends] = await Promise.all([load('settings'), load('sends')]);
    const info = warmupInfo(settings, sends);
    // Même réchauffement désactivé, un plafond DUR s'applique : l'interface doit
    // le dire, sinon elle annonce « aucun plafond » alors qu'il y en a un.
    info.plafondQuotidien = quotaQuotidien(settings.auto);
    if (!info.enabled) {
      info.cap = info.plafondQuotidien;
      info.remaining = Math.max(0, info.plafondQuotidien - info.usedToday);
    }
    return sendJSON(res, 200, info);
  }

  // --- Automatisation quotidienne ---
  if (p === '/api/auto' && method === 'GET') {
    const [settings, sends] = await Promise.all([load('settings'), load('sends')]);
    const auto = settings.auto || {};
    const wu = warmupInfo(settings, sends);
    const quota = wu.enabled
      ? wu.remaining
      : Math.max(0, quotaQuotidien(auto) - countSentToday(sends));
    return sendJSON(res, 200, {
      auto,
      ranToday: auto.lastRunDate === todayStr(),
      quotaToday: quota,
      warmupEnabled: wu.enabled,
      busy: autoBusy,
    });
  }
  if (p === '/api/auto' && method === 'POST') {
    const body = await readBody(req);
    const settings = await load('settings');
    const cur = settings.auto || {};
    settings.auto = {
      ...cur,
      enabled: body.enabled ?? cur.enabled,
      templateId: body.templateId ?? cur.templateId,
      zones: Array.isArray(body.zones) ? body.zones : cur.zones || [],
      radiusKm: body.radiusKm ?? cur.radiusKm ?? 15,
      smallOnly: body.smallOnly ?? cur.smallOnly ?? true,
      scrape: body.scrape ?? cur.scrape ?? true,
      dailyLimit: Math.min(Number(body.dailyLimit ?? cur.dailyLimit ?? PLAFOND_QUOTIDIEN) || PLAFOND_QUOTIDIEN, PLAFOND_QUOTIDIEN),
      sendHour: body.sendHour ?? cur.sendHour ?? 8,
      weekdaysOnly: body.weekdaysOnly ?? cur.weekdaysOnly ?? true,
      accumulateZonesPerDay: body.accumulateZonesPerDay ?? cur.accumulateZonesPerDay ?? 4,
      findOnly: body.findOnly ?? cur.findOnly ?? false,
      notifyEmail: body.notifyEmail ?? cur.notifyEmail ?? '',
      // Part du quota réservée aux relances (0 à 0,8), voir runSendOnce.
      partRelances: Math.min(0.8, Math.max(0, Number(body.partRelances ?? cur.partRelances ?? 0) || 0)),
    };
    await save('settings', settings);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/auto/run' && method === 'POST') {
    // Lancement manuel : on ENVOIE d'abord (rapide), puis on ratisse (lent).
    const envoi = await runSendOnce(true);
    const ratissage = await runHarvestOnce(true);
    return sendJSON(res, 200, { ...envoi, ...ratissage, envoi, ratissage });
  }
  if (p === '/api/settings/test' && method === 'POST') {
    try {
      const s = await load('settings');
      const t = makeTransport(s);
      await t.verify();
      return sendJSON(res, 200, { ok: true, message: 'Connexion SMTP réussie ✓' });
    } catch (e) {
      return sendJSON(res, 200, { ok: false, message: 'Échec : ' + e.message });
    }
  }
  // Courriel de test : un seul envoi vers soi-même. Ne compte PAS dans le
  // réchauffement et n'est PAS enregistré dans le journal des envois.
  if (p === '/api/settings/testmail' && method === 'POST') {
    try {
      const body = await readBody(req);
      const s = await load('settings');
      const to = (body.to || s.from.email || s.smtp.user || '').trim();
      if (!to) throw new Error('Aucune adresse de destination');
      const t = makeTransport(s);
      const fromLine = s.from.name ? `"${s.from.name}" <${s.from.email}>` : s.from.email;
      const info = await t.sendMail({
        from: fromLine,
        to,
        subject: 'Test ✓ — App Prospection Garages',
        text:
          'Bravo ! Si tu lis ce courriel, ta configuration d\'envoi fonctionne.\n\n' +
          'Vérifie deux choses :\n' +
          '1) Ce message est-il arrivé dans la boîte de réception (et non dans les pourriels) ?\n' +
          '2) Le nom d\'expéditeur et l\'adresse sont-ils corrects ?\n\n' +
          'Tu peux maintenant lancer tes vraies campagnes.\n\n' +
          '— App Prospection Garages',
      });
      return sendJSON(res, 200, {
        ok: true,
        message: 'Courriel de test envoyé à ' + to + ' ✓ — vérifie ta boîte (et les pourriels).',
        messageId: info.messageId || '',
      });
    } catch (e) {
      return sendJSON(res, 200, { ok: false, message: 'Échec : ' + e.message });
    }
  }

  // --- Recherche de garages ---
  if (p === '/api/search' && method === 'POST') {
    const { zone, radiusKm = 15, scrape = true, maxScrape = 200, smallOnly = true } =
      await readBody(req);
    if (!zone || !zone.trim()) return sendJSON(res, 400, { error: 'Zone requise' });
    try {
      const { center, list, excludedBig, scraped, source } = await searchGarages(zone, {
        radiusKm: Number(radiusKm) || 15,
        smallOnly,
        scrape,
        maxScrape,
      });
      return sendJSON(res, 200, {
        zone: zone.trim(),
        center,
        source,
        total: list.length,
        withEmail: list.filter((g) => g.email).length,
        scrapedFound: scraped,
        excludedBig,
        results: list,
      });
    } catch (e) {
      return sendJSON(res, 200, { error: e.message });
    }
  }

  // --- Contacts ---
  if (p === '/api/contacts' && method === 'GET') {
    return sendJSON(res, 200, await load('contacts'));
  }
  if (p === '/api/funnel' && method === 'GET') {
    const [contacts, sends] = await Promise.all([load('contacts'), load('sends')]);
    return sendJSON(res, 200, buildFunnel(contacts, sends));
  }
  if (p === '/api/contacts/import' && method === 'POST') {
    const { items = [] } = await readBody(req);
    const contacts = await load('contacts');
    const { added, skipped } = importItems(await keepDeliverable(items), contacts);
    await save('contacts', contacts);
    return sendJSON(res, 200, { added, skipped, total: contacts.length });
  }
  if (p === '/api/contacts/save' && method === 'POST') {
    const body = await readBody(req);
    const contacts = await load('contacts');
    if (body.id) {
      const idx = contacts.findIndex((c) => c.id === body.id);
      if (idx >= 0) contacts[idx] = { ...contacts[idx], ...body };
    } else {
      contacts.push({
        id: randomUUID(),
        status: 'nouveau',
        addedAt: new Date().toISOString(),
        source: 'manuel',
        ...body,
        email: (body.email || '').trim().toLowerCase(),
      });
    }
    await save('contacts', contacts);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/contacts/delete' && method === 'POST') {
    const { ids = [] } = await readBody(req);
    let contacts = await load('contacts');
    contacts = contacts.filter((c) => !ids.includes(c.id));
    await save('contacts', contacts);
    return sendJSON(res, 200, { ok: true, total: contacts.length });
  }

  // --- Modèles de courriel ---
  if (p === '/api/templates' && method === 'GET') {
    return sendJSON(res, 200, await load('templates'));
  }
  if (p === '/api/templates/save' && method === 'POST') {
    const body = await readBody(req);
    const templates = await load('templates');
    if (body.id) {
      const idx = templates.findIndex((t) => t.id === body.id);
      if (idx >= 0)
        templates[idx] = { ...templates[idx], ...body, updatedAt: new Date().toISOString() };
    } else {
      templates.push({
        id: randomUUID(),
        name: body.name || 'Sans titre',
        subject: body.subject || '',
        body: body.body || '',
        updatedAt: new Date().toISOString(),
      });
    }
    await save('templates', templates);
    return sendJSON(res, 200, { ok: true });
  }
  if (p === '/api/templates/delete' && method === 'POST') {
    const { id } = await readBody(req);
    let templates = await load('templates');
    templates = templates.filter((t) => t.id !== id);
    await save('templates', templates);
    return sendJSON(res, 200, { ok: true });
  }

  // --- Aperçu ---
  if (p === '/api/preview' && method === 'POST') {
    const { templateId, contactId } = await readBody(req);
    const [templates, contacts, settings] = await Promise.all([
      load('templates'),
      load('contacts'),
      load('settings'),
    ]);
    const tpl = templates.find((t) => t.id === templateId);
    const contact =
      contacts.find((c) => c.id === contactId) ||
      { name: 'Garage Exemple', city: 'Montréal', email: 'exemple@garage.com' };
    if (!tpl) return sendJSON(res, 400, { error: 'Modèle introuvable' });
    return sendJSON(res, 200, {
      to: contact.email,
      subject: renderTemplate(tpl.subject, contact),
      body: buildEmailBody(renderTemplate(tpl.body, contact), settings),
    });
  }

  // --- Envoi ---
  if (p === '/api/send' && method === 'POST') {
    const { templateId, contactIds = [] } = await readBody(req);
    const [templates, contacts, settings, sends] = await Promise.all([
      load('templates'),
      load('contacts'),
      load('settings'),
      load('sends'),
    ]);
    const tpl = templates.find((t) => t.id === templateId);
    if (!tpl) return sendJSON(res, 400, { error: 'Modèle introuvable' });
    let transport;
    try {
      transport = makeTransport(settings);
    } catch (e) {
      return sendJSON(res, 400, { error: e.message });
    }
    let targets = contacts.filter((c) => contactIds.includes(c.id) && c.email);

    // PLAFOND QUOTIDIEN — il s'applique À L'ENVOI MANUEL AUSSI.
    // Avant, ce bloc était conditionné à `wu.enabled` : réchauffement éteint,
    // on pouvait cocher 500 contacts dans l'onglet Envoi et tout expédier d'un
    // coup. C'est ce qui a fait couper les 12 boîtes Hostinger le 11 sept. 2026.
    // Le surplus n'est pas perdu : il reste `nouveau` et repart demain.
    let held = 0;
    const wu = warmupInfo(settings, sends);
    const capJour = wu.enabled ? wu.cap : quotaQuotidien(settings.auto);
    const resteJour = Math.max(0, capJour - wu.usedToday);
    if (resteJour <= 0) {
      return sendJSON(res, 200, {
        sent: 0,
        failed: 0,
        held: targets.length,
        capReached: true,
        cap: capJour,
        usedToday: wu.usedToday,
        results: [],
      });
    }
    if (targets.length > resteJour) {
      held = targets.length - resteJour;
      targets = targets.slice(0, resteJour);
    }

    const { results, skippedDuplicate, fatal } = await deliverToContacts(settings, tpl, targets, sends, contacts);
    await Promise.all([save('sends', sends), save('contacts', contacts)]);
    const ok = results.filter((r) => r.status === 'ok').length;
    return sendJSON(res, 200, {
      sent: ok,
      failed: results.length - ok,
      fatal: fatal || undefined, // lot interrompu : compte bloqué / identifiants refusés
      held,
      duplicatesSkipped: skippedDuplicate,
      cap: capJour, // le plafond s applique aussi hors rechauffement
      usedToday: wu.usedToday + ok,
      results,
    });
  }

  // --- Journal des envois ---
  if (p === '/api/sends' && method === 'GET') {
    const sends = await load('sends');
    return sendJSON(res, 200, sends.slice(-500).reverse());
  }

  // --- Réponses reçues ---
  if (p === '/api/replies/check' && method === 'POST') {
    try {
      const r = await checkReplies();
      return sendJSON(res, 200, r);
    } catch (e) {
      return sendJSON(res, 200, { error: e.message });
    }
  }
  if (p === '/api/replies' && method === 'GET') {
    const [replies, sends, contacts, brouillons] = await Promise.all([load('replies'), load('sends'), load('contacts'), load('brouillons')]);
    // Ce que le répondeur a préparé pour chaque message (brouillon, ou « à un humain »).
    const prepare = new Map(brouillons.filter((b) => b.etat === 'brouillon' || b.etat === 'humain').map((b) => [b.replyId, b]));
    // Réponses que TU as envoyées depuis l'app (bouton « Répondre »).
    const mesReponses = sends.filter((s) => s.isReply && s.status === 'ok' && s.contactId);
    const parId = new Map(contacts.map((c) => [c.id, c]));
    const ventesPar = new Map();
    for (const v of lireJson(VENTES_FILE, { ventes: [] }).ventes) {
      const a = v.attribution;
      if (!a || a.campagne !== currentCampaign() || !a.contactId || venteAnnulee(v)) continue;
      ventesPar.set(a.contactId, [...(ventesPar.get(a.contactId) || []), { id: v.id, montant: v.montant, source: v.source, date: v.date }]);
    }
    const sorted = replies
      .slice()
      .map((r) => {
        // « Répondu par moi » : une réponse envoyée à ce contact APRÈS la sienne.
        const repondu = mesReponses.some(
          (s) => s.contactId === r.contactId && new Date(s.at) >= new Date(r.date)
        );
        const c = parId.get(r.contactId) || {};
        const b = !repondu && r.messageId ? prepare.get(r.messageId) : null;
        const brouillon = b ? { etat: b.etat, texte: b.texte || '', raison: b.raison || '' } : null;
        return { ...r, repondu, brouillon, interesse: c.interesse || null, soumission: c.soumission || null, segment: c.segment || null, ventes: ventesPar.get(r.contactId) || [] };
      })
      .sort((a, b) => new Date(b.date) - new Date(a.date));
    return sendJSON(res, 200, sorted);
  }
  // Déplacer un contact d'une liste à l'autre à la main (demande de Joel, 9 nov 2026).
  // Segments : 'a-traiter' (remis dans la colonne centrale), 'pas-interesse', 'desabonne'.
  // L'« intéressé » se gère par le bouton ⭐ (c.interesse), pas ici.
  if (p === '/api/replies/segment' && method === 'POST') {
    const body = await readBody(req);
    const valides = ['a-traiter', 'pas-interesse', 'desabonne'];
    const seg = body.segment === null || body.segment === '' ? null : body.segment;
    if (seg !== null && !valides.includes(seg)) return sendJSON(res, 400, { error: 'segment inconnu' });
    const contacts = await load('contacts');
    const idx = contacts.findIndex((c) => c.id === body.contactId);
    if (idx < 0) return sendJSON(res, 404, { error: 'contact introuvable' });
    // 'a-traiter' = pas de segment (on l'enlève). Sinon on pose le segment.
    if (seg === null || seg === 'a-traiter') delete contacts[idx].segment;
    else contacts[idx].segment = seg;
    await save('contacts', contacts);
    return sendJSON(res, 200, { ok: true, segment: contacts[idx].segment || null });
  }
  // --- Leads « À RAPPELER » : garages intéressés dont on a le numéro ---
  // La liste de travail (la campagne courante). Plus vieux d'abord = priorité par
  // attente, comme le veut Joel. SIMA, lui, lit /api/leads/tous (toutes campagnes).
  if (p === '/api/leads' && method === 'GET') {
    const contacts = await load('contacts');
    const leads = contacts
      .filter((c) => c.aRappeler && !c.rappelFait)
      .map((c) => ({
        contactId: c.id,
        name: c.name || '',
        email: c.email || '',
        tel: c.aRappeler.tel,
        sujet: c.aRappeler.sujet || '',
        depuis: c.aRappeler.depuis || null,
        zone: c.zone || c.city || '',
      }))
      .sort((a, b) => new Date(a.depuis || 0) - new Date(b.depuis || 0));
    return sendJSON(res, 200, { leads, autoActif: !!(await load('settings')).auto?.demandeNumeroActif });
  }
  // Marquer un lead rappelé (bouton ✅ Rappelé). Suivi de tâche d'ÉQUIPE : Joel ne
  // rappelle pas lui-même, il supervise. On enregistre QUI (rappelePar) et QUAND
  // (rappelFait), et on garde une photo du numéro/sujet (rappelInfo) pour la liste
  // des rappelés, puisqu'on retire le drapeau « à rappeler ».
  if (p === '/api/leads/fait' && method === 'POST') {
    const body = await readBody(req);
    const contacts = await load('contacts');
    const idx = contacts.findIndex((c) => c.id === body.contactId);
    if (idx < 0) return sendJSON(res, 404, { error: 'contact introuvable' });
    const c = contacts[idx];
    const par = String(body.par || '').trim().slice(0, 40);
    c.rappelFait = new Date().toISOString();
    if (par) c.rappelePar = par; else delete c.rappelePar;
    c.rappelInfo = { tel: (c.aRappeler && c.aRappeler.tel) || c.phone || '', sujet: (c.aRappeler && c.aRappeler.sujet) || '' };
    delete c.aRappeler;
    await save('contacts', contacts);
    return sendJSON(res, 200, { ok: true });
  }
  // Remettre un lead « à rappeler » (annuler un Rappelé marqué par erreur).
  if (p === '/api/leads/refaire' && method === 'POST') {
    const body = await readBody(req);
    const contacts = await load('contacts');
    const idx = contacts.findIndex((c) => c.id === body.contactId);
    if (idx < 0) return sendJSON(res, 404, { error: 'contact introuvable' });
    const c = contacts[idx];
    c.aRappeler = {
      tel: (c.rappelInfo && c.rappelInfo.tel) || c.phone || '',
      depuis: new Date().toISOString(),
      sujet: (c.rappelInfo && c.rappelInfo.sujet) || '',
    };
    delete c.rappelFait;
    delete c.rappelePar;
    await save('contacts', contacts);
    return sendJSON(res, 200, { ok: true });
  }
  // Liste des garages DÉJÀ rappelés (campagne courante) — pour que Joel supervise
  // le travail de l'équipe : qui a rappelé qui, et quand. Les 100 plus récents.
  if (p === '/api/leads/faits' && method === 'GET') {
    const contacts = await load('contacts');
    const faits = contacts
      .filter((c) => c.rappelFait)
      .map((c) => ({
        contactId: c.id,
        name: c.name || '',
        email: c.email || '',
        tel: (c.rappelInfo && c.rappelInfo.tel) || c.phone || '',
        sujet: (c.rappelInfo && c.rappelInfo.sujet) || '',
        zone: c.zone || c.city || '',
        quand: c.rappelFait,
        par: c.rappelePar || '',
      }))
      .sort((a, b) => new Date(b.quand) - new Date(a.quand))
      .slice(0, 100);
    return sendJSON(res, 200, { faits });
  }
  // Les rappelés de TOUTES les campagnes, avec leur type (acheteur / partenaire).
  if (p === '/api/leads/faits/tous' && method === 'GET') {
    return sendJSON(res, 200, { faits: await tousLesRappeles() });
  }
  // Interrupteur de la réponse auto « demander le numéro » (rodage → OFF au départ).
  if (p === '/api/leads/auto' && method === 'POST') {
    const body = await readBody(req);
    const settings = await load('settings');
    settings.auto = settings.auto || {};
    settings.auto.demandeNumeroActif = !!body.actif;
    await save('settings', settings);
    return sendJSON(res, 200, { ok: true, actif: settings.auto.demandeNumeroActif });
  }
  // Adresse d'abonnement au calendrier des rappels (pour Google Agenda). Derrière
  // la connexion : le jeton ne sort jamais, c'est Joel qui copie son URL dans l'app.
  if (p === '/api/calendrier/url' && method === 'GET') {
    const conf = calendrierConfig();
    const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
      || (req.socket && req.socket.encrypted ? 'https' : 'http');
    const host = req.headers['x-forwarded-host'] || req.headers.host || ('localhost:' + PORT);
    return sendJSON(res, 200, { url: `${proto}://${host}/rappels.ics?jeton=${conf.jeton}` });
  }
  // Fil de conversation complet avec un contact — pour le bouton « voir le
  // courriel envoyé / la chaîne ». Fusionne les courriels ENVOYÉS (sujet stocké,
  // corps reconstitué depuis le modèle) et les réponses REÇUES, en ordre
  // chronologique. Chaque entrée porte `sens` : « envoye » ou « recu ».
  if (p === '/api/sent' && method === 'GET') {
    const contactId = url.searchParams.get('contactId');
    if (!contactId) return sendJSON(res, 400, { error: 'contactId requis' });
    const [sends, contacts, templates, settings, replies] = await Promise.all([
      load('sends'), load('contacts'), load('templates'), load('settings'), load('replies'),
    ]);
    const contact = contacts.find((c) => c.id === contactId);
    const envoyes = sends
      .filter((s) => s.contactId === contactId && s.status === 'ok')
      .map((s) => {
        const tpl = templates.find((t) => t.id === s.templateId);
        let subject = s.subject || '';
        let corps = '';
        if (s.isReply) {
          corps = '(Ta réponse envoyée depuis l\'app — le texte n\'est pas conservé.)';
        } else if (tpl && contact) {
          subject = subject || renderTemplate(tpl.subject, contact);
          corps = buildEmailBody(renderTemplate(tpl.body, contact), settings);
        } else {
          corps = '(Le modèle de ce courriel a été supprimé — le texte exact ne peut pas être reconstitué.)';
        }
        return {
          at: s.at, sens: 'envoye', subject, corps,
          modele: s.isReply ? 'Ta réponse' : (tpl ? tpl.name : 'Modèle supprimé'),
        };
      });
    const recus = replies
      .filter((r) => r.contactId === contactId)
      .map((r) => ({
        at: r.date, sens: 'recu', subject: r.subject || '', corps: r.text || '',
        modele: r.from ? `De ${r.from}` : 'Réponse reçue',
      }));
    const fil = [...envoyes, ...recus].sort((a, b) => new Date(a.at) - new Date(b.at));
    return sendJSON(res, 200, {
      contact: contact ? { name: contact.name, email: contact.email } : null,
      fil,
    });
  }
  if (p === '/api/reply/send' && method === 'POST') {
    const { contactId, body } = await readBody(req);
    if (!contactId || !body || !String(body).trim())
      return sendJSON(res, 400, { error: 'Message vide' });
    try {
      const r = await sendReplyTo(contactId, body);
      await brouillonsEnvoyes(contactId, 'humain'); // le brouillon du répondeur, s'il y en avait un, est réglé
      return sendJSON(res, 200, r);
    } catch (e) {
      return sendJSON(res, 200, { error: e.message });
    }
  }
  // État du répondeur (pour l'onglet Réponses). Ne renvoie jamais la clé.
  if (p === '/api/repondeur' && method === 'GET') {
    const conf = repondeurConfig();
    const etat = await etatRepondeur(CLE_API_FILE);
    return sendJSON(res, 200, { mode: conf.mode, cle: etat.cle, sdk: etat.sdk, modele: MODELE_REPONDEUR, aujourdhui: repondeurFaitAuj(), maxParJour: conf.maxParJour });
  }
  // Faire passer le répondeur tout de suite sur la campagne affichée (sinon il passe
  // tout seul après chaque lecture des boîtes, aux 30 minutes).
  if (p === '/api/repondeur/passer' && method === 'POST') {
    try {
      return sendJSON(res, 200, { ok: true, enFile: await repondeurPlanifier() });
    } catch (e) {
      return sendJSON(res, 200, { error: e.message });
    }
  }
  // Écarter le brouillon (ou l'avis « à un humain ») d'un contact, sans rien envoyer.
  if (p === '/api/repondeur/ignorer' && method === 'POST') {
    const { contactId } = await readBody(req);
    if (!contactId) return sendJSON(res, 400, { error: 'contactId requis' });
    const brouillons = await load('brouillons');
    let n = 0;
    for (const b of brouillons) {
      if (b.contactId === contactId && (b.etat === 'brouillon' || b.etat === 'humain')) { b.etat = 'ignore'; b.majLe = new Date().toISOString(); n++; }
    }
    if (n) await save('brouillons', brouillons);
    return sendJSON(res, 200, { ok: true, ignores: n });
  }

  // --- Statistiques ---
  if (p === '/api/stats' && method === 'GET') {
    const [sends, contacts] = await Promise.all([load('sends'), load('contacts')]);
    const now = new Date();
    const startDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startWeek = startDay - 6 * 86400000;
    let today = 0,
      week = 0,
      ok = 0,
      err = 0;
    const byZone = {};
    for (const s of sends) {
      const t = new Date(s.at).getTime();
      if (t >= startDay) today++;
      if (t >= startWeek) week++;
      if (s.status === 'ok') ok++;
      else err++;
      const z = s.zone || '—';
      byZone[z] = (byZone[z] || 0) + 1;
    }
    const byStatus = {};
    for (const c of contacts) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
    return sendJSON(res, 200, {
      totalSends: sends.length,
      today,
      week,
      ok,
      err,
      contacts: contacts.length,
      byZone: Object.entries(byZone).sort((a, b) => b[1] - a[1]),
      byStatus,
    });
  }

  return sendJSON(res, 404, { error: 'Route inconnue' });
}

// ---------------------------------------------------------------------------
//  Serveur
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      // Chaque requête API s'exécute dans le contexte de sa campagne (en-tête X-Campaign)
      const hc = (req.headers['x-campaign'] || '').toString();
      const camp = CAMPAIGNS.some((x) => x.id === hc) ? hc : 'garages';
      return await campaignCtx.run(camp, () => handleApi(req, res, url));
    }
    // Calendrier d'abonnement des garages à rappeler (.ics) + version JSON.
    // Protégé par un jeton dans l'URL (Google Agenda ne peut pas envoyer d'en-tête).
    // Public (hors auth) exprès : c'est Google/les appareils de l'équipe qui lisent.
    if (url.pathname === '/rappels.ics' || url.pathname === '/rappels.json') {
      const conf = calendrierConfig();
      const recu = Buffer.from(String(url.searchParams.get('jeton') || ''));
      const attendu = Buffer.from(conf.jeton);
      if (recu.length !== attendu.length || !timingSafeEqual(recu, attendu)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Jeton invalide');
      }
      const leads = await tousLesLeads();
      if (url.pathname === '/rappels.json') {
        return sendJSON(res, 200, { at: new Date().toISOString(), leads });
      }
      res.writeHead(200, {
        'Content-Type': 'text/calendar; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Disposition': 'inline; filename="rappels-bifco.ics"',
      });
      return res.end(construireICS(leads));
    }
    // Si l'auth est active et qu'on n'est pas connecté, on sert la page de connexion.
    // Exception : les images et styles (logo, favicon…) restent accessibles pour que
    // la page de connexion puisse les afficher (ce ne sont pas des données sensibles).
    const isPublicAsset = /\.(png|jpe?g|gif|svg|webp|ico|css)$/i.test(url.pathname);
    if (AUTH_ENABLED && !isAuthed(req) && url.pathname !== '/login.html' && !isPublicAsset) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(readFileSync(path.join(PUBLIC_DIR, 'login.html')));
    }
    return serveStatic(req, res);
  } catch (e) {
    sendJSON(res, 500, { error: e.message || 'Erreur serveur' });
  }
});

await ensureData();
server.listen(PORT, () => {
  console.log('');
  console.log('  ✅  App Courriels Garages démarrée');
  console.log(
    SYNC_MODE
      ? '  🔄  Synchronisation OneDrive ACTIVE (données partagées entre tes PC)'
      : '  💾  Données locales (pas de synchronisation)'
  );
  console.log('  👉  Ouvre ton navigateur à : http://localhost:' + PORT);
  console.log('');
  console.log('  (Laisse cette fenêtre ouverte pendant que tu utilises l\'app.)');
});

// Reclassement UNIQUE des anciennes réponses (demande de Joel, 9 nov 2026) :
// range les « non merci » / désabonnements déjà reçus dans les bonnes colonnes.
// Une seule fois (marqueur-fichier), non bloquant pour le démarrage.
setTimeout(() => reclasserSegmentsV1().catch((e) => console.error('  ⚠  Reclassement :', e.message)), 8000);

// Rattrapage UNIQUE des leads « à rappeler » (demande de Joel, 10 nov 2026) :
// verse dans « À rappeler » les garages déjà intéressés avec un numéro. Après le
// reclassement (pour ne jamais rappeler un refus), une seule fois, non bloquant.
setTimeout(() => rattrapageLeadsV1().catch((e) => console.error('  ⚠  Rattrapage leads :', e.message)), 12000);
setTimeout(() => remiseRebondsMousV1().catch((e) => console.error('  ⚠  Remise des rebonds mous :', e.message)), 16000);
setTimeout(() => nettoyageLeadsV3().catch((e) => console.error('  ⚠  Nettoyage leads v3 :', e.message)), 20000);

// Exécute une tâche pour CHAQUE campagne, chacune dans son propre contexte.
function forEachCampaign(fn) {
  for (const camp of CAMPAIGNS) {
    campaignCtx.run(camp.id, () => Promise.resolve(fn(camp.id)).catch(() => {}));
  }
}

// Automatisation : au démarrage (après 10 s) puis toutes les 15 minutes.
// DEUX passages, dans l'ordre :
//   1) ENVOI pour les 13 campagnes d'abord (rapide) — aucune ne reste à 0 ;
//   2) RATISSAGE ensuite (lent) — remplit la réserve sans retarder l'envoi.
// Chaque phase ne fait son travail qu'une fois par jour (garde interne par date).
// VERROU anti-chevauchement : un passage complet (13 envois + 13 ratissages)
// peut durer plus de 15 min. Sans verrou, setInterval empilait les passages
// (jusqu'à 5 lots en parallèle le 11 sept. 2026). Si un passage tourne encore,
// le suivant est simplement sauté ; on ne perd rien (garde interne par date).
let tickBusy = false;
let tickSince = 0;
// Pré-vérification EN AVANCE (MillionVerifier) : teste les contacts du bassin
// AVANT l'envoi, pour que la réserve reflète les adresses VRAIMENT envoyables et
// qu'on connaisse son avance réelle. Tourne en arrière-plan, plafonnée par passage
// (ne dépense pas tout d'un coup, ne ralentit pas l'envoi). Les adresses mortes
// passent en « invalide » ; les bonnes gardent « nouveau » avec un verdict en cache
// (donc l'envoi ne les revérifie pas). Une panne/0 crédit n'inscrit rien → réessai.
async function runVerifyPass(maxParTick) {
  if (!mvActif()) return { skipped: 'mv-off' };
  if (maxParTick <= 0) return { skipped: 'budget-0' };
  const contacts = await load('contacts');
  const aVerifier = contacts.filter((c) => c.email && c.status === 'nouveau' && !c.mvVerdict);
  if (!aVerifier.length) return { skipped: 'rien' };
  let verifies = 0, invalides = 0;
  for (const c of aVerifier.slice(0, maxParTick)) {
    const vd = await verifierAdresse(c.email);
    if (vd === 'off') break; // désactivé entre-temps
    if (vd === 'inconnu') continue; // panne / crédits épuisés → on n'inscrit rien, réessai plus tard
    c.mvVerdict = vd;
    c.mvLe = todayStr();
    if (vd === 'invalide') { c.status = 'invalide'; invalides++; }
    verifies++;
  }
  if (verifies) await save('contacts', contacts);
  return { verifies, invalides, restants: Math.max(0, aVerifier.length - verifies) };
}

async function autoTick() {
  if (tickBusy) {
    console.log(`  ⏭️  Passage automatique sauté : le précédent tourne encore depuis ${Math.round((Date.now() - tickSince) / 60000)} min`);
    return;
  }
  tickBusy = true;
  tickSince = Date.now();
  try {
    // Paliers des boîtes (une fois par jour, AVANT l'envoi pour qu'il en profite).
    try { await evaluerPaliers(); } catch (e) { console.log('  ⚠️  Évaluation des paliers échouée :', e.message); }
    try { await checkMvCreditsAndAlert(); } catch (e) { console.log('  ⚠️  Vérif crédits MillionVerifier échouée :', e.message); }
    // Phase 1 — ENVOI (séquentiel, rapide)
    for (const camp of CAMPAIGNS) {
      try {
        const r = await campaignCtx.run(camp.id, () => runSendOnce());
        if (r && !r.skipped) console.log(`  📧  [${camp.id}] Envoi :`, JSON.stringify(r));
      } catch (e) { console.log(`  ⚠️  [${camp.id}] Envoi échoué :`, e.message); }
    }
    // Phase 1b — BOÎTES DE RENFORT : après le lot normal, une fois par jour et par boîte.
    try {
      const r = await runRenfortOnce();
      if (r && !r.skipped) console.log('  📮  Boîtes de renfort :', JSON.stringify(r));
    } catch (e) { console.log('  ⚠️  Boîtes de renfort échouées :', e.message); }
    // Phase 2 — RATISSAGE (séquentiel, lent). Les campagnes les plus À SEC passent
    // en premier : ce sont elles qui profitent de la part Google du jour.
    const reserve = new Map();
    for (const camp of CAMPAIGNS) {
      try {
        const cs = await campaignCtx.run(camp.id, () => load('contacts'));
        reserve.set(camp.id, cs.filter((c) => c.email && c.status === 'nouveau').filter(horsMicrosoft()).length);
      } catch { reserve.set(camp.id, 0); }
    }
    const parReserve = [...CAMPAIGNS].sort((a, b) => reserve.get(a.id) - reserve.get(b.id));
    for (const camp of parReserve) {
      try {
        const r = await campaignCtx.run(camp.id, () => runHarvestOnce());
        if (r && !r.skipped) console.log(`  🔎  [${camp.id}] Ratissage :`, JSON.stringify(r));
      } catch (e) { console.log(`  ⚠️  [${camp.id}] Ratissage échoué :`, e.message); }
    }
    // Phase 3 — PRÉ-VÉRIFICATION des adresses, en avance, plafonnée GLOBALEMENT
    // pour ne pas tout dépenser ni étirer le passage. Les plus à sec d'abord.
    if (mvActif()) {
      let budget = Number(lireMvConfig().verifParTick) || 150;
      for (const camp of parReserve) {
        if (budget <= 0) break;
        try {
          const r = await campaignCtx.run(camp.id, () => runVerifyPass(budget));
          if (r && r.verifies) {
            budget -= r.verifies;
            console.log(`  🛡️  [${camp.id}] Vérif avance : ${r.verifies} testées, ${r.invalides} invalides, ${r.restants} restantes`);
          }
        } catch (e) { console.log(`  ⚠️  [${camp.id}] Vérif avance échouée :`, e.message); }
      }
    }
  } finally {
    tickBusy = false;
  }
}
setTimeout(autoTick, 10000);
setInterval(autoTick, 15 * 60 * 1000);

// Mise à jour automatique depuis GitHub, toutes les heures (demande de Joel,
// 9 nov 2026). Prudente : fast-forward seulement, données jamais touchées, et
// JAMAIS pendant un lot d'envoi/ratissage (verrou tickBusy). Voir mise-a-jour-auto.js.
demarrerMiseAJourAuto({ envoiEnCours: () => tickBusy });

// Vérifie automatiquement les réponses reçues (au démarrage puis toutes les 30 min), par campagne
setTimeout(() => {
  forEachCampaign((id) =>
    checkReplies().then((r) => {
      if (r && r.new > 0) console.log(`  💬  [${id}] Réponses : ${r.new} nouvelle(s)`);
    })
  );
}, 30000);
setInterval(() => forEachCampaign(() => checkReplies()), 30 * 60 * 1000);

// Réponses reçues par les boîtes de RENFORT : toutes les 30 min, décalé de 15 min
// par rapport aux boîtes principales (les deux écrivent dans les mêmes fichiers).
// Une boîte n'est lue que pour les campagnes où elle a envoyé depuis 90 jours.
let renfortRepliesBusy = false;
async function checkRepliesRenfort() {
  if (renfortRepliesBusy || tickBusy) return; // jamais pendant un lot d'envoi
  const boites = lireRenfort().boites.filter((b) => b.user && b.pass);
  if (!boites.length) return;
  renfortRepliesBusy = true;
  try {
    const depuis = Date.now() - 90 * 86400000;
    for (const camp of CAMPAIGNS) {
      const sends = await campaignCtx.run(camp.id, () => load('sends'));
      const utilisees = new Set();
      for (const s of sends) if (s.boite && s.status === 'ok' && new Date(s.at).getTime() >= depuis) utilisees.add(s.boite);
      for (const b of boites) {
        if (!utilisees.has(String(b.user).trim().toLowerCase())) continue;
        try {
          const r = await campaignCtx.run(camp.id, () => checkReplies(b));
          if (r && r.new > 0) console.log(`  💬  [${camp.id}] Réponses (renfort ${b.user}) : ${r.new} nouvelle(s)`);
        } catch (e) { console.log(`  ⚠️  [${camp.id}] Réponses renfort ${b.user} :`, e.message); }
      }
    }
  } finally {
    renfortRepliesBusy = false;
  }
}
setTimeout(() => {
  checkRepliesRenfort().catch(() => {});
  setInterval(() => checkRepliesRenfort().catch(() => {}), 30 * 60 * 1000);
}, 15 * 60 * 1000);

// Gardien de livraison : vérifie SPF/DKIM/DMARC/MX de chaque campagne au
// démarrage (après 60 s) puis toutes les 12 h, et alerte par courriel sur
// tout nouveau problème — pour toutes les adresses, présentes et futures.
setTimeout(() => checkAllDeliverabilityAndAlert().catch(() => {}), 60000);
setInterval(() => checkAllDeliverabilityAndAlert().catch(() => {}), 12 * 60 * 60 * 1000);

// Gardien de campagne : vérifie aux 3 h que les envois se font, alerte sinon.
setTimeout(() => checkCampaignHealthAndAlert().catch(() => {}), 90000);
setInterval(() => checkCampaignHealthAndAlert().catch(() => {}), 3 * 60 * 60 * 1000);

// Point de départ de l'historique au démarrage (pour que le graphique ait tout
// de suite une valeur, sans attendre le prochain ratissage), puis chaque jour.
function snapshotHistory() {
  forEachCampaign(async () => {
    try {
      const settings = await load('settings');
      const contacts = await load('contacts');
      recordDailyCount(settings, contacts.length, 0);
      await save('settings', settings);
    } catch {
      /* ignore */
    }
  });
}
setTimeout(snapshotHistory, 15000);
setInterval(snapshotHistory, 6 * 60 * 60 * 1000);
