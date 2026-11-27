// ===== Utilitaires =====
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Campagne (section) courante — envoyée à chaque requête
let currentCampaign = localStorage.getItem('campaign') || 'garages';

// `campagne` (facultatif) : agir sur une AUTRE campagne que celle affichée
// (ex. cocher « Rappelé » depuis la liste d'appels de toutes les campagnes).
async function api(path, method = 'GET', body, campagne) {
  const opt = { method, headers: { 'Content-Type': 'application/json', 'X-Campaign': campagne || currentCampaign } };
  if (body) opt.body = JSON.stringify(body);
  const r = await fetch('/api' + path, opt);
  if (r.status === 401) {
    // Session expirée / non connecté → retour à la page de connexion
    window.location.href = '/login.html';
    return new Promise(() => {}); // stoppe la suite
  }
  return r.json();
}

// Charge la liste des campagnes dans le sélecteur + gère le changement
// Adapte les mots de l'interface à la campagne (garage → entreprise, etc.)
// sans détruire les <input> : on ne touche qu'aux nœuds de texte.
function applyCampaignLabels(camp) {
  if (!camp) return;
  const many = camp.nounPl || 'contacts';
  const one = camp.noun || 'contact';
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  if (camp.title) {
    document.title = camp.title + ' — Bifco';
    const h1 = $('header h1');
    if (h1) h1.textContent = camp.title;
  }
  const tag = $('header .tag');
  if (tag) tag.textContent = `Trouver des ${many} · composer · envoyer · mesurer`;
  if (camp.id === 'garages') return; // libellés d'origine
  const swap = (t) =>
    t
      .replace(/Garages/g, cap(many))
      .replace(/garages/g, many)
      .replace(/Garage/g, cap(one))
      .replace(/garage/g, one);
  const main = $('main');
  if (main) {
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach((n) => {
      const v = swap(n.nodeValue);
      if (v !== n.nodeValue) n.nodeValue = v;
    });
  }
  // Le filtre « petits garages » n'a aucun sens hors Garages : on le cache.
  ['#small-only', '#auto-small'].forEach((sel) => {
    const el = $(sel);
    const label = el && el.closest('label');
    if (label) label.style.display = 'none';
  });
  // Le courriel Entreprises est sur Hostinger, pas Google : on corrige le libellé.
  const passInput = $('#smtp-pass');
  const passLabel = passInput && passInput.closest('label');
  if (passLabel) {
    const tn = [...passLabel.childNodes].find((n) => n.nodeType === 3 && n.nodeValue.trim());
    if (tn) tn.nodeValue = 'Mot de passe du courriel (Hostinger)';
    passInput.placeholder = 'mot de passe de ta boîte courriel';
  }
}

async function initCampaigns() {
  const sel = $('#campaign-select');
  if (!sel) return;
  try {
    const data = await api('/campaigns');
    const list = (data && data.campaigns) || [{ id: 'garages', name: 'Garages' }];
    if (!list.some((c) => c.id === currentCampaign)) currentCampaign = list[0].id;
    sel.innerHTML = list
      .map((c) => `<option value="${c.id}" ${c.id === currentCampaign ? 'selected' : ''}>${esc(c.name)}</option>`)
      .join('');
    applyCampaignLabels(list.find((c) => c.id === currentCampaign));
    sel.addEventListener('change', () => {
      currentCampaign = sel.value;
      localStorage.setItem('campaign', currentCampaign);
      location.reload(); // recharge tout pour la nouvelle campagne
    });
  } catch (_) {}
}

let toastTimer;
function toast(msg, kind = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.className = kind), 3200);
}

function setStatus(sel, msg, kind = '') {
  const el = $(sel);
  el.className = 'status ' + kind;
  el.innerHTML = msg;
}

// ===== Onglets =====
$$('#tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    $$('#tabs button').forEach((x) => x.classList.remove('active'));
    $$('.tab').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    $('#tab-' + b.dataset.tab).classList.add('active');
    if (b.dataset.tab === 'contacts') loadContacts();
    if (b.dataset.tab === 'entonnoir') loadEntonnoir();
    if (b.dataset.tab === 'courriels') loadTemplates();
    if (b.dataset.tab === 'envoi') initSend();
    if (b.dataset.tab === 'reponses') loadReplies();
    if (b.dataset.tab === 'rappels') loadRappels();
    if (b.dataset.tab === 'stats') loadStats();
    if (b.dataset.tab === 'resultats') loadResultats();
    if (b.dataset.tab === 'auto') loadAuto();
    if (b.dataset.tab === 'reglages') loadSettings();
  })
);

// ===== État global =====
async function refreshBadge() {
  const s = await api('/state');
  const badge = $('#smtp-badge');
  if (s.smtpConfigured) {
    badge.className = 'badge badge-ok';
    badge.textContent = 'SMTP prêt ✓';
  } else {
    badge.className = 'badge badge-warn';
    badge.textContent = 'SMTP non configuré';
  }
  const sync = $('#sync-badge');
  if (s.syncMode) sync.classList.remove('hidden');
  else sync.classList.add('hidden');

  // Bouton de déconnexion (seulement si l'app est hébergée avec mot de passe)
  try {
    const a = await api('/authstate');
    if (a.authEnabled) $('#btn-logout').classList.remove('hidden');
    else $('#btn-logout').classList.add('hidden');
  } catch (_) {}
}

$('#btn-logout').addEventListener('click', async () => {
  await api('/logout', 'POST');
  window.location.href = '/login.html';
});

// ================= RECHERCHE =================
let searchResults = [];

$('#btn-search').addEventListener('click', doSearch);
$('#zone').addEventListener('keydown', (e) => e.key === 'Enter' && doSearch());
$('#only-email').addEventListener('change', renderResults);

async function doSearch() {
  const zone = $('#zone').value.trim();
  if (!zone) return toast('Entre une zone', 'err');
  const radiusKm = $('#radius').value;
  const scrape = $('#scrape').checked;
  const smallOnly = $('#small-only').checked;
  $('#btn-search').disabled = true;
  setStatus('#search-status', '<span class="spinner"></span>Recherche en cours… (peut prendre 10–40 s)', 'working');
  $('#search-results').classList.add('hidden');
  try {
    const data = await api('/search', 'POST', { zone, radiusKm, scrape, smallOnly });
    if (data.error) throw new Error(data.error);
    searchResults = data.results;
    setStatus(
      '#search-status',
      (data.source === 'Google' ? '🔑 Google Maps · ' : '🗺️ OpenStreetMap (gratuit) · ') +
        `${data.total} garages trouvés · ${data.withEmail} avec courriel` +
        (scrape ? ` · ${data.scrapedFound} courriels trouvés sur les sites` : '') +
        (data.excludedBig ? ` · ${data.excludedBig} concessionnaires/chaînes exclus` : ''),
      'done'
    );
    $('#results-summary').textContent = `Résultats pour « ${data.zone} »`;
    $('#search-results').classList.remove('hidden');
    renderResults();
  } catch (e) {
    setStatus('#search-status', '⚠️ ' + e.message, 'error');
  } finally {
    $('#btn-search').disabled = false;
  }
}

function renderResults() {
  const onlyEmail = $('#only-email').checked;
  const rows = searchResults
    .map((g, i) => ({ g, i }))
    .filter(({ g }) => (onlyEmail ? g.email : true));
  const tb = $('#results-table tbody');
  tb.innerHTML = rows
    .map(
      ({ g, i }) => `
    <tr>
      <td><input type="checkbox" class="rsel" data-i="${i}" ${g.email ? 'checked' : ''} ${g.email ? '' : 'disabled'}></td>
      <td>${esc(g.name)}</td>
      <td>${g.email ? esc(g.email) + (g.emailSource === 'site' ? ' <small style="color:var(--muted)">(site)</small>' : '') : '<span class="no-email">—</span>'}</td>
      <td>${esc(g.phone) || '—'}</td>
      <td>${esc(g.city) || '—'}</td>
      <td>${g.website ? `<a href="${esc(g.website)}" target="_blank" rel="noopener">lien</a>` : '—'}</td>
    </tr>`
    )
    .join('');
  if (!rows.length) tb.innerHTML = '<tr><td colspan="6" style="color:var(--muted)">Aucun garage avec courriel. Décoche le filtre pour voir tous les résultats.</td></tr>';
}

$('#btn-selall').addEventListener('click', () => {
  const boxes = $$('.rsel:not(:disabled)');
  const allChecked = boxes.every((b) => b.checked);
  boxes.forEach((b) => (b.checked = !allChecked));
});

$('#btn-import').addEventListener('click', async () => {
  const items = $$('.rsel:checked').map((b) => searchResults[+b.dataset.i]);
  if (!items.length) return toast('Coche au moins un garage', 'err');
  const r = await api('/contacts/import', 'POST', { items });
  toast(`${r.added} ajoutés · ${r.skipped} ignorés (doublons/sans courriel)`, 'ok');
  refreshBadge();
});

// ================= CONTACTS =================
let contacts = [];
let stageMeta = [];

function contactRegion(c) {
  return (c.zone || c.city || '—').trim() || '—';
}
function stageLabel(key) {
  const s = stageMeta.find((x) => x.key === key);
  return s ? s.label : key;
}

async function loadContacts() {
  const data = await api('/funnel');
  contacts = data.contacts;
  stageMeta = data.stages;
  $('#contacts-count').textContent = contacts.length;

  const regions = [...new Set(contacts.map(contactRegion))].sort();
  const rsel = $('#contacts-region');
  const curR = rsel.value;
  rsel.innerHTML =
    '<option value="">Toutes les régions</option>' +
    regions.map((r) => `<option ${curR === r ? 'selected' : ''}>${esc(r)}</option>`).join('');

  const ssel = $('#contacts-stage');
  const curS = ssel.value;
  ssel.innerHTML =
    '<option value="">Tous les stades</option>' +
    stageMeta.map((s) => `<option value="${s.key}" ${curS === s.key ? 'selected' : ''}>${esc(s.label)}</option>`).join('');

  renderContacts();
}

