# prospection-garages — outil de prospection Bifco

Trouver des **entreprises par zone** (OpenStreetMap gratuit, ou Google Places si une
clé est fournie), composer et envoyer des **courriels de partenariat**, suivre les
**réponses** et les **statistiques**. Données stockées localement dans `data/`.

## Démarrer
**Double-clic sur `Lancer.bat`** : installe les dépendances au premier lancement,
démarre le serveur, ouvre `http://localhost:3000`. Fermer la fenêtre noire = arrêter.
(`npm start` fait la même chose sans ouvrir le navigateur.)

## Les 13 campagnes
Garages + 3 villes (Montréal, Québec, Gatineau) × 4 niches. Chaque campagne est une
section indépendante avec ses propres réglages et sa propre adresse d'envoi.
Le cycle automatique fait l'**envoi des 13 campagnes AVANT le ratissage**, en deux
phases, pour qu'aucune campagne ne se retrouve à 0 contact le matin.

## Deux endroits où ça tourne
- **En local** sur cette machine, pour l'usage courant.
- **Sur le serveur cloud (DigitalOcean)**, pour les envois quotidiens automatiques.
  C'est là que tourne la vraie production — le local peut être en retard sur `origin/main`.

## Pièges à ne pas défaire
- **DNS forcé en IPv4** (`dnsMod.setDefaultResultOrder('ipv4first')` en haut de
  `server.js`). Le serveur DigitalOcean n'a pas de route IPv6, et Hostinger répond
  parfois en IPv6 via Cloudflare : sans ce réglage, les envois échouent avec
  `connect ENETUNREACH …:465`.
- **Écriture atomique des réglages.** Sans elle, des campagnes se réinitialisaient
  toutes seules. Le ratissage ne doit réécrire **que ses propres champs de suivi**.
- **Un seul lot d'envoi par jour, réussi ou non** (`runSendOnce`). L'ancienne
  « auto-réparation » relançait 50 courriels tous les 15 min sur échec total : le
  11 sept. 2026 ça a fait bloquer **tout le compte Hostinger** (`554 Outbound sending
  is disabled`). Après 2 échecs totaux consécutifs, la campagne passe seule en
  `findOnly` (`auto.pauseAuto`) et alerte.
- **Verrou `tickBusy` dans `autoTick`** : un passage de 15 min peut durer plus longtemps,
  sans verrou les lots s'empilaient. Ne pas retirer.
- **Erreur SMTP fatale = arrêt du lot** (`isFatalSmtpError`, `deliverToContacts`) :
  compte désactivé, identifiants refusés, `too many AUTH`… on n'insiste pas sur les
  contacts suivants, ils restent `nouveau`.
- **Plafonds DURS, appliqués à la lecture** (`PLAFOND_QUOTIDIEN = 25`,
  `PLAFOND_WARMUP = 30`, en haut de `server.js`). Les 23 campagnes ont déjà leurs
  réglages enregistrés : borner seulement les valeurs par défaut n'aurait rien changé.
  `quotaQuotidien()` et `warmupInfo()` rabotent donc à chaque lecture, et la rampe
  de réchauffement s'arrête à 30 au lieu de monter à 50.
- **MX vérifié avant CHAQUE envoi** (`verdictMx`, `deliverToContacts`). Le filtre à
  l'import ne protégeait que les contacts récents ; les milliers accumulés avant
  n'avaient jamais été vérifiés. Verdict à trois états : une panne DNS passagère
  (timeout, SERVFAIL) ne condamne **jamais** un contact — seuls `ENOTFOUND`,
  `ENODATA` et `NXDOMAIN` le marquent `invalide`.
- **Plafond par BOÎTE, pas seulement par campagne** (`envoyesAujParBoite`). Plusieurs
  campagnes partagent une même boîte d'envoi : sans ce calcul, une boîte envoyait
  60/jour. Le total d'une boîte, toutes campagnes confondues, ne dépasse pas `PLAFOND_WARMUP`.
- **Montée progressive PAR BOÎTE** (`evaluerPaliers`, `palierBoite`, fichier `boites.json`,
  `GET /api/boites`) : après les 14 jours de réchauffement, une boîte part de 30/jour et gagne
  +5 par semaine jusqu'à 50, seulement si elle est saine sur 7 jours (≥ 50 envois, < 2 % de
  rebonds IMAP + refus 5.1.x, aucune erreur fatale). > 3 % de rebonds → retour à 30 + alerte.
  Le plafond par boîte partagée utilise aussi ce palier.
- **Adresse refusée (5.1.x) = contact `invalide`** (`isRecipientRejected`), sans 2e essai,
  et ce refus **ne compte pas** comme échec de la boîte (sinon pause automatique à tort).
