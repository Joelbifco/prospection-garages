// ============================================================================
//  Semer les voisins — premières graines d'une nouvelle province.
//
//  La moisson d'à côté (Québec) a relevé des milliers de liens vers des sites qui
//  n'étaient PAS au Québec : fournisseurs, clients, partenaires. Plusieurs sont
//  dans la province voisine. On les donne comme graines ; le moissonneur ne garde
//  que ceux de la province (code postal ou indicatif).
//
//  Usage :  PROVINCE=on MOISSON_DIR=/root/moisson-on node semer-voisins.mjs /root/moisson
//  Relançable : un site déjà semé ou déjà vu n'est jamais semé deux fois.
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import { PROV } from './provinces.mjs';

const DIR = process.env.MOISSON_DIR;
const VOISIN = process.argv[2];
if (!DIR || !VOISIN || PROV === 'qc') { console.log('Usage : PROVINCE=on MOISSON_DIR=… node semer-voisins.mjs <dossier voisin>'); process.exit(1); }
fs.mkdirSync(DIR, { recursive: true });
const lignes = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean) : []);
const hoteJson = (l) => { try { const x = JSON.parse(l); return x.hote || new URL(x.url).host; } catch { return ''; } };

const exclus = new Set([
  ...lignes(path.join(VOISIN, 'resultats.jsonl')).map(hoteJson), // gardés par la province voisine
  ...lignes(path.join(DIR, 'graines.jsonl')).map(hoteJson),
  ...lignes(path.join(DIR, 'vus.txt')),
]);
const sortie = [];
for (const l of lignes(path.join(VOISIN, 'decouverts.txt'))) {
  const hote = l.split('\t')[0];
  if (!hote || exclus.has(hote) || /\.(qc\.ca|quebec)$/.test(hote)) continue;
  exclus.add(hote);
  sortie.push(JSON.stringify({ url: 'https://' + hote, qcSur: false, source: 'voisins' }));
}
if (sortie.length) fs.appendFileSync(path.join(DIR, 'graines.jsonl'), sortie.join('\n') + '\n');
console.log('voisins semés :', sortie.length);