$('#contacts-filter').addEventListener('input', renderContacts);
$('#contacts-region').addEventListener('change', renderContacts);
$('#contacts-stage').addEventListener('change', renderContacts);

function renderContacts() {
  const f = $('#contacts-filter').value.toLowerCase();
  const region = $('#contacts-region').value;
  const stage = $('#contacts-stage').value;
  const list = contacts.filter((c) => {
    if (region && contactRegion(c) !== region) return false;
    if (stage && c.stage !== stage) return false;
    if (f && !(c.name + c.email + contactRegion(c) + c.status).toLowerCase().includes(f)) return false;
    return true;
  });
  const tb = $('#contacts-table tbody');
  tb.innerHTML = list
    .map(
      (c) => `
    <tr>
      <td><input type="checkbox" class="csel" data-id="${c.id}"></td>
      <td>${esc(c.name) || '—'}</td>
      <td>${esc(c.email)}</td>
      <td>${esc(contactRegion(c))}</td>
      <td style="text-align:center">${c.emailsSent || 0}</td>
      <td><span class="stage stage-${c.stage}">${esc(stageLabel(c.stage))}</span></td>
      <td><select class="cstatus" data-id="${c.id}">
        ${['nouveau', 'contacté', 'répondu', 'partenaire', 'invalide'].map((s) => `<option ${c.status === s ? 'selected' : ''}>${s}</option>`).join('')}
      </select></td>
      <td class="res-btns">${boutonsResultat(c)}</td>
      <td><button class="ghost cdel" data-id="${c.id}">✕</button></td>
    </tr>`
    )
    .join('');
  if (!list.length) tb.innerHTML = '<tr><td colspan="9" style="color:var(--muted)">Aucun contact pour ce filtre.</td></tr>';
  brancherBoutonsResultat(tb, loadContacts);

  $$('.cstatus').forEach((s) =>
    s.addEventListener('change', async () => {
      await api('/contacts/save', 'POST', { id: s.dataset.id, status: s.value });
      toast('Statut mis à jour', 'ok');
      loadContacts();
    })
  );
  $$('.cdel').forEach((b) =>
    b.addEventListener('click', async () => {
      await api('/contacts/delete', 'POST', { ids: [b.dataset.id] });
      loadContacts();
    })
  );
}

// ================= RÉSULTAT D'UN CONTACT (intéressé / soumission / vendu) =================
// `c` : { id, interesse, soumission, ventes? } — ventes seulement connues sur les réponses.
function boutonsResultat(c) {
  const on = (x) => (x ? ' on' : '');
  const nbV = (c.ventes || []).length;
  return (
    `<button class="res-btn${on(c.interesse)}" data-etape="interesse" data-id="${c.id}" title="Intéressé">⭐</button>` +
    `<button class="res-btn${on(c.soumission)}" data-etape="soumission" data-id="${c.id}" title="Soumission envoyée">📄</button>` +
    `<button class="res-btn${on(nbV)}" data-etape="vente" data-id="${c.id}" title="Vendu : saisir le montant">💰${nbV ? ' ' + nbV : ''}</button>`
  );
}
function brancherBoutonsResultat(root, apres) {
  root.querySelectorAll('.res-btn').forEach((b) =>
    b.addEventListener('click', async () => {
      const etape = b.dataset.etape;
      const body = { contactId: b.dataset.id, etape };
      if (etape === 'vente') {
        const m = prompt('Montant de la vente ($) :');
        if (!m) return;
        const cout = prompt('Prix payé au fournisseur ($) — facultatif, pour calculer la marge :', '');
        Object.assign(body, { montant: m, cout: cout || 0 });
      } else if (b.classList.contains('on')) {
        if (!confirm(etape === 'interesse' ? 'Retirer « Intéressé » ?' : 'Retirer « Soumission » ?')) return;
        body.annuler = true;
      }
      const r = await api('/resultats/marquer', 'POST', body);
      if (r.error) return toast(r.error, 'err');
      toast(etape === 'vente' ? 'Vente enregistrée 💰' : 'Mis à jour', 'ok');
      if (apres) apres();
    })
  );
}

// ================= RÉSULTATS =================
const argent = (n) => (Number(n) || 0).toLocaleString('fr-CA', { maximumFractionDigits: 0 }) + ' $';
const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) + ' %' : '—');

