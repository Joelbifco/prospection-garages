// ============================================================================
//  Moissonneur — trouve des courriels d'entreprises du Québec SANS Google.
//
//  Tourne en continu sur le serveur (pm2 « moisson »), reprend où il s'est
//  arrêté. Ne touche JAMAIS aux contacts de l'app : il écrit seulement dans son
//  dossier (/root/moisson). C'est « alimenter.mjs » qui verse dans les campagnes.
//
//  Ce qu'il fait, pour chaque site de sa file :
//    1) lit robots.txt et respecte ce qui est interdit ;
//    2) lit la page d'accueil, puis au besoin les pages « contact » ;
//    3) garde le site seulement s'il est au Québec (code postal G/H/J ou
//       indicatif régional) ;
//    4) note le courriel AFFICHÉ sur le site, et la page où il l'a vu ;
//    5) relève les liens vers d'autres sites → nouvelle file (boule de neige).
//
//  Ce qu'il ne fait pas : pas de formulaire, pas de connexion, pas de site qui
//  refuse les robots, pas d'adresse devinée. Il se présente par son vrai nom.
//
//  Dossier de travail (MOISSON_DIR, défaut /root/moisson) :
//    graines.jsonl    sites de départ  {url, nom?, ville?, cp?, niche?, source}
//    decouverts.txt   sites trouvés en suivant les liens  « hôte<TAB>profondeur »
//    vus.txt          hôtes déjà traités (un par ligne)
//    resultats.jsonl  un site québécois par ligne (avec ou sans courriel)
//    STOP             créer ce fichier arrête le robot proprement
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { PROV, CP_RE, TEL_RE, dansProvince, langueDe } from './provinces.mjs';

const DIR = process.env.MOISSON_DIR || '/root/moisson';
const CONC = Number(process.env.MOISSON_CONC) || 6; // sites traités en parallèle
const PROF_MAX = Number(process.env.MOISSON_PROF) || 3; // boule de neige : 3 sauts max
const MAX_PAR_PASSE = Number(process.env.MOISSON_MAX) || 0; // 0 = sans limite (essais : 50)
const UA = 'BifcoProspection/1.0 (+https://bifco.shop)';
const f = (n) => path.join(DIR, n);
fs.mkdirSync(DIR, { recursive: true });

// Node (undici) lance parfois une erreur interne quand un site coupe la connexion
// au mauvais moment (« assert(!this.paused) »). Elle n'est rattrapable nulle part
// ailleurs : on la note et on continue, comme le fait déjà le serveur de l'app.
process.on('uncaughtException', (e) => console.log('  (erreur réseau ignorée :', String(e && e.message).slice(0, 80) + ')'));
process.on('unhandledRejection', (e) => console.log('  (rejet ignoré :', String(e && e.message).slice(0, 80) + ')'));

// --- Ce qu'on ne visite jamais ---------------------------------------------
const PLATEFORMES =
  /(^|\.)(facebook|fb|instagram|twitter|x|linkedin|youtube|youtu|tiktok|pinterest|google|goo|gstatic|googleapis|apple|microsoft|bing|yahoo|amazon|wikipedia|wikimedia|wordpress|wix|wixsite|squarespace|shopify|myshopify|godaddy|weebly|webflow|blogspot|tumblr|medium|github|cloudflare|jquery|bootstrapcdn|fontawesome|gravatar|whatsapp|messenger|paypal|stripe|square|canva|mailchimp|hubspot|calendly|zoom|tripadvisor|yelp|pagesjaunes|yellowpages|canpages|411|indeed|jobillico|kijiji|lespac|autotrader|autohebdo|cargurus|ubereats|doordash|skipthedishes|booking|expedia|airbnb|opentable|addtoany|sharethis|bit|t|ow|adobe|vimeo|spotify|soundcloud|eventbrite|issuu|scribd|dropbox|typeform|surveymonkey|mapquest|waze|openstreetmap|w3|schema|creativecommons|archive|cira|web)\.[a-z.]+$/i;
