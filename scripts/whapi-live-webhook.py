#!/usr/bin/env python3
"""Liga / desliga / confere o webhook do Whapi que alimenta a ponte
WhatsApp → "Pessoas ao vivo" (POST /whapi/live, backend/main.py).

O canal do Whapi é o MESMO número que o sabiá usa pra anunciar e que alimenta
outros webhooks (a Feira). Por isso este script nunca escreve a lista de
webhooks do zero: lê as configurações inteiras, troca só a entrada do amora e
manda tudo de volta — a doc do Whapi avisa que, no PATCH /settings, "omitted
settings are reset to their default values". Antes de gravar guarda um backup
em .sync-state/ (fora do git: tem os segredos dos outros webhooks) e depois
confere que nada além da entrada do amora mudou.

    python scripts/whapi-live-webhook.py             # só mostra (não grava)
    python scripts/whapi-live-webhook.py --apply     # liga (ou atualiza)
    python scripts/whapi-live-webhook.py --remove    # desliga
    python scripts/whapi-live-webhook.py --apply --all-events   # diagnóstico: todos os eventos
    python scripts/whapi-live-webhook.py --restore .sync-state/whapi-settings-….json

Ordem pra ligar: (1) WHAPI_LIVE_SECRET + WHAPI_LIVE_GROUPS no .env do amora e
nos secrets do GitHub; (2) deploy; (3) este script com --apply — ele se recusa
a registrar enquanto o /whapi/live não responder 200 com o segredo (um webhook
que dá 404 só faz o Whapi ficar reentregando).

Credenciais: WHAPI_TOKEN vem do ambiente, do .env do amora ou do .env do repo
irmão `sabia` (onde ele já mora); WHAPI_LIVE_SECRET, do ambiente ou do .env do
amora. Nenhum valor de segredo é impresso.
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
WHAPI_BASE = "https://gate.whapi.cloud"
HEADER = "X-Amora-Whapi-Secret"          # = WHAPI_LIVE_HEADER no backend
DEFAULT_URL = "https://amora.pedalhidrografi.co/whapi/live"
EVENTS = [{"type": "messages", "method": m} for m in ("post", "put", "patch", "delete")]
# Evento mais velho que isto nem é entregue: posição atrasada não é "ao vivo"
# (e o backend data uma ATUALIZAÇÃO pela hora em que ela chega).
MAX_AGE_S = 120
UA = "amora-whapi-live/1.0"              # o gate do Whapi dá 403 pro UA do urllib


def env_value(key, *files):
    """Ambiente primeiro; senão a última ocorrência em cada .env, na ordem."""
    if os.environ.get(key):
        return os.environ[key].strip()
    for f in files:
        try:
            lines = Path(f).read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in reversed(lines):
            if line.startswith(key + "="):
                v = line.split("=", 1)[1].strip().strip("'\"")
                if v:
                    return v
    return ""


def http(method, url, headers, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={"User-Agent": UA, "Accept": "application/json",
                                          **({"Content-Type": "application/json"} if data else {}),
                                          **headers})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        return e.code, {"error": e.read().decode("utf-8", "replace")[:400]}
    except urllib.error.URLError as e:
        return 0, {"error": str(e.reason)}


def describe(w, ours):
    u = urllib.parse.urlsplit(w.get("url") or "")
    evs = ", ".join(f"{e.get('type')}.{e.get('method')}" for e in w.get("events") or [])
    hdr = ", ".join(sorted((w.get("headers") or {}))) or "—"
    return (f"  {'→' if ours else ' '} {u.netloc}{u.path}  [{evs}]  "
            f"modo={w.get('mode', 'body')}  headers: {hdr}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--url", default=DEFAULT_URL, help=f"destino do webhook (padrão {DEFAULT_URL})")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--apply", action="store_true", help="grava: liga ou atualiza o webhook do amora")
    g.add_argument("--remove", action="store_true", help="grava: tira o webhook do amora")
    g.add_argument("--restore", metavar="ARQUIVO", help="grava: volta as configurações de um backup")
    ap.add_argument("--all-events", action="store_true",
                    help="com --apply: inscreve em TODOS os tipos de evento do canal (diagnóstico "
                         "— o backend loga o esqueleto de cada um; volte ao normal com --apply)")
    ap.add_argument("--force", action="store_true",
                    help="com --apply: registra mesmo se o endpoint não respondeu 200")
    args = ap.parse_args()

    token = env_value("WHAPI_TOKEN", REPO / ".env", REPO.parent / "sabia" / ".env")
    if not token:
        sys.exit("WHAPI_TOKEN não encontrado (ambiente, .env do amora ou ../sabia/.env).")
    auth = {"Authorization": f"Bearer {token}"}

    st, settings = http("GET", f"{WHAPI_BASE}/settings", auth)
    if st != 200:
        sys.exit(f"Whapi GET /settings → HTTP {st}: {settings.get('error', '')[:200]}")
    hooks = settings.get("webhooks") or []
    is_ours = lambda w: (w.get("url") or "").rstrip("/") == args.url.rstrip("/")

    print("Webhooks do canal hoje:")
    for w in hooks:
        print(describe(w, is_ours(w)))
    if not hooks:
        print("  (nenhum)")

    if args.restore:
        new = json.loads(Path(args.restore).read_text(encoding="utf-8"))
    else:
        secret = env_value("WHAPI_LIVE_SECRET", REPO / ".env")
        if not secret and not args.remove:
            sys.exit("WHAPI_LIVE_SECRET não encontrado (ambiente ou .env do amora).")
        # O endpoint está no ar e com o MESMO segredo? Corpo vazio = nenhum efeito.
        if not args.remove:
            code, _ = http("POST", args.url, {HEADER: secret}, {})
            verdict = {200: "ok", 403: "segredo diferente do que está no servidor",
                       404: "ponte desligada no servidor (sem deploy ou sem as variáveis)",
                       405: "o servidor ainda não tem o endpoint (falta o deploy)",
                       0: "sem resposta"}.get(code, "resposta inesperada")
            print(f"\n{args.url} → HTTP {code} ({verdict})")
            if code != 200 and args.apply and not args.force:
                sys.exit("Não registro um webhook que não responde 200 — faça o deploy "
                         "primeiro (ou --force).")
        others = [w for w in hooks if not is_ours(w)]
        events = EVENTS
        if args.all_events:
            st, allowed = http("GET", f"{WHAPI_BASE}/settings/events", auth)
            if st != 200 or not isinstance(allowed, list):
                sys.exit(f"Whapi GET /settings/events → HTTP {st}")
            events = [{"type": e["type"], "method": e["method"]} for e in allowed]
        mine = {"url": args.url, "events": events, "mode": "body",
                "headers": {HEADER: secret}, "webhook_max_age_seconds": MAX_AGE_S}
        new = dict(settings, webhooks=others + ([] if args.remove else [mine]))

    if not (args.apply or args.remove or args.restore):
        ours = [w for w in hooks if is_ours(w)]
        print("\nO webhook do amora " + ("JÁ está registrado." if ours else "NÃO está registrado.")
              + " Nada foi gravado (use --apply / --remove).")
        return

    backup = REPO / ".sync-state" / f"whapi-settings-{time.strftime('%Y%m%d-%H%M%S')}.json"
    backup.parent.mkdir(exist_ok=True)
    backup.touch(mode=0o600)
    backup.write_text(json.dumps(settings, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\nBackup das configurações atuais: {backup.relative_to(REPO)}")

    st, res = http("PATCH", f"{WHAPI_BASE}/settings", auth, new)
    if st != 200:
        sys.exit(f"Whapi PATCH /settings → HTTP {st}: {res.get('error', '')[:300]}\n"
                 "Nada deveria ter mudado; confira rodando sem argumentos.")

    # Confere: tudo que não é a entrada do amora ficou como estava?
    st, after = http("GET", f"{WHAPI_BASE}/settings", auth)
    if st != 200:
        sys.exit(f"Gravado, mas não consegui reler (HTTP {st}). Confira rodando sem argumentos.")
    print("\nWebhooks do canal agora:")
    for w in after.get("webhooks") or []:
        print(describe(w, is_ours(w)))
    if args.restore:
        return
    norm = lambda s: json.dumps(s, sort_keys=True)
    changed = [k for k in sorted(set(settings) | set(after))
               if k != "webhooks" and norm(settings.get(k)) != norm(after.get(k))]
    lost = [w for w in hooks if not is_ours(w)
            and norm(w) not in {norm(x) for x in after.get("webhooks") or []}]
    if changed or lost:
        print("\n⚠ ATENÇÃO — mudou mais do que devia:")
        if changed:
            print("  configurações alteradas:", ", ".join(changed))
        for w in lost:
            print("  webhook perdido/alterado:", urllib.parse.urlsplit(w.get("url") or "").netloc)
        sys.exit(f"Pra voltar: python scripts/whapi-live-webhook.py --restore {backup.relative_to(REPO)}")
    print("\nOk — só a entrada do amora mudou.")


if __name__ == "__main__":
    main()