async function loadResultats() {
  const jours = $('#res-jours').value;
  const d = await api('/resultats?jours=' + jours);
  const t = d.total || {};
  $('#res-tiles').innerHTML = `
    <div class="stat"><div class="n">${t.envois || 0}</div><div class="l">Courriels envoyés</div></div>
    <div class="stat"><div class="n">${t.reponses || 0}</div><div class="l">Réponses (${pct(t.reponses, t.joints)})</div></div>
    <div class="stat"><div class="n">${t.interesses || 0}</div><div class="l">Intéressés</div></div>
    <div class="stat"><div class="n">${t.soumissions || 0}</div><div class="l">Soumissions</div></div>
    <div class="stat ok"><div class="n">${t.ventes || 0}</div><div class="l">Ventes</div></div>
    <div class="stat ok"><div class="n">${argent(t.ca)}</div><div class="l">Chiffre d'affaires</div></div>
    <div class="stat ok"><div class="n">${argent(t.marge)}</div><div class="l">Marge (si prix payé connu)</div></div>
    <div class="stat"><div class="n">${argent(d.couts.periode)}</div><div class="l">Coût de la prospection</div></div>
    <div class="stat accent"><div class="n">${d.rendement == null ? '—' : d.rendement + ' $'}</div><div class="l">Rapporté par 1 $ dépensé</div></div>`;

  $('#res-campagnes thead').innerHTML =
    '<tr><th>Campagne</th><th class="num">Envois</th><th class="num">Joints</th><th class="num">Réponses</th><th class="num">Taux</th><th class="num">Intéressés</th><th class="num">Soumissions</th><th class="num">Ventes</th><th class="num">CA</th><th class="num">Marge</th></tr>';
  $('#res-campagnes tbody').innerHTML = d.campagnes
    .map((c) => `<tr><td>${esc(c.nom)}</td><td class="num">${c.envois}</td><td class="num">${c.joints}</td><td class="num">${c.reponses}</td><td class="num">${pct(c.reponses, c.joints)}</td><td class="num">${c.interesses}</td><td class="num">${c.soumissions}</td><td class="num"><b>${c.ventes}</b></td><td class="num">${argent(c.ca)}</td><td class="num">${argent(c.marge)}</td></tr>`)
    .join('');

  $('#res-modeles thead').innerHTML =
    '<tr><th>Modèle</th><th class="num">Envois</th><th class="num">Contacts joints</th><th class="num">Réponses</th><th class="num">Taux</th><th class="num">Ventes</th><th class="num">CA</th></tr>';
  $('#res-modeles tbody').innerHTML =
    d.modeles.map((m) => `<tr><td>${esc(m.modele)}</td><td class="num">${m.envois}</td><td class="num">${m.joints}</td><td class="num">${m.reponses}</td><td class="num">${pct(m.reponses, m.joints)}</td><td class="num">${m.ventes}</td><td class="num">${argent(m.ca)}</td></tr>`).join('') ||
    '<tr><td colspan="7" style="color:var(--muted)">Aucun envoi sur la période.</td></tr>';

  $('#res-ventes thead').innerHTML =
    '<tr><th>Date</th><th>Client prospecté</th><th>Campagne</th><th class="num">Montant</th><th class="num">Marge</th><th>Comment</th><th>1er courriel</th></tr>';
  $('#res-ventes tbody').innerHTML =
    d.ventes.map((v) => `<tr><td>${new Date(v.date).toLocaleDateString('fr-CA')}</td><td>${esc(v.nom) || '—'}${v.facture ? ` <small style="color:var(--muted)">#${esc(v.facture)}</small>` : ''}</td><td>${esc(v.campagne)}</td><td class="num">${argent(v.montant)}</td><td class="num">${v.cout ? argent(v.montant - v.cout) : '—'}</td><td><small>${esc(v.methode)}${v.source === 'tableur' ? ' · tableur' : ''}</small></td><td>${v.premierEnvoi ? new Date(v.premierEnvoi).toLocaleDateString('fr-CA') : '—'}</td></tr>`).join('') ||
    '<tr><td colspan="7" style="color:var(--muted)">Aucune vente attribuée sur la période pour l\'instant.</td></tr>';

  loadPerfBoites(jours).catch(() => {});

  const cfg = d.couts.config;
  $('#res-mailforge').value = cfg.mailforgeMensuel;
  $('#res-serveur').value = cfg.serveurMensuel;
  $('#res-autres').value = cfg.autresMensuel;

  const im = d.importTableur || {};
  const el = $('#res-import');
  if (im.at) {
    el.className = 'status done';
    el.innerHTML = `Dernière réception : <b>${new Date(im.at).toLocaleString('fr-CA', { dateStyle: 'medium', timeStyle: 'short' })}</b><br>` +
      `${im.totalImportees} ventes connues · ${im.nonAttribuees} sans lien avec la prospection sur la période`;
  } else {
    el.className = 'status';
    el.textContent = 'Le script du tableur n\'a encore rien envoyé.';
  }
}
// Tableau « Par boîte d'envoi » : les boîtes des campagnes et les boîtes de renfort,
// chacune avec son quota du jour, ses réponses, ses rebonds et ses pistes.
const ETATS_BOITE = {
  saine: ['🟢 saine', 'ok'],
  surveiller: ['🟡 à surveiller', 'contacté'],
  rebonds: ['🔴 trop de rebonds', 'erreur'],
  rodage: ['🌱 en rodage', 'nouveau'],
  pause: ['⏸ arrêtée', 'invalide'],
};
let perfBoitesFiltre = 'toutes';
let perfBoitesData = null;
function renderPerfBoites() {
  const d = perfBoitesData;
  if (!d) return;
  const thead = $('#res-boites thead');
  const tbody = $('#res-boites tbody');
  thead.innerHTML =
    '<tr><th>Boîte</th><th>Sert à</th><th class="num">Aujourd’hui</th><th class="num">Envois</th><th class="num">Joints</th><th class="num">Réponses</th><th class="num">Taux</th><th class="num">Rebonds</th><th class="num">Pistes</th><th>État</th></tr>';
  const ligne = (b) => {
    const [txt, cls] = ETATS_BOITE[b.etat] || ETATS_BOITE.saine;
    const sert = b.categorie === 'renfort' ? 'Renfort' + (b.campagnes.length ? ' → ' + b.campagnes.join(', ') : '') : b.campagnes.join(', ');
    return `<tr><td>${esc(b.boite)}</td><td><small>${esc(sert)}</small></td><td class="num">${b.envoyesAuj} / ${b.quotaJour}</td><td class="num">${b.envois}</td><td class="num">${b.joints}</td><td class="num">${b.reponses}</td><td class="num">${b.joints ? b.tauxReponse + ' %' : '—'}</td><td class="num">${b.rebonds}${b.envois ? ` <small>(${b.tauxRebond} %)</small>` : ''}${b.bloques ? `<br><small style="color:var(--danger)">dont ${b.bloques} bloqué(s)</small>` : ''}${b.retards ? `<br><small style="color:var(--muted)">+ ${b.retards} retard(s), non comptés</small>` : ''}</td><td class="num"><b>${b.pistes}</b></td><td><span class="pill ${cls}" title="${esc(b.pause || '')}">${txt}</span></td></tr>`;
  };
  const sousTotal = (titre, t) =>
    `<tr class="res-groupe"><td colspan="2"><b>${titre}</b> — ${t.boites} boîte(s)</td><td class="num"><b>${t.envoyesAuj} / ${t.quotaJour}</b></td><td class="num"><b>${t.envois}</b></td><td class="num"><b>${t.joints}</b></td><td class="num"><b>${t.reponses}</b></td><td class="num"><b>${t.joints ? t.tauxReponse + ' %' : '—'}</b></td><td class="num"><b>${t.rebonds}</b>${t.envois ? ` <small>(${t.tauxRebond} %)</small>` : ''}</td><td class="num"><b>${t.pistes}</b></td><td></td></tr>`;
  const groupes = [
    ['campagne', '📬 Boîtes des campagnes'],
    ['renfort', '📮 Boîtes de renfort'],
  ].filter(([k]) => perfBoitesFiltre === 'toutes' || perfBoitesFiltre === k);
  let html = '';
  for (const [k, titre] of groupes) {
    const ls = d.boites.filter((b) => b.categorie === k);
    if (!ls.length) continue;
    html += sousTotal(titre, d.categories[k]) + ls.map(ligne).join('');
  }
  if (perfBoitesFiltre === 'toutes' && d.boites.length) html += sousTotal('Toutes les boîtes', d.total);
  tbody.innerHTML = html || '<tr><td colspan="10" style="color:var(--muted)">Aucune boîte n’a envoyé sur la période.</td></tr>';
  $$('#res-boites-filtres button').forEach((b) => b.classList.toggle('primary', b.dataset.cat === perfBoitesFiltre));
  // Pourquoi ça rebondit : une adresse morte et un serveur qui nous bloque ne se règlent pas pareil.
  const r = d.raisons || {};
  const noms = [
    ['adresse', 'adresse inexistante'],
    ['bloque', 'bloqué par le serveur du destinataire'],
    ['plein', 'boîte pleine (non compté)'],
    ['temporaire', 'retard (non compté)'],
    ['inconnu', 'raison illisible'],
    ['nonLu', 'pas encore relu'],
  ];
  const morceaux = noms.filter(([k]) => r[k]).map(([k, nom]) => `<b>${r[k]}</b> ${nom}`);
  const el = $('#res-boites-raisons');
  const notes = [];
  if (morceaux.length) notes.push('Avis de non-remise sur la période : ' + morceaux.join(' · ') + '. Seuls les vrais rebonds (adresse inexistante, blocage, raison illisible) comptent dans le taux et dans la santé d’une boîte.');
  if (d.microsoft && d.microsoft.misDeCote && d.microsoft.contacts) notes.push(`<b>${d.microsoft.contacts}</b> adresse(s) hotmail / outlook / live mises de côté : Microsoft ne livre pas près du quart de nos courriels.`);
  if (d.remis) notes.push(`<b>${d.remis}</b> contact(s) remis en jeu après un retard pris à tort pour une adresse morte.`);
  if (el) el.innerHTML = notes.join('<br>');
}
async function loadPerfBoites(jours) {
  if (!$('#res-boites')) return;
  perfBoitesData = await api('/boites/performance?jours=' + jours);
  renderPerfBoites();
}
$$('#res-boites-filtres button').forEach((b) =>
  b.addEventListener('click', () => { perfBoitesFiltre = b.dataset.cat; renderPerfBoites(); })
);

$('#res-jours').addEventListener('change', loadResultats);
$('#btn-res-couts').addEventListener('click', async () => {
  await api('/resultats/config', 'POST', {
    mailforgeMensuel: $('#res-mailforge').value,
    serveurMensuel: $('#res-serveur').value,
    autresMensuel: $('#res-autres').value,
  });
  toast('Coûts enregistrés', 'ok');
  loadResultats();
});
$('#btn-res-jeton').addEventListener('click', async () => {
  const c = await api('/resultats/config');
  $('#res-jeton').textContent = c.jeton;
});

// ================= ENTONNOIR =================
const STAGE_COLORS = {
  nouveau: '#4f8cff',
  contacte1: '#ffb454',
  relance: '#ff9838',
  multi: '#ff5c72',
  repondu: '#3ecf8e',
  partenaire: '#2fae74',
};

async function loadEntonnoir() {
  const data = await api('/funnel');
  const maxN = Math.max(1, ...data.stages.map((s) => data.totals[s.key]));
  $('#funnel-bars').innerHTML = data.stages
    .map((s) => {
      const n = data.totals[s.key] || 0;
      const w = (n / maxN) * 100;
      return `<div class="funnel-row">
        <div class="fr-label">${esc(s.label)}<small>${esc(s.hint)}</small></div>
        <div class="fr-track"><div class="fr-fill" style="width:${w}%;background:${STAGE_COLORS[s.key]}">${n > 0 ? n : ''}</div></div>
        <div class="fr-n">${n}</div>
      </div>`;
    })
    .join('');

  const thead = $('#funnel-table thead');
  thead.innerHTML =
    '<tr><th>Région</th>' +
    data.stages.map((s) => `<th class="num" title="${esc(s.hint)}">${esc(s.label)}</th>`).join('') +
    '<th class="num">Total</th></tr>';
  const tb = $('#funnel-table tbody');
  tb.innerHTML =
    data.regions
      .map(
        (r) =>
          `<tr><td><b>${esc(r.region)}</b></td>` +
          data.stages
            .map((s) => {
              const n = r.byStage[s.key] || 0;
              return `<td class="num ${n ? '' : 'zero'}">${n || '·'}</td>`;
            })
            .join('') +
          `<td class="num"><b>${r.total}</b></td></tr>`
      )
      .join('') ||
    `<tr><td colspan="${data.stages.length + 2}" style="color:var(--muted)">Aucun lead. Va dans Recherche.</td></tr>`;
}

$('#btn-del-contacts').addEventListener('click', async () => {
  const ids = $$('.csel:checked').map((b) => b.dataset.id);
  if (!ids.length) return toast('Coche des contacts à supprimer', 'err');
  if (!confirm(`Supprimer ${ids.length} contact(s) ?`)) return;
  await api('/contacts/delete', 'POST', { ids });
  loadContacts();
});

$('#btn-add-contact').addEventListener('click', async () => {
  const email = prompt('Courriel du garage :');
  if (!email) return;
  const name = prompt('Nom du garage :') || '';
  const city = prompt('Ville :') || '';
  await api('/contacts/save', 'POST', { email, name, city });
  loadContacts();
});

// ================= COURRIELS (modèles) =================
let templates = [];
let currentTpl = null;

async function loadTemplates() {
  templates = await api('/templates');
  renderTemplateList();
  if (!currentTpl && templates.length) selectTemplate(templates[0]);
}

function renderTemplateList() {
  const ul = $('#template-list');
  ul.innerHTML = templates
    .map(
      (t) => `<li data-id="${t.id}" class="${currentTpl?.id === t.id ? 'active' : ''}">
        ${esc(t.name)}<small>${esc(t.subject).slice(0, 40)}</small></li>`
    )
    .join('');
  $$('#template-list li').forEach((li) =>
    li.addEventListener('click', () => selectTemplate(templates.find((t) => t.id === li.dataset.id)))
  );
}

function selectTemplate(t) {
  currentTpl = t;
  $('#tpl-name').value = t.name || '';
  $('#tpl-subject').value = t.subject || '';
  $('#tpl-body').value = t.body || '';
  $('#preview-box').classList.add('hidden');
  renderTemplateList();
}

$('#btn-new-template').addEventListener('click', () => {
  currentTpl = { id: '', name: '', subject: '', body: '' };
  $('#tpl-name').value = '';
  $('#tpl-subject').value = '';
  $('#tpl-body').value = '';
  renderTemplateList();
});

$('#btn-save-template').addEventListener('click', async () => {
  const body = {
    id: currentTpl?.id || '',
    name: $('#tpl-name').value.trim() || 'Sans titre',
    subject: $('#tpl-subject').value,
    body: $('#tpl-body').value,
  };
  await api('/templates/save', 'POST', body);
  currentTpl = null;
  await loadTemplates();
  toast('Modèle enregistré', 'ok');
});

$('#btn-del-template').addEventListener('click', async () => {
  if (!currentTpl?.id) return toast('Rien à supprimer', 'err');
  if (!confirm('Supprimer ce modèle ?')) return;
  await api('/templates/delete', 'POST', { id: currentTpl.id });
  currentTpl = null;
  loadTemplates();
});

$('#btn-preview').addEventListener('click', async () => {
  if (!currentTpl?.id) return toast('Enregistre le modèle d\'abord', 'err');
  const cid = contacts[0]?.id;
  const p = await api('/preview', 'POST', { templateId: currentTpl.id, contactId: cid });
  if (p.error) return toast(p.error, 'err');
  const box = $('#preview-box');
  box.classList.remove('hidden');
  box.innerHTML =
    `<div class="pv-to">À : ${esc(p.to || 'exemple@garage.com')}</div>` +
    `<div class="pv-sub">${esc(p.subject)}</div>` +
    esc(p.body);
});

$('#btn-ai').addEventListener('click', () => {
  toast('Astuce : demande-moi dans le chat « rédige un courriel de partenariat » et je remplirai le modèle.', '');
  alert(
    "Pour un texte sur mesure, retourne dans la conversation avec Claude et demande par exemple :\n\n" +
    "• « Rédige-moi un courriel court pour recruter des garages installateurs »\n" +
    "• « Rends le ton plus chaleureux / plus direct »\n" +
    "• « Ajoute une accroche sur la rémunération »\n\n" +
    "Colle ensuite le texte ici, avec les variables {{nom}} et {{ville}}."
  );
});

// ================= ENVOI =================
async function initSend() {
  if (!templates.length) templates = await api('/templates');
  contacts = await api('/contacts');
  const sel = $('#send-template');
  sel.innerHTML = templates.map((t) => `<option value="${t.id}">${esc(t.name)}</option>`).join('');
  renderSendList();
  renderWuBanner();
}

async function renderWuBanner() {
  const info = await api('/warmup');
  const b = $('#wu-banner');
  if (!info.enabled) {
    b.classList.add('hidden');
    return info;
  }
  b.classList.remove('hidden');
  const pct = info.cap ? Math.min(100, (info.usedToday / info.cap) * 100) : 0;
  const full = info.remaining <= 0;
  b.className = 'wu-banner' + (full ? ' full' : '');
  b.innerHTML =
    `<span>🌡️ Réchauffement · jour ${info.day + 1}</span>` +
    `<span class="wu-count">${info.usedToday} / ${info.cap}</span>` +
    `<div class="wu-bar"><i style="width:${pct}%"></i></div>` +
    `<span>${full ? '⚠️ Plafond du jour atteint — reviens demain' : info.remaining + ' envoi(s) restant(s) aujourd’hui'}</span>`;
  return info;
}

$('#send-filter').addEventListener('change', renderSendList);

function sendFiltered() {
  const f = $('#send-filter').value;
  return contacts.filter((c) => c.email && (f === 'all' || c.status === f));
}

function renderSendList() {
  const list = sendFiltered();
  const tb = $('#send-table tbody');
  tb.innerHTML = list
    .map(
      (c) => `<tr>
      <td><input type="checkbox" class="ssel" data-id="${c.id}" checked></td>
      <td>${esc(c.name) || '—'}</td>
      <td>${esc(c.email)}</td>
      <td>${esc(c.city) || '—'}</td>
      <td><span class="pill ${c.status}">${c.status}</span></td>
    </tr>`
    )
    .join('');
  if (!list.length) tb.innerHTML = '<tr><td colspan="5" style="color:var(--muted)">Aucun contact pour ce filtre.</td></tr>';
}

$('#btn-selall-send').addEventListener('click', () => {
  const boxes = $$('.ssel');
  const all = boxes.every((b) => b.checked);
  boxes.forEach((b) => (b.checked = !all));
});

$('#btn-send').addEventListener('click', async () => {
  const templateId = $('#send-template').value;
  if (!templateId) return toast('Choisis un modèle', 'err');
  const ids = $$('.ssel:checked').map((b) => b.dataset.id);
  if (!ids.length) return toast('Coche au moins un contact', 'err');
  const state = await api('/state');
  if (!state.smtpConfigured) {
    toast('Configure d\'abord le SMTP dans Réglages', 'err');
    return;
  }
  if (!confirm(`Envoyer le courriel à ${ids.length} garage(s) ?`)) return;
  $('#btn-send').disabled = true;
  setStatus('#send-status', `<span class="spinner"></span>Envoi de ${ids.length} courriel(s) en cours… garde la fenêtre ouverte.`, 'working');
  try {
    const r = await api('/send', 'POST', { templateId, contactIds: ids });
    if (r.error) throw new Error(r.error);
    if (r.capReached) {
      setStatus('#send-status', `⚠️ Plafond quotidien atteint (${r.cap}). Aucun courriel envoyé — reviens demain.`, 'error');
      toast('Plafond du jour atteint', 'err');
    } else {
      let msg = `✅ ${r.sent} envoyé(s)`;
      if (r.failed) msg += ` · ⚠️ ${r.failed} échec(s)`;
      if (r.duplicatesSkipped) msg += ` · 🚫 ${r.duplicatesSkipped} ignoré(s) (a déjà reçu ce modèle)`;
      if (r.held) msg += ` · ⏸️ ${r.held} gardé(s) pour demain (plafond ${r.cap})`;
      setStatus('#send-status', msg, r.failed ? 'error' : 'done');
      toast(`${r.sent} courriel(s) envoyé(s)`, 'ok');
    }
    contacts = await api('/contacts');
    renderSendList();
    renderWuBanner();
    refreshBadge();
  } catch (e) {
    setStatus('#send-status', '⚠️ ' + e.message, 'error');
  } finally {
    $('#btn-send').disabled = false;
  }
});

// ================= RÉPONSES =================
$('#btn-check-replies').addEventListener('click', async () => {
  $('#btn-check-replies').disabled = true;
  setStatus('#replies-status', '<span class="spinner"></span>Lecture de ta boîte Gmail…', 'working');
  try {
    const r = await api('/replies/check', 'POST');
    if (r.error) throw new Error(r.error);
    let msg = r.new > 0 ? `✅ ${r.new} nouvelle(s) réponse(s) !` : '✅ Aucune nouvelle réponse pour l\'instant.';
    if (r.newBounces > 0) msg += ` · 🚫 ${r.newBounces} adresse(s) invalide(s) mise(s) à l'écart`;
    setStatus('#replies-status', msg, 'done');
    loadReplies();
  } catch (e) {
    setStatus('#replies-status', '⚠️ ' + e.message, 'error');
  } finally {
    $('#btn-check-replies').disabled = false;
  }
});

// Volet « 📞 À rappeler » : suivi de tâche d'ÉQUIPE. Joel ne rappelle pas lui-même ;
// il supervise. On montre les garages À rappeler (bien en vue) ET ceux DÉJÀ rappelés
// (par qui, quand), pour qu'il voie d'un coup d'œil si l'équipe suit.
function nomRappeleur() {
  try { return localStorage.getItem('rappeleur') || ''; } catch { return ''; }
}
// Deux catégories (demande de Joel, 27 nov. 2026), TOUTES campagnes confondues :
//  - acheteurs : entreprises à qui on offre des moteurs (12 campagnes) ;
//  - garages partenaires : la campagne « Garages » (installateurs).
const TYPES_PISTE = [
  { key: 'acheteur', titre: '🛒 Acheteurs', sous: 'veulent un moteur ou une transmission', vide: 'Aucun acheteur à rappeler pour l’instant. 👍' },
  { key: 'partenaire', titre: '🔧 Garages partenaires', sous: 'veulent installer pour nous', vide: 'Aucun garage partenaire à rappeler pour l’instant. 👍' },
];
function renderLeadsPanneau(data, faitsData) {
  const leads = (data && data.leads) || [];
  const faits = (faitsData && faitsData.faits) || [];
  const auto = !!(data && data.autoActif);
  const fmt = (d) => d ? new Date(d).toLocaleString('fr-CA', { dateStyle: 'short', timeStyle: 'short' }) : '';
  const carte = (l) => `
      <div class="lead-carte lead-${esc(l.type || 'partenaire')}" data-id="${esc(l.contactId)}">
        <div class="lead-h">
          <span class="lead-nom">${esc(l.name) || esc(l.email) || 'Sans nom'}</span>
          ${l.zone ? `<span class="lead-zone">${esc(l.zone)}</span>` : ''}
        </div>
        ${l.campagneNom ? `<div class="lead-camp">${esc(l.campagneNom)}</div>` : ''}
        <a class="lead-tel" href="tel:${esc(String(l.tel).replace(/[^\d+]/g, ''))}">📞 ${esc(l.tel)}</a>
        ${l.sujet ? `<div class="lead-sujet">${esc(l.sujet)}</div>` : ''}
        <button class="lead-fait" data-id="${esc(l.contactId)}" data-camp="${esc(l.campagne || '')}">✅ Rappelé</button>
      </div>`;
  const blocs = TYPES_PISTE.map((t) => {
    const ls = leads.filter((l) => (l.type || 'partenaire') === t.key);
    return `
    <div class="leads-type">
      <h4 class="leads-type-titre">${t.titre} <span class="leads-n">${ls.length}</span> <small>${t.sous}</small></h4>
      <div class="leads-corps">${ls.length ? ls.map(carte).join('') : `<p class="rep-vide" style="text-align:left">${t.vide}</p>`}</div>
    </div>`;
  }).join('');
  const faitsHtml = faits.length
    ? faits.map((f) => `
      <div class="fait-ligne" data-id="${esc(f.contactId)}">
        <span class="fait-nom">${f.type === 'acheteur' ? '🛒' : '🔧'} ${esc(f.name) || esc(f.email) || 'Sans nom'}</span>
        <span class="fait-tel">${esc(f.tel) || ''}</span>
        <span class="fait-meta">✅ ${f.par ? 'par ' + esc(f.par) + ' · ' : ''}${esc(fmt(f.quand))}</span>
        <button class="fait-undo" data-id="${esc(f.contactId)}" data-camp="${esc(f.campagne || '')}" title="Remettre à rappeler">↩</button>
      </div>`).join('')
    : '<p class="rep-vide" style="text-align:left">Rien encore.</p>';
  return `
  <section class="leads-panneau card ${leads.length ? 'leads-chaud' : ''}">
    <div class="leads-tete">
      <h3 style="margin:0">📞 À rappeler <span class="leads-n">${leads.length}</span> <small style="font-weight:400;color:var(--muted)">toutes les campagnes</small></h3>
      <div class="leads-outils">
        <input id="rappeleur" class="rappeleur" placeholder="Ton nom" value="${esc(nomRappeleur())}" title="Pour le suivi : qui rappelle (retenu sur cet appareil).">
        <label class="leads-switch" title="Pour la campagne affichée : quand un contact intéressé ne laisse pas de numéro, répondre tout seul pour le demander. Rodage : laisse OFF tant que tu n’as pas vu les premières passer.">
          <input type="checkbox" id="leads-auto" ${auto ? 'checked' : ''}>
          <span>Réponse auto « demander le numéro »</span>
        </label>
      </div>
    </div>
    ${blocs}
    <details class="faits-bloc"${faits.length ? '' : ' hidden'}>
      <summary>✅ Rappelés <span class="faits-n">${faits.length}</span></summary>
      <div class="faits-liste">${faitsHtml}</div>
    </details>
  </section>`;
}

function wireLeadsPanneau() {
  const nameInput = document.getElementById('rappeleur');
  if (nameInput) {
    nameInput.addEventListener('change', () => {
      try { localStorage.setItem('rappeleur', nameInput.value.trim()); } catch {}
    });
  }
  const tog = document.getElementById('leads-auto');
  if (tog) {
    tog.addEventListener('change', async () => {
      try {
        const r = await api('/leads/auto', 'POST', { actif: tog.checked });
        toast(r.actif ? 'Réponse auto ACTIVÉE' : 'Réponse auto désactivée', r.actif ? 'ok' : 'info');
      } catch {
        tog.checked = !tog.checked;
        toast('Impossible de changer le réglage', 'err');
      }
    });
  }
  $$('.lead-fait').forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const par = (document.getElementById('rappeleur')?.value || '').trim();
      try { localStorage.setItem('rappeleur', par); } catch {}
      try {
        await api('/leads/fait', 'POST', { contactId: btn.dataset.id, par }, btn.dataset.camp || undefined);
        await loadRappels();   // recharge À rappeler + Rappelés
        rafraichirRappels();   // maj bannière + compteur d'onglet
        toast('Marqué rappelé', 'ok');
      } catch {
        btn.disabled = false;
        toast('Erreur', 'err');
      }
    })
  );
  $$('.fait-undo').forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api('/leads/refaire', 'POST', { contactId: btn.dataset.id }, btn.dataset.camp || undefined);
        await loadRappels();
        rafraichirRappels();
        toast('Remis à rappeler', 'info');
      } catch {
        btn.disabled = false;
        toast('Erreur', 'err');
      }
    })
  );
}

