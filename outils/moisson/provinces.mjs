// ============================================================================
//  Provinces — ce qui change d'une province à l'autre pour la moisson.
//
//  16 déc. 2026 (Joel) : « on va faire une province à la fois par ordre de
//  proximité en respectant la langue ». Ordre à partir de Laval : Ontario,
//  Nouveau-Brunswick, Nouvelle-Écosse / Î.-P.-É., puis l'Ouest.
//
//  Chaque province hors Québec a SON dossier de moisson (/root/moisson-on…) et
//  ses propres campagnes. On choisit avec PROVINCE=on (défaut : qc).
// ============================================================================
export const PROV = String(process.env.PROVINCE || 'qc').toLowerCase();

const PROVINCES = {
  qc: {
    cp: 'GHJ',
    tel: '418|438|450|514|579|581|819|873|367|263|354|468',
    osm: /^(qc|qu[ée]bec)$/i,
  },
  on: {
    cp: 'KLMNP',
    tel: '416|437|647|942|905|289|365|742|519|226|548|382|613|343|753|705|249|683|807',
    osm: /^(on|ont\.?|ontario)$/i,
    langue: 'en', // langue des courriels des campagnes de la province
    acheteurs: 'on_acheteurs',
    garages: 'garages_canada',
    // [lat min, lat max, lon min, lon max, taille de tuile] — le sud est dense : petites tuiles
    boites: [[41.5, 45.5, -83.5, -74, 0.5], [45.5, 47, -85, -74.5, 0.5], [47, 51, -95, -79, 1]],
  },
};

export const province = PROVINCES[PROV];
if (!province) throw new Error('Province inconnue : ' + PROV);

const L = province.cp;
export const CP_RE = new RegExp(`\\b([${L}]\\d[ABCEGHJ-NPRSTV-Z])[ -]?(\\d[ABCEGHJ-NPRSTV-Z]\\d)\\b`, 'g');
export const TEL_RE = new RegExp(`(?:\\(|\\b)(${province.tel})\\)?[ .\\-]\\d{3}[ .\\-]\\d{4}\\b`);
export const CP_DEBUT = new RegExp(`^[${L}]`);

// Tous les codes postaux canadiens, pour voir si une entreprise est SURTOUT ailleurs.
const CP_CANADA = /\b([ABCEGHJ-NPRSTVXY])\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d\b/g;

// Le site est-il dans la province ? Au Québec : la règle d'origine (un code postal ou
// un indicatif suffit). Ailleurs : si la page montre des codes postaux, ceux de la
// province doivent être au moins aussi nombreux que les autres ; sinon, l'indicatif.
export function dansProvince(txt) {
  if (PROV === 'qc') {
    CP_RE.lastIndex = 0;
    const ok = CP_RE.test(txt) || TEL_RE.test(txt);
    CP_RE.lastIndex = 0;
    return ok;
  }
  const tous = [...txt.matchAll(CP_CANADA)].map((m) => m[1]);
  if (tous.length) return tous.filter((x) => L.includes(x)).length * 2 >= tous.length;
  return TEL_RE.test(txt);
}

// Langue du site (« fr » ou « en ») : les petits mots, puis l'attribut lang à égalité.
export function langueDe(txt, html = '') {
  const t = ' ' + String(txt).slice(0, 30000).toLowerCase() + ' ';
  const n = (re) => (t.match(re) || []).length;
  const fr = n(/[\s'’](les|des|une|pour|avec|nous|vous|notre|nos|votre|est|dans|sur|et)(?=[\s,.;:!?])/g);
  const en = n(/\s(the|and|for|with|our|your|you|we|are|is|of|from|to)(?=[\s,.;:!?])/g);
  if (fr > en) return 'fr';
  if (en > fr) return 'en';
  return /<html[^>]+lang=["']?fr/i.test(html) ? 'fr' : 'en';
}
