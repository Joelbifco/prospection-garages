// ============================================================================
//  Alimenter — verse les trouvailles du moissonneur dans les campagnes de l'app.
//
//  Chaque nuit (cron), il remonte la RÉSERVE de contacts « nouveau » de chaque
//  campagne jusqu'à une cible. L'envoi lui-même reste celui de l'app (plafond
//  par boîte, un lot par jour, désabonnements, vérification des adresses).
//
//  Règles :
//    - un courriel déjà dans N'IMPORTE quelle campagne n'est jamais rajouté ;
//    - une seule adresse par entreprise (par nom de domaine) ;
//    - jamais un organisme public, une école, une église ;
//    - jamais un site qui affiche « pas de sollicitation » ;
//    - le domaine doit pouvoir recevoir du courriel (MX) ;
//    - la note du contact dit SUR QUELLE PAGE le courriel était affiché.
//
//  Usage :  node alimenter.mjs          (verse pour vrai)
//           SEC=1 node alimenter.mjs    (à blanc : montre ce qu'il ferait)
//  Arrêt :  créer le fichier STOP dans le dossier de la moisson.
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import dns from 'node:dns/promises';
import { randomUUID } from 'node:crypto';
import { execSync } from 'node:child_process';
import { PROV, province } from './provinces.mjs';

const DIR = process.env.MOISSON_DIR || '/root/moisson';
const DATA = process.env.PROSPECTION_DATA || '/root/prospection-garages/data';
// 7 déc. 2026 (Joel : « je veux toujours beaucoup de courriels de spare ») : 300 → 1000,
// soit environ un mois d'envois par campagne.
const CIBLE = Number(process.env.MOISSON_CIBLE) || 1000; // réserve visée par campagne
const MAX_NUIT = Number(process.env.MOISSON_MAX_NUIT) || 300; // ajout max par campagne et par nuit (une campagne à sec se remplit en une nuit)
const SEC = !!process.env.SEC;
const f = (n) => path.join(DIR, n);

if (fs.existsSync(f('STOP'))) { console.log('STOP présent : rien versé.'); process.exit(0); }

const PUBLIC = /gouv|\bville\b|ville-|\.ville\.|municipal|\bmrc\b|c[ée]gep|csss|cisss|ciusss|commission scolaire|centre de services scolaire|paroisse|[ée]glise|fabrique|dioc[èe]se|[ée]cole|coll[èe]ge|universit|biblioth|chsld|h[ôo]pital|clsc|caisse desjardins|parti |d[ée]put[ée]|syndicat|minist[èe]re/i;
const PUBLIC_EN = /\b(city|town|township|county|municipality|village|region) of\b|public library|\bschool\b|church|parish|ministry|\bhospital\b|universit|college|credit union|conservation authority|first nation|chamber of commerce/i;
// Hors Québec : un vrai atelier va aux garages partenaires, tout le reste aux acheteurs.
const GARAGE_EN = /garage|auto(motive)? ?(repair|service|centre|center|care|tech|clinic)|car (repair|care)|mechanic|muffler|transmission|brake/i;
const PERSO = /@(gmail|hotmail|outlook|videotron|yahoo|live|bell|sympatico|icloud|msn|me|cgocable|globetrotter|telus|cooptel|xplornet|oricom|sogetel|maskatel|aol|ymail|protonmail|proton)\./;

