// ============================================================================
//  Carte — graines pour le moissonneur à partir d'OpenStreetMap (gratuit).
//
//  Parcourt le Québec habité par tuiles de 1° et relève TOUTES les fiches qui
//  affichent un site web ou un courriel, peu importe le type d'entreprise
//  (l'app, elle, ne cherche que 4 niches). Reprend où il s'est arrêté.
//
//  Écrit :  carte-tuiles.txt   tuiles déjà faites
//           graines.jsonl      sites à visiter (ajoutés à la suite)
//  Usage :  MOISSON_DIR=/root/moisson node carte.mjs
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { PROV, province, CP_DEBUT } from './provinces.mjs';

const DIR = process.env.MOISSON_DIR || '/root/moisson';
const f = (n) => path.join(DIR, n);
const UA = 'BifcoProspection/1.0 (+https://bifco.shop)';
const MIROIRS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
process.on('uncaughtException', (e) => console.log('  (erreur réseau ignorée :', String(e && e.message).slice(0, 80) + ')'));

// Ce qui n'est pas une entreprise à démarcher.
const PAS_ENTREPRISE = {
  amenity: /^(place_of_worship|school|kindergarten|college|university|townhall|library|hospital|police|fire_station|courthouse|post_office|community_centre|social_facility|public_building|embassy|grave_yard|prison|ranger_station|shelter|toilets|parking|bicycle_rental|charging_station|recycling|waste_disposal|bank|atm)$/,
  office: /^(government|diplomatic|political_party|religion|association|ngo|union)$/,
  tourism: /^(information|artwork|viewpoint|picnic_site|museum|attraction|trail_riding_station)$/,
  leisure: /^(park|playground|nature_reserve|pitch|garden|track|slipway)$/,
};
const NICHE = [
  ['auto', (t) => /^(car|car_repair|car_parts|tyres|motorcycle|motorcycle_repair|atv|snowmobile|truck|trailer|caravan)$/.test(t.shop || '') || /^(car_repair|coachbuilder)$/.test(t.craft || '') || /^(car_rental|car_wash|fuel|vehicle_inspection)$/.test(t.amenity || '')],
  ['transport', (t) => /^(logistics|moving_company|transport|courier)$/.test(t.office || '') || /^(taxi|bus_station)$/.test(t.amenity || '') || t.shop === 'storage_rental' || /warehouse|distribution/.test(t.industrial || '')],
  ['construction', (t) => /^(builder|carpenter|electrician|plumber|roofer|hvac|painter|metal_construction|scaffolder|tiler|plasterer|insulation|stonemason|gardener|joiner|glaziery|floorer|handyman|window_construction|sawmill|door_construction|landscaper|paver)$/.test(t.craft || '') || /^(construction_company|architect|engineer|surveyor)$/.test(t.office || '') || /^(hardware|doityourself|trade|building_materials|tool_hire)$/.test(t.shop || '')],
];
const PERSO = /@(gmail|hotmail|outlook|videotron|yahoo|live|bell|sympatico|icloud|msn|me|cgocable|globetrotter|telus|aol)\./;

// Région de campagne d'après la position (utilisée seulement sans code postal).
function regionDe(lat, lon) {
  if (lon < -75.2) return 'gat';
  if ((lat >= 46.2 && lon > -73.0) || (lon > -71.6 && lat > 45.95)) return 'qc';
  return 'mtl';
}

// Hors Québec : les boîtes de la province (provinces.mjs), découpées en tuiles.
const tuiles = PROV === 'qc' ? [[44.9, -75], [44.9, -74], [44.9, -73], [44.9, -72], [44.9, -71]] : [];
for (const [a, b, c, d, pas] of province.boites || []) for (let la = a; la < b; la += pas) for (let lo = c; lo < d; lo += pas) tuiles.push([la, lo, pas]);
if (PROV === 'qc') for (let lat = 45; lat < 50; lat++) for (let lon = -80; lon < -64; lon++) {
  if (lat === 45 && lon < -75) continue; // Ontario
  tuiles.push([lat, lon]);
}
const faites = new Set(fs.existsSync(f('carte-tuiles.txt')) ? fs.readFileSync(f('carte-tuiles.txt'), 'utf8').split(/\r?\n/).filter(Boolean) : []);
const hotes = new Set();
let total = 0;
let graines = 0;
let k = 0;

