#!/usr/bin/env bash
#
# Fecha o que a auditoria de 12/2026 achou aberto na nuvem do amora. Rode da sua
# máquina, com o gcloud logado como dono do projeto. Pode rodar de novo: cada
# passo confere o que já está feito.
#
#   scripts/harden-cloudrun.sh --dry-run   # mostra os comandos, não muda nada
#   scripts/harden-cloudrun.sh fechar      # passo 1: ninguém mais LISTA os buckets
#   scripts/harden-cloudrun.sh separar     # passo 2: estado num bucket privado,
#                                          #   conta de serviço própria, segredos
#   scripts/harden-cloudrun.sh limpar      # passo 3: apaga do bucket público o
#                                          #   estado antigo, com as versões
#
# `fechar` não depende de deploy nenhum: rode já. `separar` precisa da versão
# v491 (ou mais nova) no ar, e do METER_AMORA do repo atencao já publicado com a
# conta nova — senão o saldo dos créditos para de ver o uso do amora. `limpar` é
# o único que APAGA: rode dias depois, com o site conferido. Leva junto o
# histórico (state-history.sh) de antes da separação.
#
# Env: GCP_PROJECT, GCP_REGION, CLOUDRUN_SERVICE, GCS_BUCKET (padrões do deploy),
#   STATE_BUCKET_NEW (phidro-state-private), RUN_SA (phidro-run),
#   EXTRA_BUCKETS (outros buckets públicos a fechar; padrão: o do sabiá).

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT="${GCP_PROJECT:-pedal-hidrografico}"
REGION="${GCP_REGION:-southamerica-east1}"
SERVICE="${CLOUDRUN_SERVICE:-phidro}"
BUCKET="${GCS_BUCKET:-phidro-state}"
PRIVATE="${STATE_BUCKET_NEW:-phidro-state-private}"
SA_NAME="${RUN_SA:-phidro-run}"
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"
EXTRA_BUCKETS="${EXTRA_BUCKETS-pedal-hidrografico-composer}"
MIN_VERSION=491                       # sw.js: 1ª versão que sabe ler dois buckets
STATE_KEYS=(routes.json saved_routes.json garmin_queue.json)
STATE_DIRS=(data route_bg route_og)

DRY=""
CMD=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY=1 ;;
    fechar|separar|limpar) CMD="$arg" ;;
    -h|--help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Argumento desconhecido: $arg" >&2; exit 2 ;;
  esac
