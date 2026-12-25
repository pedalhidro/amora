#!/usr/bin/env bash
# Publica UM arquivo do mundo no R2 (bucket `fabdem`, servido em
# fabdem.pedalhidrografi.co/viario/), que não cobra download. Só lá: a cópia no
# GCS dobraria o armazenamento e ninguém a lê.
#   scripts/publicar-r2.sh ignore/world-viario-africa-w.fgb
# Precisa de AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY e R2_ENDPOINT.
set -euo pipefail
f=$1; name=$(basename "$f"); url="https://fabdem.pedalhidrografi.co/viario/$name"
size=$(stat -c %s "$f")

# O tamanho publicado hoje (vazio = ainda não existe). Só o cabeçalho: numa
# chave fria a Cloudflare pode responder a um range com o arquivo INTEIRO.
published() {
  curl -sI --retry 3 "$url?t=$(date +%s)" | tr -d '\r' \
    | awk 'tolower($1) ~ /^http/ { ok = ($2 == 200) } ok && tolower($1) == "content-length:" { n = $2 } END { print n }'
}

live=$(published)
if [ -n "$live" ] && [ "$size" -lt $((live / 2)) ]; then
  echo "erro: $name saiu com $size B, menos da metade do publicado ($live B); não publico" >&2
  exit 1
fi
if [ "$size" -gt 500000000 ]; then cc="private, max-age=86400"; else cc="public, max-age=86400"; fi
case $name in *.txt) type="text/plain; charset=utf-8" ;; *) type=application/octet-stream ;; esac
aws s3 cp "$f" "s3://fabdem/viario/$name" --endpoint-url "$R2_ENDPOINT" --only-show-errors \
  --content-type "$type" --cache-control "$cc"
now=$(published)
if [ "$now" != "$size" ]; then
  echo "erro: $name subiu, mas o endereço público diz '${now}' B em vez de $size" >&2
  exit 1
fi
echo "→ R2: $name ($size B)"