// Onglet dédié « 📞 À rappeler » : la liste d'appels de l'équipe + le suivi
// « qui a rappelé, quand ». Sorti de l'onglet Réponses pour que ça saute aux yeux.
async function loadRappels() {
  const box = $('#rappels-list');
  if (!box) return;
  let dataLeads = { leads: [], autoActif: false };
  let dataFaits = { faits: [] };
  // Toutes les campagnes d'un coup : acheteurs et garages partenaires côte à côte.
  // L'interrupteur « réponse auto » reste celui de la campagne affichée.
  try {
    const [tous, courante] = await Promise.all([api('/leads/tous'), api('/leads')]);
    dataLeads = { leads: (tous && tous.leads) || [], autoActif: !!(courante && courante.autoActif) };
  } catch { /* pas bloquant */ }
  try { dataFaits = await api('/leads/faits/tous'); } catch { /* pas bloquant */ }
  box.innerHTML = renderLeadsPanneau(dataLeads, dataFaits) + renderCalendrierBloc();
  wireLeadsPanneau();
  wireCalendrierBloc();
  rafraichirRappels();
}

// Bloc « S'abonner dans Google Agenda » : un seul branchement, puis Google relit
// l'adresse tout seul et affiche un rappel par jour avec les garages à appeler.
function renderCalendrierBloc() {
  return `
  <details class="cal-bloc card" style="margin-top:14px">
    <summary>📅 Ajouter les rappels à un agenda perso <span class="cal-hint">(optionnel)</span></summary>
    <p class="hint" style="margin-top:10px">Les rappels sont déjà dans l'agenda partagé <b>« Bifco Team »</b> (un rappel par jour, mis à jour tout seul). Ce bloc sert seulement si un membre veut aussi les voir sur son <b>agenda Google personnel</b> — sinon, ignore-le.</p>
    <ol class="cal-etapes">
      <li>Copie ton adresse privée de calendrier :
        <div class="cal-url-ligne">
          <input id="cal-url" class="cal-url" readonly value="…">
          <button id="cal-copier" class="primary" type="button">Copier</button>
        </div>
      </li>
      <li>Ouvre <b>Google Agenda</b> sur ordinateur → à gauche, à côté de « Autres agendas », clique <b>+</b> → <b>À partir d'une URL</b>.</li>
      <li>Colle l'adresse, clique <b>Ajouter un agenda</b>. C'est tout. (Google peut prendre quelques heures au premier affichage, puis c'est automatique.)</li>
    </ol>
    <p class="hint" style="color:var(--danger)">⚠ Cette adresse contient un code secret : ne la partage qu'avec ton équipe.</p>
  </details>`;
}