const PUBLIC =
  /(^|\.)(gouv\.qc\.ca|gc\.ca|canada\.ca|quebec\.ca)$|(^|\.)(ville|mrc|municipalite|cegep|csss|ciusss|cisss|css[a-z]{2,6}|umontreal|ulaval|uqam|uqtr|uqac|uqar|uqo|usherbrooke|mcgill|concordia|ontario|toronto|ottawa|mississauga|brampton|hamilton|utoronto|uottawa|yorku|uwaterloo|queensu|hydroone|hydroquebec|saaq|desjardins|bnc|rbc|td|bmo|scotiabank|cibc|banquelaurentienne)\./i;
const TLD_OK = /\.(ca|com|net|org|quebec|info|biz|co)$/i;

// --- Reconnaître la province : voir provinces.mjs (PROVINCE=qc par défaut) ------
const REFUS = /(pas de sollicitation|aucune sollicitation|sollicitation interdite|no solicit|do not solicit|no unsolicited|ne pas solliciter|sans sollicitation)/i;

// --- Courriels ---------------------------------------------------------------
const EMAIL_RE = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
const JUNK =
  /(sentry|wixpress|example\.|@example|exemple\.|@domaine|votredomaine|votre-domaine|yourdomain|domain\.com|email\.com|courriel\.com|no-?reply|ne-?pas-?repondre|nepasrepondre|donotreply|latofonts|fontawesome|@2x|@3x|\.png|\.jpe?g|\.gif|\.webp|\.svg|\.css|\.js$|u003e|godaddy|sentry\.io|wordpress|schema\.org|w3\.org|abuse@|postmaster@|webmaster@|privacy@|dpo@|unsubscribe|bounce|mailer-daemon|@sentry|@wix|protection-donnees|confidentialite@)/i;
const PERSO = /@(gmail|hotmail|outlook|videotron|yahoo|live|bell|sympatico|icloud|msn|me|cgocable|globetrotter|telus|cooptel|xplornet|oricom|sogetel|maskatel|aol|ymail|protonmail|proton)./;
const BIDON = /^(jane|john|johndoe|janedoe|jean.?dupont|name|nom|prenom|votrenom|votre|vous|your|you|email|e-mail|courriel|mail|user|utilisateur|test|exemple|example|adresse|someone|quelquun|abc|xyz|xxx+|nomprenom|prenom.nom|firstname|first.last)@/;
const GENERIQUE = /^(info|contact|admin|administration|bureau|reception|ventes|sales|service|direction|soumission|soumissions|bonjour|hello|commande|commandes|garage|atelier|pieces)@/;

function courriels(html, hote) {
  const dom = hote.replace(/^www\./, '');
  const vus = new Set();
  // mailto: d'abord (le plus sûr), puis le texte
  const texte = html.replace(/&#64;|&commat;|\s?\[at\]\s?|\s?\(at\)\s?/gi, '@').replace(/&#46;|\s?\[dot\]\s?/gi, '.');
  for (let m of texte.match(EMAIL_RE) || []) {
    m = m.toLowerCase().replace(/^mailto:/, '').replace(/\.$/, '');
    if (m.length > 60 || JUNK.test(m) || BIDON.test(m)) continue; // BIDON : exemples dans les formulaires
    if (/^(info|contact|admin|email|courriel|mail|test|bonjour|hello|sales|ventes|support|service)@(gmail|hotmail|outlook|yahoo|live|icloud)./.test(m)) continue; // « info@gmail.com » : exemple, pas une vraie boîte
    const d = m.split('@')[1] || '';
    if (!(d === dom || d.endsWith('.' + dom) || dom.endsWith('.' + d) || PERSO.test(m))) continue; // adresse d'un tiers (agence web, fournisseur)
    vus.add(m);
  }
  const note = (e) => (e.endsWith('@' + dom) ? 4 : 0) + (GENERIQUE.test(e) ? 2 : 0) + (/@(gmail|hotmail|outlook|videotron|yahoo|live|bell|sympatico|icloud)\./.test(e) ? 1 : 0);
  return [...vus].sort((a, b) => note(b) - note(a));
}

// --- Réseau --------------------------------------------------------------------
async function lire(url, ms = 10000, max = 400000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { signal: ctl.signal, redirect: 'follow', headers: { 'User-Agent': UA, 'Accept-Language': 'fr-CA,fr;q=0.9,en;q=0.5', Accept: 'text/html,*/*;q=0.5' } });
    if (!r.ok) return { ok: false, status: r.status, html: '', url: r.url };
    const ct = r.headers.get('content-type') || '';
    if (!/text|html/i.test(ct)) return { ok: false, status: r.status, html: '', url: r.url };
    const html = (await r.text()).slice(0, max);
    return { ok: true, status: r.status, html, url: r.url };
  } catch (e) {
    return { ok: false, status: 0, html: '', url, err: String(e && e.name) };
  } finally {
    clearTimeout(t);
  }
}