done
[[ -n "$CMD" || -n "$DRY" ]] || { sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

# Em --dry-run escreve em stderr: vários passos calam o stdout do gcloud.
run() { if [[ -n "$DRY" ]]; then { printf 'DRY:'; printf ' %q' "$@"; echo; } >&2; else "$@"; fi; }
g() { gcloud "$@" --project="$PROJECT"; }
die() { echo "ERROR: $*" >&2; exit 1; }

# ── 1. Baixar pelo nome: sim. Listar: não. ──────────────────────────────────
fechar() {
  local b
  for b in "$BUCKET" $EXTRA_BUCKETS; do
    echo "→ gs://$b: leitura pública sem listagem"
    # A leitura nova entra ANTES de a antiga sair: as fotos não piscam.
    run gcloud storage buckets add-iam-policy-binding "gs://$b" --project="$PROJECT" \
      --member=allUsers --role=roles/storage.legacyObjectReader >/dev/null
    if g storage buckets get-iam-policy "gs://$b" --format=json \
        | grep -q '"roles/storage.objectViewer"'; then
      run gcloud storage buckets remove-iam-policy-binding "gs://$b" --project="$PROJECT" \
        --member=allUsers --role=roles/storage.objectViewer >/dev/null \
        || echo "  (allUsers já não era objectViewer)"
    fi
    [[ -n "$DRY" ]] && continue
    local code="" i
    for i in 1 2 3 4 5 6; do          # a permissão leva até um minuto pra valer
      code="$(curl -s -o /dev/null -w '%{http_code}' \
        "https://storage.googleapis.com/storage/v1/b/$b/o?maxResults=1")"
      [[ "$code" == 401 || "$code" == 403 ]] && break
      sleep 15
    done
    if [[ "$code" == 401 || "$code" == 403 ]]; then echo "  ✓ listar sem login: recusado ($code)"
    else echo "  ⚠ listar sem login ainda responde $code — confira o IAM do bucket" >&2; fi
  done
}

# ── 2. Estado num bucket privado, conta própria, segredos ───────────────────
separar() {
  local url version
  url="$(g run services describe "$SERVICE" --region="$REGION" --format='value(status.url)')"
  version="$(curl -fsS "$url/sw.js" | sed -n "s/.*VERSION = 'phidro-v\([0-9]*\)'.*/\1/p" | head -1)"
  [[ "${version:-0}" -ge "$MIN_VERSION" ]] \
    || die "o serviço no ar é o v${version:-?}; publique o v$MIN_VERSION antes (ele é que sabe ler os dois buckets)."

  echo "→ Conta de serviço $SA"
  if ! g iam service-accounts describe "$SA" >/dev/null 2>&1; then
    run gcloud iam service-accounts create "$SA_NAME" --project="$PROJECT" \
      --display-name="amora (Cloud Run)"
    run sleep 15                      # uma conta nova demora a valer pro IAM
  fi

  echo "→ Bucket privado gs://$PRIVATE"
  if ! g storage buckets describe "gs://$PRIVATE" >/dev/null 2>&1; then
    run gcloud storage buckets create "gs://$PRIVATE" --project="$PROJECT" --location="$REGION" \
      --uniform-bucket-level-access --public-access-prevention
  fi
  local rule; rule="$(mktemp)"
  echo '{"rule":[{"action":{"type":"Delete"},"condition":{"daysSinceNoncurrentTime":90}}]}' > "$rule"
  run gcloud storage buckets update "gs://$PRIVATE" --project="$PROJECT" --versioning --lifecycle-file="$rule"
  rm -f "$rule"

  local b
  for b in "$BUCKET" "$PRIVATE"; do
    run gcloud storage buckets add-iam-policy-binding "gs://$b" --project="$PROJECT" \
      --member="serviceAccount:$SA" --role=roles/storage.objectUser >/dev/null
  done

  # Credenciais do RideWithGPS → Secret Manager.
  local secrets="" k id v
  run gcloud services enable secretmanager.googleapis.com --project="$PROJECT"
  for k in RWGPS_API_KEY RWGPS_AUTH_TOKEN; do
    id="phidro-$(printf '%s' "$k" | tr 'A-Z_' 'a-z-')"
    if ! g secrets describe "$id" >/dev/null 2>&1; then
      v="${!k:-}"
      [[ -z "$v" && -f "$REPO_ROOT/.env" ]] \
        && v="$(grep -E "^$k=" "$REPO_ROOT/.env" | tail -1 | cut -d= -f2- | tr -d '"' | tr -d "'")"
      if [[ -z "$v" ]]; then echo "  ⚠ $k não está no ambiente nem no .env — fica como está"; continue; fi
      if [[ -n "$DRY" ]]; then echo "DRY: criar o segredo $id"; else
        printf '%s' "$v" | gcloud secrets create "$id" --project="$PROJECT" \
          --replication-policy=automatic --data-file=-
      fi
    fi
    run gcloud secrets add-iam-policy-binding "$id" --project="$PROJECT" \
      --member="serviceAccount:$SA" --role=roles/secretmanager.secretAccessor >/dev/null
    secrets="${secrets:+$secrets,}$k=$id:latest"
  done

  # Uma variável comum não vira segredo no lugar: o gcloud recusa trocar o tipo.
  source "$REPO_ROOT/scripts/state-bucket.sh"
  if [[ "$secrets" == *,* ]] && ! service_uses_secret RWGPS_API_KEY; then
    run gcloud run services update "$SERVICE" --project="$PROJECT" --region="$REGION" \
      --remove-env-vars=RWGPS_API_KEY,RWGPS_AUTH_TOKEN
  elif [[ "$secrets" != *,* ]]; then
    secrets=""                        # só um dos dois: melhor não mexer
  fi

  echo "→ $SERVICE: conta própria, estado em gs://$PRIVATE"
  run gcloud run services update "$SERVICE" --project="$PROJECT" --region="$REGION" \
    --service-account="$SA" --update-env-vars="GCS_STATE_BUCKET=$PRIVATE" \
    ${secrets:+--update-secrets="$secrets"}

  # Depois do serviço, nunca antes: uma cópia feita com a versão antiga ainda
  # gravando no público nasceria velha. --no-clobber: o que o servidor já gravou
  # no privado é mais novo e fica.
  echo "→ Copiando o estado (sem passar por cima do que já está lá)"
  local d
  for d in "${STATE_DIRS[@]}"; do
    if g storage ls "gs://$BUCKET/$d/" >/dev/null 2>&1; then
      run gcloud storage cp --recursive --no-clobber "gs://$BUCKET/$d" "gs://$PRIVATE/" --project="$PROJECT"
    fi
  done
  for k in "${STATE_KEYS[@]}"; do
    if g storage objects describe "gs://$BUCKET/$k" >/dev/null 2>&1; then
      run gcloud storage cp --no-clobber "gs://$BUCKET/$k" "gs://$PRIVATE/$k" --project="$PROJECT"
    fi
  done
  run curl -fsS -X POST "$url/reload"; echo
  echo "✓ Separado. Confira o site (mapa, uma edição de passeio, uma rota salva)."
  echo "  Depois tire a conta padrão do METER_AMORA no repo atencao, e em alguns"
  echo "  dias rode: $0 limpar"
}

# ── 3. Apagar do público o estado antigo ────────────────────────────────────
limpar() {
  source "$REPO_ROOT/scripts/state-bucket.sh"
  resolve_state_bucket
  [[ "$STATE_BUCKET" != "$BUCKET" ]] || die "o serviço ainda guarda o estado em gs://$BUCKET. Rode 'separar' antes."
  local k
  for k in data/images.ttl data/tours.ttl data/identities.ttl data/lists.ttl routes.json saved_routes.json; do
    g storage objects describe "gs://$STATE_BUCKET/$k" >/dev/null 2>&1 \
      || die "gs://$STATE_BUCKET/$k não existe — não apago a outra cópia."
  done
  echo "Vai APAGAR PRA SEMPRE de gs://$BUCKET, com todas as versões antigas:"
  printf '  %s\n' "${STATE_DIRS[@]/%//}" "${STATE_KEYS[@]}"
  echo "Fotos, clipes e artes NÃO são tocados."
  if [[ -z "$DRY" ]]; then
    read -r -p "Escreva o nome do bucket pra confirmar: " k
    [[ "$k" == "$BUCKET" ]] || die "não confirmado."
  fi
  for k in "${STATE_DIRS[@]}"; do
    run gcloud storage rm --recursive --all-versions "gs://$BUCKET/$k/" --project="$PROJECT" || true
  done
  for k in "${STATE_KEYS[@]}"; do
    run gcloud storage rm --all-versions "gs://$BUCKET/$k" --project="$PROJECT" || true
  done
}

if [[ -n "$CMD" ]]; then "$CMD"; else fechar; separar; limpar; fi