async function wireCalendrierBloc() {
  const champ = document.getElementById('cal-url');
  const btn = document.getElementById('cal-copier');
  if (!champ) return;
  try {
    const r = await api('/calendrier/url');
    champ.value = r.url || '';
  } catch { champ.value = '(ouvre l’app sur le serveur pour voir l’adresse)'; }
  if (btn) {
    btn.addEventListener('click', async () => {
      champ.select();
      try { await navigator.clipboard.writeText(champ.value); toast('Adresse copiée', 'ok'); }
      catch { try { document.execCommand('copy'); toast('Adresse copiée', 'ok'); } catch { toast('Copie manuelle', 'info'); } }
    });
  }
}

async function loadReplies() {
  const replies = await api('/replies');
  const box = $('#replies-list');
  if (!replies.length) {
    box.innerHTML =
      '<p style="color:var(--muted);margin-top:16px">Aucune réponse pour le moment. Clique « Vérifier les réponses » pour lire ta boîte Gmail.</p>';
    return;
  }
  const COLS = [
    { key: 'a-traiter', titre: 'À traiter', icone: '📥' },
    { key: 'interesse', titre: 'Intéressés', icone: '⭐' },
    { key: 'pas-interesse', titre: 'Pas intéressé', icone: '😐' },
    { key: 'desabonne', titre: 'Désabonnés', icone: '🔒' },
  ];
  // Colonne d'affichage : le désabonnement verrouille (priorité la plus haute),
  // puis l'intéressé (⭐), puis le refus mou, sinon « à traiter ».
  const colonneDe = (r) =>
    r.segment === 'desabonne' ? 'desabonne'
      : r.interesse ? 'interesse'
      : r.segment === 'pas-interesse' ? 'pas-interesse'
      : 'a-traiter';

  const parColonne = { 'a-traiter': [], interesse: [], 'pas-interesse': [], desabonne: [] };
  for (const r of replies) parColonne[colonneDe(r)].push(r);

  // Boutons « classer » : une destination par colonne. « Intéressé » passe par la
  // marque ⭐ du contact ; les autres par son segment. On n'affiche pas le bouton
  // de la colonne où la carte se trouve déjà.
  const MOVES = [
    { key: 'a-traiter', label: '↩ À traiter' },
    { key: 'interesse', label: '⭐ Intéressé' },
    { key: 'pas-interesse', label: '😐 Pas intéressé' },
    { key: 'desabonne', label: '🔒 Désabonné' },
  ];

  const carte = (r) => {
    const verrou = r.segment === 'desabonne';
    const segActuel = colonneDe(r);
    const br = r.brouillon; // ce que le répondeur a préparé pour ce message (ou rien)
    return `
    <div class="reply-card ${r.repondu ? 'rc-repondu' : 'rc-attente'}" data-id="${esc(r.contactId)}">
      <div class="rc-head">
        <div>
          <span class="rc-badge">${r.repondu ? '✅ Répondu' : '✉️ À répondre'}</span>
          <span class="rc-name">${esc(r.name) || esc(r.from)}</span>
        </div>
        <span class="rc-date">${new Date(r.date).toLocaleString('fr-CA', { dateStyle: 'short', timeStyle: 'short' })}</span>
      </div>
      <div class="rc-from">&lt;${esc(r.from)}&gt;</div>
      ${r.subject ? `<div class="rc-subject">${esc(r.subject)}</div>` : ''}
      <div class="rc-text">${esc(r.text) || '(message sans texte)'}</div>
      ${!verrou && br ? `<div class="rc-robot ${br.etat === 'brouillon' ? 'rc-robot-pret' : ''}">${br.etat === 'brouillon'
        ? `🤖 <b>Brouillon du répondeur</b> — relis, corrige au besoin, puis « Répondre ». Rien n’est parti.`
        : `🤖 <b>À toi de répondre</b> — le répondeur n’a rien écrit.`}${br.raison ? `<br><small>${esc(br.raison)}</small>` : ''}</div>` : ''}
      ${verrou
        ? `<div class="rc-verrou">🔒 Désabonné — on ne le recontacte plus par courriel. (Gardé dans la liste.)</div>`
        : `<textarea class="rc-reply" rows="${br && br.etat === 'brouillon' ? 7 : 3}" placeholder="Réponse à ${esc(r.name) || 'ce garage'}…">${br && br.etat === 'brouillon' ? esc(br.texte) : ''}</textarea>`}
      <div class="rc-actions">
        ${verrou ? '' : `<button class="primary rc-send" data-id="${esc(r.contactId)}">📧 Répondre</button>`}
        ${!verrou && br ? `<button class="rc-ignorer" data-id="${esc(r.contactId)}">${br.etat === 'brouillon' ? 'Écarter le brouillon' : 'Compris'}</button>` : ''}
        ${r.contactId ? `<button class="rc-voir" data-id="${esc(r.contactId)}">📄 Conversation</button>` : ''}
        ${r.contactId ? `<span class="res-btns">${boutonsResultat({ id: r.contactId, interesse: r.interesse, soumission: r.soumission, ventes: r.ventes })}</span>` : ''}
        <span class="rc-sent" style="color:var(--ok);font-size:13px"></span>
      </div>
      ${r.contactId ? `<div class="rc-move"><span class="rc-move-l">Classer :</span>${
        MOVES.filter((m) => m.key !== segActuel && !(verrou && m.key === 'interesse')).map((m) => `<button class="rc-move-btn" data-move="${m.key}" data-id="${esc(r.contactId)}" data-interesse="${r.interesse ? 1 : ''}" data-segment="${esc(r.segment || '')}">${m.label}</button>`).join('')
      }</div>` : ''}
      <div class="rc-sent-email" style="display:none"></div>
    </div>`;
  };

  // État du répondeur, en une ligne au-dessus des colonnes.
  let ligneRobot = '';
  try {
    const e = await api('/repondeur');
    const pret = replies.filter((r) => r.brouillon && r.brouillon.etat === 'brouillon').length;
    if (e && !e.error) {
      if (e.mode === 'off') ligneRobot = '🤖 Répondeur éteint.';
      else if (!e.sdk) ligneRobot = '🤖 Répondeur arrêté : il manque un paquet sur le serveur.';
      else if (!e.cle) ligneRobot = '🤖 Répondeur prêt, mais sans clé : il n’écrit rien tant que la clé n’est pas posée sur le serveur.';
      else ligneRobot = `🤖 Répondeur ${e.mode === 'auto' ? '<b>en envoi automatique</b>' : 'en mode brouillon (rien ne part sans toi)'} · <b>${pret}</b> brouillon(s) à relire · ${e.aujourdhui} rédigé(s) aujourd’hui.`;
    }
  } catch { /* la ligne est facultative */ }

  box.innerHTML = (ligneRobot ? `<p class="rc-robot-etat">${ligneRobot}</p>` : '') + `<div class="rep-board">` + COLS.map((c) => {
    const liste = parColonne[c.key];
    return `<section class="rep-col rep-col-${c.key}">
      <header class="rep-col-head"><span>${c.icone} ${c.titre}</span><span class="rep-col-n">${liste.length}</span></header>
      <div class="rep-col-body">${liste.length ? liste.map(carte).join('') : '<p class="rep-vide">—</p>'}</div>
    </section>`;
  }).join('') + `</div>`;
  rafraichirRappels();

  $$('.rc-send').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const card = btn.closest('.reply-card');
      const body = card.querySelector('.rc-reply').value.trim();
      if (!body) return toast('Écris un message', 'err');
      btn.disabled = true;
      try {
        const r = await api('/reply/send', 'POST', { contactId: btn.dataset.id, body });
        if (r.error) throw new Error(r.error);
        card.querySelector('.rc-reply').value = '';
        card.querySelector('.rc-sent').textContent = '✅ Réponse envoyée';
        // La carte passe en « Répondu » tout de suite (couleur + badge).
        card.classList.remove('rc-attente');
        card.classList.add('rc-repondu');
        const badge = card.querySelector('.rc-badge');
        if (badge) badge.textContent = '✅ Répondu';
        toast('Réponse envoyée', 'ok');
      } catch (e) {
        toast('Erreur : ' + e.message, 'err');
      } finally {
        btn.disabled = false;
      }
    })
  );

  brancherBoutonsResultat(box, loadReplies);

  // Écarter le brouillon du répondeur (ou son avis « à toi de répondre »).
  $$('.rc-ignorer').forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const r = await api('/repondeur/ignorer', 'POST', { contactId: btn.dataset.id });
        if (r && r.error) throw new Error(r.error);
        await loadReplies();
      } catch (e) {
        toast('Erreur : ' + e.message, 'err');
        btn.disabled = false;
      }
    })
  );

  // Classer une carte dans une autre colonne.
  //  - vers « Intéressé » : marque ⭐ du contact ; un refus mou repasse à traiter
  //    (un désabonné reste verrouillé : on ne le sort que par « À traiter »).
  //  - vers une autre colonne : segment du contact, et on retire la marque ⭐
  //    sinon la carte resterait affichée dans « Intéressés ».
  $$('.rc-move-btn').forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const contactId = btn.dataset.id;
      const vers = btn.dataset.move;
      try {
        let r;
        if (vers === 'interesse') {
          if (btn.dataset.segment === 'pas-interesse') {
            r = await api('/replies/segment', 'POST', { contactId, segment: 'a-traiter' });
            if (r && r.error) throw new Error(r.error);
          }
          r = await api('/resultats/marquer', 'POST', { contactId, etape: 'interesse' });
        } else {
          r = await api('/replies/segment', 'POST', { contactId, segment: vers });
          if (r && r.error) throw new Error(r.error);
          if (btn.dataset.interesse) r = await api('/resultats/marquer', 'POST', { contactId, etape: 'interesse', annuler: true });
        }
        if (r && r.error) throw new Error(r.error);
        await loadReplies();
      } catch (e) {
        toast('Erreur : ' + e.message, 'err');
        btn.disabled = false;
      }
    })
  );

  // « Voir mon courriel envoyé » : affiche/masque le(s) courriel(s) d'origine.
  $$('.rc-voir').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const card = btn.closest('.reply-card');
      const box = card.querySelector('.rc-sent-email');
      if (box.style.display !== 'none') { box.style.display = 'none'; btn.textContent = '📄 Voir la conversation'; return; }
      btn.disabled = true;
      try {
        const d = await api('/sent?contactId=' + encodeURIComponent(btn.dataset.id));
        const fil = (d && d.fil) || [];
        if (!fil.length) {
          box.innerHTML = '<p style="color:var(--muted);margin:8px 0">Aucun courriel retrouvé pour ce contact.</p>';
        } else {
          box.innerHTML = fil.map((m) => {
            const recu = m.sens === 'recu';
            const fleche = recu ? '📥 Reçu' : '📤 Envoyé';
            return `
            <div class="sent-mail ${recu ? 'recu' : 'envoye'}">
              <div class="sent-meta">${fleche} le ${new Date(m.at).toLocaleString('fr-CA', { dateStyle: 'medium', timeStyle: 'short' })} · <em>${esc(m.modele)}</em></div>
              <div class="sent-subject">${esc(m.subject) || '(sans sujet)'}</div>
              <div class="sent-body">${esc(m.corps)}</div>
            </div>`;
          }).join('');
        }
        box.style.display = 'block';
        btn.textContent = '📄 Masquer la conversation';
      } catch (e) {
        toast('Erreur : ' + e.message, 'err');
      } finally {
        btn.disabled = false;
      }
    })
  );
}