// robots.txt : on retient les règles de « * » et celles qui nous nomment.
async function robots(origine) {
  const r = await lire(origine + '/robots.txt', 6000, 60000);
  if (!r.ok || /<html/i.test(r.html.slice(0, 300))) return () => true;
  const regles = [];
  let actif = false;
  let vuAgent = false;
  for (const brut of r.html.split(/\r?\n/)) {
    const l = brut.replace(/#.*/, '').trim();
    const m = l.match(/^([a-z\-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const k = m[1].toLowerCase();
    const v = m[2].trim();
    if (k === 'user-agent') {
      if (!vuAgent) actif = false;
      vuAgent = true;
      if (v === '*' || /bifco/i.test(v)) actif = true;
    } else {
      vuAgent = false;
      if (actif && (k === 'disallow' || k === 'allow') && v !== '') regles.push({ ok: k === 'allow', p: v });
    }
  }
  // Vrais jokers de robots.txt : « * » = n'importe quoi, « $ » = fin du chemin.
  const enRegex = (p) => {
    const fin = p.endsWith('$');
    const corps = (fin ? p.slice(0, -1) : p).split('*').map((b) => b.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
    return new RegExp('^' + corps + (fin ? '$' : ''));
  };
  return (chemin) => {
    let meilleur = null; // la règle la plus longue gagne ; à égalité, « allow »
    for (const g of regles) {
      let ok;
      try { ok = enRegex(g.p).test(chemin); } catch { ok = chemin.startsWith(g.p); }
      if (ok && (!meilleur || g.p.length > meilleur.p.length || (g.p.length === meilleur.p.length && g.ok))) meilleur = g;
    }
    return meilleur ? meilleur.ok : true;
  };
}

function liensContact(html, base) {
  const out = new Set();
  const re = /href\s*=\s*["']([^"'#]+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null && out.size < 5) {
    if (/contact|joindre|coordonn|a-?propos|about|rejoi/i.test(m[1])) {
      try {
        const u = new URL(m[1], base);
        if (u.host === new URL(base).host && /^https?:$/.test(u.protocol)) out.add(u.href);
      } catch { /* lien invalide */ }
    }
  }
  return [...out];
}

function hotesExternes(html, hote) {
  const out = new Set();
  const re = /href\s*=\s*["'](https?:\/\/[^"'#\s]+)["']/gi;
  let m;
  while ((m = re.exec(html)) !== null && out.size < 60) {
    try {
      const h = new URL(m[1]).host.toLowerCase().replace(/^www\./, '');
      if (h && h !== hote && !h.endsWith('.' + hote) && !/cdn|static|assets|unpkg|jsdelivr|cloudfront|akamai|gmpg|googletagmanager|analytics|doubleclick|fonts.|api.|maps.|player.|widget|tracking|pixel/.test(h) && TLD_OK.test(h) && !PLATEFORMES.test(h) && !PUBLIC.test(h) && h.length < 60) out.add(h);
    } catch { /* lien invalide */ }
  }
  return [...out];
}

const texteBrut = (html) =>
  html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<!--[\s\S]*?-->/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/&eacute;|&#233;/g, 'é').replace(/&egrave;/g, 'è').replace(/\s+/g, ' ');

function nomDuSite(html, hote) {
  const og = html.match(/property=["']og:site_name["'][^>]*content=["']([^"']{2,80})["']/i) || html.match(/content=["']([^"']{2,80})["'][^>]*property=["']og:site_name["']/i);
  if (og) return og[1].trim();
  const t = html.match(/<title[^>]*>([^<]{2,140})<\/title>/i);
  if (t) {
    const bouts = t[1].replace(/&amp;/g, '&').replace(/&#8211;|&ndash;|&#124;/g, '|').split(/\s[|\-–—:·]\s/).map((s) => s.trim()).filter(Boolean);
    const bon = bouts.filter((s) => !/^(accueil|home|bienvenue|welcome)$/i.test(s)).sort((a, b) => a.length - b.length)[0];
    if (bon) return bon.slice(0, 80);
  }
  return hote.replace(/\.[a-z.]+$/, '');
}

const NICHES = {
  auto: /garage|m[ée]canique auto|automobile|pneus?\b|carrosserie|d[ée]bosselage|concessionnaire|v[ée]hicules? d.occasion|autos? usag|pi[èe]ces d.auto|silencieux|antirouille|esth[ée]tique auto|lave-auto|vitres? d.auto|remorquage|d[ée]panneuse/gi,
  transport: /camionnage|transport de|transporteur|d[ée]m[ée]nagement|livraison|logistique|autobus|autocar|taxi|messagerie|entreposage|location de camions|flotte|exp[ée]dition|vrac/gi,
  construction: /construction|r[ée]novation|toiture|couvreur|plomberie|plombier|[ée]lectricien|entrepreneur|excavation|terrassement|paysag|d[ée]neigement|b[ée]ton|ma[çc]onnerie|pavage|asphalte|menuiserie|chauffage|climatisation|ventilation|isolation|fondation|forage|puits art[ée]sien|fosses? septiques?|arboricult|[ée]mondage|cl[ôo]ture/gi,
};
const NICHES_EN = {
  auto: /auto(motive)? (repair|service|body|glass|parts|care)|car (repair|wash|dealer)|mechanics?\b|garage|\btires?\b|collision|body shop|dealership|used (cars|vehicles)|transmissions?|mufflers?|oil change|brakes|towing|roadside/gi,
  transport: /trucking|transport(ation)?|freight|logistics|movers|moving company|courier|delivery service|school bus|coach|limousine|taxi|warehous|storage|fleet|haulage|dispatch/gi,
  construction: /construction|renovation|roofing|plumb(er|ing)|electric(ian|al contractor)|general contractor|excavat|landscap|snow removal|concrete|masonry|paving|asphalt|carpentry|heating|cooling|hvac|insulation|foundation|drilling|septic|tree service|fencing/gi,
};
function niche(txt) {
  let best = 'commerce';
  let max = 1; // au moins 2 mentions pour quitter « commerce »
  for (const [k, re] of Object.entries(PROV === 'qc' ? NICHES : NICHES_EN)) {
    const n = (txt.match(re) || []).length;
    if (n > max) { max = n; best = k; }
  }
  return best;
}

const sansAccents = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const MOTS_GENERIQUES = /^(garage|garages|auto|autos|automobile|automobiles|mecanique|pneus?|services?|centre|inc|ltee|enr|les|des|du|de|la|le|et|carrosserie|debosselage|station|transmissions?|express|plus|pro|st|ste|saint|sainte|cie|groupe|atelier|entreprises?|reparation|repair|car|tire|tires|shop|the|and)$/;
function correspond(txt, g) {
  const t = sansAccents(txt);
  const mots = sansAccents(g.nomAttendu).split(/[^a-z0-9]+/).filter((m) => m.length >= 4 && !MOTS_GENERIQUES.test(m));
  if (mots.some((m) => t.includes(m))) return true;
  const tel = String(g.telAttendu || '').replace(/\D/g, '').slice(-7);
  return tel.length === 7 && t.replace(/\D/g, '').includes(tel);
}

// --- Traiter UN site -----------------------------------------------------------
async function traiter(g) {
  const hote = g.hote;
  let origine = 'https://' + hote;
  let acc = await lire(origine + '/');
  if (!acc.ok && acc.status === 0) {
    origine = 'http://' + hote;
    acc = await lire(origine + '/');
  }
  if (!acc.ok) return { hote, etat: 'injoignable', status: acc.status };
  let hoteFinal = hote;
  try {
    const u = new URL(acc.url);
    origine = u.origin;
    hoteFinal = u.host.toLowerCase().replace(/^www\./, '');
  } catch { /* garde l'origine demandée */ }
  if (PLATEFORMES.test(hoteFinal) || PUBLIC.test(hoteFinal)) return { hote, etat: 'ecarte' };
  const permis = await robots(origine);
  if (!permis('/')) return { hote, etat: 'robots-interdit' };

  const pages = [{ url: acc.url, html: acc.html }];
  let trouves = courriels(acc.html, hoteFinal).map((e) => ({ e, page: acc.url }));
  let txt = texteBrut(acc.html);
  let qc = dansProvince(txt); // « qc » = dans la province demandée

  // Pages « contact » : si pas de courriel, ou pas encore sûr que c'est au Québec.
  if (!trouves.length || !qc) {
    const cibles = [...liensContact(acc.html, acc.url), origine + '/contact', origine + '/nous-joindre', origine + '/contactez-nous'];
    const faits = new Set([acc.url]);
    for (const url of cibles) {
      if (faits.size >= 4 || faits.has(url)) continue;
      faits.add(url);
      let chemin = '/';
      try { chemin = new URL(url).pathname; } catch { continue; }
      if (!permis(chemin)) continue;
      const p = await lire(url);
      if (!p.ok) continue;
      pages.push({ url: p.url, html: p.html });
      const t2 = texteBrut(p.html);
      txt += ' ' + t2;
      if (!qc) qc = dansProvince(PROV === 'qc' ? t2 : txt);
      for (const e of courriels(p.html, hoteFinal)) if (!trouves.some((x) => x.e === e)) trouves.push({ e, page: p.url });
      if (trouves.length && qc) break;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  // Site DEVINÉ à partir du nom d'une fiche OpenStreetMap : on ne le garde que
  // s'il parle bien de cette entreprise (un mot distinctif du nom, ou son téléphone).
  if (g.nomAttendu && !correspond(txt, g)) return { hote, etat: 'devine-faux' };
  if (!qc && !g.qcSur) return { hote, etat: 'hors-quebec' };

  CP_RE.lastIndex = 0;
  const cps = [...txt.matchAll(CP_RE)].map((m) => m[1] + ' ' + m[2]);
  const cp = g.cp || cps.sort((a, b) => cps.filter((x) => x === b).length - cps.filter((x) => x === a).length)[0] || '';
  const tel = (txt.match(TEL_RE) || [''])[0];
  const res = {
    hote: hoteFinal,
    etat: trouves.length ? 'courriel' : 'sans-courriel',
    nom: g.nom || nomDuSite(acc.html, hoteFinal),
    courriels: trouves.slice(0, 3),
    cp,
    tel,
    ville: g.ville || '',
    niche: g.niche || niche(txt.slice(0, 20000)),
    region: g.region || undefined, // mtl / qc / gat quand la graine le sait déjà (carte)
    refus: REFUS.test(txt) || undefined,
    langue: PROV === 'qc' ? undefined : langueDe(txt, acc.html), // hors Québec : on écrit dans la langue du site
    source: g.source || 'liens',
    prof: g.prof || 0,
    le: new Date().toISOString().slice(0, 10),
  };
  // Boule de neige : seulement à partir d'un site québécois.
  res._liens = (g.prof || 0) < PROF_MAX ? [...new Set(pages.flatMap((p) => hotesExternes(p.html, hoteFinal)))].slice(0, 40) : [];
  return res;
}

// --- File d'attente --------------------------------------------------------------
const lignes = (n) => (fs.existsSync(f(n)) ? fs.readFileSync(f(n), 'utf8').split(/\r?\n/).filter(Boolean) : []);
function hoteDe(url) {
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : 'http://' + url);
    return u.host.toLowerCase().replace(/^www\./, '');
  } catch { return ''; }
}

async function passe() {
  const vus = new Set(lignes('vus.txt'));
  const file = new Map();
  for (const l of lignes('graines.jsonl')) {
    let g;
    try { g = JSON.parse(l); } catch { continue; }
    const hote = hoteDe(g.url || g.hote || '');
    if (!hote || vus.has(hote) || file.has(hote) || PLATEFORMES.test(hote) || PUBLIC.test(hote)) continue;
    file.set(hote, { ...g, hote, prof: 0, qcSur: !!g.qcSur });
  }
  for (const l of lignes('decouverts.txt')) {
    const [hote, prof] = l.split('\t');
    if (!hote || vus.has(hote) || file.has(hote)) continue;
    file.set(hote, { hote, prof: Number(prof) || 1, source: 'liens' });
  }
  // File vide : on ne s'arrête pas. Les sites québécois trouvés au dernier saut
  // (dont on n'avait pas suivi les liens) repartent comme nouveaux points de
  // départ. La boule de neige ne roule qu'à partir de sites du Québec, donc elle
  // reste au Québec, et elle continue tant qu'il reste des sites à découvrir.
  if (!file.size) {
    const etendus = new Set(lignes('etendus.txt'));
    for (const l of lignes('resultats.jsonl')) {
      let r;
      try { r = JSON.parse(l); } catch { continue; }
      if ((r.prof || 0) < PROF_MAX || !r.hote || etendus.has(r.hote) || file.has(r.hote)) continue;
      file.set(r.hote, { hote: r.hote, prof: 0, qcSur: true, etendre: true, source: 'liens' });
    }
  }
  let liste = [...file.values()];
  if (MAX_PAR_PASSE) liste = liste.slice(0, MAX_PAR_PASSE);
  if (!liste.length) return 0;
  console.log(new Date().toISOString(), 'file:', liste.length, '| déjà vus:', vus.size);
  const dejaDecouverts = new Set(lignes('decouverts.txt').map((l) => l.split('\t')[0]));
  const compte = {};
  let i = 0;
  let faits = 0;
  async function ouvrier() {
    while (i < liste.length) {
      if (fs.existsSync(f('STOP'))) return;
      const g = liste[i++];
      let r;
      // Garde-fou : jamais plus de 75 s sur un site (une connexion coincée ne bloque pas l'ouvrier).
      try { r = await Promise.race([traiter(g), new Promise((ok) => setTimeout(() => ok({ hote: g.hote, etat: 'trop-long' }), 75000))]); } catch (e) { r = { hote: g.hote, etat: 'erreur', msg: String(e && e.message).slice(0, 80) }; }
      compte[r.etat] = (compte[r.etat] || 0) + 1;
      if (g.etendre) {
        // Site déjà dans les résultats : on garde seulement ses liens.
        fs.appendFileSync(f('etendus.txt'), g.hote + '\n');
        const neufs = (r._liens || []).filter((h) => !vus.has(h) && !file.has(h) && !dejaDecouverts.has(h));
        for (const h of neufs) dejaDecouverts.add(h);
        if (neufs.length) fs.appendFileSync(f('decouverts.txt'), neufs.map((h) => h + '\t1').join('\n') + '\n');
        if (++faits % 200 === 0) console.log(new Date().toISOString(), faits + '/' + liste.length, JSON.stringify(compte));
        continue;
      }
      fs.appendFileSync(f('vus.txt'), g.hote + '\n');
      if (r.hote && r.hote !== g.hote && !vus.has(r.hote)) fs.appendFileSync(f('vus.txt'), r.hote + '\n');
      if (r.etat === 'courriel' || r.etat === 'sans-courriel') {
        const liens = r._liens || [];
        delete r._liens;
        fs.appendFileSync(f('resultats.jsonl'), JSON.stringify(r) + '\n');
        const neufs = liens.filter((h) => !vus.has(h) && !file.has(h) && !dejaDecouverts.has(h));
        for (const h of neufs) dejaDecouverts.add(h);
        if (neufs.length) fs.appendFileSync(f('decouverts.txt'), neufs.map((h) => h + '\t' + ((g.prof || 0) + 1)).join('\n') + '\n');
      }
      if (++faits % 200 === 0) console.log(new Date().toISOString(), faits + '/' + liste.length, JSON.stringify(compte));
    }
  }
  await Promise.all(Array.from({ length: CONC }, ouvrier));
  console.log(new Date().toISOString(), 'passe finie', faits, JSON.stringify(compte));
  return faits;
}

// Boucle : une passe, puis on relit la file (les sites découverts s'y sont ajoutés).
for (;;) {
  if (fs.existsSync(f('STOP'))) { console.log('STOP présent : arrêt.'); break; }
  const n = await passe();
  if (MAX_PAR_PASSE) break; // mode essai
  if (!n) await new Promise((r) => setTimeout(r, 30 * 60 * 1000)); // file vide : on revérifie aux 30 min
}