// Région de campagne d'après le code postal (même découpage que les campagnes).
function regionDe(cp) {
  const c = (cp || '').toUpperCase().replace(/\s/g, '');
  if (/^H/.test(c)) return 'mtl';
  if (/^G/.test(c)) return 'qc';
  if (/^J(8|9|0X|0Y|0Z)/.test(c)) return 'gat';
  if (/^J/.test(c)) return 'mtl';
  return '';
}
// Sans code postal : l'indicatif régional quand il est sans ambiguïté
// (819/873 couvrent Gatineau ET l'Estrie/la Mauricie : on ne devine pas).
function regionTel(tel) {
  const i = String(tel || '').replace(/\D/g, '').replace(/^1/, '').slice(0, 3);
  if (/^(418|581|367)$/.test(i)) return 'qc';
  if (/^(514|438|263|450|579|354)$/.test(i)) return 'mtl';
  return '';
}
// Types élargis (7 déc. 2026) : lus dans le nom et l'adresse du site.
const LOURD = /excavation|d[ée]neig|terrassement|pavage|asphalt|\bvrac\b|forage|paysag|arboricult|[ée]mondage|vidange|septique|conteneur|d[ée]molition|\bgrues?\b|drainage|nivellement|gravier|agr[ée]gat|carri[èe]re|transport|camionnage|trucking|logisti|livraison|courrier|messagerie|d[ée]m[ée]nag|autobus|autocar|taxi|limousine|ambulance|navette|entreposage|freight|cargo|citerne|flotte|fleet/i;
const A_MOTEUR = /\bgarage\b|m[ée]canique (auto|g[ée]n[ée]rale|diesel|mobile|v[ée]hicule)|\bautos?\b|automobil|\bmoto|camion|truck|diesel|pneu|\btires?\b|carross|d[ée]bossel|concession|\bvr\b|roulotte|marine|nautique|motoneige|machinerie|tracteur|[ée]quipements? (lourd|agricole)|agricole|ferme|remorqu|towing|d[ée]panneu|ferraill|recycl.{0,8}auto|lave-?auto|transmission|silencieux|alignement|petits? moteurs?|small engine|chariot|forklift/i;
const PAS_VEHICULE = /porte|b[âa]timent|plomberie|ventilation|r[ée]frig|immobili/i;
// « Garages » couvre l'auto partout au Québec : elle prend le surplus auto
// (campagne régionale pleine, ou région inconnue).
const AUTO_PARTOUT = 'garages';
const CAMPAGNE = {
  mtl: { auto: 'moteurs', construction: 'mtl_construction', transport: 'mtl_transport', commerce: 'mtl_commerce' },
  qc: { auto: 'quebec', construction: 'qc_construction', transport: 'qc_transport', commerce: 'qc_commerce' },
  gat: { auto: 'gat_auto', construction: 'gat_construction', transport: 'gat_transport', commerce: 'gat_commerce' },
};

const lire = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };
const lignes = (n) => (fs.existsSync(f(n)) ? fs.readFileSync(f(n), 'utf8').split(/\r?\n/).filter(Boolean) : []);

// 1) Tout ce que l'app connaît déjà (toutes campagnes confondues).
const connus = new Set();
const domaines = new Set();
const reserve = {};
for (const c of fs.readdirSync(DATA)) {
  const d = path.join(DATA, c);
  if (!fs.statSync(d).isDirectory()) continue;
  const contacts = lire(path.join(d, 'contacts.json'), []);
  reserve[c] = contacts.filter((x) => x.email && x.status === 'nouveau' && x.segment !== 'desabonne').length;
  for (const x of [...contacts, ...lire(path.join(d, 'bounces.json'), [])]) {
    const e = String(x.email || x.to || x.address || '').trim().toLowerCase();
    if (!e.includes('@')) continue;
    connus.add(e);
    if (!PERSO.test(e)) domaines.add(e.split('@')[1]);
  }
}
const traites = new Set(lignes('verses.txt')); // courriels déjà versés ou écartés par ce script

// 2) Candidats du moissonneur.
// Deux passes (7 déc. 2026) : d'abord chaque campagne jusqu'à 300 (les plus à sec
// passent avant, même avec le stock d'une autre région), ensuite jusqu'à CIBLE.
const besoin = {};
const fixerBesoin = (palier) => {
  if (PROV !== 'qc') {
    for (const c of [province.acheteurs, province.garages]) if (c in reserve) besoin[c] = Math.max(0, Math.min(MAX_NUIT, palier - reserve[c]));
    return;
  }
  for (const r of Object.values(CAMPAGNE)) for (const c of Object.values(r)) besoin[c] = Math.max(0, Math.min(MAX_NUIT, palier - (reserve[c] || 0)));
  if (AUTO_PARTOUT in reserve) besoin[AUTO_PARTOUT] = Math.max(0, Math.min(MAX_NUIT, palier - (reserve[AUTO_PARTOUT] || 0)));
};
const vu = new Set(); // courriels réglés pendant cette nuit (versés ou écartés)
const lots = {};
const ecartes = { deja: 0, public: 0, refus: 0, sansRegion: 0, sansCampagne: 0, plein: 0, mx: 0, autreLangue: 0 };
const marquer = [];
const mx = new Map();
async function recoit(dom) {
  if (mx.has(dom)) return mx.get(dom);
  let ok = false;
  for (let t = 0; t < 2 && !ok; t++) {
    try { ok = (await dns.resolveMx(dom)).length > 0; } catch (e) { if (e && (e.code === 'ENOTFOUND' || e.code === 'ENODATA')) break; }
  }
  mx.set(dom, ok);
  return ok;
}