// ================= STATS =================
async function loadStats() {
  const s = await api('/stats');
  $('#stat-grid').innerHTML = `
    <div class="stat accent"><div class="n">${s.today}</div><div class="l">Envoyés aujourd'hui</div></div>
    <div class="stat"><div class="n">${s.week}</div><div class="l">7 derniers jours</div></div>
    <div class="stat"><div class="n">${s.totalSends}</div><div class="l">Total envoyés</div></div>
    <div class="stat ok"><div class="n">${s.ok}</div><div class="l">Réussis</div></div>
    <div class="stat err"><div class="n">${s.err}</div><div class="l">Échecs</div></div>
    <div class="stat"><div class="n">${s.contacts}</div><div class="l">Contacts</div></div>`;

  const max = Math.max(1, ...s.byZone.map((z) => z[1]));
  $('#zone-list').innerHTML =
    s.byZone.slice(0, 12).map(
      ([z, n]) => `<li><div class="bl-top"><span>${esc(z)}</span><b>${n}</b></div>
        <div class="bar"><i style="width:${(n / max) * 100}%"></i></div></li>`
    ).join('') || '<li style="color:var(--muted)">Aucun envoi encore.</li>';

  const log = await api('/sends');
  $('#log-table tbody').innerHTML =
    log.slice(0, 100).map(
      (e) => `<tr>
        <td>${new Date(e.at).toLocaleString('fr-CA', { dateStyle: 'short', timeStyle: 'short' })}</td>
        <td>${esc(e.name) || '—'}</td>
        <td>${esc(e.to)}</td>
        <td>${esc(e.zone) || '—'}</td>
        <td><span class="pill ${e.status}">${e.status}</span>${e.error ? ` <small style="color:var(--danger)">${esc(e.error).slice(0, 40)}</small>` : ''}</td>
      </tr>`
    ).join('') || '<tr><td colspan="5" style="color:var(--muted)">Aucun envoi encore.</td></tr>';

  // Graphique de croissance des contacts (historique quotidien)
  try {
    const { history = [] } = await api('/history');
    const pts = history.slice(-30);
    const chart = $('#growth-chart');
    const summ = $('#growth-summary');
    if (!chart) return;
    if (pts.length) {
      const max = Math.max(1, ...pts.map((p) => p.total || 0));
      const gain = (pts[pts.length - 1].total || 0) - (pts[0].total || 0);
      if (summ) summ.textContent = `${pts[pts.length - 1].total} contacts · +${gain} sur ${pts.length} jour(s)`;
      chart.innerHTML = pts.map((p) => {
        const h = Math.max(3, Math.round(((p.total || 0) / max) * 100));
        return `<div class="gcol" title="${esc(p.date)} : ${p.total} contacts (+${p.added || 0} ce jour)">
          <div class="gbar" style="height:${h}%"><span>${p.total}</span></div>
          <div class="glabel">${esc((p.date || '').slice(5))}</div></div>`;
      }).join('');
    } else {
      if (summ) summ.textContent = '';
      chart.innerHTML = '<p class="hint">L\'historique se remplit à partir d\'aujourd\'hui — reviens demain pour voir la courbe grandir. 🌱</p>';
    }
  } catch (_) {}
}