for (const [lat, lon, pas] of tuiles) {
  const cle = lat + ',' + lon;
  if (faites.has(cle)) continue;
  const bb = pas ? `(${lat},${lon},${lat + pas},${lon + pas})` : `(${lat},${lon},${lat < 45 ? 45 : lat + 1},${lon + 1})`;
  const q = `[out:json][timeout:180];(nwr["website"]${bb};nwr["contact:website"]${bb};nwr["email"]${bb};nwr["contact:email"]${bb};);out tags center;`;
  let els = null;
  for (let essai = 0; essai < 10 && !els; essai++) {
    const u = MIROIRS[k++ % MIROIRS.length];
    try {
      const r = await fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA }, body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(200000) });
      if (!r.ok) { await new Promise((ok) => setTimeout(ok, 5000 + essai * 3000)); continue; }
      const j = await r.json();
      if (Array.isArray(j.elements)) els = j.elements;
    } catch { await new Promise((ok) => setTimeout(ok, 5000 + essai * 3000)); }
  }
  if (!els) { console.log(cle, 'ÉCHEC (sera repris au prochain lancement)'); continue; }
  const lignes = [];
  for (const el of els) {
    const t = el.tags || {};
    if (Object.entries(PAS_ENTREPRISE).some(([c, re]) => re.test(t[c] || '')) || t.highway || t.railway || t.public_transport || t.route || t.boundary || t.historic) continue;
    const nom = t.name || t.operator || t.brand || '';
    if (!nom) continue;
    const cp = (t['addr:postcode'] || '').toUpperCase().replace(/\s+/g, ' ').trim();
    if (cp && !CP_DEBUT.test(cp)) continue; // hors province (les codes ZIP américains aussi)
    if (t['addr:province'] && !province.osm.test(t['addr:province'])) continue;
    if (PROV !== 'qc' && t['addr:state'] && !province.osm.test(t['addr:state'])) continue; // États-Unis
    let site = t.website || t['contact:website'] || '';
    const courriel = (t.email || t['contact:email'] || '').split(';')[0].trim().toLowerCase();
    if (!site && courriel && !PERSO.test(courriel) && courriel.includes('@')) site = 'https://' + courriel.split('@')[1];
    if (!site) continue;
    let hote;
    try { hote = new URL(/^https?:\/\//i.test(site) ? site : 'https://' + site).host.toLowerCase().replace(/^www\./, ''); } catch { continue; }
    if (!hote || hotes.has(hote)) continue;
    hotes.add(hote);
    const la = el.lat ?? el.center?.lat;
    const lo = el.lon ?? el.center?.lon;
    const n = NICHE.find(([, test]) => test(t));
    lignes.push(JSON.stringify({ url: 'https://' + hote, nom, ville: t['addr:city'] || '', cp, region: PROV === 'qc' && la && lo ? regionDe(la, lo) : undefined, niche: n ? n[0] : undefined, qcSur: CP_DEBUT.test(cp), source: 'carte' }));
  }
  if (lignes.length) fs.appendFileSync(f('graines.jsonl'), lignes.join('\n') + '\n');
  fs.appendFileSync(f('carte-tuiles.txt'), cle + '\n');
  total += els.length;
  graines += lignes.length;
  console.log(new Date().toISOString(), cle, 'fiches', els.length, '→ graines', lignes.length, '| cumul', graines);
  await new Promise((ok) => setTimeout(ok, 2500));
}
console.log('Carte terminée : fiches', total, '| graines ajoutées', graines);