- **Ratissage en tout temps** (`runHarvestOnce`) : il ne dépend plus de `auto.enabled`
  (seul `auto.harvestOff` l'arrête). Les campagnes coupées le 11 sept. avaient cessé
  de ratisser pendant un mois. Les campagnes les plus à sec ratissent en premier.
- **Plafond Google DUR** (`googleReserver`, fichier `google-usage.json`) : le masque de
  champs (site + téléphone) est facturé en « Text Search Enterprise », ~1 000 gratuites
  par mois. Plafond réglable SANS redémarrage : `POST /api/google-usage/plafond`
  `{plafondMensuel, joursRemplissage}` (fichier `google-config.json`, défaut 1 000/mois étalé
  sur le mois, plafond absolu 20 000) ; part du jour = plafond ÷ joursRemplissage ; au-delà, repli automatique sur OpenStreetMap. Recherches par niche :
  `NICHE_QUERIES` (3 par niche, chaque recherche × chaque point = 1 requête facturée).
- **OpenStreetMap est maigre** : ~2 entreprises de construction avec site à Sherbrooke,
  25 à Laval. Les miroirs Overpass sont instables (504/429/500) : `runOverpass` fait
  2 tours et rejette les réponses tronquées (`remark` « runtime error »).
- **Identifiants IMAP distincts** (`settings.imap.user/pass`, repli sur le SMTP si vides).
  Indispensable dès que l'envoi passe par un relais (Brevo, boîtes dédiées) : sinon la
  lecture des réponses tente de se connecter à Hostinger avec l'identifiant du relais.

## Courriel : boîtes de prospection dédiées (depuis fin sept. 2026)
Sur le cloud, les campagnes envoient par `core.thecentralunity.com:587` (SMTP et IMAP),
une boîte `moteurs@<domaine>` par domaine ; les DNS des domaines de prospection
(SPF `spf.erchanon.com`, MX) pointent vers ce fournisseur. **Hostinger** ne sert plus
qu'à `bifcoshop.com` (boîtes de gestion). Le défaut du code reste Hostinger
(`smtp.hostinger.com:465`) : à corriger dans Réglages pour toute nouvelle campagne.

## Résultats : de l'envoi à la vente
- Onglet **💰 Résultats** (`GET /api/resultats?jours=N`) : envois → réponses → intéressés →
  soumissions → ventes → CA / marge, par campagne et par modèle (premier courriel reçu),
  plus le coût (`resultats-config.json` : Mailforge, serveur, autres + Google du mois) et le rendement.
- **Ventes** dans `ventes.json` (global). Sources : script Google `outils/ventes-vers-prospection.gs`
  installé dans le tableur « Bifco », onglet « Ventes Internes » → `POST /api/ventes/import`
  (en-tête `X-Ventes-Jeton`, PAS de cookie ; n'envoie que facture, date, montants, source,
  statut et courriels) ; et saisie manuelle (bouton 💰, `POST /api/resultats/marquer`).
- **Attribution** : même courriel, sinon même domaine d'entreprise (hors Gmail/Hotmail…), avec
  un courriel de prospection envoyé AVANT la vente (dernier envoi). Statut « annul/cancel/rembours »
  = vente exclue. Source contenant « prospection » = attribuée sans campagne.
- Contacts : `c.interesse` / `c.soumission` (dates ISO), boutons ⭐ 📄 💰 sur réponses et contacts.

## Structure
| Fichier | Rôle |
|---|---|
| `server.js` | Serveur HTTP + API + envoi SMTP + lecture IMAP des réponses |
| `public/` | Interface : `index.html`, `login.html`, `app.js`, `style.css` |
| `outils/demarrer-moteurs.js` | Prépare la campagne « Entreprises » en mode *trouver seulement* (`findOnly`) : aucun envoi tant que l'adresse neuve n'est pas réchauffée. Relançable sans danger. |
| `outils/propager-cle-google.js` | Copie la clé Google Places d'une campagne vers les 12 autres, sans jamais l'afficher. |
| `outils/ventes-vers-prospection.gs` | Script Google à coller dans le tableur « Bifco » : envoie chaque nuit les ventes (sans données personnelles hors courriel) à l'app pour l'attribution. |
| `outils/verifier-envois.mjs` | Tourne **sur SIMA**, pas sur le cloud : vérifie chaque jour ouvrable que les courriels sont partis, alerte sur 3 canaux sinon. Si le cloud est en panne, il ne peut pas signaler sa propre panne. |
| `DEUX-ECRANS.md` | Deux sessions Claude sur deux écrans, une copie isolée par session |
| `GUIDE.md` | Guide utilisateur — configuration SMTP/IMAP, usage quotidien |
| `DEMARRER-NOUVEL-ORDI.md` | Réinstallation sur une autre machine |

## Endpoints utiles
- `GET /api/tableau` — récap des 13 campagnes en un seul appel (consommé par SIMA)
- `GET /api/performance` — taux de réponse par modèle de courriel et par secteur
  (les modèles supprimés sont exclus de la comparaison)

## Règles
- Les identifiants SMTP/IMAP se saisissent dans l'interface et restent **hors du dépôt**.
- Une **adresse d'envoi neuve se réchauffe** avant d'envoyer en volume : garder les
  nouvelles campagnes en `findOnly` au départ.
- Dépendances : `nodemailer` (envoi), `imapflow` + `mailparser` (lecture des réponses).

## Moisson du web (sans Google) — `outils/moisson/`
Depuis le 26 nov. 2026 (décision de Joel : « scrape tout, prends des semaines s'il faut »).
Trouve des courriels d'entreprises du Québec en visitant leurs sites, puis les verse
dans les campagnes. Tourne **sur le serveur**, hors de l'app, dans `/root/moisson`.

| Pièce | Rôle |
|---|---|
| `moissonneur.mjs` | pm2 `moisson`, en continu. Lit `graines.jsonl` + `decouverts.txt`, visite chaque site (robots.txt respecté, accueil + pages contact), garde les sites **du Québec** (code postal G/H/J ou indicatif), note le courriel **affiché sur le site** et la page où il l'a vu, puis suit les liens vers d'autres sites (3 sauts max). Écrit `resultats.jsonl`. Ne touche jamais aux contacts. |
| `carte.mjs` | pm2 `moisson-carte`, une passe. OpenStreetMap par tuiles de 1° : toute fiche avec site ou courriel, tous types d'entreprise → graines. Relançable (reprend les tuiles manquantes). |
| `alimenter.mjs` | cron `40 2 * * *`. Remonte la réserve « nouveau » de chaque campagne jusqu'à 300 (max 150 par nuit), région par code postal, niche par mots-clés. Arrête l'app le temps d'écrire. `SEC=1` = à blanc. |

- **Arrêter tout** : `touch /root/moisson/STOP` (le robot s'arrête, le cron ne verse plus rien). Reprendre : effacer `STOP`, `pm2 restart moisson`.
- **Mettre à jour** : les scripts qui tournent sont des copies dans `/root/moisson/bin/` — après un changement ici, `scp` puis `pm2 restart moisson`.
- **Règles à ne pas défaire** : seulement un courriel du domaine du site ou d'une messagerie grand public (jamais l'adresse de l'agence web) ; une adresse par entreprise ; jamais d'organisme public ; jamais un site qui affiche « pas de sollicitation » ; le robot se présente (`BifcoProspection/1.0`) et obéit à robots.txt ; la note du contact garde la page d'origine du courriel.
- **Sources écartées exprès** (conditions qui interdisent la collecte ou l'usage commercial, ou robots.txt qui bloque) : Pages Jaunes, Uni-Pro, Point S, NAPA, CAA-Québec, Registre des entreprises (licence non commerciale). Ne pas les ajouter comme graines.
- Le vrai plafond n'est plus les contacts mais **les boîtes d'envoi** (~290 courriels par jour ouvrable).

## Boîtes de renfort (plusieurs boîtes d'envoi) — depuis le 26 nov. 2026
Demande de Joel : monter le volume en roulant des lots de boîtes (un lot en
réchauffement pendant que les autres envoient). Une campagne garde sa boîte
**principale** ; en plus, un **bassin de boîtes de renfort** est partagé par toutes
les campagnes (`data/boites-renfort.json`, hors dépôt, contient les mots de passe).

- **Envoi** : `runRenfortOnce`, phase 1b du passage automatique, après le lot normal.
  Une fois par jour et par boîte, en semaine, dès 8 h. Chaque boîte vide son quota
  dans la campagne active qui a le plus de contacts neufs (jusqu'à 3 campagnes), puis
  relance ses propres contacts.
- **Quota** : 10/jour la 1re semaine dans l'app, 20 la 2e, puis le palier de la boîte
  (30 → 50), comme les boîtes principales (`capRenfort`).
- **Un contact garde la boîte qui l'a joint** : champ `boite` sur chaque envoi
  (absent = boîte principale, pour tous les envois d'avant). C'est elle qui relance
  (`ciblesRelances`) et c'est dans sa boîte de réception qu'on lit la réponse
  (`checkRepliesRenfort`, toutes les 30 min, décalé de 15 min des boîtes principales).
- **Erreur fatale** (mot de passe refusé, compte bloqué) : la **boîte** se met en
  pause et une alerte part ; la campagne continue.
- **Interface** : Réglages → « 📮 Boîtes de renfort ». Import du fichier d'export
  (CSV, colonnes SMTP reconnues) ou lignes « adresse, mot de passe » ; test des
  connexions ; pause / reprendre / retirer. Les mots de passe ne ressortent jamais.
- **API** : `GET /api/renfort`, `POST /api/renfort/import|tester|lancer|etat`.
- **Ne pas défaire** : `countSentToday(sends, boite, principale)` — le quota de la
  boîte principale ne compte plus les envois des boîtes de renfort.
- Testé le 26 nov. sur une copie isolée du serveur avec un faux serveur de courriel
  (import, répartition, relances par boîte, pause sur erreur). **Pas testé** : la
  lecture IMAP des réponses d'une boîte de renfort (il faut une vraie boîte).
