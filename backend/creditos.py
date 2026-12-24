"""Uso ao vivo → créditos públicos da Abirutolândia (a caixa comum; o serviço mora
no repo `atencao`, em /pool).

Este servidor conta os pedidos que chegam a ele e informa o total ao
`POST /pool/use`. Lá, o que é novo desde o último aviso sai da caixa na hora: o
saldo cai conforme o uso de verdade, e não pela média diária — até a medida do dia
(o retrato de uso do atencao) chegar e valer no lugar. É o mesmo desenho do
`creditos.py` do cameratopo (lá também vão os tiles de relevo fino; aqui `fine`
é sempre 0: quem lê o armazém de elevação é a página, não este servidor).

- O total só cresce e vai com um `ID` aleatório deste processo: aviso repetido,
  atrasado ou fora de ordem não soma duas vezes, e aviso perdido é coberto pelo
  seguinte. Por isso falhar aqui nunca perde nem duplica uso.
- Quem avisa é a service account do Cloud Run: o token de identidade vem do
  servidor de metadados (assinado pelo Google, audiência = a caixa) e a caixa só
  aceita o da conta registrada lá (`METER_AMORA`, no wrangler.toml do atencao).
  NENHUM segredo no repo nem no serviço. O `phidro` roda com a conta padrão do
  projeto, que outros serviços dele também usam: o token prova "um serviço deste
  projeto", não "o amora". Trocou a conta do deploy, troque lá.
- O Cloud Run só dá CPU DURANTE um pedido — timer não roda com a instância ociosa.
  O aviso sai (a) numa thread disparada por um pedido, se já passou `FLUSH_S` do
  último; (b) no encerramento do processo, se der tempo.
- Nunca atrasa nem derruba um pedido: timeout curto, erro engolido (log 1×/min).
- Fora do Cloud Run (Mac, testes, docker local) fica DESLIGADO. `AMORA_POOL=<url>`
  liga (testes); `AMORA_POOL=off` desliga no Cloud Run.
"""

import atexit
import base64
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

URL = (os.environ.get("AMORA_POOL")
       or ("https://atencao.pedalhidrografi.co" if os.environ.get("K_SERVICE") else "")).rstrip("/")
if URL == "off":
    URL = ""
# Token de identidade da service account, pra audiência `URL` (format=full traz o
# e-mail da conta, que é o que a caixa confere).
TOKEN_URL = (os.environ.get("AMORA_POOL_TOKEN_URL")
             or "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity")
FLUSH_S = float(os.environ.get("AMORA_POOL_FLUSH_S") or 15)   # entre avisos disparados por pedidos
TIMEOUT_S = 3.0
ID = secrets.token_hex(16)

_lock = threading.Lock()        # o contador
_sending = threading.Lock()     # um aviso por vez (os totais vão em ordem)
_n = {"req": 0}
_sent = {"req": 0, "t": float("-inf")}   # último total entregue, e quando
_state = {"tried": float("-inf"), "logged": float("-inf"), "token": None, "until": 0.0}


def hit():
    """Um pedido chegou a este servidor."""
    with _lock:
        _n["req"] += 1


def total():
    with _lock:
        return _n["req"]


def _id_token():
    now = time.time()
    if _state["token"] and now < _state["until"]:
        return _state["token"]
    req = urllib.request.Request(
        f"{TOKEN_URL}?audience={urllib.parse.quote(URL, safe='')}&format=full",
        headers={"Metadata-Flavor": "Google"})
    with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
        token = r.read().decode().strip()
    until = now + 600
    try:   # vale até `exp` (1 h); renova 5 min antes
        body = token.split(".")[1]
        until = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))["exp"] - 300
    except Exception:  # noqa: BLE001 - token ilegível: a caixa é quem decide; pede outro em 10 min
        pass
    _state["token"], _state["until"] = token, until
    return token


def flush(wait=False):
    """Informa o total à caixa comum. Devolve True se ela está em dia (recebeu
    agora, ou não havia nada novo). `wait`: espera um aviso em curso terminar."""
    if not URL:
        return False
    got = _sending.acquire(timeout=TIMEOUT_S) if wait else _sending.acquire(blocking=False)
    if not got:
        return False
    try:
        req = total()
        if req == _sent["req"]:
            return True
        _state["tried"] = time.monotonic()
        body = json.dumps({"site": "amora", "id": ID, "req": req, "fine": 0}).encode()
        call = urllib.request.Request(URL + "/pool/use", data=body, method="POST", headers={
            "Content-Type": "application/json", "Authorization": "Bearer " + _id_token(),
            "User-Agent": "amora"})   # o padrão do urllib a Cloudflare recusa
        with urllib.request.urlopen(call, timeout=TIMEOUT_S) as res:
            res.read()
        _sent.update(req=req, t=time.monotonic())
        return True
    except Exception as exc:  # noqa: BLE001 - nada aqui pode derrubar um pedido
        if isinstance(exc, urllib.error.HTTPError) and exc.code in (401, 403):
            _state["token"] = None   # token recusado: pede outro na próxima
        now = time.monotonic()
        if now - _state["logged"] >= 60:
            _state["logged"] = now
            print(json.dumps({"message": "amora pool report failed", "error": f"{type(exc).__name__}: {exc}"[:200]}), flush=True)
        return False
    finally:
        _sending.release()


def nudge():
    """A cada pedido: passou `FLUSH_S` do último aviso (ou tentativa) → avisa numa
    thread, enquanto ESTE pedido é atendido (fora de pedido não há CPU)."""
    if not URL:
        return
    now = time.monotonic()
    if now - max(_sent["t"], _state["tried"]) < FLUSH_S:
        return
    _state["tried"] = now
    threading.Thread(target=flush, daemon=True).start()


atexit.register(flush, True)   # o que sobrou, se o processo tiver tempo de avisar
