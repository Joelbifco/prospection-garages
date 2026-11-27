// ============================================================================
//  Semer — nouvelles graines pour le moissonneur, surtout pour l'AUTO
//  (garages, pneus, carrosseries…), la niche que la boule de neige trouve mal.
//
//  Deux sources, une passe chacune (relançable : rien n'est semé deux fois) :
//
//  1) « connus » : les sites des entreprises déjà dans l'app (toutes campagnes).
//     Leur courriel est déjà connu, mais leurs liens mènent à des voisins
//     (fournisseurs, partenaires, commanditaires) : la boule de neige repart de
//     là, en commençant par les campagnes auto de Québec et de Gatineau.
//
//  2) « devine » : les commerces auto d'OpenStreetMap SANS site web. On devine
//     l'adresse du site à partir du nom (garagetremblay.ca, garage-tremblay.com…).
//     Le moissonneur ne garde un site deviné que s'il porte un mot distinctif du
//     nom ou le téléphone de la fiche (sinon : « devine-faux », rien n'est gardé).
//     Aucune adresse courriel n'est jamais devinée : seulement le site.
//
//  Usage :  MOISSON_DIR=/root/moisson node semer.mjs [connus|devine]   (défaut : les deux)
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';

const DIR = process.env.MOISSON_DIR || '/root/moisson';
const DATA = process.env.PROSPECTION_DATA || '/root/prospection-garages/data';
const f = (n) => path.join(DIR, n);
const UA = 'BifcoProspection/1.0 (+https://bifco.shop)';
const quoi = process.argv[2] || 'tout';
const lignes = (n) => (fs.existsSync(f(n)) ? fs.readFileSync(f(n), 'utf8').split(/\r?\n/).filter(Boolean) : []);
const hoteDe = (u) => { try { return new URL(/^https?:\/\//i.test(u) ? u : 'https://' + u).host.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };

const vus = new Set(lignes('vus.txt'));
const dejaSemes = new Set(lignes('semes.txt'));
const sortie = [];
const semes = [];
function semer(hote, g) {
  if (!hote || dejaSemes.has(hote) || vus.has(hote)) return;
  dejaSemes.add(hote);
  semes.push(hote);
  sortie.push(JSON.stringify({ url: 'https://' + hote, ...g }));
}

// --- 1) Sites déjà connus de l'app ------------------------------------------
if (quoi === 'tout' || quoi === 'connus') {
  const ordre = ['quebec', 'gat_auto', 'garages', 'moteurs'];
  const camps = fs.readdirSync(DATA).filter((c) => fs.existsSync(path.join(DATA, c, 'contacts.json')));
  camps.sort((a, b) => (ordre.indexOf(a) + 1 || 99) - (ordre.indexOf(b) + 1 || 99));
  let n = 0;
  for (const c of camps) {
    let cs = [];
    try { cs = JSON.parse(fs.readFileSync(path.join(DATA, c, 'contacts.json'), 'utf8')); } catch { continue; }
    for (const x of cs) {
      const h = hoteDe(x.website || '');
      if (!h || /facebook|google|instagram|linkedin/.test(h)) continue;
      const avant = sortie.length;
      semer(h, { qcSur: true, source: 'connus' });
      n += sortie.length - avant;
    }
  }
  console.log('connus : graines ajoutées', n);
}

// --- 2) Commerces auto d'OpenStreetMap sans site : deviner le site ----------
if (quoi === 'tout' || quoi === 'devine') {
  const MIROIRS = [
    'https://overpass-api.de/api/interpreter',
    'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
  ];
  // Québec habité, en 4 morceaux (les miroirs refusent les trop grosses requêtes).
  const ZONES = [[44.9, -79.6, 47, -74.2], [47, -79.6, 49.5, -74.2], [44.9, -74.2, 47.2, -64], [47.2, -74.2, 49.5, -64]];
  const filtre = (bb) => ['shop~"^(car|car_repair|car_parts|tyres|truck|motorcycle|motorcycle_repair)$"', 'craft~"^(car_repair|coachbuilder)$"', 'amenity~"^(car_wash|vehicle_inspection)$"']
    .map((t) => `nwr[${t}][name][!website][!"contact:website"]${bb};`).join('');
  let k = 0;
  const fiches = [];
  for (const [s, w, n, e] of ZONES) {
    const q = `[out:json][timeout:180];(${filtre(`(${s},${w},${n},${e})`)});out tags center;`;
    let els = null;
    for (let essai = 0; essai < 8 && !els; essai++) {
      try {
        const r = await fetch(MIROIRS[k++ % MIROIRS.length], { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA }, body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(200000) });
        if (r.ok) { const j = await r.json(); if (Array.isArray(j.elements)) els = j.elements; }
      } catch { /* miroir suivant */ }
      if (!els) await new Promise((ok) => setTimeout(ok, 5000 + essai * 3000));
    }
    console.log('zone', s, w, '→', els ? els.length + ' fiches' : 'ÉCHEC');
    if (els) fiches.push(...els);
    await new Promise((ok) => setTimeout(ok, 3000));
  }
  const sansAccents = (x) => String(x || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const VIDE = /^(inc|ltee|enr|cie|senc|the|les|des|du|de|la|le)$/;
  const GEN = /^(garage|auto|autos|mecanique|pneus?|services?|centre|carrosserie|atelier|les|des|du|de|la|le|et)$/;
  let n = 0;
  for (const el of fiches) {
    const t = el.tags || {};
    const cp = (t['addr:postcode'] || '').toUpperCase();
    if (cp && !/^[GHJ]/.test(cp)) continue;
    if (t['addr:province'] && !/^(qc|qu[ée]bec)$/i.test(t['addr:province'])) continue;
    if (t.brand || t['brand:wikidata']) continue; // chaînes (Canadian Tire, Midas…) : pas un garage indépendant
    const mots = sansAccents(t.name).replace(/&/g, ' et ').replace(/['’]/g, '').split(/[^a-z0-9]+/).filter((m) => m && !VIDE.test(m));
    if (!mots.length) continue;
    const bases = new Set([mots.join(''), mots.join('-')]);
    const distinctifs = mots.filter((m) => !GEN.test(m));
    if (distinctifs.length && distinctifs.join('').length >= 6) bases.add(distinctifs.join(''));
    const la = el.lat ?? el.center?.lat;
    const lo = el.lon ?? el.center?.lon;
    const region = la && lo ? (lo < -75.2 ? 'gat' : (la >= 46.2 && lo > -73.0) || (lo > -71.6 && la > 45.95) ? 'qc' : 'mtl') : undefined;
    for (const b of bases) {
      if (b.length < 5 || b.length > 40) continue;
      for (const tld of ['.ca', '.com']) {
        const avant = sortie.length;
        semer(b + tld, { nom: t.name, nomAttendu: t.name, telAttendu: t.phone || t['contact:phone'] || '', ville: t['addr:city'] || '', cp, region, niche: 'auto', qcSur: true, source: 'devine' });
        n += sortie.length - avant;
      }
    }
  }
  console.log('devine : fiches auto sans site', fiches.length, '→ adresses à essayer', n);
}

if (sortie.length) {
  fs.appendFileSync(f('graines.jsonl'), sortie.join('\n') + '\n');
  fs.appendFileSync(f('semes.txt'), semes.join('\n') + '\n');
}
console.log('total semé', sortie.length);