// ================= AUTOMATISATION =================
async function loadAuto() {
  if (!templates.length) templates = await api('/templates');
  const data = await api('/auto');
  const a = data.auto || {};
  $('#auto-template').innerHTML = templates
    .map((t) => `<option value="${t.id}" ${a.templateId === t.id ? 'selected' : ''}>${esc(t.name)}</option>`)
    .join('');
  $('#auto-enabled').checked = !!a.enabled;
  $('#auto-zones').value = (a.zones || []).join('\n');
  $('#auto-radius').value = String(a.radiusKm || 15);
  $('#auto-limit').value = String(a.dailyLimit || 20);
  const hourSel = $('#auto-hour');
  const hr = a.sendHour ?? 8;
  hourSel.innerHTML = Array.from({ length: 24 }, (_, h) =>
    `<option value="${h}" ${h === hr ? 'selected' : ''}>${String(h).padStart(2, '0')}h00</option>`
  ).join('');
  $('#auto-small').checked = a.smallOnly !== false;
  $('#auto-weekdays').checked = a.weekdaysOnly !== false;
  $('#auto-findonly').checked = !!a.findOnly;
  renderAutoBanner(data);
  renderAutoLast(a.lastResult);
}

function renderAutoBanner(data) {
  const b = $('#auto-banner');
  const on = data.auto?.enabled;
  const full = data.ranToday;
  b.className = 'wu-banner' + (full ? ' full' : '');
  b.innerHTML =
    `<span>${on ? '🟢 Automatisation activée' : '⚪ Automatisation désactivée'}</span>` +
    `<span class="wu-count">${data.quotaToday}</span>` +
    `<span>${full ? '✅ Déjà exécutée aujourd’hui' : `courriels prévus aujourd’hui (quota ${data.warmupEnabled ? 'réchauffement' : 'fixe'})`}</span>`;
}

function renderAutoLast(last) {
  const box = $('#auto-last');
  if (!last) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  const when = last.at ? new Date(last.at).toLocaleString('fr-CA', { dateStyle: 'short', timeStyle: 'short' }) : '';
  box.innerHTML =
    `<div class="pv-sub">Dernière exécution — ${esc(when)}</div>` +
    `✉️ Envoyés : <b>${last.sent || 0}</b>` +
    (last.failed ? ` · ⚠️ échecs : ${last.failed}` : '') +
    (last.template ? `<br>Modèle : ${esc(last.template)}` : '') +
    (last.zonesSearched && last.zonesSearched.length ? `<br>Zones cherchées : ${esc(last.zonesSearched.join(', '))}` : '') +
    (last.note ? `<br><i>${esc(last.note)}</i>` : '');
}

async function saveAuto() {
  const zones = $('#auto-zones').value.split('\n').map((s) => s.trim()).filter(Boolean);
  await api('/auto', 'POST', {
    enabled: $('#auto-enabled').checked,
    templateId: $('#auto-template').value,
    zones,
    radiusKm: Number($('#auto-radius').value),
    dailyLimit: Number($('#auto-limit').value),
    sendHour: Number($('#auto-hour').value),
    smallOnly: $('#auto-small').checked,
    weekdaysOnly: $('#auto-weekdays').checked,
    findOnly: $('#auto-findonly').checked,
  });
}

$('#btn-save-auto').addEventListener('click', async () => {
  await saveAuto();
  await loadAuto();
  toast('Automatisation enregistrée', 'ok');
});

$('#btn-run-auto').addEventListener('click', async () => {
  const state = await api('/state');
  if (!state.smtpConfigured) return toast('Configure d\'abord le SMTP (Réglages)', 'err');
  if (!$('#auto-zones').value.trim()) return toast('Ajoute au moins une zone', 'err');
  await saveAuto();
  if (!confirm('Lancer l\'automatisation maintenant ? (recherche + envoi du quota du jour)')) return;
  $('#btn-run-auto').disabled = true;
  setStatus('#auto-status', '<span class="spinner"></span>En cours : recherche de garages puis envoi… (peut prendre 1-2 min)', 'working');
  try {
    const r = await api('/auto/run', 'POST');
    if (r.error) throw new Error(r.error);
    setStatus('#auto-status', `✅ Terminé — ${r.sent || 0} courriel(s) envoyé(s).`, 'done');
    contacts = await api('/contacts');
    loadAuto();
    refreshBadge();
  } catch (e) {
    setStatus('#auto-status', '⚠️ ' + e.message, 'error');
  } finally {
    $('#btn-run-auto').disabled = false;
  }
});

// ================= BOÎTES DE RENFORT (bassin partagé) =================
async function loadRenfort() {
  const d = await api('/renfort');
  const boites = d.boites || [];
  const resume = $('#renfort-resume');
  if (!boites.length) {
    resume.className = 'status';
    resume.textContent = 'Aucune boîte de renfort. Ajoute-en ci-dessous pour monter le volume.';
    $('#renfort-liste').innerHTML = '';
    return;
  }
  const envoyes = boites.reduce((t, b) => t + (b.envoyesAuj || 0), 0);
  resume.className = 'status done';
  resume.innerHTML = `<b>${boites.length}</b> boîte(s) · quota du jour : <b>${d.quotaTotal}</b> courriels · envoyés aujourd'hui : <b>${envoyes}</b>`;
  $('#renfort-liste').innerHTML =
    '<div class="table-wrap"><table><thead><tr><th>Boîte</th><th>Depuis</th><th>Quota/jour</th><th>Aujourd\'hui</th><th>État</th><th></th></tr></thead><tbody>' +
    boites
      .map((b) => {
        const etat = b.pause
          ? `⏸️ En pause — ${esc(b.pause.raison || '')}`
          : b.test && !b.test.ok
          ? `⚠️ ${esc(b.test.message)}`
          : b.test && b.test.ok
          ? '✅ Connexion testée'
          : '— pas encore testée';
        return `<tr><td>${esc(b.user)}</td><td>${esc(b.depuis)}</td><td>${b.quotaJour}</td><td>${b.envoyesAuj}</td><td>${etat}</td><td>` +
          `<button class="ghost small" data-renfort="${b.pause ? 'reprendre' : 'pause'}" data-user="${esc(b.user)}">${b.pause ? 'Reprendre' : 'Pause'}</button> ` +
          `<button class="ghost small" data-renfort="retirer" data-user="${esc(b.user)}">Retirer</button></td></tr>`;
      })
      .join('') +
    '</tbody></table></div>';
}

$('#renfort-fichier').addEventListener('change', async (e) => {
  const f = e.target.files && e.target.files[0];
  if (f) $('#renfort-texte').value = await f.text();
});

$('#btn-renfort-import').addEventListener('click', async () => {
  const texte = $('#renfort-texte').value;
  if (!texte.trim()) return setStatus('#renfort-status', 'Dépose un fichier ou colle au moins une ligne.', 'error');
  setStatus('#renfort-status', '<span class="spinner"></span>Ajout des boîtes…', 'working');
  const r = await api('/renfort/import', 'POST', { texte });
  $('#renfort-texte').value = '';
  $('#renfort-fichier').value = '';
  if (!r.ok) return setStatus('#renfort-status', '⚠️ ' + esc(r.message || 'Import refusé'), 'error');
  const ign = (r.ignorees || []).length ? ` · ${r.ignorees.length} ignorée(s), déjà la boîte d'une campagne` : '';
  setStatus('#renfort-status', `✅ ${r.ajoutees} boîte(s) ajoutée(s), ${r.misesAJour} mise(s) à jour${ign}. Test des connexions…`, 'working');
  const t = await api('/renfort/tester', 'POST', {});
  const ko = (t.resultats || []).filter((x) => !x.ok);
  setStatus('#renfort-status', ko.length ? `⚠️ ${ko.length} boîte(s) refusent la connexion — voir la liste.` : `✅ ${r.ajoutees} ajoutée(s), ${r.misesAJour} mise(s) à jour${ign}. Toutes les connexions passent.`, ko.length ? 'error' : 'done');
  loadRenfort();
});

