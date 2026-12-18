// Banc d'essai isolé : prépare les données copiées, faux SMTP, puis bilan. Aucun nom affiché.
const fs = require('fs'), net = require('net'), path = require('path');
const D = process.argv[3];
const J = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const W = (p, o) => fs.writeFileSync(p, JSON.stringify(o));
const auj = new Date(); const jour = (d) => new Date(d).toDateString() === auj.toDateString();
const camps = !D ? [] : fs.readdirSync(D).filter((c) => fs.existsSync(path.join(D, c, 'contacts.json')) && fs.statSync(path.join(D, c)).isDirectory());
if (process.argv[2] === 'prep') {
  for (const c of camps) {
    const ps = path.join(D, c, 'settings.json'); const s = J(ps); if (!s) continue;
    s.smtp = { ...(s.smtp || {}), host: '127.0.0.1', port: 2525, secure: false, pass: 'x' };
    s.imap = { host: '127.0.0.1', port: 1, user: 'x', pass: 'x' };
    s.sendDelayMs = 0; s.auto = { ...(s.auto || {}), lastSendDate: '', harvestOff: true, notifyEmail: '' };
    W(ps, s);
    const pe = path.join(D, c, 'sends.json'); const e = J(pe) || []; W(pe, e.filter((x) => !jour(x.at)));
    if (process.argv[4] === 'asec') { const pc = path.join(D, c, 'contacts.json'); const k = J(pc) || []; for (const x of k) if (x.status === 'nouveau') x.status = 'invalide'; W(pc, k); }
  }
  const pr = path.join(D, 'boites-renfort.json'); const r = J(pr);
  for (const b of r.boites) { b.host = '127.0.0.1'; b.port = 2525; b.secure = false; b.pass = 'x'; b.dernierLot = ''; b.imapHost = '127.0.0.1'; }
  W(pr, r); console.log('prêt', camps.length, 'campagnes', r.boites.length, 'renfort');
} else if (process.argv[2] === 'smtp') {
  net.createServer((k) => {
    let data = false; k.write('220 x\r\n'); let buf = '';
    k.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\r\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data) { if (l === '.') { data = false; k.write('250 ok\r\n'); } continue; }
      if (/^EHLO/i.test(l)) k.write('250-x\r\n250 AUTH PLAIN LOGIN\r\n'); else if (/^AUTH/i.test(l)) k.write('235 ok\r\n');
      else if (/^DATA/i.test(l)) { data = true; k.write('354 go\r\n'); } else if (/^QUIT/i.test(l)) { k.write('221 bye\r\n'); k.end(); } else k.write('250 ok\r\n'); } });
    k.on('error', () => {});
  }).listen(2525, '127.0.0.1');
} else {
  let refus = 0, memeModele = 0, mauvaiseBoite = 0, trop = 0, reRelances = 0, plusDe7 = 0;
  for (const c of camps) {
    const C = new Map((J(path.join(D, c, 'contacts.json')) || []).map((x) => [x.id, x])); const S = J(path.join(D, c, 'sends.json')) || [];
    const T = new Map((J(path.join(D, c, 'templates.json')) || []).map((t) => [t.id, t.name]));
    const pri = String(((J(path.join(D, c, 'settings.json')) || {}).smtp || {}).user || '').toLowerCase();
    const n = { priNeuf: 0, priRel: 0, renNeuf: 0, renRel: 0, erreur: 0 }; const par = new Map();
    for (const x of S) { const p = par.get(x.contactId) || [];
      if (jour(x.at)) { if (x.status !== 'ok') { n.erreur++; continue; } const rel = /relance/i.test(T.get(x.templateId) || ''); const ren = x.boite && x.boite !== pri;
        n[(ren ? 'ren' : 'pri') + (rel ? 'Rel' : 'Neuf')]++; const k = C.get(x.contactId) || {};
        if (['desabonne', 'pas-interesse'].includes(k.segment) || k.status === 'répondu') refus++;
        if (p.some((y) => y.templateId === x.templateId)) { reRelances++; if (p.some((y) => new Date(x.at) - new Date(y.at) < 30 * 864e5)) memeModele++; }
        if (p.length >= 7) plusDe7++;
        if (p.some((y) => jour(y.at))) trop++;
        if (rel && p.length && (p[p.length - 1].boite || pri) !== x.boite) mauvaiseBoite++; }
      if (x.status === 'ok') { p.push(x); par.set(x.contactId, p); } }
    console.log(c, JSON.stringify(n));
  }
  console.log('re-relances', reRelances, '| doivent tous être 0 → refus', refus, 'moinsDe30j', memeModele, 'plusDe7courriels', plusDe7, 'deuxFoisLeMemeJour', trop, 'mauvaiseBoite', mauvaiseBoite);
  const r = J(path.join(D, 'boites-renfort.json')); console.log(r.boites.map((b) => b.dernierResultat && (b.dernierResultat.envoyes + '+' + b.dernierResultat.relances) + (b.pause ? 'PAUSE' : '')).join(' '));
}
