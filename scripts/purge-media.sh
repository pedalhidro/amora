#!/usr/bin/env bash
#
# Apaga uma foto ou um vídeo PRA SEMPRE, com as versões antigas do bucket.
#
# Excluir pelo site tira a mídia do ar, mas o bucket guarda a versão apagada por
# 90 dias — de propósito: qualquer pessoa pode excluir, e é isso que desfaz um
# estrago. Num pedido de remoção por privacidade, depois de excluir no site, rode
# isto. Não tem volta.
#
#   scripts/purge-media.sh orfas           # pastas de foto que não estão no catálogo
#   scripts/purge-media.sh <hash> [hash…]  # apaga essas mídias (16 hex, o de /midia/<hash>)
#
# Recusa um hash que ainda está no catálogo. Os catálogos antigos que citam a
# mídia somem sozinhos em 90 dias (e, no bucket privado, só o dono os lê).

set -euo pipefail

PROJECT="${GCP_PROJECT:-pedal-hidrografico}"
BUCKET="${GCS_BUCKET:-phidro-state}"
SERVER="${PHIDRO_SERVER:-https://amora.pedalhidrografi.co}"

[[ $# -ge 1 && "$1" != -h && "$1" != --help ]] || { sed -n '2,18p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

catalog="$(mktemp)"; trap 'rm -f "$catalog"' EXIT
curl -fsS --compressed "$SERVER/data/images.ttl" -o "$catalog"
[[ "$(grep -c '^med:' "$catalog")" -gt 0 ]] || { echo "ERROR: o catálogo veio vazio — não sigo." >&2; exit 1; }
in_catalog() { grep -qE "^(med:|<https://id\.pedalhidrografi\.co/midia/)$1>? " "$catalog"; }

if [[ "$1" == orfas ]]; then
  gcloud storage ls "gs://$BUCKET/photos/" --project="$PROJECT" \
    | sed -n 's#.*/photos/\([0-9a-f]\{16\}\)/$#\1#p' \
    | while read -r h; do in_catalog "$h" || echo "$h"; done
  exit 0
fi

for h in "$@"; do
  [[ "$h" =~ ^[0-9a-f]{16}$ ]] || { echo "ERROR: hash inválido: $h" >&2; exit 2; }
  ! in_catalog "$h" || { echo "ERROR: $h ainda está no catálogo. Exclua no site antes." >&2; exit 1; }
done
echo "Vai apagar pra sempre, com todas as versões: $*"
read -r -p "Continuar? [y/N] " ans
[[ "$ans" == [yY] ]] || { echo "Abortado."; exit 1; }
for h in "$@"; do
  for url in "gs://$BUCKET/photos/$h/**" "gs://$BUCKET/clips/$h.*"; do
    if gcloud storage ls --all-versions "$url" --project="$PROJECT" >/dev/null 2>&1; then
      gcloud storage rm --all-versions "$url" --project="$PROJECT"
    fi
  done
  echo "✓ $h"
done