$('#btn-renfort-tester').addEventListener('click', async () => {
  setStatus('#renfort-status', '<span class="spinner"></span>Test des connexions…', 'working');
  const t = await api('/renfort/tester', 'POST', {});
  const ko = (t.resultats || []).filter((x) => !x.ok);
  setStatus('#renfort-status', ko.length ? `⚠️ ${ko.length} boîte(s) refusent la connexion.` : `✅ ${(t.resultats || []).length} connexion(s) réussie(s).`, ko.length ? 'error' : 'done');
  loadRenfort();
});

$('#renfort-liste').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-renfort]');
  if (!btn) return;
  const action = btn.dataset.renfort;
  if (action === 'retirer' && !confirm(`Retirer ${btn.dataset.user} du bassin ?\n\nSes contacts déjà joints ne seront plus relancés et ses réponses ne seront plus lues.`)) return;
  await api('/renfort/etat', 'POST', { user: btn.dataset.user, action });
  loadRenfort();
});

// ================= RÉGLAGES =================
async function loadSettings() {
  loadRenfort().catch(() => {});
  const s = await api('/settings');
  $('#smtp-host').value = s.smtp.host || '';
  $('#smtp-port').value = s.smtp.port || 587;
  $('#smtp-secure').checked = !!s.smtp.secure;
  $('#smtp-user').value = s.smtp.user || '';
  $('#smtp-pass').value = s.smtp.pass || '';
  const im = s.imap || {};
  $('#imap-host').value = im.host || '';
  $('#imap-port').value = im.port || 993;
  $('#imap-user').value = im.user || '';
  $('#imap-pass').value = im.pass || '';
  $('#from-name').value = s.from.name || '';
  $('#from-email').value = s.from.email || '';
  $('#signature').value = s.signature || '';
  $('#company').value = s.company || '';
  $('#send-delay').value = s.sendDelayMs || 4000;
  $('#google-key').value = s.googleApiKey || '';
  const gs = $('#google-status');
  if (s.googleApiKey) {
    gs.className = 'status done';
    gs.textContent = '✅ Clé enregistrée — la recherche utilise Google Maps (résultats élargis).';
  } else {
    gs.className = 'status';
    gs.textContent = 'Aucune clé — recherche gratuite (OpenStreetMap).';
  }
  const w = s.warmup || {};
  $('#wu-enabled').checked = !!w.enabled;
  $('#wu-max').value = String(w.maxPerDay || 50);
  updateWuInfo();
  loadMv();
}

// Vérification MillionVerifier — réglage GLOBAL (une clé pour toutes les
// campagnes), donc son propre endpoint, pas /settings. La clé n'est JAMAIS
// renvoyée par le serveur : le champ reste vide, seul l'état s'affiche.
async function loadMv() {
  try {
    const m = await api('/millionverifier');
    $('#mv-actif').checked = !!m.actif;
    const st = $('#mv-status');
    if (!m.aUneClef) {
      st.className = 'status';
      st.textContent = 'Aucune clé — vérification désactivée (les adresses partent sans test).';
    } else {
      st.className = 'status done';
      st.innerHTML = (m.actif ? '✅ Vérification active' : '⏸️ Clé enregistrée mais désactivée')
        + (m.credits != null ? ` · <b>${m.credits}</b> crédits restants` : '')
        + (typeof m.pretes === 'number'
            ? `<br>📬 <b>${m.pretes}</b> adresses vérifiées prêtes à envoyer`
              + (m.enAttente ? ` · <b>${m.enAttente}</b> en attente de vérification` : '')
            : '');
    }
  } catch { /* endpoint absent (vieux serveur) : on n'affiche rien */ }
}

async function updateWuInfo() {
  const info = await api('/warmup');
  const el = $('#wu-info');
  if (!info.enabled) {
    el.className = 'status';
    el.innerHTML =
      `Réchauffement désactivé. Plafond de sécurité : <b>${info.plafondQuotidien}</b> ` +
      `courriels/jour pour cette campagne · déjà envoyés : ${info.usedToday} · ` +
      `reste : <b>${info.remaining}</b>. À activer pour une adresse neuve.`;
    return;
  }
  el.className = 'status done';
  el.innerHTML =
    `Jour ${info.day + 1} · plafond aujourd'hui : <b>${info.cap}</b> courriels · ` +
    `déjà envoyés : ${info.usedToday} · reste : <b>${info.remaining}</b>`;
}

$('#smtp-secure').addEventListener('change', () => {
  $('#smtp-port').value = $('#smtp-secure').checked ? 465 : 587;
});

async function saveSettings() {
  const body = {
    smtp: {
      host: $('#smtp-host').value.trim(),
      port: Number($('#smtp-port').value) || 587,
      secure: $('#smtp-secure').checked,
      user: $('#smtp-user').value.trim(),
      pass: $('#smtp-pass').value,
    },
    imap: {
      host: $('#imap-host').value.trim(),
      port: Number($('#imap-port').value) || 993,
      user: $('#imap-user').value.trim(),
      pass: $('#imap-pass').value,
    },
    from: { name: $('#from-name').value.trim(), email: $('#from-email').value.trim() },
    signature: $('#signature').value,
    company: $('#company').value.trim(),
    sendDelayMs: Number($('#send-delay').value),
    warmup: { enabled: $('#wu-enabled').checked, maxPerDay: Number($('#wu-max').value) },
    googleApiKey: $('#google-key').value.trim(),
  };
  await api('/settings', 'POST', body);
  refreshBadge();
}

$('#btn-save-settings').addEventListener('click', async () => {
  await saveSettings();
  updateWuInfo();
  toast('Réglages enregistrés', 'ok');
});

$('#btn-mv-save').addEventListener('click', async () => {
  const key = $('#mv-key').value.trim();
  const body = { actif: $('#mv-actif').checked };
  if (key) body.apiKey = key; // clé vide = on garde celle déjà enregistrée
  setStatus('#mv-status', '<span class="spinner"></span>Vérification de la clé…', 'working');
  const r = await api('/millionverifier', 'POST', body);
  if (r.aUneClef && r.cleValide) {
    setStatus('#mv-status',
      `✅ Clé valide${r.actif ? ' et <b>active</b>' : ' (désactivée)'}` +
      (r.credits != null ? ` · <b>${r.credits}</b> crédits restants` : ''), 'done');
    $('#mv-key').value = ''; // on n'affiche jamais la clé
    toast('Clé MillionVerifier enregistrée', 'ok');
  } else if (r.aUneClef) {
    setStatus('#mv-status', '⚠️ Clé enregistrée, mais le test a échoué (clé invalide ou API injoignable). Vérifie la clé.', 'error');
  } else {
    setStatus('#mv-status', 'Aucune clé enregistrée.', '');
  }
});

$('#btn-test-smtp').addEventListener('click', async () => {
  await saveSettings();
  setStatus('#settings-status', '<span class="spinner"></span>Test de connexion…', 'working');
  const r = await api('/settings/test', 'POST');
  setStatus('#settings-status', (r.ok ? '✅ ' : '⚠️ ') + r.message, r.ok ? 'done' : 'error');
});

$('#btn-test-mail').addEventListener('click', async () => {
  await saveSettings();
  // On peut préciser une adresse (ex. son Gmail perso pour vérifier la
  // délivrabilité vers une VRAIE boîte externe). Vide = adresse d'envoi.
  const to = prompt("Adresse pour le test (laisse vide = ton adresse d'envoi) :", '');
  if (to === null) return; // annulé
  const body = to.trim() ? { to: to.trim() } : {};
  setStatus('#settings-status', '<span class="spinner"></span>Envoi du courriel de test…', 'working');
  const r = await api('/settings/testmail', 'POST', body);
  setStatus('#settings-status', (r.ok ? '✅ ' : '⚠️ ') + r.message, r.ok ? 'done' : 'error');
  if (r.ok) toast('Courriel de test envoyé', 'ok');
});

// ===== Garages à rappeler : bannière globale + compteur d'onglet =====
// Doit sauter aux yeux depuis N'IMPORTE QUEL onglet : dès qu'il y a des garages à
// rappeler, une bannière s'affiche en haut et un chiffre apparaît sur « Réponses ».
async function rafraichirRappels() {
  let n = 0;
  try {
    const d = await api('/leads/tous'); // toutes les campagnes, pas seulement celle affichée
    n = ((d && d.leads) || []).length;
  } catch { return; }
  const badge = document.getElementById('tab-rappel-badge');
  if (badge) {
    badge.textContent = n;
    badge.classList.toggle('hidden', n === 0);
  }
  const ban = document.getElementById('rappel-banner');
  const bn = document.getElementById('rappel-banner-n');
  if (ban && bn) {
    bn.textContent = n;
    ban.classList.toggle('hidden', n === 0);
  }
}
(function wireRappelBanner() {
  const ban = document.getElementById('rappel-banner');
  if (!ban) return;
  const aller = () => {
    const btn = document.querySelector('#tabs button[data-tab="rappels"]');
    if (btn) btn.click();
  };
  ban.addEventListener('click', aller);
  ban.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); aller(); }
  });
})();

// Bouton « Rafraîchir » de l'onglet À rappeler.
(function wireRappelsRefresh() {
  const b = document.getElementById('btn-rappels-refresh');
  if (b) b.addEventListener('click', () => loadRappels());
})();

// ===== Démarrage =====
initCampaigns();
refreshBadge();
rafraichirRappels();
setInterval(rafraichirRappels, 60000);