const candidats = lignes('resultats.jsonl');
for (const palier of [...new Set([Math.min(300, CIBLE), CIBLE])]) {
fixerBesoin(palier);
ecartes.plein = 0;
ecartes.sansRegion = 0;
ecartes.autreLangue = 0;
for (const l of candidats) {
  let r;
  try { r = JSON.parse(l); } catch { continue; }
  if (r.etat !== 'courriel' || !r.courriels || !r.courriels.length) continue;
  const { e, page } = r.courriels[0];
  const dom = e.split('@')[1];
  if (traites.has(e) || vu.has(e)) continue;
  if (connus.has(e) || (!PERSO.test(e) && domaines.has(dom))) { ecartes.deja++; marquer.push(e); continue; }
  if (r.refus) { ecartes.refus++; marquer.push(e); continue; }
  if (PUBLIC.test(r.nom || '') || PUBLIC.test(r.hote || '') || PUBLIC.test(dom)) { ecartes.public++; marquer.push(e); continue; }
  if (PROV !== 'qc') {
    if (PUBLIC_EN.test(r.nom || '') || PUBLIC_EN.test(r.hote || '')) { ecartes.public++; marquer.push(e); continue; }
    // Respect de la langue (Joel, 16 déc. 2026) : un site en français attend un courriel
    // en français. On le garde dans les résultats, sans le verser dans une campagne anglaise.
    if (r.langue !== province.langue) { ecartes.autreLangue++; continue; }
  }
  const region = r.region || regionDe(r.cp) || regionTel(r.tel);
  let nicheR = r.niche || 'commerce';
  // Seul un vrai garage (niche « auto » trouvée par le moissonneur) peut aller à la
  // campagne Garages (partenariat d'installation).
  const vraiGarage = nicheR === 'auto';
  // Types élargis (7 déc. 2026, Joel : « élargis le type de compagnie ») : d'après le nom
  // et le site, les entreprises à véhicules lourds vont au transport, les entreprises
  // à moteurs (VR, marine, machinerie, pneus, remorquage…) à l'auto.
  if (nicheR !== 'auto' && nicheR !== 'transport') {
    const s = `${r.nom || ''} ${r.hote || ''}`;
    if (LOURD.test(s)) nicheR = 'transport';
    else if (A_MOTEUR.test(s) && !PAS_VEHICULE.test(s)) nicheR = 'auto';
  }
  const place = (c) => c && c in reserve && (lots[c] || []).length < besoin[c];
  let camp = region ? (CAMPAGNE[region] || {})[nicheR] : '';
  if (PROV !== 'qc') {
    const garage = vraiGarage && GARAGE_EN.test(`${r.nom || ''} ${r.hote || ''}`);
    camp = garage && place(province.garages) ? province.garages : province.acheteurs;
  }
  if (PROV === 'qc' && !place(camp) && vraiGarage && place(AUTO_PARTOUT)) camp = AUTO_PARTOUT;
  // Régions ouvertes (7 déc. 2026) : quand la campagne de sa région est pleine (ou que la
  // région est inconnue), le contact va à la campagne de la MÊME niche d'une autre région
  // qui a encore de la place, la plus à sec d'abord. Les modèles de courriel ne nomment
  // aucune ville ({{nom}} seulement) : une entreprise de Montréal peut être jointe par
  // la campagne de Gatineau sans que le message sonne faux.
  if (PROV === 'qc' && !place(camp)) {
    const autres = Object.values(CAMPAGNE)
      .map((r) => r[nicheR])
      .filter((c) => c && c !== camp && place(c))
      .sort((a, b) => (reserve[a] || 0) + (lots[a] || []).length - ((reserve[b] || 0) + (lots[b] || []).length));
    if (autres.length) camp = autres[0];
  }
  // Dernier recours : les 12 campagnes d'acheteurs envoient le même courriel (« que votre
  // entreprise ait un véhicule ou toute une flotte »). Une campagne à sec (auto, transport)
  // prend donc toute entreprise qui reste, la plus à sec d'abord. Jamais Garages.
  if (PROV === 'qc' && !place(camp)) {
    const toutes = Object.values(CAMPAGNE)
      .flatMap((r) => Object.values(r))
      .filter((c) => place(c))
      .sort((a, b) => (reserve[a] || 0) + (lots[a] || []).length - ((reserve[b] || 0) + (lots[b] || []).length));
    if (toutes.length) camp = toutes[0];
  }
  if (!camp) { ecartes.sansRegion++; continue; } // on réessaiera si le code postal arrive plus tard
  if (!(camp in reserve)) { ecartes.sansCampagne++; continue; }
  if (!place(camp)) { ecartes.plein++; continue; } // gardé pour une autre nuit
  if (!(await recoit(dom))) { ecartes.mx++; marquer.push(e); continue; }
  connus.add(e);
  if (!PERSO.test(e)) domaines.add(dom);
  let nom = String(r.nom || '').trim();
  if (!nom || nom.length > 60 || /^(accueil|home|contact|bienvenue)$/i.test(nom)) nom = (r.hote || dom).replace(/\.[a-z.]+$/, '');
  (lots[camp] = lots[camp] || []).push({
    id: randomUUID(),
    name: nom,
    email: e,
    phone: r.tel || '',
    website: 'https://' + r.hote,
    city: r.ville || '',
    zone: r.ville || r.cp || '',
    address: r.cp || '',
    source: r.source === 'carte' ? 'carte + site web' : 'moisson web',
    status: 'nouveau',
    notes: 'Courriel affiché sur ' + (page || 'https://' + r.hote) + ' (relevé le ' + (r.le || '') + ')',
    addedAt: new Date().toISOString(),
  });
  marquer.push(e);
}
for (const e of marquer) vu.add(e);
}

