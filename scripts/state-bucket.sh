#!/usr/bin/env bash
#
# Em que bucket mora o ESTADO (catálogos TTL, routes.json, rotas salvas…). Pra
# ser source-ado; espera PROJECT e BUCKET (o público, da mídia) definidos.
#
# Desde a separação (scripts/harden-cloudrun.sh) o estado vive num bucket
# privado, e a fonte da verdade é a variável GCS_STATE_BUCKET do serviço que
# está NO AR. Perguntar a ele evita o pior engano possível aqui: um script que
# ainda grava no bucket antigo enquanto o servidor lê do novo.
#
# GCS_STATE_BUCKET no ambiente passa por cima. Falhou em perguntar (sem login,
# sem rede)? Para — não adivinha.

_service_env_json() {
  local service="${CLOUDRUN_SERVICE:-phidro}" region="${GCP_REGION:-southamerica-east1}" found
  if [[ -n "${_SERVICE_ENV_JSON+x}" ]]; then return 0; fi
  found="$(gcloud run services list --project="$PROJECT" --region="$region" \
    --filter="metadata.name=$service" --format='value(metadata.name)')" || return 1
  if [[ -z "$found" ]]; then _SERVICE_ENV_JSON='{}'; return 0; fi     # 1º deploy
  _SERVICE_ENV_JSON="$(gcloud run services describe "$service" --project="$PROJECT" \
    --region="$region" --format=json)" || { unset _SERVICE_ENV_JSON; return 1; }
}

# _service_env NOME → o valor, "secret" se vem do Secret Manager, ou nada.
_service_env() {
  printf '%s' "$_SERVICE_ENV_JSON" | python3 -c '
import json, sys
d = json.load(sys.stdin)
cs = d.get("spec", {}).get("template", {}).get("spec", {}).get("containers", [{}])
for e in cs[0].get("env", []):
    if e.get("name") == sys.argv[1]:
        print("secret" if "valueFrom" in e else e.get("value", ""))
' "$1"
}

resolve_state_bucket() {
  if [[ -n "${GCS_STATE_BUCKET:-}" ]]; then STATE_BUCKET="$GCS_STATE_BUCKET"; return 0; fi
  if ! _service_env_json; then
    echo "ERROR: não consegui perguntar ao Cloud Run onde mora o estado." >&2
    echo "  Confira o login do gcloud, ou diga: GCS_STATE_BUCKET=<bucket>" >&2
    exit 1
  fi
  # Bucket de teste (GCS_BUCKET diferente do que o serviço usa): o estado vai
  # junto com ele, nunca pro privado da produção.
  STATE_BUCKET="$BUCKET"
  if [[ "$(_service_env GCS_BUCKET)" == "$BUCKET" ]]; then
    STATE_BUCKET="$(_service_env GCS_STATE_BUCKET)"
    STATE_BUCKET="${STATE_BUCKET:-$BUCKET}"
  fi
}

# A variável NOME do serviço no ar vem do Secret Manager?
service_uses_secret() {
  _service_env_json || return 1
  [[ "$(_service_env "$1")" == "secret" ]]
}
