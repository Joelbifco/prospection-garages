#!/bin/bash
# Essai des relances sur une COPIE de l'app, dans un espace SANS réseau (unshare -n) :
# aucun courriel ne peut sortir. La vraie app n'est ni arrêtée ni modifiée.
# À lancer sur le serveur. Affiche des comptes par campagne, aucun nom ni adresse.
set -e
E=/root/essai-relances
R=/root/prospection-garages
nettoyer() { cd /root; git -C "$R" worktree remove --force "$E" 2>/dev/null || true; rm -rf "$E" /root/essai-relances.log /root/essai-relances-ns.sh; }
trap nettoyer EXIT
cd "$R"
nettoyer
cd "$R"
git fetch -q origin ontario
git worktree add -q --detach "$E" FETCH_HEAD
cd "$E"
node --check server.js && echo "syntaxe ok"
rm -rf node_modules
ln -s "$R/node_modules" node_modules
cat > /root/essai-relances-ns.sh <<'FIN'
ip link set lo up
cd /root/essai-relances
node outils/essais/banc-relances.cjs smtp & P=$!
PORT=3999 PROSPECTION_MAJ_AUTO=0 timeout 240 node server.js > /root/essai-relances.log 2>&1
kill $P
FIN
for cas in normal asec; do
  echo "=== cas : $cas (4 minutes)"
  rm -rf data; cp -a "$R/data" data
  node outils/essais/banc-relances.cjs prep "$E/data" "$cas"
  unshare -n bash /root/essai-relances-ns.sh || true
  node outils/essais/banc-relances.cjs bilan "$E/data"
done
echo "essai fini"