const total = Object.values(lots).reduce((t, a) => t + a.length, 0);
const bilan = Object.fromEntries(Object.entries(lots).map(([c, a]) => [c, { reserveAvant: reserve[c], ajoutes: a.length }]));
console.log(new Date().toISOString(), SEC ? '[À BLANC]' : '', 'à verser :', total, JSON.stringify(bilan), '| écartés :', JSON.stringify(ecartes));
if (SEC) {
  for (const [c, a] of Object.entries(lots)) for (const x of a.slice(0, 4)) console.log('  ', c, '|', x.name, '|', x.email, '|', x.notes.slice(0, 90));
  process.exit(0);
}
if (!total) { if (marquer.length) fs.appendFileSync(f('verses.txt'), marquer.join('\n') + '\n'); process.exit(0); }

// 3) Écriture : l'app est arrêtée le temps d'écrire (sinon une lecture des
//    réponses en cours pourrait réécrire le fichier par-dessus l'ajout).
const pm2 = (cmd) => { try { execSync('pm2 ' + cmd + ' prospection', { stdio: 'ignore' }); return true; } catch { return false; } };
pm2('stop');
try {
  for (const [c, ajout] of Object.entries(lots)) {
    const p = path.join(DATA, c, 'contacts.json');
    const cur = JSON.parse(fs.readFileSync(p, 'utf8'));
    const deja = new Set(cur.map((x) => (x.email || '').toLowerCase()));
    const next = cur.concat(ajout.filter((x) => !deja.has(x.email)));
    fs.writeFileSync(p + '.tmp', JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(p + '.tmp', p);
  }
  fs.appendFileSync(f('verses.txt'), marquer.join('\n') + '\n');
} finally {
  pm2('start');
}
fs.appendFileSync(f('alimenter.log'), new Date().toISOString() + ' versés ' + total + ' ' + JSON.stringify(bilan) + '\n');
