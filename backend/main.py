"""
Pedal Hidrográfico — backend Flask (amora).

Serve o PWA estático de `web/` E valida + grava o estado mutável: catálogos
RDF (`data/images.ttl`, `identities.ttl`, `lists.ttl`, `tours.ttl` — SHACL
contra `web/data/shapes.ttl` + `ontology.ttl`), blobs de mídia
(`photos/<phash>/…`, `clips/<vhash>.*`, `tour_assets/<slug>/…`), `routes.json`
e `saved_routes.json`. O store é o filesystem (`STORAGE_BACKEND=local`,
padrão) ou um bucket GCS (`STORAGE_BACKEND=gcs`, Cloud Run) — ver storage.py.

Rotas: `web/openapi.json` (leitura) e a seção "Backend endpoint summary" do
CLAUDE.md (tudo, inclusive as mutações). Sem auth — quem alcança o servidor
é de confiança. Mutações de catálogo passam por `_mutating(...)` sob
`_state_lock`; uploads transferem o corpo e gravam blobs FORA do lock.

Variáveis de ambiente:
  STORAGE_BACKEND   local | gcs                 (padrão: local)
  GCS_BUCKET        nome do bucket (modo gcs)
  PHIDRO_WEB        pasta do app                (padrão: ../web ou ./web)
  PORT              porta HTTP                  (padrão: 8000)
  MAX_UPLOAD_BYTES  teto do multipart por req   (padrão: 256 MiB)
  PUBLIC_BASE_URL   host público deste servidor (ex.: https://amora.example)
                    — usado nas IRIs absolutas que entram no catálogo
                    (schema:image do anúncio) quando o store não tem URL
                    pública própria. Sem ele, cai no host da requisição, que
                    num backend de dev grava `http://localhost:8080/…` no dado.
  PHIDRO_NO_WARMUP  1 = não aquece validador/catálogo no boot
  STORAGE_EMULATOR_HOST   p/ rodar contra fake-gcs-server localmente
                          (https://github.com/fsouza/fake-gcs-server)
"""
import base64
import functools
import json
import math
import os
import traceback
import re
import threading
import time
import uuid
import weakref
from pathlib import Path

from datetime import datetime, timedelta, timezone
from flask import Flask, Response, abort, jsonify, redirect, request, send_from_directory

import creditos
import mdhtml
import ttl_slice
from storage import make_store_from_env

# ── Caminhos ─────────────────────────────────────────────────────────────
# WEB é o filesystem read-only do container/repo: HTML/JS/CSS/icons + os
# TTLs estáticos (shapes, ontology, tours). Resolve em duas tentativas:
#   1. Local/dev:  backend/main.py → repo_root/web ( parents[1] / "web" )
#   2. Container:  /app/main.py    → /app/web      ( parent  / "web" )
# `os.environ.get(k, default)` avalia `default` SEMPRE — não dá pra confiar
# em parents[1] cru porque dá IndexError no container (/app/main.py).
def _default_web_path():
    here = Path(__file__).resolve()
    try:
        repo_layout = here.parents[1] / "web"
        if repo_layout.is_dir():
            return repo_layout
    except IndexError:
        pass
    return here.parent / "web"

WEB = Path(os.environ.get("PHIDRO_WEB") or _default_web_path()).resolve()
DATA_DIR      = WEB / "data"

# Host público deste servidor, sem barra final. Só entra em jogo quando o
# store não expõe URL pública (modo local): é o que impede um backend de dev
# de assar `http://localhost:8080/…` numa IRI do catálogo.
PUBLIC_BASE_URL = (os.environ.get("PUBLIC_BASE_URL") or "").rstrip("/")

# Content-Signal (contentsignals.org) que acompanha as respostas Markdown pra
# agentes — o mesmo default do "Markdown for Agents" da Cloudflare. É sinal de
# política, não bloqueio: declara como o acervo (dados abertos, mídia CC BY-SA)
# pode ser usado. String vazia desliga o header.
CONTENT_SIGNAL = os.environ.get(
    "CONTENT_SIGNAL", "ai-train=yes, search=yes, ai-input=yes").strip()

# Store = estado mutável. Em modo local, raiz = PHIDRO_WEB (layout:
# data/images.ttl, photos/<phash>/...); em modo gcs, raiz é o
# bucket GCS. Os "keys" são strings relativas, mesmas em ambos os modos.
# Catálogos (data/<dump>, ver CATALOG_DUMPS): images.ttl (mídia
# ph:StillImage/ph:MotionImage), identities.ttl (pessoas schema:Person — fonte
# única), lists.ttl (álbuns schema:Collection), tours.ttl (passeios +
# associações + rotas).
STORE = make_store_from_env(WEB)

# routes.json é pré-bakado por scripts/build-routes.py mas também é atualizado
# incrementalmente aqui (upsert/remove de 1 rota por upload/delete de tour).
# Vira estado mutável: servido bucket-first, com o arquivo bakeado no
# container/repo como seed/fallback. Em modo local o root do STORE é `web/`,
# então isto grava o MESMO `web/routes.json` que o script — sem divergência.
KEY_ROUTES   = "routes.json"
# saved_routes.json — biblioteca de rotas que o usuário salva pelo editor
# (waypoints + geometria roteada + parâmetros + modo, no MESMO formato dos
# links de compartilhamento `#st=`). Estado mutável, servido bucket-first,
# sem auth (mesma premissa de acesso confiável do resto do backend).
# Envelope: { "routes": { "<id>": {name, state, points, created, updated} } }.
KEY_SAVED_ROUTES = "saved_routes.json"

# Credenciais do RideWithGPS pra buscar a geometria das rotas (privadas/
# unlisted exigem auth; públicas funcionam sem). Lidas de `os.environ` por
# `rwgps.decorate_rwgps`; carregamos o `.env` do repo best-effort pra que o
# dev local pegue as mesmas chaves que o build-routes.py usa.
try:  # python-dotenv é dep do build-routes; pode faltar no container slim.
    from dotenv import load_dotenv as _load_dotenv
    _load_dotenv(WEB.parent / ".env")
except Exception:  # noqa: BLE001
    pass

PH_NS  = "https://id.pedalhidrografi.co/terms#"
PHD_NS = "https://pedalhidrografi.co/data/"
SCHEMA_NS = "https://schema.org/"
# Namespace de IDENTIDADE de pessoas — neutro (não acoplado ao app) e resolvível:
# https://id.pedalhidrografi.co/pessoas/<slug8> (slug opaco aleatório). A página
# humana é servida pelo amora em /pessoas/<slug> (schema:mainEntityOfPage).
PES_NS = "https://id.pedalhidrografi.co/pessoas/"
# Namespace de LISTAS/álbuns (schema:Collection) — resolvível e fora do catálogo
# de mídia: as Collections vivem em lists.ttl (não mais inline em images.ttl).
# IRI: https://id.pedalhidrografi.co/listas/<slug>.
LST_NS = "https://id.pedalhidrografi.co/listas/"
# Mídia (foto/vídeo) — content-addressed: o local name é o hash SOZINHO (opaco,
# sem discriminador; o tipo vem da classe). IRI: .../midia/<hash16>.
MED_NS = "https://id.pedalhidrografi.co/midia/"
# Passeio (ph:Tour) — id agora é um slug aleatório Crockford (não mais o id
# numérico legado). IRI: https://id.pedalhidrografi.co/passeio/<slug8>. O "tour_id"
# no código passa a ser esse slug (localname após o prefixo).
PAS_NS = "https://id.pedalhidrografi.co/passeio/"
# Série de eventos (schema:EventSeries). IRI: .../serie/<ES> (PH/BT/BP/S/SESC).
SER_NS = "https://id.pedalhidrografi.co/serie/"


def _is_hash16(s):
    """pHash/vHash de mídia: exatamente 16 hex MINÚSCULOS (identidade do IRI
    med:<hash> e componente de path dos blobs — nunca aceitar outra coisa)."""
    return bool(s) and len(s) == 16 and all(c in "0123456789abcdef" for c in s)


def _intensity_for(kj):
    """Classificação de intensidade derivada do valor em kJ por faixas fixas.
    Antes vivia em ph:intensityClassification num nó qudt:QuantityValue; agora
    a energia é um literal e a intensidade é derivada na leitura."""
    if kj is None:
        return None
    if kj < 150:
        return "De boa"
    if kj < 300:
        return "Ok"
    if kj < 500:
        return "Endorfinado"
    if kj < 1000:
        return "Frito"
    return "Insano"

# Limite por requisição. Um upload de vídeo manda 360p + 720p (webm) +
# áudio + thumb num único multipart, então o teto precisa acomodar a soma.
# Override via env pra hosts com clipes mais longos.
MAX_PER_UPLOAD = int(os.environ.get("MAX_UPLOAD_BYTES") or (256 * 1024 * 1024))

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_PER_UPLOAD


@app.before_request
def _pool_count():
    # Uso ao vivo → créditos públicos da Abirutolândia (creditos.py): todo pedido
    # que chega aqui é uso (é o que o Cloud Run cobra) e, de tempos em tempos, a
    # caixa comum fica sabendo. Só conta e, no máximo, dispara uma thread: nunca
    # atrasa nem derruba o pedido. Fora do Cloud Run não faz nada.
    creditos.hit()
    creditos.nudge()


# Compressão transparente (gzip/brotli) — routes.json sai de ~2 MB pra
# ~210 KB e app.js de ~280 KB pra ~90 KB. Import best-effort (mesmo
# espírito do load do .env): um host que ainda não rodou pip install
# continua servindo, só que sem compressão.
app.config["COMPRESS_MIMETYPES"] = [
    "text/html", "text/css", "text/plain",
    "text/javascript", "application/javascript",
    "application/json", "text/turtle", "image/svg+xml",
    "application/manifest+json", "application/gpx+xml",
    "application/rss+xml", "application/xml", "text/xml",
    "text/markdown", "application/linkset+json",
]
# send_from_directory devolve resposta *streamed* (file wrapper) e o
# flask-compress pula essas por padrão — sem isto app.js/style.css sairiam
# crus. Só afeta os mimetypes de texto acima; mídia (mp4/webm/jpg) segue
# fora da lista e mantém range requests intactos.
app.config["COMPRESS_STREAMS"] = True
try:
    from flask_compress import Compress
    Compress(app)
except ImportError:                                   # pragma: no cover
    print("[main] flask-compress ausente — servindo sem compressão "
          "(pip install -r backend/requirements.txt)")


def _conditional(resp):
    """ETag + suporte a If-None-Match nas respostas construídas de string
    (routes.json e /data/*.ttl). Elas são `Cache-Control: no-cache`, ou
    seja, o browser revalida a cada visita — sem ETag a revalidação baixa
    o corpo inteiro de novo; com ela, vira um 304 vazio. (Os estáticos via
    send_from_directory já ganham ETag/conditional do próprio Flask.)"""
    resp.add_etag()
    return resp.make_conditional(request)

# Todas as mutações fazem read-modify-write nos catálogos TTL compartilhados
# (images/identities/lists/tours.ttl, ver CATALOG_DUMPS) sem CAS. Sem
# serialização, dois POSTs concorrentes (o servidor Flask é threaded, e o
# form de upload manda os cards em paralelo) intercalam: o segundo writer
# sobrescreve os triples do primeiro (lost update) ou um leitor pega o
# arquivo truncado no meio da escrita. Um lock global serializa as mutações;
# combinado com a escrita atômica do LocalStateStore, o catálogo fica íntegro.
# (Em Cloud Run multi-instância isto cobre só uma instância — ali ainda
# faltaria precondição de generation no GCS; ver storage.py.)
_state_lock = threading.RLock()
# Lock DEDICADO à validação SHACL. pyshacl (via o parser SPARQL do rdflib/
# pyparsing, disparado pelo sh:sparql das shapes) NÃO é thread-safe: duas
# validações concorrentes corrompem o estado global do parser. Além disso é
# CPU-bound (o GIL serializa de qualquer jeito). Então validação é serializada
# à parte — mas SEM o _state_lock, pra não bloquear o RMW do catálogo (rápido)
# atrás de uma validação lenta (~1,2 s). Ver upload_image.
_validate_lock = threading.Lock()


def serialized(fn):
    """Serializa o handler inteiro sob `_state_lock` (validação + escrita)."""
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        with _state_lock:
            return fn(*args, **kwargs)
    return wrapper


# ── Posições ao vivo (efêmeras, em memória) ──────────────────────────────
# Compartilhamento de localização ao vivo: cada participante faz POST da sua
# posição a cada poucos segundos; todos leem via GET. NADA disto é persistido
# (não toca TTL/disco/bucket) — é um dict em memória no único worker gunicorn,
# com TTL curto. Opt-in, pseudônimo, expira sozinho. Como o estado é
# per-process, depende de --workers 1 / 1 instância (mesma premissa do
# _state_lock); em multi-instância as posições se fragmentariam. Tem lock
# próprio (leve) em vez do _state_lock pra não competir com os uploads.
_live_positions = {}            # token -> {name, lat, lng, ts, ttl, accuracy?, heading?, trail}
_live_positions_lock = threading.Lock()
LIVE_TRAIL_S = 3 * 3600         # janela de visibilidade/rastro: 3h
LIVE_TRAIL_MIN_GAP_S = 8        # thinning: tempo mínimo entre pontos guardados (s)
LIVE_TRAIL_MIN_MOVE_M = 12      # thinning: distância mínima entre pontos guardados (m)
LIVE_TRAIL_MAX_POINTS = 500     # teto de pontos de rastro por pessoa (memória)
LIVE_MAX_PEERS = 500            # teto defensivo de participantes
# Leitura incremental (GET /live-locations?since=<cursor>): cada ponto de
# rastro guarda, além do instante do FIX (`ts`, que pode ser retrodatado — o
# cliente reenvia os fixes que ficaram na fila sem conexão), o instante em que o
# servidor o RECEBEU (`rt`). O cursor compara com `rt`: um fix retrodatado que
# chega depois do último poll de alguém ainda aparece no delta dessa pessoa.
LIVE_RESP_MAX_POINTS = 200      # teto de pontos por pessoa numa resposta ?since=
LIVE_RESP_SIMPLIFY_M = 4        # tolerância (m) do Douglas-Peucker nessas respostas
LIVE_POST_MAX_POINTS = 240      # teto de fixes enfileirados aceitos num POST
_live_clock = 0.0               # último instante emitido por _live_now()

# CORS restrito aos endpoints /live-* — o app rodando dentro do shell nativo
# (Capacitor: capacitor://localhost / https://localhost) bate aqui cross-origin
# se empacotar os assets. NÃO abre CORS nos uploads/CRUD: esses seguem
# same-origin/confiança local. No browser (same-origin) é inócuo.
_LIVE_CORS_ORIGINS = {"capacitor://localhost", "https://localhost",
                      "ionic://localhost", "http://localhost"}


def _prune_live(now):
    """Remove tokens cujo último ponto saiu da janela de retenção e poda os
    pontos de rastro expirados dos que sobram. A janela é por token (`ttl`, em
    segundos, escolhido por quem compartilha; default LIVE_TRAIL_S). Chamar já
    sob _live_positions_lock."""
    dead = []
    for t, p in _live_positions.items():
        cutoff = now - (p.get("ttl") or LIVE_TRAIL_S)
        if p["ts"] <= cutoff:
            dead.append(t)
            continue
        tr = p.get("trail")
        if tr and tr[0][2] <= cutoff:
            p["trail"] = [pt for pt in tr if pt[2] > cutoff]
    for t in dead:
        del _live_positions[t]


def _live_now():
    """Relógio do subsistema ao vivo: time.time(), mas ESTRITAMENTE crescente
    entre chamadas. Chamar sob _live_positions_lock — é o que ordena os POSTs
    e os GETs: todo ponto recebido depois de um GET tem `rt` maior que o `now`
    que esse GET devolveu como cursor, e todo ponto anterior, menor. Assim o
    `?since=` não perde nem repete ponto (nem com o relógio voltando)."""
    global _live_clock
    t = time.time()
    if t <= _live_clock:
        t = _live_clock + 1e-6
    _live_clock = t
    return t


def _live_simplify(pts, tol_m=LIVE_RESP_SIMPLIFY_M, max_n=LIVE_RESP_MAX_POINTS):
    """Emagrece um rastro [[lat, lng, …], …] pra resposta: Douglas-Peucker com
    tolerância em metros (projeção equiretangular local — o rastro cabe numa
    cidade) e, se ainda passar de max_n, amostragem uniforme. Mantém sempre o
    primeiro e o último ponto. Não muda o que fica guardado em memória."""
    n = len(pts)
    if n <= 2:
        return list(pts)
    lat0, lng0 = pts[0][0], pts[0][1]
    kx = 111320.0 * math.cos(math.radians(lat0))
    xy = [((p[1] - lng0) * kx, (p[0] - lat0) * 110540.0) for p in pts]
    keep = [False] * n
    keep[0] = keep[-1] = True
    tol2 = tol_m * tol_m
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        ax, ay = xy[a]
        dx, dy = xy[b][0] - ax, xy[b][1] - ay
        l2 = dx * dx + dy * dy
        best, bi = -1.0, a
        for i in range(a + 1, b):
            px, py = xy[i][0] - ax, xy[i][1] - ay
            u = (px * dx + py * dy) / l2 if l2 else 0.0
            u = 0.0 if u < 0 else (1.0 if u > 1 else u)
            ex, ey = px - u * dx, py - u * dy
            d2 = ex * ex + ey * ey
            if d2 > best:
                best, bi = d2, i
        if best > tol2:
            keep[bi] = True
            stack.append((a, bi))
            stack.append((bi, b))
    out = [p for p, k in zip(pts, keep) if k]
    if len(out) > max_n:
        step = (len(out) - 1) / (max_n - 1)
        out = [out[round(i * step)] for i in range(max_n)]
    return out


def _live_fix(d):
    """Valida um fix do corpo do POST → (lat, lng, accuracy|None,
    heading|None, age_s). ValueError com a mensagem da resposta 400."""
    if not isinstance(d, dict):
        raise ValueError("lat/lng inválidos")
    try:
        lat = float(d.get("lat"))
        lng = float(d.get("lng"))
    except (TypeError, ValueError):
        raise ValueError("lat/lng inválidos")
    if not (math.isfinite(lat) and math.isfinite(lng)) or \
            not (-90 <= lat <= 90 and -180 <= lng <= 180):
        raise ValueError("lat/lng fora de faixa")
    opt = {}
    for k in ("accuracy", "heading", "age"):
        try:
            v = d.get(k)
            if v is not None and math.isfinite(float(v)):
                opt[k] = float(v)
        except (TypeError, ValueError):
            pass
    return (lat, lng, opt.get("accuracy"), opt.get("heading"),
            max(0.0, opt.get("age", 0.0)))


def _valid_live_token(t):
    """Token pseudônimo do cliente (crypto.randomUUID() ou hex). Aceita
    hex + hífens, 1–64 chars — não confia em nada do corpo além disto."""
    return isinstance(t, str) and 1 <= len(t) <= 64 and all(
        c in "0123456789abcdefABCDEF-" for c in t)


@app.after_request
def _live_cors(resp):
    if request.path.startswith("/live-location"):  # cobre singular, /stop e plural
        # A resposta varia por origem (ACAO só p/ origens da allowlist), então
        # Origin SEMPRE entra no Vary — inclusive p/ origens fora da lista, senão
        # um cache compartilhado poderia servir a resposta de uma origem a outra.
        # vary.add NÃO sobrescreve um Vary já presente (ex.: Accept-Encoding do
        # flask-compress), ao contrário de `headers["Vary"] = ...`.
        resp.vary.add("Origin")
        origin = request.headers.get("Origin")
        if origin in _LIVE_CORS_ORIGINS:
            resp.headers["Access-Control-Allow-Origin"] = origin
            resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    return resp


@app.route("/live-location", methods=["POST", "OPTIONS"])
def post_live_location():
    """Atualiza a posição ao vivo de um participante e acumula o rastro (3h).
    Efêmero, sem o lock de estado pesado. Body JSON:
    {id, name?, lat, lng, accuracy?, heading?, age?, ttl?, points?}.
    `age` = há quantos segundos o fix foi obtido (default 0). `points` = fixes
    MAIS ANTIGOS que ficaram na fila do cliente enquanto ele estava sem conexão,
    cada um {lat, lng, accuracy?, heading?, age}: entram no rastro,
    retrodatados e em ordem, antes do fix principal (que vira a posição atual).
    Clientes antigos mandam só o fix principal — mesmo comportamento de antes."""
    if request.method == "OPTIONS":
        return ("", 204)
    data = request.get_json(silent=True) or {}
    token = str(data.get("id") or "").strip()
    if not _valid_live_token(token):
        return jsonify(error="id inválido"), 400
    try:
        main_fix = _live_fix(data)
    except ValueError as e:
        return jsonify(error=str(e)), 400
    # Retenção escolhida por quem compartilha (segundos): por quanto tempo o
    # servidor guarda o rastro deste token. Default 3h, teto defensivo de 24h.
    ttl = LIVE_TRAIL_S
    try:
        v = data.get("ttl")
        if v is not None and math.isfinite(float(v)):
            ttl = int(max(60, min(24 * 3600, float(v))))
    except (TypeError, ValueError):
        pass
    queued = []
    raw = data.get("points")
    if isinstance(raw, list):
        for d in raw[-LIVE_POST_MAX_POINTS:]:
            try:
                f = _live_fix(d)
            except ValueError:
                continue
            if f[4] < ttl:          # fora da janela: seria podado na hora
                queued.append(f)
    queued.sort(key=lambda f: -f[4])          # mais antigo (maior age) primeiro
    fixes = queued + [main_fix]
    name = str(data.get("name") or "").strip()[:40]
    if not _live_store(token, name, ttl, fixes):
        return jsonify(error="muitos participantes ao vivo"), 503
    return jsonify(ok=True)


def _live_store(token, name, ttl, fixes):
    """Acumula fixes [(lat, lng, accuracy|None, heading|None, age_s), …], do
    mais antigo ao mais novo, no rastro do token; o último vira a posição atual.
    False = teto de participantes. Usado pelo POST e pelo Garmin LiveTrack."""
    from rwgps import haversine_meters   # cacheado em sys.modules; boot barato
    with _live_positions_lock:
        now = _live_now()           # sob o lock: ordena este POST contra os GETs
        _prune_live(now)
        prev = _live_positions.get(token)
        if prev is None and len(_live_positions) >= LIVE_MAX_PEERS:
            return False
        trail = prev["trail"] if prev else []
        last_ts = trail[-1][2] if trail else (prev["ts"] if prev else 0.0)
        for lat, lng, acc, _hdg, age in fixes:
            # Instante do fix no relógio do servidor. Nunca antes do último
            # ponto: o rastro fica em ordem cronológica mesmo com um cliente
            # atrasado/adiantado (a poda conta com isso).
            ts = max(now - min(age, ttl - 1), last_ts)
            # Thinning: só guarda um ponto novo se passou tempo OU distância
            # suficiente desde o último — limita memória e suaviza a linha. O
            # `head` sempre reflete o último fix (marcador preciso entre pontos).
            if not trail:
                keep = True
            else:
                llat, llng, lts = trail[-1][0], trail[-1][1], trail[-1][2]
                keep = (ts - lts >= LIVE_TRAIL_MIN_GAP_S
                        or haversine_meters(llat, llng, lat, lng) >= LIVE_TRAIL_MIN_MOVE_M)
            if keep:
                # Ponto = [lat, lng, ts, accuracy|None, rt]. A precisão por ponto
                # alimenta os pontos de incerteza desenhados ao longo do rastro no
                # cliente; `rt` (recebido em) é o que o cursor ?since= compara.
                trail.append([lat, lng, ts, acc, now])
                if len(trail) > LIVE_TRAIL_MAX_POINTS:
                    del trail[:len(trail) - LIVE_TRAIL_MAX_POINTS]
            last_ts = ts
        lat, lng, acc, hdg, _age = fixes[-1]
        head = {"name": name, "lat": lat, "lng": lng, "ts": last_ts, "ttl": ttl,
                "trail": trail}
        if acc is not None:
            head["accuracy"] = acc
        if hdg is not None:
            head["heading"] = hdg
        _live_positions[token] = head
    return True


# ── Garmin LiveTrack ─────────────────────────────────────────────────────
# Quem pediu pra aparecer (env AMORA_LIVETRACK) entra em _live_positions como
# qualquer outra pessoa. Ver backend/livetrack.py.
def _livetrack_store(token, name, points):
    now = time.time()
    fixes = [(lat, lng, None, None, max(0.0, now - ts))
             for ts, lat, lng in points if now - ts < LIVE_TRAIL_S]
    if fixes:
        _live_store(token, name, LIVE_TRAIL_S, fixes)


import livetrack  # noqa: E402
_livetrack = livetrack.from_env(_livetrack_store)


@app.get("/live-locations")
def get_live_locations():
    """Posições ao vivo (janela de 3h) + rastro de cada pessoa. Muda toda hora,
    então SEM ETag/_conditional e com Cache-Control: no-store.

    Sem parâmetro: o formato de sempre (rastro INTEIRO, cada ponto com a idade)
    — clientes antigos e o shell nativo desatualizado seguem funcionando.
    `?since=<cursor>` (o `now` devolvido pelo poll anterior; 0 = carga inicial):
    as posições atuais de todo mundo + só os pontos de rastro RECEBIDOS depois
    do cursor, emagrecidos (_live_simplify), com instante absoluto; `t0` = o
    ponto mais antigo que o servidor ainda guarda (o cliente poda o que for
    anterior). Quem sumiu da lista expirou ou parou. ~50× menos bytes por poll
    num pedal em grupo."""
    since = request.args.get("since")
    if since is not None:
        try:
            since = float(since)
        except ValueError:
            return jsonify(error="since inválido"), 400
        if not math.isfinite(since) or since < 0:
            return jsonify(error="since inválido"), 400
    _livetrack.refresh()            # antes do lock: pode esperar a rede
    snap = []
    with _live_positions_lock:
        now = _live_now()
        _prune_live(now)
        if since is not None and since > now:
            since = 0.0             # cursor "do futuro" (outro processo): recomeça
        for t, p in _live_positions.items():
            tr = p["trail"]
            if since is None:
                pts = list(tr)
            else:
                # `rt` só cresce ao longo do rastro: os novos estão no fim.
                i = len(tr)
                while i > 0 and (tr[i - 1][4] if len(tr[i - 1]) > 4 else 0.0) > since:
                    i -= 1
                pts = tr[i:]
            snap.append((t, dict(p, trail=None), tr[0][2] if tr else None, pts))
    # Serializa FORA do lock (o emagrecimento é O(n log n) por pessoa).
    out = []
    for t, p, t0, pts in snap:
        if since is None:
            item = {"id": t, "name": p["name"], "lat": p["lat"], "lng": p["lng"],
                    "ts": p["ts"], "age": round(now - p["ts"], 1),
                    "trail": [[round(pt[0], 5), round(pt[1], 5),
                               (round(pt[3], 1) if len(pt) > 3 and pt[3] is not None else None),
                               round(now - pt[2])]   # idade (s) do ponto, p/ tooltip
                              for pt in pts]}
            if "accuracy" in p:
                item["accuracy"] = p["accuracy"]
            if "heading" in p:
                item["heading"] = p["heading"]
        else:
            item = {"id": t, "name": p["name"], "lat": round(p["lat"], 6),
                    "lng": round(p["lng"], 6), "ts": round(p["ts"], 1),
                    "age": round(now - p["ts"], 1),
                    "t0": round(t0, 1) if t0 is not None else None,
                    "trail": [[round(pt[0], 5), round(pt[1], 5),
                               (round(pt[3], 1) if pt[3] is not None else None),
                               round(pt[2], 1)]      # instante do fix (relógio do servidor)
                              for pt in _live_simplify(pts)]}
            if "accuracy" in p:
                item["accuracy"] = round(p["accuracy"], 1)
            if "heading" in p:
                item["heading"] = round(p["heading"])
        out.append(item)
    body = {"now": now, "positions": out}
    if since is not None:
        body["since"] = since
    return Response(json.dumps(body, ensure_ascii=False),
                    mimetype="application/json",
                    headers={"Cache-Control": "no-store"})


@app.route("/live-location/stop", methods=["POST", "OPTIONS"])
def post_live_location_stop():
    """Apaga token + rastro na hora. Não é mais chamado automaticamente (o
    rastro fica até expirar da janela de 3h) — fica disponível pra uma ação
    explícita futura de "apagar meu rastro agora"."""
    if request.method == "OPTIONS":
        return ("", 204)
    data = request.get_json(silent=True) or {}
    with _live_positions_lock:   # mesma disciplina dos outros acessos ao dict
        _live_positions.pop(str(data.get("id") or "").strip(), None)
    return jsonify(ok=True)


# ── Validador SHACL (lazy) ───────────────────────────────────────────────
# rdflib + pyshacl são pesados: carregamos só na primeira validação para
# manter o boot do servidor barato.
_validator = None


def _load_validator():
    global _validator
    if _validator is not None:
        return _validator
    import pyshacl
    from rdflib import Graph
    # owlrl (a inferência rdfs do pyshacl) troca os conversores de datatype do
    # rdflib GLOBALMENTE durante cada closure (use_Alt_lexical_conversions) e
    # restaura no fim. Qualquer thread que estivesse parseando Turtle nesse
    # intervalo via os xsd:dateTime passarem pelo conversor alternativo, que
    # desloca o offset UTC uma hora (-03:00 → -04:00, …). Como cada gravação
    # re-serializa o catálogo inteiro, o desvio se acumulava a cada upload
    # (435 das 460 datas de mídia chegaram a -23:00; ver
    # scripts/migrate-date-offsets.py). `improved_datatype_generic = True` faz
    # o owlrl acreditar que os conversores já estão instalados e pular a troca
    # (owlrl/__init__.py, DeductiveClosure.expand); a segunda linha garante os
    # do rdflib caso algum closure anterior tenha trocado.
    try:
        import owlrl
        from owlrl import DatatypeHandling
        owlrl.DeductiveClosure.improved_datatype_generic = True
        DatatypeHandling.use_RDFLib_lexical_conversions()
    except Exception as e:  # noqa: BLE001
        print(f"[shacl] aviso: não consegui travar os conversores do owlrl: {e}")
    # Lê via _load_dump_text — bucket-first (permite override sem redeploy),
    # com fallback pro arquivo baked-in no container. Mesma semântica que
    # o catálogo: bucket é a fonte vigente, container é o seed inicial.
    shapes_text = _load_dump_text("shapes.ttl")
    ont_text    = _load_dump_text("ontology.ttl")
    if not shapes_text:
        raise RuntimeError("shapes.ttl ausente em bucket e container")
    if not ont_text:
        raise RuntimeError("ontology.ttl ausente em bucket e container")
    shapes = Graph().parse(data=shapes_text, format="turtle")
    ont    = Graph().parse(data=ont_text, format="turtle")
    _validator = {
        "pyshacl": pyshacl,
        "Graph":   Graph,
        "shapes":  shapes,
        "ont":     ont,
    }
    print(f"[shacl] carregados shapes={len(shapes)} triples, "
          f"ontology={len(ont)} triples")
    return _validator


# ── Catálogo residente em memória ───────────────────────────────────────
# Cada dump (tours/images/identities/lists + shapes/ontology) fica em memória
# como TEXTO (o que /data/<ttl> serve, com ETag) e, pros catálogos, como GRAFO
# rdflib VIVO — parseado UMA vez por processo e mutado in place pelos RMW
# (upsert/purge) sob _state_lock, em vez de re-ler do store + re-parsear
# ~430 KB a cada gravação (era ~120-240 ms de parse por foto, ×6 leituras num
# save de passeio — e em GCS cada leitura era um HEAD+GET).
#
# Regras:
#  • o grafo VIVO (`_dump_graph`) só é tocado sob _state_lock — mutação E
#    iteração (um add/remove concorrente a uma iteração estoura o store de
#    memória do rdflib). Quem lê fora do lock usa o SNAPSHOT (`_load_catalog`),
#    uma união imutável dos catálogos, posta em dia preguiçosamente depois de
#    cada commit.
#  • `_mutating(fname)` é o jeito de mutar: entrega o grafo vivo sob o lock e,
#    ao sair, `_commit_dump` serializa, grava no store, atualiza o texto em
#    cache e invalida o snapshot. Se o corpo ou a gravação falhar, o grafo vivo
#    é descartado (o próximo acesso re-parseia o texto anterior) — memória e
#    store nunca divergem.
#  • Escritas fora de banda no bucket (state-history restore, deploy --state,
#    edição manual) continuam exigindo POST /reload, que zera tudo
#    (`_reset_dump_caches`). É o protocolo que já valia pro catálogo.
#  • UMA GRAVAÇÃO NÃO CUSTA O TAMANHO DO CATÁLOGO (catalog_inc.py, 12/2026).
#    Até a v458 cada commit re-serializava o dump inteiro e cada snapshot
#    recopiava a união: com 164 mil triples no images.ttl eram ~15 s de CPU por
#    foto no Cloud Run, que saturado devolvia 429 pra todo mundo. Agora o grafo
#    vivo mora num store que anota os sujeitos tocados; o commit re-escreve só
#    os blocos Turtle deles (o arquivo é byte a byte o do rdflib) e o snapshot
#    relê só eles. Tudo o que sair disso cai na serialização/cópia completa —
#    `_serialize_dump` e `refresh_snapshot` dizem quando.
_dumps = {}                 # fname → {"text": str|None, "graph": Graph|None}
_catalog_cache = None       # snapshot vigente (união imutável dos CATALOG_DUMPS); None = invalidado
_catalog_last = None        # o último snapshot montado — base do próximo; None = recopiar tudo


def _inc():
    """backend/catalog_inc.py, importado na 1ª vez (puxa o rdflib)."""
    import catalog_inc
    return catalog_inc


def _invalidate_catalog():
    """Invalida SÓ o snapshot da união (barato de pôr em dia a partir dos
    grafos vivos). _commit_dump já chama; as chamadas explícitas dos handlers
    seguem válidas (idempotente)."""
    global _catalog_cache
    _catalog_cache = None


def _reset_dump_caches():
    """Descarta texto E grafos de todos os dumps — a próxima leitura volta ao
    store. Pra depois de escritas fora de banda (POST /reload)."""
    global _catalog_cache, _catalog_last
    with _state_lock:
        _dumps.clear()
        _catalog_cache = _catalog_last = None


def _load_dump_text(fname):
    """Texto de um dump TTL — bucket primeiro, container como fallback —
    cacheado em memória até o próximo commit/reload.

    Bucket-first permite override de shapes/ontology/tours sem redeploy do
    container: basta `gcloud storage cp` pro bucket (+ POST /reload). O
    container traz uma cópia "seed" usada quando o bucket ainda não tem o
    arquivo (boot inicial, rollback, dev local sem GCS). Sem lock: o
    setdefault é atômico e, na pior corrida, duas threads leem o store e uma
    delas vence — nunca sobrescreve um grafo vivo já parseado.
    """
    e = _dumps.get(fname)
    if e is not None:
        return e["text"]
    text = STORE.read_text(f"data/{fname}")
    if not text:
        static_path = DATA_DIR / fname
        if static_path.exists() and static_path.stat().st_size > 0:
            text = static_path.read_text()
        else:
            text = None
    return _dumps.setdefault(fname, {"text": text, "graph": None})["text"]


def _dump_graph(fname):
    """Grafo rdflib VIVO do dump `fname` (parseado uma vez por processo). SÓ
    sob _state_lock (RLock — reentrante): é mutado in place pelos RMW.
    Leitura fora do lock → `_load_catalog()` (snapshot)."""
    global _catalog_cache, _catalog_last
    with _state_lock:
        text = _load_dump_text(fname)
        e = _dumps[fname]
        if e["graph"] is None:
            _load_validator()   # antes de qualquer parse: fixa os conversores de datatype
            g = _inc().new_tracked_graph()
            if text:
                g.parse(data=text, format="turtle")
            g.store.reset_tracking()   # o parse "tocou" tudo; daqui pra frente, só mudanças
            e["graph"] = g
            # Grafo novo: o snapshot anterior não foi montado sobre ele.
            _catalog_cache = _catalog_last = None
        return e["graph"]


def _discard_dump_graph(fname):
    """Joga fora o grafo vivo (o texto em cache fica): o próximo acesso
    re-parseia o último estado PERSISTIDO."""
    global _catalog_last
    with _state_lock:
        e = _dumps.get(fname)
        if e is not None:
            e["graph"] = None
        # O snapshot pode ter lido sujeitos do grafo descartado no meio da
        # mutação que falhou: o próximo é copiado do zero.
        _catalog_last = None
        _invalidate_catalog()


def _serialize_dump(fname, graph):
    """Turtle do grafo vivo `graph`, sob _state_lock. Incremental: mantém um
    bloco de texto por sujeito (catalog_inc.DumpBlocks) e re-escreve só os dos
    sujeitos tocados desde o último commit; o resultado é byte a byte o de
    `graph.serialize(format="turtle")`. A 1ª gravação do dump no processo
    monta todos os blocos (~4 s pro images.ttl de 12/2026 — menos que a
    serialização completa); as seguintes custam dezenas de ms.

    Volta pra serialização completa do rdflib — e fica nela até o grafo ser
    recarregado — quando o grafo sai do que os blocos cobrem
    (catalog_inc.NeedsFull: nó em branco compartilhado, lista RDF, contagem de
    triples que não fecha…) ou se o código dos blocos falhar. É a rede de
    segurança: um bloco errado seria um catálogo errado no bucket."""
    inc = _inc()
    store = graph.store
    tracked = isinstance(store, inc.TrackedMemory)
    if tracked and store.blocks is not False and inc.usable():
        try:
            blocks = store.blocks
            if blocks is None:
                blocks = inc.DumpBlocks(graph)
            else:
                blocks.sync(store.touched)
            text = blocks.text()
            store.blocks = blocks
            store.touched.clear()
            return text
        except inc.NeedsFull as why:
            print(f"[catalogo] {fname}: fora do que os blocos cobrem ({why}) — "
                  f"serialização completa até o próximo reload")
        except Exception as e:  # noqa: BLE001 — bug nos blocos não pode custar a gravação
            print(f"[catalogo] {fname}: blocos falharam ({e!r}) — serialização "
                  f"completa até o próximo reload")
            traceback.print_exc()
        store.blocks = False
    if tracked:
        store.touched.clear()
    return graph.serialize(format="turtle")


def _commit_dump(fname):
    """Persiste o grafo vivo de `fname`: serializa, grava no store, atualiza o
    texto em cache, invalida o snapshot. Sob _state_lock. Se a gravação
    falhar, o grafo vivo é descartado e a exceção sobe pro handler (500)."""
    with _state_lock:
        e = _dumps[fname]
        text = _serialize_dump(fname, e["graph"])
        try:
            STORE.write_text(f"data/{fname}", text)
        except Exception:
            _discard_dump_graph(fname)
            raise
        e["text"] = text
        _invalidate_catalog()


class _mutating:
    """`with _mutating("images.ttl") as g:` — grafo vivo pra mutação, sob
    _state_lock; commita ao sair; descarta o grafo vivo se o corpo levantar.
    Aninhável (RLock): _route_new_persons abre identities.ttl de dentro de um
    bloco de images.ttl/tours.ttl."""
    def __init__(self, fname):
        self.fname = fname
    def __enter__(self):
        _state_lock.acquire()
        try:
            return _dump_graph(self.fname)
        except BaseException:
            _state_lock.release()
            raise
    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is not None:
                _discard_dump_graph(self.fname)
            else:
                _commit_dump(self.fname)
        finally:
            _state_lock.release()
        return False


# Dumps do catálogo (lista fixa — o manifesto data_graphs.ttl é só um shim
# estático pro frontend): tours.ttl (passeios/séries/edições), images.ttl
# (fotos + vídeos), identities.ttl (pessoas), lists.ttl (álbuns).
# shapes/ontology entram à parte no validador.
CATALOG_DUMPS = ("tours.ttl", "images.ttl", "identities.ttl", "lists.ttl")


def _load_catalog():
    """SNAPSHOT imutável da união dos CATALOG_DUMPS — pra leitura fora do lock
    (validadores, resolvers, checagens de existência). Posto em dia
    preguiçosamente a partir dos grafos vivos depois de cada commit; NUNCA
    mutar o objeto devolvido (o store dele recusa).

    Cada snapshot é um objeto NOVO (quem guardou o anterior segue vendo o que
    via), mas reaproveita a base do anterior e relê só os sujeitos tocados
    desde ele (catalog_inc.refresh_snapshot) — a cópia completa da união,
    ~2,6 s com 167 mil triples, só acontece no boot, depois de um grafo
    descartado/recarregado e a cada SNAPSHOT_LAYER_MAX triples mudadas."""
    global _catalog_cache, _catalog_last
    snap = _catalog_cache
    if snap is not None:
        return snap
    with _state_lock:
        if _catalog_cache is not None:
            return _catalog_cache
        inc = _inc()
        graphs = [_dump_graph(fname) for fname in CATALOG_DUMPS]   # pode zerar _catalog_last
        dirty = set()
        for g in graphs:
            dirty |= g.store.touched_subjects
            g.store.touched_subjects.clear()
        previous = _catalog_last
        if inc.snapshot_needs_rebase(previous, len(dirty)):
            # Solta a base antiga ANTES de copiar a nova: as duas juntas são
            # ~2× a memória do catálogo (a instância tem 1 GiB).
            previous = _catalog_last = None
        _catalog_cache = _catalog_last = inc.refresh_snapshot(previous, graphs, dirty)
        return _catalog_cache


def _validation_universe(data, catalog, exclude, own_subjects, inverse_preds=()):
    """Grafo que o pyshacl valida: o fragmento + a ontologia + SÓ a fatia do
    catálogo que as shapes consultam sobre os nós que o fragmento referencia.

    As shapes só olham pro catálogo em dois lugares: `sh:class` nos OBJETOS do
    fragmento (autora → schema:Person, ph:capturedDuring → ph:Tour, edição →
    ph:SeriesEdition, série → schema:EventSeries, lista → schema:Collection…),
    que precisa das triples rdf:type desses objetos; e o `sh:inversePath
    ph:inSeriesEdition` da SeriesEditionShape (cada edição é realizada por
    EXATAMENTE um passeio), que precisa das arestas dos OUTROS passeios que
    apontam pra mesma edição. Mesclar o catálogo inteiro (~14k triples) só pra
    isso custava ~1,3-1,6 s de closure rdfs + SHACL por gravação — e, como o
    pyshacl roda sob _validate_lock, serializava todos os uploads atrás disso.
    Com o universo referenciado cai pra milissegundos, com os MESMOS
    vereditos (violations e warnings) pros sujeitos do fragmento (paridade
    checada sobre todos os passeios e mídias do catálogo).

    `exclude` = o sujeito em curso + seus nós derivados (re-upload não pode
    sobrepor triples antigas às novas); `inverse_preds` = predicados cujas
    arestas de ENTRADA (do catálogo) nos nós do fragmento entram no universo."""
    from rdflib import URIRef, RDF
    v = _load_validator()
    merged = data + v["ont"]
    refs = {o for o in data.objects()
            if isinstance(o, URIRef) and o not in exclude and o not in own_subjects}
    for o in refs:
        for t in catalog.triples((o, RDF.type, None)):
            merged.add(t)
    for p in inverse_preds:
        for node in own_subjects | refs:
            for s, _p, _o in catalog.triples((None, p, node)):
                if s not in exclude:
                    merged.add((s, _p, _o))
    return merged


def _shacl_errors(v, merged, own_subjects):
    """Roda o pyshacl sobre `merged` (ver _validation_universe) e devolve as
    mensagens das VIOLATIONS cujo focusNode é sujeito do fragmento recebido
    (ou sem focusNode). Warnings passam, e ruído do catálogo (passeios velhos
    com warnings etc.) não bloqueia o upload em curso. Lista vazia = ok."""
    with _validate_lock:   # pyshacl não é thread-safe (parser SPARQL) — ver _validate_lock
        conforms, results_graph, _txt = v["pyshacl"].validate(
            merged, shacl_graph=v["shapes"], inference="rdfs", advanced=True)
    if conforms:
        return []
    from rdflib import Namespace
    SH = Namespace("http://www.w3.org/ns/shacl#")
    errors = []
    for r in results_graph.subjects(SH.resultSeverity, SH.Violation):
        focus = next(results_graph.objects(r, SH.focusNode), None)
        if focus is None or focus in own_subjects:
            msg = next(results_graph.objects(r, SH.resultMessage), None)
            errors.append(str(msg) if msg else "(sem mensagem)")
    return errors


# Classe de mídia → (classe do OUTRO tipo, nome no erro de contagem, "da/do X"
# no erro de prefixo, nome do hash, nome do hash do outro tipo, rótulo do outro).
_MEDIA_KINDS = {
    "StillImage": ("MotionImage", "ph:Image", "da Image", "phash", "vhash", "VÍDEO"),
    "MotionImage": ("StillImage", "ph:Video", "do Video", "vhash", "phash", "FOTO"),
}


def _validate_media_ttl(ttl_text, cls):
    """Verifica que o TTL contém exatamente 1 mídia da classe `cls` (StillImage
    | MotionImage) com IRI med:<hash16> e satisfaz as shapes. Retorna
    (ok, hash, errors) — ver _shacl_errors pro que conta como erro."""
    other, noun, iri_label, hname, other_hname, other_label = _MEDIA_KINDS[cls]
    v = _load_validator()
    from rdflib import RDF, URIRef
    data = v["Graph"]().parse(data=ttl_text, format="turtle")

    found = list(data.subjects(RDF.type, URIRef(PH_NS + cls)))
    if len(found) != 1:
        return False, None, [
            f"TTL deve conter exatamente 1 {noun} (achou {len(found)})"
        ]
    iri = str(found[0])
    # IRI de mídia é opaco: med:<hash> (sem discriminador image_/video_ — o tipo
    # vem da CLASSE). pHash/vHash de 64 bits → exatamente 16 hex (evita cunhar
    # diretórios photos/<phash>/ de tamanho arbitrário).
    if not iri.startswith(MED_NS):
        return False, None, [
            f"IRI {iri_label} deve começar com med: (atual: {iri})"
        ]
    h = iri[len(MED_NS):]
    if not _is_hash16(h.lower()):
        return False, h, [f"{hname} inválido na IRI (esperado 16 hex): {h}"]

    uri = URIRef(iri)
    catalog = _load_catalog()
    # Guarda de colisão CROSS-TYPE: sem o discriminador, um phash igual a um
    # vhash existente (ou vice-versa) viraria o MESMO IRI. Rejeita antes de
    # sobrescrever a mídia do outro tipo.
    if (uri, RDF.type, URIRef(PH_NS + other)) in catalog:
        return False, h, [
            f"colisão: med:{h} já existe como {other_label} (ph:{other}) — "
            f"{hname} colidiu com um {other_hname}. Não dá pra reusar o IRI."
        ]
    # Exclui do catálogo o próprio sujeito + seus nós derivados (hash,
    # locationCreated): sem isso, re-upload da mesma mídia sobrepõe os triples
    # antigos aos novos e o SHACL flagra cardinalidade > 1 em `dcterms:date`
    # etc. A colisão e o `exclude` usam o catálogo COMPLETO; o pyshacl só vê o
    # universo referenciado (ver _validation_universe).
    exclude = {uri} | _derived_subjects(catalog, uri)
    own_subjects = set(data.subjects())
    errors = _shacl_errors(
        v, _validation_universe(data, catalog, exclude, own_subjects), own_subjects)
    return not errors, h, errors


def validate_image_ttl(ttl_text):
    """1 ph:StillImage → (ok, phash, errors). Ver _validate_media_ttl."""
    return _validate_media_ttl(ttl_text, "StillImage")


def validate_video_ttl(ttl_text):
    """1 ph:MotionImage → (ok, vhash, errors). Ver _validate_media_ttl."""
    return _validate_media_ttl(ttl_text, "MotionImage")


def _persist_error(e, **extra):
    """500 de falha gravando o catálogo. A resposta leva só str(e); o stack
    só existe no log."""
    traceback.print_exc()
    return jsonify(error=f"persistência ttl: {e}", **extra), 500


def _request_ttl():
    """O `ttl` de um POST multipart — campo de formulário ou arquivo. Acessar
    request.form/files dispara a transferência do corpo inteiro."""
    ttl_text = request.form.get("ttl")
    if not ttl_text:
        f = request.files.get("ttl")
        if f:
            ttl_text = f.read().decode("utf-8", errors="replace")
    return ttl_text


def _upload_filename():
    """Timestamp único (microssegundos) — `upload_20260526T012345-678901Z.ttl`."""
    ts = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S-%f")
    return f"upload_{ts}Z.ttl"


def _ttl_escape(s):
    return (s or "").replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


# ── Mapa de IRIs de passeio (migração P4) ────────────────────────────────
# tour-iri-map.json: id numérico legado ↔ slug novo. Só os 109 passeios da
# migração precisam dele — passeios novos já nascem com slug e não têm id
# antigo. Usado pra: (a) alias 303 de deep links ?tour=<id-numérico> antigos,
# (b) guids estáveis no feed (emite o IRI antigo pra não churnar o RSS).
_TOUR_MAP_PATH = WEB / "data" / "tour-iri-map.json"
_tour_map_cache = None


def _tour_iri_map():
    """{'byOldId': {<numid>: <slug>}, 'byNewSlug': {<slug>: <numid>}}.
    Estático (baked no container); cache em processo. Vazio se ausente."""
    global _tour_map_cache
    if _tour_map_cache is None:
        try:
            _tour_map_cache = json.loads(_TOUR_MAP_PATH.read_text())
        except Exception:  # noqa: BLE001 — sem mapa = degrada sem alias/guid antigo
            _tour_map_cache = {"byOldId": {}, "byNewSlug": {}}
    return _tour_map_cache


def _legacy_tour_iri(slug):
    """IRI antigo (phd:tour_<numid>) de um passeio migrado, ou None. Pra guid
    estável do feed — o IRI antigo é opaco/permanente, o slug novo churna."""
    numid = _tour_iri_map().get("byNewSlug", {}).get(slug)
    return (PHD_NS + "tour_" + numid) if numid else None


# ── Slug legível por passeio (schema:identifier) ─────────────────────────
# Além do slug8 (a IDENTIDADE — o IRI pas:<slug8> não muda), cada passeio
# ganha um slug legível derivado do título, gravado como schema:identifier
# em tours.ttl. É o endereço "bonito" /passeio/foz-do-tamanduatei-…, usado
# em todos os links gerados (compartilhar, sitemap, feed, memória); o slug8
# segue resolvendo e 303a pra forma legível. Mintado server-side UMA vez na
# criação (imutável — renomear o passeio não apodrece links compartilhados).

def _slugify_title(title):
    """Título → slug de URL: sem acentos, minúsculo, [a-z0-9-], ~60 chars
    cortados em fronteira de palavra. Vazio se o título não render nada
    slugificável (só emoji etc.) — aí o slug8 segue sendo o endereço."""
    import re
    import unicodedata
    s = unicodedata.normalize("NFKD", title or "")
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-")
    if len(s) > 60:
        cut = s[:60]
        s = cut.rsplit("-", 1)[0] if "-" in cut else cut
    return s


def _tour_pretty_of(g, t):
    """schema:identifier (slug legível) de um passeio no grafo, ou None.
    Aceita as duas formas do namespace (catálogos antigos podem ter http)."""
    from rdflib import URIRef
    for ns in ("https://schema.org/", "http://schema.org/"):
        v = g.value(t, URIRef(ns + "identifier"))
        if v is not None:
            return str(v)
    return None


def _tour_pretty_maps():
    """(by_pretty: slug legível→slug8, by_id: slug8→slug legível) a partir
    dos schema:identifier de tours.ttl. Deriva do grafo cacheado por digest
    (_tours_graph) — barato o suficiente pra montar por request."""
    from rdflib import RDF, Namespace
    g = _tours_graph()
    PH = Namespace(PH_NS)
    by_pretty, by_id = {}, {}
    for t in g.subjects(RDF.type, PH.Tour):
        if not str(t).startswith(PAS_NS):
            continue
        pretty = _tour_pretty_of(g, t)
        if not pretty:
            continue
        tid = str(t)[len(PAS_NS):]
        by_pretty[pretty] = tid
        by_id[tid] = pretty
    return by_pretty, by_id


def _ensure_tour_slug(ttl_text, tour_id):
    """Garante o slug legível (schema:identifier) no documento final do tour.

    Mintado do dcterms:title na criação e IMUTÁVEL dali em diante (mesma
    filosofia do hash das mídias): um patch carrega o identifier existente
    pelo merge; um replace re-herda do estado persistido. Colisão de título
    → sufixo -2, -3… A unicidade cobre os três espaços que resolvem em
    /passeio/<slug>: slugs legíveis, slug8 (identidade) e ids numéricos
    legados.

    Levanta ValueError se o cliente postou um identifier que já pertence a
    OUTRO passeio (ambiguidade no resolver). Sem título slugificável, o doc
    passa sem identifier.
    """
    from rdflib import Graph, RDF, URIRef
    from rdflib.namespace import DCTERMS
    tour_uri = URIRef(PAS_NS + tour_id)
    ident_preds = (URIRef("https://schema.org/identifier"),
                   URIRef("http://schema.org/identifier"))
    g = Graph().parse(data=ttl_text, format="turtle")
    by_pretty, by_id = _tour_pretty_maps()
    posted = next((str(o) for p in ident_preds for o in g.objects(tour_uri, p)),
                  None)
    if posted is not None:
        owner = by_pretty.get(posted)
        if owner and owner != tour_id:
            raise ValueError(
                f"schema:identifier {posted!r} já pertence ao passeio {owner}")
        return ttl_text
    slug = by_id.get(tour_id)   # já mintado antes → re-herda (imutabilidade)
    if not slug:
        base = _slugify_title(str(g.value(tour_uri, DCTERMS.title) or ""))
        if not base:
            return ttl_text
        gcat = _tours_graph()
        taken = set(by_pretty)
        taken |= {str(t)[len(PAS_NS):]
                  for t in gcat.subjects(RDF.type, URIRef(PH_NS + "Tour"))
                  if str(t).startswith(PAS_NS)}
        taken |= set(_tour_iri_map().get("byOldId", {}))
        taken.discard(tour_id)
        slug, n = base, 2
        while slug in taken:
            slug, n = f"{base}-{n}", n + 1
    return (ttl_text
            + "\n# Slug legível da URL /passeio/<slug> (mintado server-side).\n"
            + f'<{PAS_NS}{tour_id}> <https://schema.org/identifier> '
            + f'"{_ttl_escape(slug)}" .\n')


def _build_audit_ttl(upload_local, phash):
    """Bloco PROV server-side anexado ao TTL do upload. A atividade de envio vira
    env:<ts> (resolvível) e aponta pra mídia em med:<phash>."""
    ts = datetime.now(timezone.utc).isoformat(timespec="microseconds")
    ts = ts.replace("+00:00", "Z")
    # env:<ts> — descarta o prefixo `upload_` do local (o path `/envio/` já diz).
    env_local = upload_local[len("upload_"):] if upload_local.startswith("upload_") else upload_local
    return (
        "\n# Registro de envio (provenance) — adicionado server-side.\n"
        "@prefix prov: <http://www.w3.org/ns/prov#> .\n"
        "@prefix ph:   <https://id.pedalhidrografi.co/terms#> .\n"
        "@prefix med:  <https://id.pedalhidrografi.co/midia/> .\n"
        "@prefix env:  <https://id.pedalhidrografi.co/envio/> .\n"
        "@prefix xsd:  <http://www.w3.org/2001/XMLSchema#> .\n"
        "\n"
        f"env:{env_local} a ph:Upload ;\n"
        f"    prov:startedAtTime \"{ts}\"^^xsd:dateTime ;\n"
        f"    prov:generated med:{phash} .\n"
    )


# Manifesto VoID servido em /data/data_graphs.ttl. O frontend (e os agentes
# via llms.txt) seguem os void:dataDump pra achar os dumps. Antes era um Graph
# mutado a cada upload (registrava uploads.ttl on-the-fly); hoje a lista é fixa
# (= CATALOG_DUMPS) e isto é só um shim estático de compatibilidade pros
# clientes/SWs em cache que ainda buscam o manifesto.
DATA_GRAPHS_SHIM = """\
@prefix dcterms: <http://purl.org/dc/terms/> .
@prefix void:    <http://rdfs.org/ns/void#> .

<> a void:Dataset ;
    dcterms:title "Pedal Hidrográfico — grafos de dados"@pt ;
    dcterms:license <https://creativecommons.org/licenses/by-sa/4.0/> ;
    void:dataDump <tours.ttl>, <images.ttl>, <identities.ttl>, <lists.ttl> .
"""


def _derived_subjects(graph, root):
    """Sujeitos `<root>_*` — os nós que antes eram bnodes aninhados (geo, hash,
    energy, measured, route) e hoje são IRIs derivadas com o IRI do pai como
    prefixo. O `_` final evita casar IRIs irmãs (phd:tour_1 não pega
    phd:tour_10). Substitui o antigo walk de bnodes alcançáveis."""
    # Nos grafos do catálogo (vivo, snapshot) sai de um índice de sujeitos; a
    # varredura das 164 mil triples a cada purge eram ~60 ms, 3× por foto.
    return _inc().iri_subjects_with_prefix(graph, str(root) + "_")


def _purge_subject(graph, root):
    """Apaga as triples de `root` e dos seus nós derivados `<root>_*`, mais a
    closure de 1 nível de objetos bnode (geo/hash legados, pré-migração pra
    IRI derivada — ver _resource_slice_ttl, mesmo padrão). Não recursa além
    de 1 nível: nós aninhados são sempre IRIs mintadas, não cadeias de bnode.
    Retorna nº de triples removidas."""
    from rdflib import BNode
    removed = 0
    for subj in {root} | _derived_subjects(graph, root):
        for s, p, o in list(graph.triples((subj, None, None))):
            graph.remove((s, p, o))
            removed += 1
            if isinstance(o, BNode):
                for bs, bp, bo in list(graph.triples((o, None, None))):
                    graph.remove((bs, bp, bo))
                    removed += 1
    return removed


# ── Dereferência (Linked Data) — content negotiation + slice de recurso ──────
# id.pedalhidrografi.co/<tipo>/<slug> é o IRI das coisas; a Cloudflare faz um
# 303 path-preserving pra amora.pedalhidrografi.co/<tipo>/<slug>, onde estes
# handlers respondem: Accept: text/turtle → as triples do recurso; senão a
# página humana (SSR/SPA). Padrão httpRange-14: o IRI nunca devolve 200, o
# documento sobre ele sim.
_RDF_MIMES = ("text/turtle", "application/x-turtle", "application/ld+json",
              "application/rdf+xml", "application/n-triples")


# Markdown pra agentes ("Markdown for Agents" — Cloudflare / isitagentready):
# Accept: text/markdown devolve a MESMA página em Markdown limpo, sem o chrome
# do app (mapa, modais, formulários) — a terceira representação, ao lado do
# HTML (default) e do Turtle. Nas páginas que se montam client-side o Markdown
# é um resumo + ponteiros pros dados; nas SSR'adas (passeio, Memória, série,
# vocabulário, pessoa, mídia, lista) é o conteúdo inteiro.
_MD_MIMES = ("text/markdown", "text/x-markdown")


def _negotiated_format(request):
    """'ttl' | 'md' | 'html' — a representação que o cliente prefere.
    `?format=` força (ttl|turtle|rdf, md|markdown, html|web); senão negocia
    pelo Accept. HTML é o default: curl/browser com */* ou text/html caem
    nele, e um Accept que lista html e markdown com a mesma qualidade também
    (o primeiro da lista desempata). Só um pedido que PREFERE markdown ou
    turtle (ex.: `Accept: text/markdown`) sai do HTML."""
    fmt = (request.args.get("format") or "").lower()
    if fmt in ("ttl", "turtle", "rdf"):
        return "ttl"
    if fmt in ("md", "markdown"):
        return "md"
    if fmt in ("html", "web"):
        return "html"
    best = request.accept_mimetypes.best_match(
        ["text/html", *_RDF_MIMES, *_MD_MIMES])
    if best in _RDF_MIMES:
        return "ttl"
    if best in _MD_MIMES:
        return "md"
    return "html"


def _wants_turtle(request):
    """True quando o cliente prefere RDF/turtle a HTML (ver _negotiated_format)."""
    return _negotiated_format(request) == "ttl"


def _wants_markdown(request):
    """True quando o cliente prefere Markdown a HTML (ver _negotiated_format)."""
    return _negotiated_format(request) == "md"


def _negotiated(resp):
    """Resposta GERADA que varia por Accept (HTML | Markdown | Turtle na mesma
    URL): `Vary: Accept` pra caches guardarem uma variante por representação
    (o `add` preserva o Accept-Encoding do flask-compress) + ETag/conditional.
    NÃO usar nos estáticos que o service worker pré-cacheia (index.html,
    pessoas.html, imagens.html): o Cache API compara os headers listados no
    Vary entre o request guardado (addAll por string, SEM Accept) e o de
    navegação (COM Accept) — com Vary: Accept o shell offline pararia de casar."""
    resp.vary.add("Accept")
    return _conditional(resp)


def _estimate_tokens(text):
    """Estimativa de tokens do corpo (~4 caracteres por token, a heurística
    usual dos tokenizadores BPE) — informativa, como o x-markdown-tokens da
    Cloudflare."""
    return max(1, math.ceil(len(text) / 4))


def _markdown_response(md):
    """text/markdown + os headers da convenção "Markdown for Agents":
    x-markdown-tokens (estimativa), Content-Signal (política de uso — ver
    CONTENT_SIGNAL) e Vary: Accept. no-cache + ETag como as páginas SSR."""
    resp = Response(md, mimetype="text/markdown",
                    headers={"Cache-Control": "no-cache"})
    resp.headers["x-markdown-tokens"] = str(_estimate_tokens(md))
    if CONTENT_SIGNAL:
        resp.headers["Content-Signal"] = CONTENT_SIGNAL
    return _negotiated(resp)


def _md_inline(s):
    """Texto de uma linha pra heading/item de lista Markdown: colapsa quebras
    e espaços (um dcterms:title com \n quebraria o heading)."""
    return " ".join(str(s or "").split())


def _md_label(s):
    """_md_inline + escape do que quebraria um rótulo de link ou célula de
    tabela (`[`, `]`, `|`) — pra título/nome do catálogo dentro de [..](..)."""
    return mdhtml.md_escape(_md_inline(s))


# ── Conteúdo sem JavaScript (o HTML de toda página carrega o conteúdo) ──────
# As páginas do app se compõem no navegador; quem não roda JS — crawlers de
# busca, bots de preview e os leitores de página dos LLMs, que pedem text/html
# e não Markdown — recebia o esqueleto ("Carregando…"). Agora o HTML de cada
# URL pública traz o conteúdo dela: o MESMO Markdown da representação de
# agente (os _render_*_markdown), convertido por mdhtml e injetado no shell no
# lugar do marcador abaixo, num <article class="ssr-content">. Com JS, a
# página tira o bloco quando compõe a versão viva (app.js o tira do fluxo
# antes de criar o mapa; imagens.html e pessoas.html o removem depois de
# renderizar). Quem chega pelo service worker nem o recebe: ele serve o shell
# do precache.
_SSR_MARKER = "<!-- SSR:CONTENT -->"
_shell_cache = {}   # nome → ((mtime_ns, tamanho), texto)


def _shell(name):
    """(versão, texto) de um shell de web/ (index.html, imagens.html,
    pessoas.html…), relido só quando o arquivo muda."""
    st = (WEB / name).stat()
    version = (st.st_mtime_ns, st.st_size)
    hit = _shell_cache.get(name)
    if hit is None or hit[0] != version:
        hit = (version, (WEB / name).read_text(encoding="utf-8"))
        _shell_cache[name] = hit
    return hit


def _site_relative(url):
    """URL absoluta do próprio site → relativa à raiz: o HTML fica menor e os
    links valem em qualquer host (os shells trazem <base href="/">)."""
    return "/" + url[len(SITE_URL):] if url.startswith(SITE_URL) else url


def _jsonld_tag(obj):
    """<script type="application/ld+json"> com o objeto. Escapa &/</> pra um
    texto do catálogo com "</script>" não fechar a tag e injetar markup no
    <head> (crawlers/bots de preview não têm o CSP da página pra segurar
    isso). & primeiro, senão o < e > escritos depois seriam re-escapados."""
    body = (json.dumps(obj, ensure_ascii=False)
            .replace("&", "\\u0026")
            .replace("<", "\\u003c")
            .replace(">", "\\u003e"))
    return '<script type="application/ld+json">' + body + "</script>"


def _ssr_article(md, elem_id="ssr-content", cls="ssr-content", kind=None):
    """O Markdown de uma página como o bloco <article> que vai no shell.
    `kind` vira data-ssr — no index.html, é como o app.js distingue o artigo
    de um passeio ("tour", que ele pode mostrar numa folha) do da home."""
    data = f' data-ssr="{kind}"' if kind else ""
    return (f'<article id="{elem_id}" class="{cls}"{data}>\n'
            + mdhtml.md_to_html(md, rewrite_url=_site_relative)
            + "\n</article>")


def _ssr_inject(html_text, article, head=()):
    """`article` no lugar do marcador do shell (shell sem marcador: logo
    depois de <body>) e as linhas de `head` antes de </head>."""
    if _SSR_MARKER in html_text:
        html_text = html_text.replace(_SSR_MARKER, article, 1)
    else:
        html_text = re.sub(r"(<body[^>]*>)", lambda m: m.group(1) + "\n" + article,
                           html_text, count=1)
    if head:
        html_text = html_text.replace(
            "</head>", "\n".join(head) + "\n</head>", 1)
    return html_text


def _alternate_links(page_url, turtle=True):
    """<link rel="alternate"> pras outras representações da mesma URL."""
    from html import escape as h
    out = [f'<link rel="alternate" type="text/markdown" href="{h(page_url)}?format=md">']
    if turtle:
        out.append(f'<link rel="alternate" type="text/turtle" href="{h(page_url)}?format=ttl">')
    return out


def _head_meta(title=None, description=None, canonical=None, image=None,
               image_alt=None, og_type="website"):
    """Linhas de <head> (descrição, canônica, preview de link) pra um shell
    que não as traz — imagens.html e pessoas.html. O <title> é trocado à
    parte (_set_title): esses shells já têm o seu."""
    from html import escape as h
    out = ['<meta property="og:site_name" content="amora · Pedal Hidrográfico">',
           f'<meta property="og:type" content="{h(og_type)}">']
    if title:
        out.append(f'<meta property="og:title" content="{h(title)}">')
    if description:
        out += [f'<meta name="description" content="{h(description)}">',
                f'<meta property="og:description" content="{h(description)}">']
    if canonical:
        out += [f'<link rel="canonical" href="{h(canonical)}">',
                f'<meta property="og:url" content="{h(canonical)}">']
    if image:
        out += [f'<meta property="og:image" content="{h(image)}">',
                '<meta name="twitter:card" content="summary_large_image">']
        if image_alt:
            out.append(f'<meta property="og:image:alt" content="{h(image_alt)}">')
    return out


def _set_title(html_text, title):
    from html import escape as h
    return re.sub(r"<title>.*?</title>", lambda m: f"<title>{h(title)}</title>",
                  html_text, count=1, flags=re.S)


_page_memo = {}
_page_memo_lock = threading.Lock()


def _memo(key, versions, build, ttl=None, token=None):
    """`build()` memoizado por `key` enquanto cada objeto de `versions` for O
    MESMO (por identidade — os grafos do catálogo são trocados a cada
    gravação; weakref pra o memo não segurar um snapshot velho na memória),
    `token` for igual (a geração do resumo de mídia) e, com `ttl`, por no
    máximo `ttl` segundos. Chaves fixas (uma por página agregada), nunca por
    recurso."""
    now = time.monotonic()
    with _page_memo_lock:
        hit = _page_memo.get(key)
        if (hit is not None and len(hit[0]) == len(versions)
                and all(r() is v for r, v in zip(hit[0], versions))
                and hit[3] == token
                and (ttl is None or now - hit[2] < ttl)):
            return hit[1]
    value = build()
    with _page_memo_lock:
        _page_memo[key] = ([weakref.ref(v) for v in versions], value, now, token)
    return value


# ── Descoberta pra agentes (RFC 8288 / RFC 9727 §3) ─────────────────────────
# Link header nas páginas (HTML e Markdown) apontando pros recursos legíveis
# por máquina: o catálogo de APIs (/.well-known/api-catalog, linkset RFC 9264),
# a descrição OpenAPI (service-desc, web/openapi.json — mantido à mão), o guia
# llms.txt (service-doc), o manifesto VoID dos dumps (describedby) e o feed
# RSS (alternate). Referências relativas — resolvem contra a URL da resposta,
# então valem em qualquer host self-hosted. É o equivalente na origem da
# Transform Rule que a Cloudflare sugere.
_DISCOVERY_LINK = ", ".join((
    '</.well-known/api-catalog>; rel="api-catalog"',
    '</openapi.json>; rel="service-desc"; type="application/json"',
    '</llms.txt>; rel="service-doc"; type="text/plain"',
    '</data/data_graphs.ttl>; rel="describedby"; type="text/turtle"',
    '</feed.xml>; rel="alternate"; type="application/rss+xml"',
))


@app.after_request
def _discovery_links(resp):
    """Anexa o Link de descoberta a toda página 200 (HTML/Markdown) — inclusive
    a home, que é onde a RFC 9727 manda o cliente olhar. `add`, não `set`:
    preserva um Link que o handler já tenha posto."""
    if (request.method == "GET" and resp.status_code == 200
            and resp.mimetype in ("text/html", "text/markdown")):
        resp.headers.add("Link", _DISCOVERY_LINK)
        if resp.mimetype == "text/html":
            # A mesma URL em Markdown limpo (toda página HTML negocia).
            from urllib.parse import quote
            resp.headers.add(
                "Link", f'<{quote(request.path)}?format=md>; rel="alternate"; '
                        'type="text/markdown"')
    return resp


@app.get("/.well-known/api-catalog")
def api_catalog():
    """Catálogo de APIs (RFC 9727): um linkset JSON (RFC 9264) com uma entrada
    por "API" publicada aqui — a HTTP do amora (OpenAPI + llms.txt + /health)
    e o Linked Data em id.pedalhidrografi.co (VoID + vocabulário). Hrefs
    absolutos em SITE_URL, como o formato pede."""
    catalog = {"linkset": [
        {
            "anchor": SITE_URL,
            "service-desc": [{"href": f"{SITE_URL}openapi.json",
                              "type": "application/json",
                              "title": "OpenAPI 3.1 — API HTTP do amora (leitura)"}],
            "service-doc": [{"href": f"{SITE_URL}llms.txt",
                             "type": "text/plain",
                             "title": "llms.txt — guia do site pra agentes"}],
            "status": [{"href": f"{SITE_URL}health"}],
        },
        {
            "anchor": "https://id.pedalhidrografi.co/",
            "service-doc": [{"href": f"{SITE_URL}llms.txt",
                             "type": "text/plain"}],
            "describedby": [
                {"href": f"{SITE_URL}data/data_graphs.ttl", "type": "text/turtle",
                 "title": "Manifesto VoID — todos os dumps RDF"},
                {"href": f"{SITE_URL}terms", "type": "text/turtle",
                 "title": "Vocabulário ph: (ontology.ttl)"},
            ],
        },
    ]}
    body = json.dumps(catalog, ensure_ascii=False, indent=2)
    return _conditional(Response(body, mimetype="application/linkset+json",
                                 headers={"Cache-Control": "public, max-age=3600"}))


def _resource_slice_ttl(subject_iri, *dump_keys):
    """Turtle descrevendo `subject_iri`: suas triples + os nós derivados
    `<iri>_*` (geo/hash/route) + a closure de 1 nível dos objetos bnode (geo/hash
    legados). Referências a IRIs nomeadas (pessoas, passeios, edições) ficam como
    referência — cada uma dereferencia por conta própria. Lê os dumps dados
    (bucket-first). Devolve turtle str, ou None se o sujeito não tem triples."""
    v = _load_validator()
    Graph = v["Graph"]
    from rdflib import URIRef, BNode
    # Snapshot da união em memória (os dump_keys são sempre CATALOG_DUMPS e a
    # fatia é por sujeito, então a união dá o mesmo resultado — sem re-parsear
    # dumps por request).
    cat = _load_catalog()
    subj = URIRef(subject_iri)
    roots = {subj} | _derived_subjects(cat, subj)
    out = Graph()
    for pfx, ns in (("ph", PH_NS), ("phd", PHD_NS), ("pes", PES_NS),
                    ("schema", SCHEMA_NS), ("dcterms", "http://purl.org/dc/terms/"),
                    ("prov", "http://www.w3.org/ns/prov#"), ("pav", "http://purl.org/pav/"),
                    ("nfo", "http://www.semanticdesktop.org/ontologies/2007/03/22/nfo#"),
                    ("exif", "http://www.w3.org/2003/12/exif/ns#"),
                    ("rdfs", "http://www.w3.org/2000/01/rdf-schema#")):
        out.bind(pfx, ns)
    seen = set()
    for r in roots:
        for s, p, o in cat.triples((r, None, None)):
            out.add((s, p, o))
            if isinstance(o, BNode) and o not in seen:   # closure só p/ bnodes
                seen.add(o)
                for t in cat.triples((o, None, None)):
                    out.add(t)
    if len(out) == 0:
        return None
    return out.serialize(format="turtle")


def _route_new_persons(graph):
    """Move definições de schema:Person do `graph` (fragmento de tour/mídia sendo
    persistido) pra identities.ttl (upsert), deixando o `graph` sem pessoas.

    Pós-split, pessoas vivem SÓ em identities.ttl; tours.ttl/images.ttl apenas as
    referenciam. Quando um cadastro de passeio ou upload de mídia declara uma
    pessoa NOVA inline (Tom Select create-on-the-fly), esta função a desvia pro
    arquivo certo — senão a pessoa vazaria de volta pro catálogo de mídia/passeio
    e recriaria o problema de definição duplicada. Referências (posição de
    objeto) não são tocadas; só definições (sujeito `a schema:Person`)."""
    from rdflib import URIRef
    RDFT = URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#type")
    person_cls = (URIRef(SCHEMA_NS + "Person"), URIRef("http://schema.org/Person"))
    persons = set()
    for c in person_cls:
        persons |= set(graph.subjects(RDFT, c))
    if not persons:
        return
    with _mutating("identities.ttl") as idg:
        for p in persons:
            _purge_subject(idg, p)   # upsert: limpa def anterior (pessoas não têm derivados)
            for t in list(graph.triples((p, None, None))):
                idg.add(t)
                graph.remove(t)


def _route_new_collections(graph):
    """Move definições de schema:Collection (listas/álbuns) do `graph` pra
    lists.ttl (upsert), deixando o `graph` de mídia sem Collections.

    Pós-split as listas vivem SÓ em lists.ttl; images.ttl só as referencia via
    schema:isPartOf. Quando um upload/edição de mídia declara uma lista NOVA
    inline (create-on-the-fly na galeria/form), esta função a desvia pro arquivo
    certo — mesma mecânica de [_route_new_persons]. Só definições (sujeito
    `a schema:Collection`) são movidas; referências (isPartOf) ficam."""
    from rdflib import URIRef
    RDFT = URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#type")
    coll_cls = (URIRef(SCHEMA_NS + "Collection"), URIRef("http://schema.org/Collection"))
    colls = set()
    for c in coll_cls:
        colls |= set(graph.subjects(RDFT, c))
    if not colls:
        return
    with _mutating("lists.ttl") as lg:
        for li in colls:
            _purge_subject(lg, li)   # upsert: substitui def anterior (listas não têm derivados)
            for t in list(graph.triples((li, None, None))):
                lg.add(t)
                graph.remove(t)


PROV_GEN_URI = "http://www.w3.org/ns/prov#generated"


def _purge_media_with_activities(catalog, media_uri):
    """Purga a mídia (+ nós derivados) e as activities ph:Upload que a geraram
    (prov:generated). Retorna nº de triples removidas."""
    from rdflib import URIRef
    n = _purge_subject(catalog, media_uri)
    for s in list(catalog.subjects(URIRef(PROV_GEN_URI), media_uri)):
        n += _purge_subject(catalog, s)
    return n


def _upsert_media(media_iri, ttl, drop_activities=False, route_persons=True):
    """Substitui as triples da mídia (sujeito + nós derivados) em images.ttl
    pelo `ttl` recebido; os blobs não são tocados. `drop_activities` purga
    também as ph:Upload que a geraram (o upload traz a activity nova no próprio
    `ttl`; a edição de metadados preserva a antiga). Pessoas novas inline
    (autora criada on-the-fly) vão pra identities.ttl se `route_persons`;
    schema:Collection novas inline, sempre pra lists.ttl."""
    from rdflib import URIRef
    media_uri = URIRef(media_iri)
    # Parse do fragmento ANTES de tocar o grafo vivo: um TTL malformado não
    # pode deixar o catálogo em memória meio-purgado.
    incoming = _load_validator()["Graph"]().parse(data=ttl, format="turtle")
    with _mutating("images.ttl") as catalog:
        if drop_activities:
            _purge_media_with_activities(catalog, media_uri)
        else:
            _purge_subject(catalog, media_uri)
        catalog += incoming
        if route_persons:
            _route_new_persons(catalog)
        _route_new_collections(catalog)


def remove_image_from_uploads(phash):
    """Remove triples da imagem + da sua activity de envio. Retorna nº de triples."""
    from rdflib import URIRef
    with _mutating("images.ttl") as catalog:
        return _purge_media_with_activities(catalog, URIRef(MED_NS + phash))


# ── Media metadata patch (edição, sem blobs) ─────────────────────────────
# Análogo ao synthesize_tour_patch, mas pra med:<hash> (foto ou vídeo) em
# images.ttl. Usado por /update-image e /update-video (edição de metadados +
# listas pelo popup e pelo modo de edição do form) — NÃO toca nos blobs nem
# regenera a activity ph:Upload (sujeito à parte, preservado).
def synthesize_media_patch(media_iri, patch_ttl, remove_preds):
    """Transforma um patch por-predicado (só os predicados afirmados no patch
    sobre a mídia + os listados em `remove_preds`) no documento full-replace
    equivalente. O estado atual da mídia em images.ttl é copiado verbatim; os
    predicados a substituir (e a closure `<iri>_*` dos objetos derivados
    descartados) são removidos; o patch inteiro é somado (inclusive sujeitos
    auxiliares novos, ex.: schema:Collection inline). SHACL valida o ESTADO
    FINAL. Retorna o TTL sintetizado."""
    v = _load_validator()
    Graph = v["Graph"]
    from rdflib import URIRef
    media_uri = URIRef(media_iri)
    patch = Graph().parse(data=patch_ttl, format="turtle")
    preds_to_replace = set(patch.predicates(media_uri)) | set(remove_preds)

    result = Graph()
    from rdflib import BNode
    with _state_lock:   # leitura do grafo vivo — sob o lock (ver _dump_graph)
        catalog = _dump_graph("images.ttl")
        for subj in {media_uri} | _derived_subjects(catalog, media_uri):
            for s, p, o in catalog.triples((subj, None, None)):
                result.add((s, p, o))
                # Copia também a closure de 1 nível dos objetos bnode (geo/hash
                # antigos ainda são bnodes na maioria das mídias). Sem isso, um
                # predicado NÃO substituído (ex.: schema:locationCreated) ficaria
                # apontando pra um bnode sem triples → SHACL sh:class falharia.
                if isinstance(o, BNode):
                    for s2, p2, o2 in catalog.triples((o, None, None)):
                        result.add((s2, p2, o2))

    for p in preds_to_replace:
        for o in list(result.objects(media_uri, p)):
            result.remove((media_uri, p, o))
            if isinstance(o, URIRef) and str(o).startswith(str(media_uri) + "_"):
                _purge_subject(result, o)
    for triple in patch:
        result.add(triple)
    return result.serialize(format="turtle")


# ── Tour upserts ─────────────────────────────────────────────────────────
# Mesma mecânica de validação/merge das imagens, mas pra pas:<slug>
# e gravando em tours.ttl em vez de images.ttl. Pra dar suporte ao form
# upload_tour.html, que cria/edita 1 tour por vez.

def _single_tour_id(data):
    """Acha exatamente 1 ph:Tour no graph `data` e devolve (tour_id, errors).

    `tour_id` é o sufixo após `pas:` (o slug do passeio). Compartilhado entre a
    validação e a síntese de patch (que precisa do ID antes de montar o resultado).
    """
    from rdflib import URIRef
    RDFT = URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#type")
    tours = list(data.subjects(RDFT, URIRef(PH_NS + "Tour")))
    if len(tours) != 1:
        return None, [
            f"TTL deve conter exatamente 1 ph:Tour (achou {len(tours)})"
        ]
    tour_iri = str(tours[0])
    if not tour_iri.startswith(PAS_NS):
        return None, [
            f"IRI do Tour deve começar com pas: (atual: {tour_iri})"
        ]
    tour_id = tour_iri[len(PAS_NS):]
    if not tour_id:
        return None, ["IRI do Tour vazio"]
    # Mesmo charset que delete_tour exige. Sem isso, um IRI completo tipo
    # <https://id.pedalhidrografi.co/passeio/../x> passa (a forma full-IRI
    # aceita "/" e "."), e o tour_id vira componente de path no store
    # (tour_assets/<id>/...) — traversal pra qualquer lugar sob web/ — além
    # de criar tours que o delete-tour depois recusa. `_` é REJEITADO: é o
    # separador dos nós derivados (pas:<slug>_route), então um slug com `_`
    # colidiria com um irmão derivado na hora do purge.
    if not all(c.isalnum() or c == "-" for c in tour_id):
        return None, [
            f"tour_id inválido (apenas [A-Za-z0-9-], sem '_'): {tour_id!r}"
        ]
    return tour_id, []


def validate_tour_ttl(ttl_text):
    """Verifica que o TTL contém exatamente 1 ph:Tour e satisfaz TourShape.

    Retorna (ok, tour_id, errors). `tour_id` é o slug (sufixo após `pas:`).
    """
    v = _load_validator()
    from rdflib import URIRef
    data = v["Graph"]().parse(data=ttl_text, format="turtle")

    tour_id, id_errors = _single_tour_id(data)
    if tour_id is None:
        return False, None, id_errors

    # Mescla com ontology + catálogo (excluindo o próprio tour + seus nós
    # derivados pra evitar cardinalidade falsa por sobreposição de re-upload).
    tour_uri = URIRef(PAS_NS + tour_id)
    catalog = _load_catalog()
    exclude = {tour_uri} | _derived_subjects(catalog, tour_uri)
    # Além dos tipos dos nós referenciados, as arestas ph:inSeriesEdition dos
    # OUTROS passeios que apontam pras edições deste (SeriesEditionShape:
    # exatamente um passeio por edição).
    own_subjects = set(data.subjects())
    merged = _validation_universe(
        data, catalog, exclude, own_subjects,
        inverse_preds=(URIRef(PH_NS + "inSeriesEdition"),))

    errors = _shacl_errors(v, merged, own_subjects)
    return not errors, tour_id, errors


def upsert_tour_in_tours_ttl(tour_ttl, tour_id):
    """Mescla os blocos do tour novo em tours.ttl, sobrescrevendo qualquer
    dado prévio para o mesmo tour IRI. Mantém pessoas/associações antigas
    intactas (não cleanup orfanizados — git history preserva)."""
    v = _load_validator()
    Graph = v["Graph"]
    from rdflib import URIRef
    tour_iri = URIRef(PAS_NS + tour_id)
    incoming = Graph().parse(data=tour_ttl, format="turtle")
    with _mutating("tours.ttl") as catalog:
        _purge_subject(catalog, tour_iri)
        # Mescla os novos blocos (tour + eventual associação/pessoa nova).
        catalog += incoming
        # Desvia pessoas novas (participante/autora criada on-the-fly) pra
        # identities.ttl — tours.ttl só referencia pessoas, não as define.
        _route_new_persons(catalog)


# Prefixos aceitos no campo `remove` do mode=patch (CURIEs → IRIs).
TOUR_PATCH_PREFIXES = {
    "ph":      PH_NS,
    "phd":     PHD_NS,
    "schema":  "https://schema.org/",
    "dcterms": "http://purl.org/dc/terms/",
    "dct":     "http://purl.org/dc/terms/",
    "prov":    "http://www.w3.org/ns/prov#",
    "pav":     "http://purl.org/pav/",
    "qudt":    "http://qudt.org/schema/qudt/",
    "exif":    "http://www.w3.org/2003/12/exif/ns#",
}


def _expand_remove_preds(remove_field):
    """Expande o form field `remove` ("ph:departedAt,dcterms:description")
    num set de URIRefs. Aceita CURIEs dos prefixos conhecidos ou IRIs
    completas; `schema:` expande pras formas https E http (catálogos antigos
    podem carregar qualquer uma). Levanta ValueError em token inválido."""
    from rdflib import URIRef
    preds = set()
    for tok in (remove_field or "").split(","):
        tok = tok.strip()
        if not tok:
            continue
        if tok.startswith("http://") or tok.startswith("https://"):
            preds.add(URIRef(tok))
            continue
        pfx, sep, local = tok.partition(":")
        ns = TOUR_PATCH_PREFIXES.get(pfx)
        if not sep or ns is None or not local:
            raise ValueError(f"predicado inválido em remove: {tok!r}")
        preds.add(URIRef(ns + local))
        if pfx == "schema":
            preds.add(URIRef("http://schema.org/" + local))
    return preds


def synthesize_tour_patch(patch_ttl, remove_preds, replace_image=False):
    """Transforma um patch (mode=patch) no documento full-replace equivalente.

    Merge-patch por predicado: cada predicado afirmado no patch sobre o tour
    (ou listado em `remove_preds`) substitui os triples existentes desse
    predicado — incluindo a closure de bnodes dos objetos descartados (um
    ph:energyEstimate antigo não deixa órfãos). Todo o resto do tour atual é
    copiado verbatim pro documento sintetizado, então clientes não precisam
    round-tripar predicados que não conhecem. Sujeitos auxiliares do patch
    (pessoas/assocs/séries novas) passam adiante intactos, como no replace.

    `replace_image=True` (announcement novo no request) descarta também o
    schema:image atual, pro handler injetar a URL fresca do upload.

    O resultado segue o pipeline normal (validate_tour_ttl → upsert →
    route-sync), ou seja, o SHACL valida o ESTADO FINAL do tour.

    Retorna (tour_id, result_ttl). Levanta ValueError se o patch não contém
    exatamente 1 ph:Tour com IRI pas:<slug> válido.
    """
    v = _load_validator()
    Graph = v["Graph"]
    from rdflib import URIRef

    patch = Graph().parse(data=patch_ttl, format="turtle")
    tour_id, errors = _single_tour_id(patch)
    if tour_id is None:
        raise ValueError("; ".join(errors))
    tour_uri = URIRef(PAS_NS + tour_id)

    preds_to_replace = set(patch.predicates(tour_uri)) | set(remove_preds)
    if replace_image:
        preds_to_replace.add(URIRef("https://schema.org/image"))
        preds_to_replace.add(URIRef("http://schema.org/image"))

    # Estado atual do tour (subject + nós derivados energy/measured/route) em
    # tours.ttl, copiado verbatim pro documento sintetizado.
    result = Graph()
    with _state_lock:   # leitura do grafo vivo — sob o lock (ver _dump_graph)
        catalog = _dump_graph("tours.ttl")
        for subj in {tour_uri} | _derived_subjects(catalog, tour_uri):
            for s, p, o in catalog.triples((subj, None, None)):
                result.add((s, p, o))

    # Substituição por predicado: tira (tour, p, *) + as triples do nó
    # derivado que esse predicado apontava, depois soma o patch inteiro.
    for p in preds_to_replace:
        for o in list(result.objects(tour_uri, p)):
            result.remove((tour_uri, p, o))
            if isinstance(o, URIRef) and str(o).startswith(str(tour_uri) + "_"):
                _purge_subject(result, o)
    for triple in patch:
        result.add(triple)
    return tour_id, result.serialize(format="turtle")


def remove_tour_from_tours_ttl(tour_id):
    """Remove o tour (e bnodes alcançáveis) do tours.ttl. Não toca em pessoas
    nem associações — git history preserva e elas podem ser referenciadas
    por outros tours. Retorna nº de triples removidos."""
    from rdflib import URIRef
    tour_iri = URIRef(PAS_NS + tour_id)
    with _mutating("tours.ttl") as catalog:
        n = _purge_subject(catalog, tour_iri)
    return n


# ── routes.json (geometria pré-bakada) ───────────────────────────────────
# Atualização incremental: um upload/edit de tour faz upsert da rota daquele
# passeio; um delete (ou edit que tira o linkRoute) remove a entrada. O fetch
# da geometria no RideWithGPS NÃO roda sob o lock global — só o read-modify-
# write do JSON é serializado. Assim um POST /upload-tour não trava uploads de
# fotos concorrentes durante os (até 60 s de) IO de rede.
def _load_routes_payload():
    """Lê routes.json — bucket-first, arquivo bakeado como seed/fallback.

    Devolve o dict `{generatedAt, source, routes:[...]}`. AUSENTE em ambos
    os lugares → payload vazio válido (seed). CORROMPIDO/formato inesperado
    → levanta — coagir pra vazio aqui faria o próximo upsert PERSISTIR o
    catálogo zerado (data loss silencioso); melhor falhar o sync (que é
    best-effort no caller) e deixar o catálogo intacto pra diagnóstico.
    """
    text = STORE.read_text(KEY_ROUTES)
    if text is None:
        baked = WEB / "routes.json"
        if baked.exists() and baked.stat().st_size > 0:
            text = baked.read_text(encoding="utf-8")
    if not text:
        return {"routes": []}
    data = json.loads(text)
    if not isinstance(data, dict) or not isinstance(data.get("routes"), list):
        raise ValueError("routes.json com formato inesperado (sem lista 'routes')")
    return data


def _write_routes_payload(routes):
    """Persiste a lista de entradas (ordenada por data desc, como o build-
    routes.py), regravando metadados do envelope. Sob `_state_lock` pelo
    caller."""
    routes = sorted(routes, key=lambda e: e.get("dateMs") or 0, reverse=True)
    payload = {
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "source": {"file": "web/data/tours.ttl", "updatedBy": "backend/upload-tour"},
        "routes": routes,
    }
    STORE.write_text(
        KEY_ROUTES,
        json.dumps(payload, indent=2, ensure_ascii=False),
        content_type="application/json; charset=utf-8",
    )


def _current_tour_route_id(tour_id):
    """Lê o tours.ttl VIGENTE e devolve o id da rota do tour (id RWGPS ou
    slug de rota salva do amora) — ou None se o tour não existe ou não tem
    `ph:linkRoute` reconhecido. Usado pra re-checar, sob o
    lock, que o estado não mudou durante o fetch de geometria fora do lock
    (TOCTOU: um delete-tour ou re-edit concorrente durante os até ~120 s de
    IO de rede não pode ser ressuscitado/sobrescrito por um upsert cego)."""
    import rwgps
    from rdflib import URIRef as _URIRef
    try:
        # _tours_graph: tours+identities, cacheado por digest do texto — só
        # re-parseia depois de um commit (era um parse de 280 KB por chamada).
        meta = rwgps.tour_entry_from_graph(_tours_graph(), _URIRef(PAS_NS + tour_id))
    except Exception:  # noqa: BLE001
        return None
    return meta["id"] if meta else None


def _sync_tour_route(tour_id):
    """Sincroniza a entrada de routes.json do tour `tour_id` com o estado atual.

    • Se o tour (no tours.ttl persistido) tem `ph:linkRoute` → RideWithGPS:
      busca a geometria (fora do lock) e faz upsert da entrada (keyed por
      tourIri).
    • `ph:linkRoute` → rota salva do próprio amora (/route/<slug>): a
      geometria vem do saved_routes.json local (sem rede) — e, ao contrário
      do RWGPS, é MUTÁVEL (re-salvar a rota no editor muda o traçado), então
      o curto-circuito de cache de geometria não se aplica: recalcula sempre
      (barato) e o guard `old == entry` evita reescritas sem mudança.
    • Senão (sem linkRoute): remove qualquer entrada existente daquele tour.

    Lê o CATÁLOGO persistido, não o TTL postado: a entrada precisa resolver
    `ph:inSeriesEdition` → assoc → `ph:inEventSeries`/`ph:sequenceInSeries`
    (a numeração de série da sidebar), e os sujeitos `phd:assoc_*` moram fora
    do fragmento do tour — um doc sintetizado pelo mode=patch (e qualquer
    fragmento que referencie assocs já existentes) não os carrega; parsear só
    o fragmento zerava o `number` da entrada. Roda depois do upsert, então o
    catálogo é a fonte da verdade.

    Best-effort: o caller (upload_tour) envolve a chamada em try/except — o
    tour já foi salvo no tours.ttl; uma falha aqui só significa que a
    geometria não entrou (re-rodar build-routes.py conserta). Retorna um
    dict de status pro handler reportar ao form.
    """
    import rwgps
    from rdflib import URIRef as _URIRef

    tour_iri = PAS_NS + tour_id
    try:
        meta = rwgps.tour_entry_from_graph(_tours_graph(), _URIRef(tour_iri))
    except Exception as e:  # noqa: BLE001
        return {"status": "error", "error": f"parse: {e}"}

    # Sem rota RWGPS → garante que a entrada não fica órfã no JSON.
    if meta is None:
        with _state_lock:
            if _current_tour_route_id(tour_id) is not None:
                # Outro edit concorrente (re)adicionou um linkRoute depois
                # deste request; deixa o sync DELE mandar.
                return {"status": "stale"}
            payload = _load_routes_payload()
            before = len(payload["routes"])
            payload["routes"] = [r for r in payload["routes"] if r.get("tourIri") != tour_iri]
            removed = before - len(payload["routes"])
            if removed:
                _write_routes_payload(payload["routes"])
        return {"status": "removed" if removed else "absent"}

    # A geometria já está em routes.json, pra ESTA mesma rota? Então não busca
    # de novo. Traçado de rota é imutável na prática (o próprio código abaixo
    # já apostava nisso ao preservar a geometria antiga quando o fetch falha),
    # enquanto os METADADOS da entrada (título, data, numeração de série) sim
    # mudam a cada patch — e são recalculados do catálogo, de graça.
    #
    # Sem esse curto-circuito, todo patch de qualquer predicado puxava um GPX
    # inteiro do RideWithGPS. Passes em lote (audit-captura.py --sync: 87
    # passeios) e o backfill de gravações (~40) viravam ~130 fetches inúteis,
    # cada um seguido de um rewrite do routes.json de 2 MB — e como o bucket
    # tem Object Versioning, cada rewrite deixa uma geração noncurrent parada
    # por 90 dias. Pra forçar a rebusca da geometria: scripts/build-routes.py.
    cached = None
    if meta.get("provider") != "amora":   # geometria amora é mutável — sem cache
        with _state_lock:
            _p = _load_routes_payload()
            _old = next((r for r in _p["routes"] if r.get("tourIri") == tour_iri), None)
            if _old and _old.get("id") == meta["id"] and _old.get("latlngs"):
                cached = {"latlngs": _old["latlngs"], "pois": _old.get("pois") or []}

    if cached is not None:
        entry = {**meta, **cached}
    elif meta.get("provider") == "amora":
        # Geometria local: estado da rota salva (share format) do catálogo.
        _rid, saved = _find_saved_route(meta["id"])
        state = saved.get("state") if isinstance(saved, dict) else None
        entry = rwgps.build_route_entry(meta, amora_state=state)
    else:
        # Fetch da geometria FORA do lock (IO de rede, pode demorar).
        entry = rwgps.build_route_entry(meta)

    with _state_lock:
        # Re-checa sob o lock: o tour ainda existe e ainda aponta pra MESMA
        # rota? Se não (deletado ou re-editado durante o fetch), descarta —
        # o estado vigente já foi/será sincronizado por quem o mudou.
        if _current_tour_route_id(tour_id) != entry["id"]:
            return {"status": "stale", "rwgpsId": entry["id"]}
        payload = _load_routes_payload()
        old = next((r for r in payload["routes"] if r.get("tourIri") == tour_iri), None)
        # Fetch falhou mas a entrada antiga tem geometria DA MESMA rota →
        # preserva (metadados novos, latlngs/pois antigos). Clobberar com
        # null fazia a rota sumir do mapa a cada save com o RWGPS fora do
        # ar / sem credenciais. Geometria de rota é quase imutável; se um
        # dia precisar forçar, scripts/build-routes.py rebuilda do zero.
        kept = False
        if (not entry.get("latlngs") and old and old.get("latlngs")
                and old.get("id") == entry["id"]):
            entry["latlngs"] = old["latlngs"]
            entry["pois"] = old.get("pois") or []
            kept = True
        # Entrada idêntica à que já está lá → não reescreve. routes.json tem
        # ~2 MB e cada escrita cria uma geração noncurrent no bucket (Object
        # Versioning), que fica ocupando espaço por 90 dias. Um patch que não
        # mexe na rota não tem por que deixar rastro.
        if old == entry:
            return {"status": "unchanged", "rwgpsId": entry["id"]}
        payload["routes"] = [r for r in payload["routes"] if r.get("tourIri") != tour_iri]
        payload["routes"].append(entry)
        _write_routes_payload(payload["routes"])

    prov = entry.get("provider") or "rwgps"
    if kept:
        return {"status": "fetch_failed", "rwgpsId": entry["id"], "provider": prov,
                "error": entry.get("error"), "kept": True}
    if entry.get("latlngs"):
        return {"status": "ok", "rwgpsId": entry["id"], "provider": prov,
                "points": len(entry["latlngs"])}
    return {"status": "fetch_failed", "rwgpsId": entry["id"], "provider": prov,
            "error": entry.get("error")}


def _remove_tour_route(tour_id):
    """Remove a entrada de routes.json do tour (chamado no delete-tour).
    Retorna nº de entradas removidas. Sob lock curto (sem IO de rede)."""
    tour_iri = PAS_NS + tour_id
    with _state_lock:
        payload = _load_routes_payload()
        before = len(payload["routes"])
        payload["routes"] = [r for r in payload["routes"] if r.get("tourIri") != tour_iri]
        removed = before - len(payload["routes"])
        if removed:
            _write_routes_payload(payload["routes"])
    return removed


def _resync_amora_route_tours(slug):
    """Re-sincroniza as entradas de routes.json dos tours cujo `ph:linkRoute`
    aponta pra rota salva `slug` do próprio amora. Chamado (best-effort) pelo
    /save-route: ao contrário do RWGPS, o traçado de uma rota salva MUDA
    quando alguém re-salva no editor — sem isto, o mapa mostraria a geometria
    velha até o próximo edit do passeio. Sem IO de rede (geometria local);
    devolve o nº de tours re-sincronizados."""
    import rwgps
    try:
        g = _tours_graph()
    except Exception:  # noqa: BLE001
        return 0
    from rdflib import Namespace
    PH_ = Namespace(PH_NS)
    SCHEMA_ = Namespace("https://schema.org/")
    n = 0
    for ref in set(g.objects(None, PH_.linkRoute)):
        for url in g.objects(ref, SCHEMA_.url):
            if rwgps.extract_amora_slug(str(url)) != slug:
                continue
            for tour in g.subjects(PH_.linkRoute, ref):
                tour_iri = str(tour)
                if not tour_iri.startswith(PAS_NS):
                    continue
                try:
                    r = _sync_tour_route(tour_iri[len(PAS_NS):])
                    if r.get("status") in ("ok", "unchanged"):
                        n += 1
                except Exception as e:  # noqa: BLE001
                    print(f"[save-route] resync do tour {tour_iri} falhou: {e}")
    return n


# ── Rotas ────────────────────────────────────────────────────────────────
@app.get("/health")
def health():
    return "ok\n"


@app.get("/config.json")
def public_config():
    """O que a página precisa saber do ambiente. A chave da CARTO (mapas de fundo
    Positron e Voyager) é pública por natureza: vai no endereço de cada telha, e
    quem a protege é a lista de domínios no painel deles. Nada secreto entra aqui."""
    resp = jsonify(cartoKey=os.environ.get("CARTO_API_KEY", "").strip() or None)
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.post("/reload")
def reload_caches():
    """Invalida os caches do validador (shapes/ontology) e do catálogo
    (uploads, tours). Chame após mexer manualmente em qualquer TTL no
    bucket pra forçar a próxima requisição a re-ler do GCS.

    Sem auth — quem alcança o servidor é de confiança (mesma política
    do resto da API). Restrinja na borda (Cloudflare Worker / Access)
    se isso deixar de valer.

    Em Cloud Run com múltiplas instâncias, isto só invalida o cache
    *desta* instância. Pra forçar todas as instâncias a recarregar,
    role um novo deploy ou:
       gcloud run services update-traffic phidro --to-latest \\
         --region=southamerica-east1 --project=pedal-hidrografico
    (Touchar o traffic recria todas as instâncias.)"""
    global _validator
    _validator = None
    _reset_dump_caches()
    return jsonify(ok=True, reloaded=["validator", "catalog"])


@app.get("/")
@app.get("/index.html")
def index():
    """index.html — deep links por passeio (?tour=<id>) 303am pro endereço
    canônico /passeio/<slug legível ou slug8>, onde mora o SSR (ver
    tour_page). Ids numéricos legados resolvem pelo tour-iri-map.

    Também registrado em /index.html: a Cloudflare reescreve `/` → `/index.html`
    antes do worker, então o deep link /?tour= chega na origem como
    /index.html?tour= — sem esta rota, cairia no static file (sem alias).
    (E quando a CF come a query string, o cliente resolve — tryOpenTourFromQuery.)

    Best-effort: qualquer falha (catálogo corrompido, id desconhecido)
    degrada pro index estático, que é o comportamento de sempre."""
    import re
    tour_id = (request.args.get("tour") or "").strip()
    if tour_id and re.fullmatch(r"[A-Za-z0-9\-]+", tour_id):
        try:
            from rdflib import RDF, Namespace, URIRef
            by_pretty, by_id = _tour_pretty_maps()
            tid = by_pretty.get(tour_id, tour_id)
            # Continuidade (F4): ?tour=<id-numérico> antigo → slug migrado.
            legacy = _tour_iri_map().get("byOldId", {}).get(tour_id)
            if legacy:
                tid = legacy
            if (URIRef(PAS_NS + tid), RDF.type,
                    Namespace(PH_NS).Tour) in _tours_graph():
                return redirect(f"/passeio/{by_id.get(tid, tid)}", code=303)
        except Exception as e:  # noqa: BLE001
            print(f"[tour-page] alias falhou pra ?tour={tour_id}: {e}")
    # Agente (Accept: text/markdown): o guia do site + o acervo em listas.
    if _wants_markdown(request):
        return _markdown_response(_render_home_markdown())
    # HTML: o shell do app COM o conteúdo da home pra quem não roda JS
    # (_render_home_html). Sem Vary: Accept de propósito — esta resposta é o
    # que o service worker pré-cacheia (ver _negotiated); ETag pra a
    # revalidação dele (e a do browser) virar 304.
    try:
        page = _render_home_html()
    except Exception:  # noqa: BLE001 — o conteúdo é best-effort; o app, não
        app.logger.exception("[home] conteúdo sem JS falhou; servindo o estático")
        return send_from_directory(WEB, "index.html")
    return _conditional(Response(page, mimetype="text/html",
                                 headers={"Cache-Control": "no-cache"}))


@app.get("/pessoas/<slug>")
def person_page(slug):
    """Dereferência de uma pessoa. O IRI é https://id.pedalhidrografi.co/pessoas/
    <slug> (a Cloudflare faz 303 path-preserving pra cá).

    Conneg (httpRange-14): `Accept: text/turtle` (ou `?format=ttl`) devolve as
    triples da pessoa fatiadas de identities.ttl; senão serve pessoas.html — a
    página humana, que foca a pessoa pelo slug da URL. O arquivo servido é SEMPRE
    pessoas.html (slug ignorado no servidor → sem risco de path); as URLs
    relativas do app resolvem via `<base href="/">`."""
    fmt = _negotiated_format(request)
    if fmt == "ttl":
        ttl = _resource_slice_ttl(PES_NS + slug, "identities.ttl")
        if ttl is None:
            abort(404)
        return _negotiated(Response(ttl, mimetype="text/turtle",
                                    headers={"Cache-Control": "no-cache"}))
    if fmt == "md":   # Accept: text/markdown → ficha da pessoa (ver _render_person_markdown)
        md = _render_person_markdown(slug)
        if md is None:
            abort(404)
        return _markdown_response(md)
    # HTML: pessoas.html com a ficha da pessoa já no corpo (quem não roda JS
    # lê; a página a troca pelo cartão vivo). Pessoa desconhecida ou falha →
    # o shell puro, como sempre.
    try:
        page = _render_person_page(slug)
    except Exception:  # noqa: BLE001
        app.logger.exception("[pessoa] conteúdo sem JS falhou pra %s", slug)
        page = None
    if page is None:
        return send_from_directory(WEB, "pessoas.html")
    return _negotiated(Response(page, mimetype="text/html",
                                headers={"Cache-Control": "no-cache"}))


def _shell_page(name, render, render_md):
    """Uma página do app servida no seu próprio .html (pessoas.html,
    imagens.html, censo.html) com o conteúdo no corpo pra quem não roda JS;
    Markdown pra agentes. Sem Vary: Accept — são URLs que o service worker
    pré-cacheia (ver _negotiated). `render` devolve None quando não dá pra
    montar o conteúdo agora; isso, ou uma falha → o arquivo estático."""
    if _wants_markdown(request):
        try:
            return _markdown_response(render_md())
        except Exception:  # noqa: BLE001
            app.logger.exception("[%s] Markdown falhou; servindo o resumo", name)
            return _markdown_response(_html_shell_markdown(name))
    try:
        page = render()
    except Exception:  # noqa: BLE001
        app.logger.exception("[%s] conteúdo sem JS falhou; servindo o estático", name)
        page = None
    if page is None:   # falhou, ou o resumo de mídia ainda não ficou pronto
        return send_from_directory(WEB, name)
    return _conditional(Response(page, mimetype="text/html",
                                 headers={"Cache-Control": "no-cache"}))


@app.get("/pessoas.html")
def people_page():
    """Índice de pessoas: pessoas.html com a lista (nome → ficha) no corpo."""
    return _shell_page("pessoas.html", _render_people_page, _render_people_markdown)


@app.get("/censo.html")
def censo_page():
    """Censo: censo.html com a tabela de métricas por passeio no corpo."""
    return _shell_page("censo.html", _render_censo_page, _render_censo_markdown)


@app.get("/imagens.html")
def gallery_page():
    """A galeria. Sem JS: o índice (álbuns + mídias por passeio) — ou, num
    link compartilhado de UMA mídia (?pick=<hash>), a ficha dela."""
    pick = (request.args.get("pick") or "").strip().lower()
    for pfx in ("image_", "video_"):
        if pick.startswith(pfx):
            pick = pick[len(pfx):]
    if _is_hash16(pick):
        return _shell_page("imagens.html",
                           lambda: _render_media_page(pick) or _render_gallery_index_page(),
                           lambda: _render_media_markdown(pick) or _render_gallery_markdown())
    return _shell_page("imagens.html", _render_gallery_index_page, _render_gallery_markdown)


def _terms_model():
    """Modelo do vocabulário ph: lido de ontology.ttl (bucket-first) — o que a
    página humana (HTML) e a de agente (Markdown) do /terms compartilham:
    título/descrição/versão da ontologia + classes e propriedades ph: com
    label, comentário, flag de deprecação e linhas de metadados (em CURIEs).
    None se o ontology.ttl não existe (o handler cai pro turtle)."""
    from rdflib import Graph, URIRef, RDF, RDFS, Namespace
    OWL = Namespace("http://www.w3.org/2002/07/owl#")
    DCT = Namespace("http://purl.org/dc/terms/")
    text = _load_dump_text("ontology.ttl")
    if not text:
        return None
    g = Graph()
    g.parse(data=text, format="turtle")
    NS = {
        "https://id.pedalhidrografi.co/terms#": "ph:",
        "https://schema.org/": "schema:", "http://schema.org/": "schema:",
        "http://www.w3.org/ns/prov#": "prov:",
        "http://purl.org/dc/terms/": "dcterms:",
        "http://www.w3.org/2001/XMLSchema#": "xsd:",
        "http://www.w3.org/2000/01/rdf-schema#": "rdfs:",
        "http://www.w3.org/2002/07/owl#": "owl:",
        "http://www.semanticdesktop.org/ontologies/2007/03/22/nfo#": "nfo:",
        "http://www.w3.org/2003/12/exif/ns#": "exif:",
        "http://purl.org/pav/": "pav:",
    }

    def curie(u):
        s = str(u)
        for full, pfx in NS.items():
            if s.startswith(full):
                return pfx + s[len(full):]
        return s

    def label(subj):
        return next((str(o) for o in g.objects(subj, RDFS.label)), None)

    def comment(subj):
        return next((str(o) for o in g.objects(subj, RDFS.comment)), None)

    def objs(subj, pred):
        return sorted(curie(o) for o in g.objects(subj, pred))

    PH = Namespace("https://id.pedalhidrografi.co/terms#")
    onto = URIRef("https://id.pedalhidrografi.co/terms")
    title = next((str(o) for o in g.objects(onto, DCT.title)), "Vocabulário ph:")
    desc = next((str(o) for o in g.objects(onto, DCT.description)), "")
    ver = next((str(o) for o in g.objects(onto, OWL.versionInfo)), "")

    def is_ph(subj):
        return isinstance(subj, URIRef) and str(subj).startswith(str(PH))
    classes = sorted((s for s in g.subjects(RDF.type, OWL.Class) if is_ph(s)), key=str)
    props = sorted(
        (s for s in set(g.subjects(RDF.type, OWL.ObjectProperty))
         | set(g.subjects(RDF.type, OWL.DatatypeProperty)) if is_ph(s)),
        key=str)

    def term(subj, extra_rows):
        dep = (subj, OWL.deprecated, None) in g \
            and next(g.objects(subj, OWL.deprecated)) \
            and str(next(g.objects(subj, OWL.deprecated))).lower() == "true"
        return {"loc": str(subj)[len(str(PH)):], "label": label(subj),
                "comment": comment(subj), "deprecated": bool(dep),
                "rows": [(k, v) for k, v in extra_rows if v]}

    prop_kind = {p: ("ObjectProperty" if (p, RDF.type, OWL.ObjectProperty) in g
                     else "DatatypeProperty") for p in props}
    return {
        "title": title, "desc": desc, "version": ver,
        "classes": [term(c, [
            ("subclasse de", ", ".join(objs(c, RDFS.subClassOf)) or None),
        ]) for c in classes],
        "props": [term(p, [
            ("tipo", prop_kind[p]),
            ("domínio", ", ".join(objs(p, RDFS.domain)) or None),
            ("imagem", ", ".join(objs(p, RDFS.range)) or None),
            ("subpropriedade de", ", ".join(objs(p, RDFS.subPropertyOf)) or None),
        ]) for p in props],
    }


def _render_terms_markdown():
    """O vocabulário ph: em Markdown (Accept: text/markdown em /terms): mesmo
    conteúdo da página humana — classes e propriedades com label, comentário e
    metadados. None se o ontology.ttl não existe."""
    m = _terms_model()
    if m is None:
        return None

    def section(t):
        head = f"### `ph:{t['loc']}`"
        if t["label"]:
            head += f" — {_md_inline(t['label'])}"
        if t["deprecated"]:
            head += " *(deprecado)*"
        out = [head, ""]
        if t["comment"]:
            out += [str(t["comment"]).strip(), ""]
        for k, v in t["rows"]:
            out.append(f"- {k}: `{v}`")
        if t["rows"]:
            out.append("")
        return out

    out = [f"# {_md_inline(m['title'])}", ""]
    if m["desc"]:
        out += [str(m["desc"]).strip(), ""]
    out.append(f"`@prefix ph: <{PH_NS}>`"
               + (f" · versão {m['version']}" if m["version"] else ""))
    out += ["",
            f"Turtle completo: [{SITE_URL}terms?format=ttl]({SITE_URL}terms?format=ttl) "
            "(ou `Accept: text/turtle` nesta URL). Cada termo dereferencia em "
            f"`{PH_NS}<Termo>`.", "",
            "## Classes", ""]
    for c in m["classes"]:
        out += section(c)
    out += ["## Propriedades", ""]
    for p in m["props"]:
        out += section(p)
    out += ["Pedal Hidrográfico · vocabulário servido de `ontology.ttl`. "
            "Reusa PROV-O, schema.org, Dublin Core, NFO, EXIF, GeoSPARQL.", ""]
    return "\n".join(out)


# Base das páginas geradas (/terms, /serie/<es>, /camadas, /rotas e a ficha de
# /route/<slug>): as letras e as cores do amora, dos mesmos arquivos que as
# páginas do site usam. Cada página acrescenta a largura do .wrap e as próprias
# regras.
_DOC_PAGE_CSS = """\
body{margin:0;background:var(--bg);color:var(--text);font-size:var(--ui-text-body);line-height:1.6;padding:0 1rem 3rem;overflow-wrap:anywhere}
.wrap{margin:0 auto}
nav{padding:1rem 0 0;font-size:var(--ui-text-label)}
header{padding:0 0 1rem;border-bottom:1px solid var(--border)}
h1{margin:1.2rem 0 .3rem;font-size:var(--ui-text-hero)}
h2{margin:2rem 0 .4rem;font-size:var(--ui-text-lead)}
code{background:var(--surface);padding:.08em .35em;border-radius:4px}
a{color:var(--accent)}
a:hover{color:var(--accent-hover)}
p{margin:.35rem 0 .5rem}
.lede{color:var(--muted)}
footer{margin-top:2.5rem;padding-top:1rem;border-top:1px solid var(--border);color:var(--muted);font-size:var(--ui-text-small)}"""
_DOC_PAGE_LINKS = """\
<link rel="stylesheet" href="/fonts/fonts.css">
<link rel="stylesheet" href="/lib/tokens.css">
<link rel="stylesheet" href="/lib/page.css">
<link rel="icon" href="/icon.svg" type="image/svg+xml">"""
_DOC_PAGE_NAV = '<nav><a href="/">← amora, o mapa do Pedal Hidrográfico</a></nav>'
_DOC_PAGE_FOOTER = """\
<footer><a href="/">Mapa</a> · <a href="/memoria">Memória Hidrográfica</a> ·
<a href="/rotas">Rotas</a> · <a href="/camadas">Camadas</a> ·
<a href="/llms.txt">llms.txt</a> · <a href="https://pedalhidrografi.co/">Pedal Hidrográfico</a></footer>"""


def _date_short_pt(v):
    """"6 set 2026", do dia gravado (o literal já está no horário de São
    Paulo) — a mesma forma curta do fmtDateShort do site."""
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})", str(v or ""))
    if not m or not 1 <= int(m[2]) <= 12:
        return ""
    return f"{int(m[3])} {_MONTHS_PT[int(m[2]) - 1][:3]} {m[1]}"


def _render_terms_html():
    """Página humana do vocabulário ph: — gerada de ontology.ttl (bucket-first).
    Cada termo ganha um âncora = seu localname, então o fragmento do IRI
    (id.pedalhidrografi.co/terms#StillImage) rola até a definição certa depois
    do 303 pra cá. Best-effort: se o ontology.ttl não parsear, devolve None e o
    handler cai pro turtle."""
    m = _terms_model()
    if m is None:
        return None
    title, desc, ver = m["title"], m["desc"], m["version"]

    def esc(s):
        return (str(s).replace("&", "&amp;").replace("<", "&lt;")
                .replace(">", "&gt;").replace('"', "&quot;"))

    def term_card(t):
        loc, lab, com = t["loc"], t["label"], t["comment"]
        rows = "".join(
            f'<div class="row"><span class="k">{esc(k)}</span>'
            f'<span class="v">{esc(v)}</span></div>'
            for k, v in t["rows"])
        badge = ' <span class="dep">deprecado</span>' if t["deprecated"] else ""
        return (
            f'<section id="{esc(loc)}" class="term">'
            f'<h3><code>ph:{esc(loc)}</code>{" — " + esc(lab) if lab else ""}{badge}</h3>'
            f'{f"<p>{esc(com)}</p>" if com else ""}'
            f'<div class="meta">{rows}</div></section>')

    class_html = "".join(term_card(c) for c in m["classes"])
    prop_html = "".join(term_card(p) for p in m["props"])

    return f"""<!doctype html><html lang="pt"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(title)}</title>
{_DOC_PAGE_LINKS}
<style>
{_DOC_PAGE_CSS}
.wrap{{max-width:820px}}
h3{{margin:0 0 .35rem;font-size:var(--ui-text-body)}}
h3 code{{font-size:inherit;font-weight:600}}
.term{{padding:.9rem 0;border-bottom:1px solid var(--border);scroll-margin-top:1rem}}
.term:target{{background:var(--panel);box-shadow:-4px 0 0 var(--accent)}}
.meta{{display:flex;flex-direction:column;gap:.15rem;margin-top:.3rem}}
.row{{display:flex;flex-wrap:wrap;gap:0 .5rem;font-size:var(--ui-text-label)}}
.k{{color:var(--muted);min-width:9.5rem;flex:0 0 auto}}
.v{{font-family:var(--ui-font-data);font-size:var(--ui-text-small);flex:1 1 14rem;min-width:0}}
.dep{{color:var(--err);font:600 var(--ui-text-small) var(--ui-font-text);border:1px solid currentColor;border-radius:4px;padding:.05em .4em;vertical-align:middle}}
</style></head><body><div class="wrap">
{_DOC_PAGE_NAV}
<header>
<h1>{esc(title)}</h1>
<p class="lede">{esc(desc)}</p>
<p class="lede"><code>@prefix ph: &lt;https://id.pedalhidrografi.co/terms#&gt;</code>{f" · versão {esc(ver)}" if ver else ""}</p>
<p><a href="/terms?format=ttl">Baixar em Turtle (ontology.ttl)</a></p>
</header>
<h2>Classes</h2>
{class_html}
<h2>Propriedades</h2>
{prop_html}
<p class="lede">Vocabulário servido de <code>ontology.ttl</code>.
Reusa PROV-O, schema.org, Dublin Core, NFO, EXIF, GeoSPARQL.</p>
{_DOC_PAGE_FOOTER}
</div></body></html>"""


@app.get("/levabici/<path:rest>")
def levabici_iri(rest):
    """IRIs do levabici (https://id.pedalhidrografi.co/levabici/…) moram em
    OUTRO serviço: a CF manda todo id.pedalhidrografi.co/<path> pra cá, então
    este prefixo segue adiante num 2º 303 path-preserving — o levabici faz a
    content negotiation (/empresa/<slug>, /avaliacao/<slug>, /terms)."""
    target = f"https://levabici.pedalhidrografi.co/{rest}"
    if request.query_string:
        target += "?" + request.query_string.decode("latin-1")
    return redirect(target, code=303)


@app.get("/terms")
def terms_vocab():
    """Dereferência do vocabulário ph:. O namespace é
    https://id.pedalhidrografi.co/terms# — o fragmento (#StillImage) é
    resolvido pelo cliente contra o documento inteiro (F8). Conneg:
    Accept: text/turtle (ou ?format=ttl) → ontology.ttl; senão a página humana
    gerada de ontology.ttl (com âncora por termo). Sem `#` no path — a CF já
    tira o fragmento antes do 303 pra cá."""
    fmt = _negotiated_format(request)
    if fmt == "ttl":
        text = _load_dump_text("ontology.ttl")
        if text is None:
            abort(404)
        return _negotiated(Response(text, mimetype="text/turtle",
                                    headers={"Cache-Control": "no-cache"}))
    try:
        page = _render_terms_markdown() if fmt == "md" else _render_terms_html()
    except Exception as e:  # noqa: BLE001
        print(f"[terms] render ({fmt}) falhou: {e}")
        page = None
    if page is None:  # fallback: entrega o turtle mesmo sem Accept
        text = _load_dump_text("ontology.ttl") or ""
        return _negotiated(Response(text, mimetype="text/turtle",
                                    headers={"Cache-Control": "no-cache"}))
    if fmt == "md":
        return _markdown_response(page)
    return _negotiated(Response(page, mimetype="text/html",
                                headers={"Cache-Control": "no-cache"}))


@app.get("/listas/<slug>")
def list_page(slug):
    """Dereferência de uma lista/álbum (schema:Collection). IRI:
    https://id.pedalhidrografi.co/listas/<slug> (CF 303 pra cá). Conneg:
    Accept: text/turtle (ou ?format=ttl) → a Collection (de lists.ttl) + seus
    membros como schema:hasPart (calculados de images.ttl via schema:isPartOf
    inverso); senão 303 pro álbum na galeria (/imagens/lista/<slug> — ver
    album_page; a galeria pré-seleciona a faceta Listas)."""
    list_iri = LST_NS + slug
    fmt = _negotiated_format(request)
    if fmt == "md":   # Accept: text/markdown → a lista + membros (ver _render_list_markdown)
        md = _render_list_markdown(slug)
        if md is None:
            abort(404)
        return _markdown_response(md)
    if fmt != "ttl":
        from urllib.parse import quote
        return redirect(f"/imagens/lista/{quote(slug, safe='')}", code=303)
    from rdflib import URIRef
    Graph = _load_validator()["Graph"]
    ISPARTOF = URIRef(SCHEMA_NS + "isPartOf")
    HASPART = URIRef(SCHEMA_NS + "hasPart")
    lu = URIRef(list_iri)
    lists_text = _load_dump_text("lists.ttl")
    out = Graph()
    for pfx, ns in (("lst", LST_NS), ("phd", PHD_NS), ("schema", SCHEMA_NS)):
        out.bind(pfx, ns)
    if lists_text:
        lg = Graph().parse(data=lists_text, format="turtle")
        for t in lg.triples((lu, None, None)):
            out.add(t)
    # Membros: mídias que declaram schema:isPartOf <lista> em images.ttl.
    img_text = _load_dump_text("images.ttl")
    if img_text:
        ig = Graph().parse(data=img_text, format="turtle")
        for m in ig.subjects(ISPARTOF, lu):
            out.add((lu, HASPART, m))
    if len(out) == 0:
        abort(404)
    return _negotiated(Response(out.serialize(format="turtle"),
                                mimetype="text/turtle",
                                headers={"Cache-Control": "no-cache"}))


@app.get("/passeio/<slug>")
def tour_page(slug):
    """Dereferência de um passeio. IRI: https://id.pedalhidrografi.co/passeio/
    <slug8> (CF 303 pra cá). Aceita o slug8 (identidade) E o slug legível
    (schema:identifier — ver _ensure_tour_slug); id numérico legado 303a pro
    endereço novo. Conneg: Accept: text/turtle (ou ?format=ttl) → as triples
    do passeio fatiadas de tours.ttl (sujeito canônico pas:<slug8>, em
    qualquer forma da URL); senão a página humana: o index SSR'ado servido
    AQUI MESMO (com <base href="/"> — o app abre o modal pelo path e a URL
    legível fica na barra). slug8 de passeio COM slug legível → 303 canônico
    pra forma legível. Caminho é imune ao strip de query da Cloudflare.
    (A forma de 2 segmentos /passeio/<ES>/<seq> é a edição — rota à parte.)"""
    try:
        by_pretty, by_id = _tour_pretty_maps()
    except Exception as e:  # noqa: BLE001 — catálogo quebrado degrada pro slug cru
        print(f"[tour-page] mapa de slugs falhou: {e}")
        by_pretty, by_id = {}, {}
    tour_id, via_pretty = slug, False
    if slug in by_pretty:
        tour_id, via_pretty = by_pretty[slug], True
    else:
        legacy = _tour_iri_map().get("byOldId", {}).get(slug)
        if legacy:
            return redirect(f"/passeio/{by_id.get(legacy, legacy)}", code=303)
    fmt = _negotiated_format(request)
    if fmt == "ttl":
        ttl = _resource_slice_ttl(PAS_NS + tour_id, "tours.ttl")
        if ttl is None:
            abort(404)
        return _negotiated(Response(ttl, mimetype="text/turtle",
                                    headers={"Cache-Control": "no-cache"}))
    pretty = by_id.get(tour_id)
    if pretty and not via_pretty:
        return redirect(f"/passeio/{pretty}", code=303)
    if fmt == "md":
        # Agente: 404 seco pra passeio desconhecido — o 303 pro deep link
        # antigo (abaixo) só faz sentido pro app, que abre o toast.
        try:
            md = _render_tour_markdown(tour_id)
        except Exception as e:  # noqa: BLE001
            print(f"[tour-page] render markdown falhou pra {tour_id}: {e}")
            abort(500)
        if md is None:
            abort(404)
        return _markdown_response(md)
    try:
        page = _render_tour_index(tour_id)
    except Exception as e:  # noqa: BLE001
        print(f"[tour-page] render falhou pra {tour_id}: {e}")
        page = None
    if page is not None:
        return _negotiated(Response(page, mimetype="text/html",
                                    headers={"Cache-Control": "no-cache"}))
    # Passeio desconhecido (ou render falhou): cai pro deep link antigo — o
    # app abre com o toast de "não encontrado" em vez de um 404 seco.
    return redirect(f"/?tour={slug}", code=303)


def _series_rows(g, editions):
    """Linhas (seq, segmento, título, data, slug do passeio) das edições de uma
    série, mais recente primeiro — compartilhadas pelas páginas HTML e
    Markdown da série."""
    from rdflib import Namespace
    DCT = Namespace("http://purl.org/dc/terms/")
    PH = Namespace(PH_NS)
    INSERIES = PH.inSeriesEdition
    SEQ = PH.sequenceInSeries
    rows = []
    for ed in editions:
        seq_lit = g.value(ed, SEQ)
        try:
            seq_n = int(seq_lit)
        except (TypeError, ValueError):
            seq_n = 0
        seg = str(ed)[len(PAS_NS):]   # "<ES>/<n>" — segmento pro link da edição
        realizer = next(iter(g.subjects(INSERIES, ed)), None)
        tour_title = str(g.value(realizer, DCT.title)) if realizer is not None else None
        tour_date = g.value(realizer, DCT.date) if realizer is not None else None
        tour_slug = None
        if realizer is not None:
            tour_slug = (_tour_pretty_of(g, realizer)
                         or str(realizer)[len(PAS_NS):])
        rows.append((seq_n, seg, tour_title, tour_date, tour_slug))
    rows.sort(key=lambda r: r[0], reverse=True)
    return rows


def _render_series_markdown(g, series_iri, es, editions):
    """A série em Markdown (Accept: text/markdown): edições mais recentes
    primeiro, cada uma linkando pro passeio que a realizou."""
    from rdflib import Namespace
    DCT = Namespace("http://purl.org/dc/terms/")
    title = _md_inline(g.value(series_iri, DCT.title) or es)
    rows = _series_rows(g, editions)
    n = len(rows)
    out = [f"# {title}", "",
           f"Série de eventos do Pedal Hidrográfico (`ser:{es}`) · {n} "
           f"{'edições' if n != 1 else 'edição'}, mais recentes primeiro.", ""]
    for seq_n, seg, tour_title, tour_date, tour_slug in rows:
        label = _md_inline(tour_title) or "(passeio sem título)"
        date_s = str(tour_date)[:10] if tour_date else ""
        link = f"{SITE_URL}passeio/{tour_slug or seg}"
        out.append(f"- [{es} {seq_n}]({link}) — {label}"
                   + (f" · {date_s}" if date_s else ""))
    if not rows:
        out.append("Sem edições.")
    out += ["", "## Dados", "",
            f"- **IRI:** `{SER_NS}{es}`",
            f"- **RDF (Turtle):** [{SITE_URL}serie/{es}?format=ttl]"
            f"({SITE_URL}serie/{es}?format=ttl) — ou `Accept: text/turtle` na mesma URL",
            f"- Cada edição também dereferencia: `{PAS_NS}{es}/<nº>` (303 pro passeio)",
            ""]
    return "\n".join(out)


def _render_series_html(g, series_iri, es, editions):
    """Página humana de uma série de eventos — lista as edições (mais recente
    primeiro), cada uma linkando pro passeio que a realizou. Mesmo estilo
    de _render_terms_html; best-effort (nunca falha o request)."""
    from rdflib import Namespace
    DCT = Namespace("http://purl.org/dc/terms/")

    def esc(s):
        return (str(s).replace("&", "&amp;").replace("<", "&lt;")
                .replace(">", "&gt;").replace('"', "&quot;"))

    title = str(g.value(series_iri, DCT.title) or es)

    rows = _series_rows(g, editions)

    def row_html(seq_n, seg, tour_title, tour_date, tour_slug):
        label = tour_title or "(passeio sem título)"
        date_s = _date_short_pt(tour_date)
        link = f"/passeio/{esc(tour_slug or seg)}"
        return (
            f'<a class="row" href="{esc(link)}"><span class="k">{esc(es)} {seq_n}</span> '
            f'<span class="v">{esc(label)}</span> '
            f'<span class="d">{esc(date_s)}</span></a>\n')

    rows_html = "".join(row_html(*r) for r in rows) or '<p class="lede">Sem edições.</p>'

    return f"""<!doctype html><html lang="pt"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(title)} — série</title>
{_DOC_PAGE_LINKS}
<style>
{_DOC_PAGE_CSS}
.wrap{{max-width:720px}}
header{{padding-bottom:.6rem}}
/* A linha inteira é o link: número, nome, dia. */
.row{{display:grid;grid-template-columns:5.5rem 1fr auto;gap:0 .8rem;align-items:baseline;box-sizing:border-box;padding:.55rem .4rem;min-height:44px;border-bottom:1px solid var(--border);color:var(--text);text-decoration:none}}
.row:hover{{background:var(--surface);color:var(--text)}}
.k{{font-family:var(--ui-font-data);font-size:var(--ui-text-label);font-weight:600;color:var(--accent);overflow-wrap:normal}}
.d{{font-family:var(--ui-font-data);font-size:var(--ui-text-small);color:var(--muted);white-space:nowrap}}
@media (max-width:520px){{.row{{grid-template-columns:5rem 1fr}}.d{{grid-column:2}}}}
</style></head><body><div class="wrap">
{_DOC_PAGE_NAV}
<header>
<h1>{esc(title)}</h1>
<p class="lede">{len(rows)} {'edições' if len(rows) != 1 else 'edição'}, da mais recente para a mais antiga ·
<a href="/serie/{esc(es)}?format=ttl">dados em Turtle</a></p>
</header>
{rows_html}
{_DOC_PAGE_FOOTER}
</div></body></html>"""


@app.get("/serie/<es>")
def series_page(es):
    """Dereferência de uma série de eventos (schema:EventSeries). IRI:
    https://id.pedalhidrografi.co/serie/<ES> (ex.: .../serie/PH). Conneg:
    Accept: text/turtle (ou ?format=ttl) → a série + suas edições
    (ph:SeriesEdition, via ph:inEventSeries inverso) + o passeio que realiza
    cada uma; senão uma página HTML gerada listando as edições (mais recente
    primeiro), cada uma linkando pro passeio realizador."""
    from rdflib import URIRef
    Graph = _load_validator()["Graph"]
    tours_text = _load_dump_text("tours.ttl")
    if not tours_text:
        abort(404)
    g = Graph().parse(data=tours_text, format="turtle")
    series_iri = URIRef(SER_NS + es)
    if (series_iri, None, None) not in g:
        abort(404)
    INEVENTSERIES = URIRef(PH_NS + "inEventSeries")
    INSERIES = URIRef(PH_NS + "inSeriesEdition")
    editions = list(g.subjects(INEVENTSERIES, series_iri))
    fmt = _negotiated_format(request)
    if fmt != "ttl":
        try:
            page = (_render_series_markdown if fmt == "md"
                    else _render_series_html)(g, series_iri, es, editions)
        except Exception as e:  # noqa: BLE001
            print(f"[series] render ({fmt}) falhou pra ser:{es}: {e}")
            page = None
        if page is not None:
            if fmt == "md":
                return _markdown_response(page)
            return _negotiated(Response(page, mimetype="text/html",
                                        headers={"Cache-Control": "no-cache"}))
    out = Graph()
    for pfx, ns in (("pas", PAS_NS), ("ser", SER_NS), ("ph", PH_NS),
                    ("dcterms", "http://purl.org/dc/terms/")):
        out.bind(pfx, ns)
    for t in g.triples((series_iri, None, None)):
        out.add(t)
    for ed in editions:
        for t in g.triples((ed, None, None)):
            out.add(t)
        realizer = next(iter(g.subjects(INSERIES, ed)), None)
        if realizer is not None:
            out.add((realizer, INSERIES, ed))
    return _negotiated(Response(out.serialize(format="turtle"),
                                mimetype="text/turtle",
                                headers={"Cache-Control": "no-cache"}))


@app.get("/passeio/<es>/<seq>")
def edition_page(es, seq):
    """Dereferência de uma EDIÇÃO de série (ph:SeriesEdition). IRI:
    https://id.pedalhidrografi.co/passeio/<ES>/<seq> (ex.: .../passeio/BP/4,
    .../passeio/BP/3-5). 2 segmentos — não confunde com o passeio (1 segmento,
    /passeio/<slug>). Conneg: turtle → as triples da edição (de tours.ttl) + a
    aresta do passeio que a realiza; senão 303 pro passeio realizador
    (/passeio/<slug>), resolvido via ph:inSeriesEdition inverso em tours.ttl."""
    from rdflib import URIRef
    edition_iri = f"{PAS_NS}{es}/{seq}"
    Graph = _load_validator()["Graph"]
    tours_text = _load_dump_text("tours.ttl")
    if not tours_text:
        abort(404)
    g = Graph().parse(data=tours_text, format="turtle")
    ed = URIRef(edition_iri)
    INSERIES = URIRef(PH_NS + "inSeriesEdition")
    realizer = next(iter(g.subjects(INSERIES, ed)), None)
    if not _wants_turtle(request):
        if realizer is None:
            abort(404)
        slug = _tour_pretty_of(g, realizer) or str(realizer)[len(PAS_NS):]
        return redirect(f"/passeio/{slug}", code=303)
    out = Graph()
    for pfx, ns in (("pas", PAS_NS), ("ser", SER_NS), ("ph", PH_NS)):
        out.bind(pfx, ns)
    for t in g.triples((ed, None, None)):
        out.add(t)
    if len(out) == 0:
        abort(404)
    if realizer is not None:
        out.add((realizer, INSERIES, ed))
    return _negotiated(Response(out.serialize(format="turtle"),
                                mimetype="text/turtle",
                                headers={"Cache-Control": "no-cache"}))


@app.get("/imagens/lista/<slug>")
@app.get("/imagens/lista/<slug>/<int:n>")
def album_page(slug, n=None):
    """Álbum (lista) na galeria — a URL legível que circula: /imagens/lista/
    <slug> abre a galeria já filtrada pela lista; /imagens/lista/<slug>/<n>
    abre direto a n-ésima mídia (1-based, na ordem da visão padrão do álbum —
    albumSequence em imagens.html) no lightbox. O conteúdo é o imagens.html
    (traz <base href="/">, então as URLs relativas resolvem na raiz) com as
    tags de preview de link (og:*) do álbum ou da n-ésima mídia injetadas —
    quem lê o path é o cliente. Álbum desconhecido/falha → o estático puro.
    Agente (turtle/markdown) → a mesma resposta da lista (list_page)."""
    fmt = _negotiated_format(request)
    if fmt == "md" and n:   # a n-ésima mídia em destaque, depois o álbum
        md = _render_list_markdown(slug, n)
        if md is None:
            abort(404)
        return _markdown_response(md)
    if fmt != "html":
        return list_page(slug)
    try:
        meta = _album_share_meta(slug, n)
        page = _album_page_html(meta, slug, n) if meta else None
    except Exception as e:  # noqa: BLE001 — preview e conteúdo são best-effort
        print(f"[album] página falhou pra {slug}/{n}: {e}")
        page = None
    if page is None:
        return send_from_directory(WEB, "imagens.html")
    return _negotiated(Response(page, mimetype="text/html",
                                headers={"Cache-Control": "no-cache"}))


@app.get("/imagens/passeio/<slug>")
def tour_photos_page(slug):
    """Todas as fotos e vídeos de UM passeio — a galeria (imagens.html) já
    filtrada por ele, com o conteúdo no HTML e as tags de preview (og:*). É o
    link (e o QR da colagem) que o envio de fotos devolve: continua valendo
    pro que os outros mandarem depois, ao contrário do álbum do envio. Aceita
    o slug legível, o slug8 e o id legado; os dois últimos 303am pro legível.
    Turtle: o recurso é o passeio (/passeio/<slug>). Passeio desconhecido →
    a galeria inteira (quem avisa é o cliente)."""
    from urllib.parse import quote
    fmt = _negotiated_format(request)
    page = None
    try:
        by_pretty, by_id = _tour_pretty_maps()
        tid = by_pretty.get(slug) or _tour_iri_map().get("byOldId", {}).get(slug, slug)
        canonical = by_id.get(tid, tid)
        if fmt == "ttl":
            return redirect(f"/passeio/{quote(canonical, safe='')}?format=ttl", code=303)
        if canonical != slug:
            return redirect(f"/imagens/passeio/{quote(canonical, safe='')}"
                            + ("?format=md" if fmt == "md" else ""), code=303)
        md = _render_tour_photos_markdown(tid)
        if md is not None:
            page = md if fmt == "md" else _tour_photos_page_html(tid, md)
    except Exception as e:  # noqa: BLE001 — preview e conteúdo são best-effort
        print(f"[passeio-fotos] página falhou pra {slug}: {e}")
    if fmt == "md":
        return _markdown_response(page) if page is not None else abort(404)
    if page is None:
        return send_from_directory(WEB, "imagens.html")
    return _negotiated(Response(page, mimetype="text/html",
                                headers={"Cache-Control": "no-cache"}))


# ── Álbum: ordem canônica + preview de link (WhatsApp/Telegram/redes) ────
# O /<n> de /imagens/lista/<slug>/<n> numera as mídias na ordem da VISÃO
# PADRÃO do álbum na galeria (albumSequence em imagens.html). Os crawlers de
# preview não rodam JS, então o servidor precisa chegar na MESMA ordem pra o
# link da foto 5 mostrar a foto 5 — ela é espelhada aqui. Mudou a ordem da
# galeria (canonicalRowOrder / groupRows / groupOrderStr em imagens.html; o
# agrupamento de buildQueryFromFacets em lib/media-query.js)? Mude
# _album_sequence junto.
# Mídia sem hora conhecida (xsd:date, ou sem data e herdando o dia do passeio)
# vale 23:59 de São Paulo — espelho do UNTIMED_SUFFIX de lib/media-query.js.
_UNTIMED_TZ = timezone(timedelta(hours=-3))
_DAY_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})")



def _media_instant(cat, m):
    """Instante (epoch s) da data EFETIVA de uma mídia, ou None — espelho do
    effectiveDate (lib/media-query.js) + canonicalRowOrder (imagens.html):
    xsd:dateTime pelo instante (sem fuso = UTC); senão a hora ESTIMADA
    (ph:estimatedCaptureTime), se houver; senão xsd:date (só o dia) e mídia
    sem data mas com passeio datado = 23:59 -03:00 daquele dia."""
    from datetime import date
    from rdflib import Namespace, RDF
    PH = Namespace(PH_NS)
    DCT = Namespace("http://purl.org/dc/terms/")

    def end_of_day(y, mo, dd):   # o UNTIMED_SUFFIX do JS: T23:59:00-03:00
        return datetime(y, mo, dd, 23, 59, tzinfo=_UNTIMED_TZ).timestamp()

    def ts(v):
        return (v if v.tzinfo else v.replace(tzinfo=timezone.utc)).timestamp()

    d = cat.value(m, DCT.date)
    v = d.toPython() if d is not None else None
    if isinstance(v, datetime):       # hora de verdade (EXIF/moov): sempre ganha
        return ts(v)
    if d is not None and not isinstance(v, date):
        return None                   # literal ilegível (como o NaN do JS)
    est = cat.value(m, PH.estimatedCaptureTime)
    ev = est.toPython() if est is not None else None
    if isinstance(ev, datetime):      # hora ESTIMADA pela posição
        return ts(ev)
    if d is not None:                 # xsd:date — só o dia é conhecido
        return end_of_day(v.year, v.month, v.day)
    # Sem data própria: o dia do passeio (se é um ph:Tour datado).
    t = cat.value(m, PH.capturedDuring)
    if t is not None and (t, RDF.type, PH.Tour) in cat:
        mm = _DAY_RE.match(str(cat.value(t, DCT.date) or ""))
        if mm:
            try:
                return end_of_day(int(mm[1]), int(mm[2]), int(mm[3]))
            except ValueError:
                return None
    return None


_MEDIA_OG_W, _MEDIA_OG_H = 1200, 630
_MEDIA_OG_CACHE_MAX = 64
_media_og_cache = {}   # spec → JPEG (LRU simples por ordem de inserção)
_media_og_lock = threading.Lock()   # guarda o dict (crawlers pedem em paralelo)


def _canonical_media_rows(cat, subjects):
    """[(instante, iri, nó)] das fotos e vídeos entre `subjects`, em
    canonicalRowOrder: data efetiva desc, sem data no fim, desempate pelo IRI."""
    from rdflib import Namespace, RDF
    PH = Namespace(PH_NS)
    return sorted(((_media_instant(cat, m), str(m), m) for m in set(subjects)
                   if (m, RDF.type, PH.StillImage) in cat
                   or (m, RDF.type, PH.MotionImage) in cat),
                  key=lambda r: (r[0] is None, -(r[0] or 0.0), r[1]))


def _album_sequence(cat, list_iri):
    """IRIs (str) das mídias do álbum na ordem canônica — espelho do
    albumSequence de imagens.html: membros da lista (fotos/vídeos) em
    canonicalRowOrder (data desc pelo instante, sem data no fim, desempate
    pelo IRI), agrupados por passeio, grupos pela data do passeio desc (sem
    passeio/data no fim; empate mantém a ordem de 1ª aparição — o sort do JS
    é estável), achatado. O instante é o da data EFETIVA (effectiveDate em
    lib/media-query.js): xsd:date (só o dia) ou mídia sem data mas com
    passeio datado = 23:59 -03:00 daquele dia."""
    import functools
    from rdflib import Namespace, RDF, URIRef
    PH = Namespace(PH_NS)
    DCT = Namespace("http://purl.org/dc/terms/")
    rows = _canonical_media_rows(
        cat, cat.subjects(Namespace(SCHEMA_NS).isPartOf, URIRef(list_iri)))
    groups = {}   # chave → [iri], na ordem de 1ª aparição
    for _, iri, m in rows:
        t = cat.value(m, PH.capturedDuring)
        groups.setdefault(str(t) if t is not None else "sem-passeio", []).append(iri)

    def order_str(k):   # groupOrderStr
        if k.startswith(PAS_NS):
            t = URIRef(k)
            if (t, RDF.type, PH.Tour) not in cat:
                return ""
            return str(cat.value(t, DCT.date) or "")[:10]
        return "" if k in ("sem-passeio", "sem-data", "") else k

    def cmp(a, b):   # o comparador do renderGroups
        av, bv = order_str(a), order_str(b)
        if not av and not bv:
            return 0
        if not av:
            return 1
        if not bv:
            return -1
        return (bv > av) - (bv < av)

    seen, seq = set(), []
    for k in sorted(groups, key=functools.cmp_to_key(cmp)):
        for iri in groups[k]:
            if iri not in seen:
                seen.add(iri)
                seq.append(iri)
    return seq


def _media_og_has_source(cat, m):
    """A mídia tem imagem pra virar card? Foto sempre; vídeo, se tem
    miniatura. Só IRIs med:<hash> (o card é endereçado pelo hash)."""
    from rdflib import Namespace, RDF
    PH = Namespace(PH_NS)
    if not str(m).startswith(MED_NS):
        return False
    if (m, RDF.type, PH.StillImage) in cat:
        return True
    return (m, RDF.type, PH.MotionImage) in cat and \
        cat.value(m, Namespace(SCHEMA_NS).thumbnail) is not None


def _album_share_meta(slug, n=None):
    """Título/descrição/imagem/URL do preview de link do álbum (n=None, ou n
    fora do álbum) ou da n-ésima mídia dele. None se a lista não existe."""
    from urllib.parse import quote
    from rdflib import Namespace, RDF, URIRef
    SCHEMA = Namespace(SCHEMA_NS)
    PH = Namespace(PH_NS)
    DCT = Namespace("http://purl.org/dc/terms/")
    cat = _load_catalog()
    lu = URIRef(LST_NS + slug)
    if (lu, RDF.type, SCHEMA.Collection) not in cat:
        return None
    name = str(cat.value(lu, SCHEMA.name) or slug)
    seq = _album_sequence(cat, str(lu))
    album_url = f"{SITE_URL}imagens/lista/{quote(slug, safe='')}"
    hash_of = lambda iri: iri[len(MED_NS):]  # noqa: E731
    if n and 1 <= n <= len(seq):
        m = URIRef(seq[n - 1])
        video = (m, RDF.type, PH.MotionImage) in cat
        bits = []
        authors = sorted(_person_name(cat, p) for p in cat.objects(
            m, URIRef("http://www.w3.org/ns/prov#wasAttributedTo")))
        bits.append(("Vídeo" if video else "Foto") + (f" de {', '.join(authors)}" if authors else ""))
        tour = cat.value(m, PH.capturedDuring)
        if tour is not None and (tour, RDF.type, PH.Tour) in cat:
            bits.append(_tour_display_title(cat, tour))
        d = cat.value(m, DCT.date)
        v = d.toPython() if d is not None else None
        if hasattr(v, "strftime"):   # xsd:dateTime ou xsd:date (só o dia)
            bits.append(v.strftime("%d/%m/%Y"))
        return {
            "title": f"{name} · {n}/{len(seq)}",
            "description": " · ".join(bits) + " — álbum no acervo do Pedal Hidrográfico",
            "url": f"{album_url}/{n}",
            "image": (f"{SITE_URL}imagens/og/{hash_of(seq[n - 1])}.jpg"
                      if _media_og_has_source(cat, m) else None),
            "alt": f"{'Vídeo' if video else 'Foto'} {n} de {len(seq)} do álbum {name}",
        }
    videos = sum(1 for iri in seq if (URIRef(iri), RDF.type, PH.MotionImage) in cat)
    photos = len(seq) - videos
    counts = [f"{c} {w}{'s' if c != 1 else ''}"
              for c, w in ((photos, "foto"), (videos, "vídeo")) if c]
    cover = [hash_of(iri) for iri in seq if _media_og_has_source(cat, URIRef(iri))][:3]
    return {
        "title": name,
        "description": (f"Álbum com {' e '.join(counts)}" if counts else "Álbum")
                       + " no acervo do Pedal Hidrográfico",
        "url": album_url,
        "image": f"{SITE_URL}imagens/og/{'-'.join(cover)}.jpg" if cover else None,
        "alt": f"Fotos do álbum {name}",
    }


def _album_page_html(meta, slug, n=None):
    """imagens.html com o álbum (ou a n-ésima mídia dele) pra quem não roda
    JS: as tags de preview de link (og:/twitter:), o <title> e o conteúdo —
    as mídias do álbum, na ordem dele — no corpo, mais o JSON-LD
    (schema.org ImageGallery)."""
    from rdflib import URIRef
    cat = _load_catalog()
    ld = {"@context": "https://schema.org", "@type": "ImageGallery",
          "name": meta["title"], "description": meta["description"],
          "url": meta["url"], "inLanguage": "pt-BR",
          "mainEntity": {"@type": "Collection", "@id": LST_NS + slug,
                         "name": str(cat.value(URIRef(LST_NS + slug),
                                               URIRef(SCHEMA_NS + "name")) or slug),
                         "collectionSize": len(_album_sequence(cat, LST_NS + slug))}}
    return _gallery_page(_render_list_markdown(slug, n), meta, ld)


def _media_og_source(cat, h):
    """(bytes da melhor imagem da mídia `h`, é_vídeo) — foto: large → thumb;
    vídeo: a miniatura. (None, False) se não há."""
    from rdflib import Namespace, RDF, URIRef
    PH = Namespace(PH_NS)
    m = URIRef(MED_NS + h)
    if (m, RDF.type, PH.StillImage) in cat:
        keys, video = [f"photos/{h}/large.jpg", f"photos/{h}/thumb.jpg"], False
    elif (m, RDF.type, PH.MotionImage) in cat:
        thumb = str(cat.value(m, Namespace(SCHEMA_NS).thumbnail) or "")
        if not thumb or ".." in thumb or thumb.startswith("/"):
            return None, False
        keys, video = [f"clips/{thumb}"], True
    else:
        return None, False
    for k in keys:
        try:
            data = STORE.read_bytes(k)
        except Exception:  # noqa: BLE001
            data = None
        if data:
            return data, video
    return None, False


def _render_media_og(parts):
    """Card 1200×630 (JPEG) do preview. Uma mídia: a foto inteira (contain)
    sobre ela mesma desfocada e escurecida — retrato não perde nada pro corte
    1,91:1. Duas ou três (capa do álbum): faixas lado a lado, cortadas no
    centro. Vídeo ganha o ▶ no meio. Sem exif_transpose de propósito: o
    large.jpg já vem com os pixels na orientação visual (ver
    `.lb-media img { image-orientation: none }` em imagens.html)."""
    import io
    from PIL import Image, ImageDraw, ImageFilter, ImageOps
    W, H = _MEDIA_OG_W, _MEDIA_OG_H

    def load(data):
        im = Image.open(io.BytesIO(data))
        im.draft("RGB", (W, W))   # JPEG: decodifica já reduzido (DCT scaling)
        return im.convert("RGB")

    def play_badge(canvas, cx, cy, r=54):
        ov = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(ov)
        d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(0, 0, 0, 150))
        t = r * 0.42
        d.polygon([(cx - t * 0.8, cy - t), (cx - t * 0.8, cy + t), (cx + t * 1.1, cy)],
                  fill=(255, 255, 255, 235))
        canvas.paste(ov, (0, 0), ov)

    imgs = [(load(data), video) for data, video in parts]
    if len(imgs) == 1:
        src, video = imgs[0]
        bg = ImageOps.fit(src, (W // 8, H // 8), Image.BILINEAR)
        bg = bg.filter(ImageFilter.GaussianBlur(3)).resize((W, H), Image.BILINEAR)
        canvas = Image.blend(bg, Image.new("RGB", (W, H), (0, 0, 0)), 0.45)
        fg = ImageOps.contain(src, (W, H), Image.LANCZOS)
        canvas.paste(fg, ((W - fg.width) // 2, (H - fg.height) // 2))
        if video:
            play_badge(canvas, W // 2, H // 2)
    else:
        gap, k = 6, len(imgs)
        canvas = Image.new("RGB", (W, H), (16, 24, 32))
        x = 0
        for i, (src, video) in enumerate(imgs):
            cw = (W - gap * (k - 1)) // k if i < k - 1 else W - x
            cell = ImageOps.fit(src, (cw, H), Image.LANCZOS, centering=(0.5, 0.45))
            canvas.paste(cell, (x, 0))
            if video:
                play_badge(canvas, x + cw // 2, H // 2, r=44)
            x += cw + gap
    buf = io.BytesIO()
    canvas.save(buf, "JPEG", quality=82, optimize=True, progressive=True)
    return buf.getvalue()


def _tour_photos_page_html(tid, md):
    """imagens.html com as mídias de um passeio (`md`, de
    _render_tour_photos_markdown): preview de link, <title>, conteúdo e
    JSON-LD (schema.org ImageGallery)."""
    from rdflib import Namespace, RDF, URIRef
    cat = _load_catalog()
    tour = URIRef(PAS_NS + tid)
    rows = _canonical_media_rows(cat, cat.subjects(URIRef(PH_NS + "capturedDuring"), tour))
    videos = sum(1 for r in rows if (r[2], RDF.type, Namespace(PH_NS).MotionImage) in cat)
    cover = [r[1][len(MED_NS):] for r in rows if _media_og_has_source(cat, r[2])][:3]
    title = _tour_display_title(cat, tour)
    slug = _tour_pretty_of(cat, tour) or tid
    meta = {
        "title": f"Fotos de {title}",
        "description": f"{_count_media(len(rows) - videos, videos).capitalize()} "
                       "deste passeio no acervo do Pedal Hidrográfico",
        "url": f"{SITE_URL}imagens/passeio/{slug}",
        "image": f"{SITE_URL}imagens/og/{'-'.join(cover)}.jpg" if cover else None,
        "alt": f"Fotos de {title}",
    }
    ld = {"@context": "https://schema.org", "@type": "ImageGallery",
          "name": meta["title"], "description": meta["description"],
          "url": meta["url"], "inLanguage": "pt-BR",
          "about": {"@type": "Event", "@id": PAS_NS + tid, "name": title,
                    "url": f"{SITE_URL}passeio/{slug}"}}
    return _gallery_page(md, meta, ld, turtle=False)


@app.get("/imagens/og/<spec>.jpg")
def album_og_jpg(spec):
    """Imagem do preview de link de um álbum/mídia. `spec` = 1 a 3 hashes de
    mídia separados por "-" (1 = a mídia; 2–3 = capa do álbum) — endereçada
    pelo CONTEÚDO, então pode ficar no cache da borda. Só aceita mídias do
    catálogo (não vira renderizador genérico); cache em memória, sem gravar
    no store (um GET não enche o bucket)."""
    hashes = spec.split("-")
    if not 1 <= len(hashes) <= 3 or not all(_is_hash16(h) for h in hashes):
        abort(404)
    with _media_og_lock:
        jpg = _media_og_cache.get(spec)
    if jpg is None:
        cat = _load_catalog()
        parts = [_media_og_source(cat, h) for h in hashes]
        if any(data is None for data, _ in parts):
            abort(404)
        try:
            jpg = _render_media_og(parts)
        except Exception as e:  # noqa: BLE001 — sem Pillow / imagem corrompida
            print(f"[album-og] render falhou pra {spec}: {e}")
            abort(404)
        with _media_og_lock:
            _media_og_cache[spec] = jpg
            while len(_media_og_cache) > _MEDIA_OG_CACHE_MAX:
                _media_og_cache.pop(next(iter(_media_og_cache)))
    return Response(jpg, mimetype="image/jpeg",
                    headers={"Cache-Control": "public, max-age=86400"})


@app.get("/midia/<local>")
def media_page(local):
    """Dereferência de uma mídia (foto/vídeo). IRI opaco:
    https://id.pedalhidrografi.co/midia/<hash16> (o tipo vem da classe, não do
    IRI). CF 303 pra cá. Conneg: Accept: text/turtle (ou ?format=ttl) → as
    triples da mídia fatiadas de images.ttl; Markdown → a ficha; senão a
    página da mídia: a galeria (imagens.html) servida neste path com a ficha
    no corpo (_render_media_page). Aceita a forma legada
    /midia/image_<hash> / video_<hash> (tira o prefixo)."""
    for pfx in ("image_", "video_"):
        if local.startswith(pfx):
            local = local[len(pfx):]
            break
    if not _is_hash16(local.lower()):
        abort(404)
    fmt = _negotiated_format(request)
    if fmt == "md":   # Accept: text/markdown → ficha da mídia (ver _render_media_markdown)
        md = _render_media_markdown(local)
        if md is None:
            abort(404)
        return _markdown_response(md)
    if fmt != "ttl":
        # HTML: a galeria servida AQUI, com a ficha da mídia já no corpo (quem
        # não roda JS lê a foto, a data, o passeio, a autoria e a licença; a
        # galeria lê o hash do path e abre a mídia). Mídia desconhecida ou
        # falha → o 303 de sempre pra galeria, que avisa.
        try:
            page = _render_media_page(local)
        except Exception:  # noqa: BLE001
            app.logger.exception("[midia] conteúdo sem JS falhou pra %s", local)
            page = None
        if page is None:
            return redirect("/imagens.html?pick=" + local, code=303)
        return _negotiated(Response(page, mimetype="text/html",
                                    headers={"Cache-Control": "no-cache"}))
    ttl = _resource_slice_ttl(MED_NS + local, "images.ttl")
    if ttl is None:
        abort(404)
    return _negotiated(Response(ttl, mimetype="text/turtle",
                                headers={"Cache-Control": "no-cache"}))


# ── images-geo.ttl: a fatia GEORREFERENCIADA do catálogo de mídia ────────
# O mapa (app.js) só usa mídia com coordenada: baixava e parseava o images.ttl
# INTEIRO duas vezes por boot e jogava fora tudo o que não tem
# schema:locationCreated. Com a ingestão do acervo do WhatsApp (~7.500 fotos
# sem GPS, que nunca viram marcador) o dump completo cresce ~10× e o boot
# pagaria isso por nada. Esta view derivada tem só: mídia georreferenciada +
# seus nós derivados `<iri>_*` (geo/hash) + a closure de bnodes legados + os
# `env:` ph:Upload que a geraram (o popup mostra o envio). É DERIVADA e NUNCA
# vai pro bucket — nada de sync; cache por digest do texto do images.ttl (o
# mesmo padrão do _tours_graph), refeita depois de cada commit. A galeria,
# o censo, pessoas.html e memoria.html seguem no images.ttl completo.
#
# Três caminhos, na ordem em que são tentados; dão as mesmas triples, só os
# prefixos do cabeçalho diferem:
#   1. `_images_geo_from_blocks` — depois da 1ª gravação do processo, os blocos
#      de texto já existem em memória: escolhe os sujeitos e junta (dezenas de ms);
#   2. `_images_geo_from_text` — servidor recém-ligado: corta os blocos do próprio
#      texto do images.ttl, sem parsear nada (~0,2 s; ttl_slice.py);
#   3. `_images_geo_from_snapshot` — arquivo que não tem a forma do rdflib: copia
#      as triples pra um grafo e serializa. Num servidor recém-ligado isso espera
#      o parse de tudo (14 s em 12/2026): era o mapa sem fotos da 1ª visita.
_images_geo_cache = {"digest": None, "text": None, "src": None}
_images_geo_lock = threading.Lock()
_images_geo_build_lock = threading.Lock()   # o aquecimento e o 1º pedido não fazem a conta em dobro


def _images_geo_text():
    import hashlib
    full = _load_dump_text("images.ttl") or ""
    with _images_geo_lock:
        if _images_geo_cache["src"] is full:      # o mesmo texto: nem o digest de 7 MB
            return _images_geo_cache["text"]
    with _images_geo_build_lock:
        digest = hashlib.sha1(full.encode("utf-8")).hexdigest()
        with _images_geo_lock:
            if _images_geo_cache["digest"] == digest:
                _images_geo_cache["src"] = full
                return _images_geo_cache["text"]
        got = _images_geo_from_blocks()
        if got is None:
            text = _images_geo_from_text(full)
            if text is None:
                text = _images_geo_from_snapshot()
        else:
            src, text = got
            if src is not full:                   # houve um commit no meio do caminho
                full = src or ""
                digest = hashlib.sha1(full.encode("utf-8")).hexdigest()
        with _images_geo_lock:
            _images_geo_cache.update(digest=digest, text=text, src=full)
        return text


def _images_geo_license_iri():
    return f"{PUBLIC_BASE_URL or 'https://amora.pedalhidrografi.co'}/data/images.ttl"


def _images_geo_license_subject():
    from rdflib import URIRef
    return URIRef(_images_geo_license_iri())


def _images_geo_from_text(full):
    """A fatia cortada do texto `full` do images.ttl, sem parsear — ou None se ele
    não tem a forma que o rdflib escreve (aí vale o caminho do snapshot)."""
    if not full.strip():
        return ""
    try:
        return ttl_slice.slice_media_text(
            full, types={PH_NS + "StillImage", PH_NS + "MotionImage"},
            geo_type=PH_NS + "GeoreferencedImage",
            geo_predicate=SCHEMA_NS + "locationCreated",
            generated="http://www.w3.org/ns/prov#generated",
            extra={_images_geo_license_iri()})
    except ttl_slice.NotPlain as e:
        print(f"[images-geo] corte do texto não serve ({e}); usando o grafo")
        return None


def _images_geo_from_blocks():
    """(texto do images.ttl a que a fatia corresponde, a fatia) montada dos
    blocos do grafo vivo — ou None se não há blocos em dia (nenhuma gravação
    neste processo ainda, blocos desligados, mutação em curso)."""
    from rdflib import RDF, URIRef
    inc = _inc()
    with _state_lock:
        e = _dumps.get("images.ttl")
        g = e.get("graph") if e else None
        if g is None:
            return None
        store = g.store
        blocks = getattr(store, "blocks", None)
        if not isinstance(blocks, inc.DumpBlocks) or store.touched:
            return None
        media_types = (URIRef(PH_NS + "StillImage"), URIRef(PH_NS + "MotionImage"))
        loc = URIRef(SCHEMA_NS + "locationCreated")
        generated = URIRef("http://www.w3.org/ns/prov#generated")

        def is_media(s):
            return any((s, RDF.type, t) in g for t in media_types)

        roots = {s for s in g.subjects(loc, None) if is_media(s)}
        roots |= {s for s in g.subjects(RDF.type, URIRef(PH_NS + "GeoreferencedImage"))
                  if is_media(s)}
        wanted = set(roots)
        root_iris = {str(r) for r in roots}
        for s in blocks.subjects():               # os nós derivados `<raiz>_geo|_hash`
            if (isinstance(s, URIRef) and "_" in s.rsplit("/", 1)[-1]
                    and s.rsplit("_", 1)[0] in root_iris):
                wanted.add(s)
        for r in roots:                           # os ph:Upload que as geraram
            wanted.update(g.subjects(generated, r))
        wanted.add(_images_geo_license_subject()) # a licença do dump
        try:
            # Os nós em branco legados vêm DENTRO do bloco de quem os referencia.
            return e["text"], blocks.slice_text(wanted)
        except inc.NeedsFull:
            return None


def _images_geo_from_snapshot():
    from collections import defaultdict
    from rdflib import RDF, URIRef, BNode
    Graph = _load_validator()["Graph"]
    cat = _load_catalog()                     # snapshot imutável — fora do lock
    media_types = (URIRef(PH_NS + "StillImage"), URIRef(PH_NS + "MotionImage"))
    loc = URIRef(SCHEMA_NS + "locationCreated")
    generated = URIRef("http://www.w3.org/ns/prov#generated")
    roots = {s for s in cat.subjects(loc, None)
             if any((s, RDF.type, t) in cat for t in media_types)}
    roots |= {s for s in cat.subjects(RDF.type, URIRef(PH_NS + "GeoreferencedImage"))
              if any((s, RDF.type, t) in cat for t in media_types)}
    # Nós derivados `<root>_geo|_hash`, indexados uma vez (o _derived_subjects
    # por raiz seria O(raízes × sujeitos)).
    derived = defaultdict(set)
    for s in set(cat.subjects()):
        if isinstance(s, URIRef) and "_" in str(s).rsplit("/", 1)[-1]:
            derived[URIRef(str(s).rsplit("_", 1)[0])].add(s)
    out = Graph()
    for pfx, ns in cat.namespaces():
        out.bind(pfx, ns)
    seen_bnodes = set()
    def _copia(subj):
        for s, p, o in cat.triples((subj, None, None)):
            out.add((s, p, o))
            if isinstance(o, BNode) and o not in seen_bnodes:
                seen_bnodes.add(o)
                for t in cat.triples((o, None, None)):
                    out.add(t)
    for r in roots:
        _copia(r)
        for d in derived.get(r, ()):
            _copia(d)
        for act in cat.subjects(generated, r):
            _copia(act)
    # A licença do dump, como no images.ttl.
    for t in cat.triples((_images_geo_license_subject(), None, None)):
        out.add(t)
    return out.serialize(format="turtle")


@app.get("/data/<filename>")
def get_data_ttl(filename):
    """Handler único pra /data/*.ttl — bucket-first, container fallback.

    Inclui os catálogos mutáveis (images/identities/lists.ttl), a fatia
    derivada images-geo.ttl, o manifesto data_graphs.ttl (DATA_GRAPHS_SHIM,
    sempre) e os estáticos overrideables (shapes.ttl, ontology.ttl,
    tours.ttl). Quando o arquivo não existe em nenhum dos dois lugares,
    devolve catálogo vazio pros mutáveis, ou 404 pros demais.
    """
    # Mapa de IRIs de passeio (JSON, estático): o app precisa dele client-side
    # pra resolver deep links ?tour=<id-numérico> antigos → slug (a Cloudflare
    # tira a query string antes de chegar no backend, então o 303 do index()
    # não roda via amora — a continuidade é feita no app.js). Servido do
    # container (byOldId só; byNewSlug não interessa ao cliente).
    if filename == "tour-iri-map.json":
        body = json.dumps({"byOldId": _tour_iri_map().get("byOldId", {})},
                          ensure_ascii=False, separators=(",", ":"))
        return _conditional(Response(body, mimetype="application/json",
                                     headers={"Cache-Control": "no-cache",
                                              "X-Robots-Tag": "noindex"}))
    # O converter padrão do Flask bloqueia "/" mas não um ".." solto —
    # `DATA_DIR / ".."` é um diretório existente e o read_text estourava
    # IsADirectoryError → 500 feio. Só servimos *.ttl de nome simples.
    if not filename.endswith(".ttl") or "/" in filename or ".." in filename:
        abort(404)
    # uploads.ttl é o catálogo de ANTES da divisão images/identities: a cópia
    # que sobrou no bucket (07/2026) ainda trazia mídia excluída depois — com
    # GPS. Nunca servir, mesmo que o objeto volte a existir no store.
    if filename == "uploads.ttl":
        abort(404)
    if filename == "images-geo.ttl":
        text = _images_geo_text()
    elif filename == "data_graphs.ttl":
        text = DATA_GRAPHS_SHIM   # manifesto estático — não mora no store
    else:
        text = _load_dump_text(filename)
    if text is None:
        if filename in ("images.ttl", "identities.ttl", "lists.ttl"):
            text = ""             # catálogo vazio — válido
        else:
            abort(404)
    # robots.txt agora PERMITE o crawl dos dumps que as páginas compõem
    # client-side (senão o renderer do Googlebot via memoria.html/index.html
    # em branco); este header impede que os .ttl em si apareçam como
    # resultado de busca — noindex controla indexação, robots.txt só crawl.
    return _conditional(Response(text, mimetype="text/turtle",
                                 headers={"Cache-Control": "no-cache",
                                          "X-Robots-Tag": "noindex"}))


# ── Arte do anúncio: variantes leves (tour_assets) ────────────────────────
# O /upload-tour grava a arte como veio (os pôsteres recentes são PNGs
# 1080×1350 de 3–4 MB; um tem 9,7 MB) e todo mundo que só a EXIBE baixava o
# original: 3,7 MB a cada abertura do passeio do dia no 4G, ~45 MB de artes
# cheias pra tiles de 56 px no cartão de uma pessoa em /pessoas. Duas
# derivadas JPEG moram AO LADO do original, no mesmo diretório do store:
#   announcement.web.jpg    lado maior ≤ 1350 px (~300 KB): hero do modal do
#                           passeio, Memória, <article> e og:image do SSR
#   announcement.thumb.jpg  lado menor 256 px, maior ≤ 512 (~25 KB): tiles
# Nascem no /upload-tour (dos bytes do upload) e, pras artes que já existiam,
# no PRIMEIRO pedido da variante — a fonte é o original que o schema:image do
# catálogo aponta naquele diretório (que nem sempre é o slug do passeio: os
# migrados seguem no id numérico antigo). Ficam gravadas no store: sem
# migração manual. O original não muda: "abrir em tamanho real", JSON-LD e
# Markdown seguem nele.
#
# Cache: o nome é fixo e um upload novo SOBRESCREVE as variantes (como já faz
# com o original), então o CONTEÚDO é mutável — o objeto no bucket fica no
# max-age padrão do GCS (1 h, revalida por ETag) e o arquivo local em 1 h. O
# que é permanente é o MAPEAMENTO caminho → objeto, então o 302 pro bucket vai
# com max-age de 7 dias (navegador e borda pulam o Cloud Run nas visitas
# seguintes). Pra re-gerar à mão: re-envie a arte (apagar as variantes do
# bucket deixaria quebrado quem tem o 302 em cache até expirar).
_ART_WEB_MAX = 1350                    # variante web: lado maior
_ART_THUMB_SHORT, _ART_THUMB_LONG = 256, 512   # thumb: lado menor 256, maior ≤ 512
_ART_JPEG_Q = {"web": 82, "thumb": 80}
_ART_SRC_EXTS = ("jpg", "jpeg", "png", "webp", "gif")   # HEIC: o Pillow sem plugin não abre
_ART_REDIRECT_MAX_AGE = 7 * 86400
_ART_RETRY_S = 3600                    # original que não renderiza: não re-tenta antes disso
# Original em qualquer host (bucket, amora, localhost de dev, file:// de script
# antigo) — casa pelo caminho.
_ART_SRC_RE = re.compile(r"/tour_assets/([A-Za-z0-9_-]+)/announcement\.([A-Za-z0-9]+)$")
_ART_VARIANT_RE = re.compile(r"([A-Za-z0-9_-]+)/announcement\.(web|thumb)\.jpg")
_art_dims = {}              # dir → {"web": (w, h), "thumb": (w, h)} — width/height do SSR
_art_failed = {}            # chave do original → time.monotonic() da última falha de render
_art_probed = {}            # dir → início da sondagem de dimensões em voo/malograda (_art_web_dims)
_art_src_cache = {"graph": None, "map": {}}
_art_meta_lock = threading.Lock()      # só pros dicts acima — nunca segura outro lock
_art_dir_locks = {}                    # dir → Lock: um render por diretório
# Teto de decodes simultâneos: o PNG maior vira ~15 MB de RGBA e o Cloud Run
# tem 512 MiB — um cartão de /pessoas pede ~50 thumbs de uma vez na 1ª visita.
_art_render_sem = threading.BoundedSemaphore(2)


def _art_variant_key(dir_, name):
    return f"tour_assets/{dir_}/announcement.{name}.jpg"


def _art_variant_url(img_url, name, absolute=False):
    """URL da variante `name` (web|thumb) da arte `img_url`, servida por
    get_tour_asset — ou None se a arte não mora em tour_assets (URL externa).
    Relativa à raiz do host por padrão; `absolute` usa SITE_URL (og:image)."""
    m = _ART_SRC_RE.search(img_url or "")
    if not m or m.group(2).lower() not in _ART_SRC_EXTS:
        return None
    return ((SITE_URL if absolute else "/")
            + f"tour_assets/{m.group(1)}/announcement.{name}.jpg")


def _render_art_variants(data):
    """{"web": (jpeg, w, h), "thumb": (jpeg, w, h)} a partir dos bytes do
    original. Levanta em formato que o Pillow não abre (HEIC sem plugin),
    arquivo corrompido ou animação (GIF animado não vira pôster parado)."""
    import io
    from PIL import Image, ImageCms, ImageOps
    with _art_render_sem:
        im = Image.open(io.BytesIO(data))
        # MPO (JPEG de iPhone com o mapa de profundidade/ganho como 2º quadro)
        # conta como "animado" pro Pillow, mas é foto parada: vale o 1º quadro.
        if getattr(im, "is_animated", False) and im.format != "MPO":
            raise ValueError("arte animada")
        fmt, icc = im.format, im.info.get("icc_profile")
        im.draft("RGB", (_ART_WEB_MAX, _ART_WEB_MAX))   # JPEG grande: decodifica já reduzido
        im = ImageOps.exif_transpose(im)
        if im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info):
            # JPEG não tem alfa: achata sobre branco (pôster; as artes de
            # produção com canal alfa são 100% opacas).
            rgba = im.convert("RGBA")
            im = Image.new("RGB", rgba.size, (255, 255, 255))
            im.paste(rgba, mask=rgba.getchannel("A"))
        elif im.mode not in ("RGB", "CMYK", "L"):
            im = im.convert("RGB")
        s = min(1.0, _ART_WEB_MAX / max(im.size))
        if s < 1:
            im = im.resize((max(1, round(im.width * s)), max(1, round(im.height * s))),
                           Image.LANCZOS, reducing_gap=3.0)
        # Cores pro sRGB, sem perfil embutido (a convenção do para_srgb de
        # scripts/ingest-drive.py): há arte exportada com perfil de MONITOR
        # (ASUS PA279) ou Display P3 — os pixels crus sairiam com as cores
        # erradas. Perfil que já é sRGB (11 das 100 artes): nada a converter
        # (~60 ms por arte à toa).
        if icc:
            try:
                prof = ImageCms.ImageCmsProfile(io.BytesIO(icc))
                if not ImageCms.getProfileDescription(prof).strip().lower().startswith("srgb"):
                    im = ImageCms.profileToProfile(
                        im, prof, ImageCms.createProfile("sRGB"), outputMode="RGB")
            except Exception:  # noqa: BLE001 — perfil ilegível: segue com os pixels crus
                pass
        if im.mode != "RGB":
            im = im.convert("RGB")
        w, h = im.size
        t = min(1.0, _ART_THUMB_SHORT / min(w, h), _ART_THUMB_LONG / max(w, h))
        thumb = (im.resize((max(1, round(w * t)), max(1, round(h * t))),
                           Image.LANCZOS, reducing_gap=3.0) if t < 1 else im)
        out = {}
        for name, v in (("web", im), ("thumb", thumb)):
            buf = io.BytesIO()
            v.save(buf, "JPEG", quality=_ART_JPEG_Q[name], optimize=True, progressive=True)
            out[name] = (buf.getvalue(), v.width, v.height)
        # JPEG que já cabe e já é leve (as artes pequenas de 2024): re-encodar
        # só engordaria — a variante web é o próprio original (o navegador
        # aplica a orientação EXIF e o perfil de cor dele).
        if fmt in ("JPEG", "MPO") and s >= 1 and len(data) <= len(out["web"][0]):
            out["web"] = (data, w, h)
        return out


def _art_dir_lock(dir_):
    with _art_meta_lock:
        return _art_dir_locks.setdefault(dir_, threading.Lock())


def _store_art_variants(dir_, out):
    """Grava as variantes já renderizadas (saída de _render_art_variants) de
    `dir_`. Levanta se a gravação falhar. Quem chama segura o
    _art_dir_lock(dir_)."""
    for name, (jpg, _w, _h) in out.items():
        STORE.write_bytes(_art_variant_key(dir_, name), jpg, content_type="image/jpeg")
    with _art_meta_lock:
        _art_dims[dir_] = {name: (w, h) for name, (_jpg, w, h) in out.items()}


def _drop_art_variants(dir_):
    """Apaga as variantes de `dir_` (best-effort): o próximo pedido re-deriva
    do original que o catálogo aponta. Quem chama segura o _art_dir_lock."""
    for name in ("web", "thumb"):
        try:
            STORE.delete(_art_variant_key(dir_, name))
        except Exception as e:  # noqa: BLE001
            print(f"[tour-art] aviso apagando {_art_variant_key(dir_, name)}: {e}")
    with _art_meta_lock:
        _art_dims.pop(dir_, None)


def _store_uploaded_art_variants(dir_, src_key, out):
    """/upload-tour: grava as variantes pré-renderizadas da arte nova — ou, se
    ela não renderizou (`out` None: HEIC, corrompida, animada), apaga as da
    arte ANTERIOR do diretório, que mostrariam o pôster velho (a rota cai no
    original). Best-effort: não derruba o save; o 1º pedido re-tenta."""
    with _art_dir_lock(dir_):
        if out is None:
            _drop_art_variants(dir_)
            with _art_meta_lock:
                _art_failed[src_key] = time.monotonic()
            return
        try:
            _store_art_variants(dir_, out)
            with _art_meta_lock:
                _art_failed.pop(src_key, None)
        except Exception as e:  # noqa: BLE001
            print(f"[tour-art] gravando variantes de {src_key}: {e}")
            _drop_art_variants(dir_)     # meia gravação = uma variante do pôster velho


def _art_sources():
    """dir → chave do original no store, pra cada schema:image do catálogo que
    aponta pra tour_assets/<dir>/announcement.<ext>. Só arte do catálogo vira
    variante (a rota não é um redimensionador genérico). Cacheado pelo grafo
    de passeios — ele mesmo cacheado pelo digest do tours.ttl."""
    from rdflib import URIRef
    g = _tours_graph()
    with _art_meta_lock:
        if _art_src_cache["graph"] is g:
            return _art_src_cache["map"]
    m = {}
    for p in (URIRef(SCHEMA_NS + "image"), URIRef("http://schema.org/image")):
        for img in g.objects(None, p):
            mm = _ART_SRC_RE.search(str(img))
            if mm and mm.group(2).lower() in _ART_SRC_EXTS:
                m[mm.group(1)] = f"tour_assets/{mm.group(1)}/announcement.{mm.group(2)}"
    with _art_meta_lock:
        _art_src_cache.update(graph=g, map=m)
    return m


def _ensure_art_variant(dir_, name):
    """True: a variante `name` de `dir_` está no store (gerada agora se
    faltava — as duas de uma vez, o decode do original é o caro). False: há
    arte no catálogo, mas ela não deriva (formato que o Pillow não abre,
    arquivo corrompido) — quem chama cai no original. None: nenhuma arte do
    catálogo mora nesse diretório, ou o original sumiu do store."""
    key = _art_variant_key(dir_, name)
    if STORE.exists(key):
        return True
    # A fonte ANTES do lock do diretório: o /upload-tour pega esse lock
    # segurando o _state_lock, e _art_sources não pode esperar por ninguém
    # com ele na mão (ordem dos locks).
    src = _art_sources().get(dir_)
    if not src:
        return None

    def failed_recently():
        with _art_meta_lock:
            t = _art_failed.get(src)
        return t is not None and time.monotonic() - t < _ART_RETRY_S

    if failed_recently():
        return False
    with _art_dir_lock(dir_):
        if STORE.exists(key):            # outra thread (ou o upload) acabou de gravar
            return True
        if failed_recently():            # falhou enquanto esperávamos o lock
            return False
        data = STORE.read_bytes(src)
        if not data:
            return None
        try:
            out = _render_art_variants(data)
        except Exception as e:  # noqa: BLE001 — formato/arquivo: não adianta re-tentar já
            print(f"[tour-art] {src} não deriva variantes: {e}")
            with _art_meta_lock:
                _art_failed[src] = time.monotonic()
            return False
        try:
            _store_art_variants(dir_, out)
        except Exception as e:  # noqa: BLE001 — store: transitório, o próximo pedido re-tenta
            print(f"[tour-art] gravando variantes de {src}: {e}")
            return False
    print(f"[tour-art] variantes geradas: {dir_} ({src})")
    return True


def _art_web_dims(img_url):
    """(w, h) da variante web da arte, se já conhecidos neste processo — pro
    width/height do <img> e o og:image:width/height do SSR. Desconhecidos:
    devolve None e, numa thread, garante a variante e lê as dimensões (o
    próximo SSR já sai completo). Nunca bloqueia o request."""
    m = _ART_SRC_RE.search(img_url or "")
    if not m or m.group(2).lower() not in _ART_SRC_EXTS:
        return None
    dir_ = m.group(1)
    with _art_meta_lock:
        dims = _art_dims.get(dir_, {}).get("web")
        if dims:
            return dims
        t = _art_probed.get(dir_)
        if t is not None and time.monotonic() - t < _ART_RETRY_S:
            return None                  # sondagem em voo, ou sem variante há pouco
        _art_probed[dir_] = time.monotonic()

    def _probe():
        import io
        try:
            if _ensure_art_variant(dir_, "web") is not True:
                return                   # fica marcada: não re-sonda antes de _ART_RETRY_S
            with _art_meta_lock:
                known = "web" in _art_dims.get(dir_, {})
            if not known:
                data = STORE.read_bytes(_art_variant_key(dir_, "web"))
                if data:
                    from PIL import Image
                    size = Image.open(io.BytesIO(data)).size   # só o cabeçalho
                    with _art_meta_lock:
                        _art_dims.setdefault(dir_, {})["web"] = size
            with _art_meta_lock:
                _art_probed.pop(dir_, None)
        except Exception as e:  # noqa: BLE001
            print(f"[tour-art] dimensões de {dir_}: {e}")
    threading.Thread(target=_probe, name=f"tour-art-{dir_}", daemon=True).start()
    return None


def _serve_art_variant(dir_, name):
    """GET /tour_assets/<dir>/announcement.<web|thumb>.jpg — ver o bloco acima."""
    try:
        ok = _ensure_art_variant(dir_, name)
    except Exception:  # noqa: BLE001 — store/catálogo fora do ar: tenta o original
        app.logger.exception("[tour-art] variante %s/%s", dir_, name)
        ok = False
    if ok is None:
        abort(404)
    if ok is False:
        # Sem variante possível: o original, sem cache (um render que passe a
        # funcionar — Pillow novo, arte re-enviada — vale no pedido seguinte).
        try:
            src = _art_sources().get(dir_)
        except Exception:  # noqa: BLE001
            src = None
        if not src:
            abort(404)
        resp = redirect(STORE.public_url(src) or f"/{src}", code=302)
        resp.headers["Cache-Control"] = "no-store"
        return resp
    key = _art_variant_key(dir_, name)
    url = STORE.public_url(key)
    if url:
        resp = redirect(url, code=302)
        resp.headers["Cache-Control"] = f"public, max-age={_ART_REDIRECT_MAX_AGE}"
        return resp
    resp = send_from_directory(WEB / "tour_assets", f"{dir_}/announcement.{name}.jpg")
    resp.headers["Cache-Control"] = "public, max-age=3600"
    return resp


@app.get("/tour_assets/<path:p>")
def get_tour_asset(p):
    """Imagens de anúncio + qualquer arquivo associado a um tour. Mesma
    lógica de /photos: redireciona pra GCS público quando o store tiver
    URL, stream local caso contrário. announcement.<web|thumb>.jpg são as
    variantes leves da arte (geradas no 1º pedido — ver _serve_art_variant)."""
    m = _ART_VARIANT_RE.fullmatch(p)
    if m:
        return _serve_art_variant(m.group(1), m.group(2))
    key = f"tour_assets/{p}"
    url = STORE.public_url(key)
    if url:
        return redirect(url, code=302)
    local = WEB / "tour_assets" / p
    if local.is_file():
        resp = send_from_directory(WEB / "tour_assets", p)
        # 1 h, como o objeto no bucket: o /upload-tour reescreve a arte NA
        # MESMA chave (announcement.<ext>) — com 1 ano immutable, quem já tinha
        # a arte antiga nunca via a nova (só no modo local/auto-hospedado).
        resp.headers["Cache-Control"] = "public, max-age=3600"
        return resp
    abort(404)


# O 302 de /photos e /clips pro bucket PODE ficar em cache: o destino é função
# só da chave (a URL pública do objeto). Sem Cache-Control ele era incacheável
# (RFC 9111 não cacheia 302 por heurística) — cada boot pagava ~600 idas ao
# Cloud Run só pros marcadores, e a Cloudflare dava BYPASS. 30 dias e não 1 ano
# porque a única coisa que muda o destino é trocar o bucket (migração pro R2,
# p.ex.): mantenha o antigo legível por 30 dias depois de repontar. O conteúdo
# em si segue o Cache-Control do objeto (storage.blob_cache_control).
BLOB_REDIRECT_CACHE = "public, max-age=2592000, immutable"
from storage import blob_cache_control  # noqa: E402 — política única com o GCS


def _blob_redirect(url):
    resp = redirect(url, code=302)
    resp.headers["Cache-Control"] = BLOB_REDIRECT_CACHE
    return resp


@app.get("/photos/<path:p>")
def get_photo(p):
    key = f"photos/{p}"
    # Se o store expõe URL pública (GCS), redireciona — muito mais eficiente
    # que streamar via Flask. Local store retorna None e cai no fallback.
    url = STORE.public_url(key)
    if url:
        return _blob_redirect(url)
    # Fallback: serve diretamente do filesystem (modo local).
    if (WEB / "photos" / p).is_file():
        resp = send_from_directory(WEB / "photos", p)
        resp.headers["Cache-Control"] = blob_cache_control(key) or "public, max-age=3600"
        return resp
    abort(404)


@app.get("/clips/<path:p>")
def get_clip(p):
    """Mesma lógica do /photos/<p>: redireciona pro bucket em modo GCS,
    senão serve do filesystem. Cobre uploads via /upload-video (vivem em
    gs://<bucket>/clips/<vhash>.*) E os transcodes de build-clips.py (que
    em modo local ficam em web/clips/<stem>.* / web/clips/audio/<stem>.m4a;
    em modo GCS o sync push-eles via deploy-cloudrun.sh --state)."""
    key = f"clips/{p}"
    url = STORE.public_url(key)
    if url:
        return _blob_redirect(url)
    if (WEB / "clips" / p).is_file():
        resp = send_from_directory(WEB / "clips", p)
        # Mesmo Cache-Control do objeto no bucket (1 dia: excluir e reenviar
        # com outro recorte reescreve a chave — ver storage.blob_cache_control).
        resp.headers["Cache-Control"] = blob_cache_control(key) or "no-cache"
        return resp
    abort(404)


@app.get("/routes.json")
def get_routes_json():
    """routes.json — bucket-first, arquivo bakeado como seed/fallback.

    Mutável: além do rebuild completo via scripts/build-routes.py, o backend
    faz upsert/remove incremental por upload/delete de tour. Bucket-first faz
    o Cloud Run servir a versão atualizada server-side sem redeploy; em modo
    local o store é o próprio `web/`, então é o mesmo arquivo."""
    text = STORE.read_text(KEY_ROUTES)
    if text is None:
        baked = WEB / "routes.json"
        if baked.exists() and baked.stat().st_size > 0:
            text = baked.read_text(encoding="utf-8")
    if text is None:
        text = '{"routes": []}'
    return _conditional(Response(text, mimetype="application/json",
                                 headers={"Cache-Control": "no-cache"}))


# ── Rotas salvas (biblioteca de rotas do editor) ─────────────────────────
def _read_saved_routes(strict=False):
    """Catálogo de rotas salvas — bucket-first, {"routes": {}} se ausente.

    Por padrão (strict=False, uso em GET) um arquivo corrompido também
    degrada pra vazio, pra não derrubar o endpoint de leitura. Em strict=True
    (uso nos mutadores save/delete-route) um arquivo PRESENTE mas corrompido
    levanta em vez de degradar — coagir pra vazio ali faria o upsert/delete
    seguinte PERSISTIR o catálogo zerado (mesmo raciocínio de
    `_load_routes_payload` pro routes.json)."""
    text = STORE.read_text(KEY_SAVED_ROUTES)
    if not text:
        return {"routes": {}}
    try:
        obj = json.loads(text)
        if not isinstance(obj, dict) or not isinstance(obj.get("routes"), dict):
            raise ValueError("saved_routes.json com formato inesperado (sem dict 'routes')")
    except (ValueError, TypeError):
        if strict:
            raise
        return {"routes": {}}
    return obj


def _write_saved_routes(catalog):
    STORE.write_text(KEY_SAVED_ROUTES, json.dumps(catalog, ensure_ascii=False),
                     content_type="application/json")


def _route_slug(name):
    """Slug do link /route/<slug> — derivado do NOME da rota (a identidade
    humana dela). Implementação única em `rwgps.route_slug` (compartilhada
    com build-routes.py); mesmo algoritmo do filenameFromName do app.js,
    pra link e arquivo baterem."""
    import rwgps
    return rwgps.route_slug(name)


def _entry_slug(entry):
    """Slug de uma entrada do catálogo — o gravado, ou derivado do nome
    (entradas legadas, salvas antes do slug existir)."""
    return entry.get("slug") or _route_slug(entry.get("name"))


_PREVIEW_MAX_PTS = 80   # pontos por miniatura no modal Carregar
_MAP_LAYER_MAX_PTS = 800   # /saved-routes?detail=1 — a camada "Rotas salvas" no mapa


def _route_preview_and_dist(state, max_pts=_PREVIEW_MAX_PTS, digits=4):
    """(preview, distMeters) da geometria de uma rota salva — preview é a
    polyline decodificada (wp + sg) reamostrada a ≤max_pts e
    arredondada a `digits` casas (4 ≈ 11 m, suficiente pra miniatura); distMeters é o
    haversine sobre a geometria CHEIA. Computado na listagem (barato pro
    catálogo pequeno; nada é persistido por um GET). (None, None) se o
    estado não decodifica."""
    import rwgps
    try:
        latlngs = rwgps.amora_route_geometry(state)["latlngs"]
    except Exception:  # noqa: BLE001
        return None, None
    dist = 0.0
    for i in range(1, len(latlngs)):
        a, b = latlngs[i - 1], latlngs[i]
        dist += rwgps.haversine_meters(a[0], a[1], b[0], b[1])
    pts = latlngs
    if len(pts) > max_pts:
        stride = (len(pts) - 1) / (max_pts - 1)
        pts = [pts[round(i * stride)] for i in range(max_pts)]
    return [[round(la, digits), round(lo, digits)] for la, lo in pts], round(dist)


@app.get("/saved-routes")
def list_saved_routes():
    """Lista das rotas salvas — mais novas primeiro. Cada item leva, além dos
    metadados, o que o modal Carregar mostra nos cards: `preview` (polyline
    reamostrada pra miniatura), `distMeters` (da geometria) e `stats`
    (subida acumulada etc., gravada pelo editor no save — o estado salvo não
    tem elevação, então o servidor não tem como derivá-la). Com `?detail=1`
    o `preview` vem bem menos reamostrado: é o traçado da camada do mapa."""
    preview_opts = {"max_pts": _MAP_LAYER_MAX_PTS, "digits": 5} if request.args.get("detail") else {}
    cat = _read_saved_routes()
    items = []
    for rid, r in cat.get("routes", {}).items():
        if not isinstance(r, dict):
            continue
        preview, dist = _route_preview_and_dist(r.get("state") or {}, **preview_opts)
        items.append({
            "id": rid,
            "name": r.get("name") or "",
            "slug": _entry_slug(r),
            "created": r.get("created"),
            "updated": r.get("updated"),
            "points": r.get("points"),
            "stats": r.get("stats") if isinstance(r.get("stats"), dict) else None,
            "preview": preview,
            "distMeters": dist,
            **({"source": r["source"]} if isinstance(r.get("source"), dict) else {}),
        })
    items.sort(key=lambda x: x.get("updated") or x.get("created") or "", reverse=True)
    text = json.dumps({"routes": items}, ensure_ascii=False)
    return _conditional(Response(text, mimetype="application/json",
                                 headers={"Cache-Control": "no-cache"}))


def _find_saved_route(ref):
    """Resolve `ref` (id hex OU slug do nome) → (rid, entrada) do catálogo de
    rotas salvas, ou (None, None). Empate de slug (nomes duplicados legados,
    de antes da unicidade) → vence a atualizada mais recentemente."""
    ref = (ref or "").strip()
    if not ref:
        return None, None
    routes = _read_saved_routes().get("routes", {})
    r = routes.get(ref)
    if isinstance(r, dict):
        return ref, r
    matches = [(k, v) for k, v in routes.items()
               if isinstance(v, dict) and _entry_slug(v) == ref]
    if not matches:
        return None, None
    return max(matches, key=lambda kv: kv[1].get("updated")
               or kv[1].get("created") or "")


@app.get("/saved-route/<ref>")
def get_saved_route(ref):
    """Estado completo (formato de compartilhamento) de uma rota salva.

    `ref` é o id hex OU o slug do nome (é o que o deep link /route/<slug>
    resolve). A resposta leva `id`/`slug` junto do estado — o cliente adota o
    id pra um re-salvar atualizar a MESMA rota (applyShareState ignora chaves
    desconhecidas)."""
    rid, r = _find_saved_route(ref)
    if not isinstance(r, dict) or not isinstance(r.get("state"), dict):
        abort(404)
    payload = dict(r["state"])
    payload["id"] = rid
    payload["slug"] = _entry_slug(r)
    if isinstance(r.get("view"), dict):
        payload["view"] = r["view"]
    text = json.dumps(payload, ensure_ascii=False)
    return _conditional(Response(text, mimetype="application/json",
                                 headers={"Cache-Control": "no-cache"}))


@app.get("/route/<slug>")
def route_deep_link(slug):
    """Link compartilhável de uma rota salva, POR NOME: /route/<slug>.

    Serve uma página pequena com as OG tags da ROTA (título = nome, descrição
    = km/subida, og:image = /route/<slug>/og.png — o traçado renderizado com
    o logo) e o conteúdo dela no corpo (_render_route_markdown: ficha, pontos
    de interesse, passeios que a usam), e redireciona o humano NA HORA pra
    /#rt=<slug> por script (fragmento nunca chega na Cloudflare nem no
    service worker, mesma razão do #st=). Quem não executa JS — crawlers de
    preview (WhatsApp/FB/Telegram), buscadores, leitores de página dos LLMs —
    fica na página: lê as tags e o conteúdo. `Accept: text/markdown` → o
    mesmo conteúdo em Markdown. Slug desconhecido degrada pro 303 antigo — o
    app abre e mostra o toast de "rota não encontrada"."""
    import html as _html
    slug = (slug or "").strip().lower()
    if not re.fullmatch(r"[a-z0-9][a-z0-9\-]{0,80}", slug):
        abort(404)
    rid, r = _find_saved_route(slug)
    if not isinstance(r, dict) or not isinstance(r.get("state"), dict):
        return redirect(f"/#rt={slug}", code=303)
    name = r.get("name") or slug
    # km · subida · quilojaules + faixa de intensidade do censo (De boa…Insano).
    line = _saved_route_facts(r)["line"]
    desc = (line + " — " if line else "") + \
        "rota traçada no amora, o mapa do Pedal Hidrográfico"
    target = f"/#rt={slug}"
    page_url = f"{SITE_URL}route/{slug}"
    og_img = f"{page_url}/og.png"
    esc = _html.escape
    try:
        md = _render_route_markdown(slug, r)
    except Exception:  # noqa: BLE001 — o conteúdo é best-effort; o link, não
        app.logger.exception("[route] conteúdo sem JS falhou pra %s", slug)
        md = None
    if md and _wants_markdown(request):
        return _markdown_response(md)
    body = (mdhtml.md_to_html(md, rewrite_url=_site_relative) if md else
            f"<h1>{esc(name)}</h1>\n<p>{esc(desc)}</p>")
    # Sem <meta http-equiv="refresh">: quem não roda JS (crawlers, leitores de
    # página dos LLMs) fica na página e lê a rota; o app precisa de JS de
    # qualquer jeito, então só o script redireciona.
    page = f"""<!doctype html>
<html lang="pt-BR"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(name)} · amora</title>
<link rel="canonical" href="{esc(page_url)}">
<link rel="alternate" type="text/markdown" href="{esc(page_url)}?format=md">
<meta property="og:type" content="website">
<meta property="og:site_name" content="amora · Pedal Hidrográfico">
<meta property="og:title" content="{esc(name)}">
<meta property="og:description" content="{esc(desc)}">
<meta property="og:url" content="{esc(page_url)}">
<meta property="og:image" content="{esc(og_img)}">
<meta property="og:image:width" content="{_ROUTE_OG_W}">
<meta property="og:image:height" content="{_ROUTE_OG_H}">
<meta name="twitter:card" content="summary_large_image">
<meta name="description" content="{esc(desc)}">
{_DOC_PAGE_LINKS}
<style>
{_DOC_PAGE_CSS}
body {{ max-width: 720px; margin: 0 auto; padding: 24px 18px 48px; }}
img {{ max-width: 100%; height: auto; border-radius: 8px; }}
</style>
</head><body>
<script>location.replace({json.dumps(target)});</script>
<article>
{body}
</article>
</body></html>"""
    return _negotiated(Response(page, mimetype="text/html",
                                headers={"Cache-Control": "no-cache"}))


# ── Imagem OG da rota (preview de link em WhatsApp/redes) ────────────────
# O traçado renderizado server-side (Pillow) sobre o fundo que o navegador
# mandou no save (as camadas ligadas, ver _ROUTE_BG_KEY) ou, sem ele, sobre a
# "Morros e Águas" (águas e cristas do MESMO FGB de hidrografia que a camada do
# mapa, lidas por range request com bbox via o pacote flatgeobuf) — com o nome
# da rota no canto superior esquerdo, o logo do amora no superior direito e o
# badge de energia (kJ + faixa de intensidade do censo) no inferior direito e
# a agulha apontando pro sul no inferior esquerdo.
# 1200×630 (proporção padrão de og:image), renderizado a 2× e reduzido com
# LANCZOS (anti-aliasing).
#
# O card é PRÉ-RENDERIZADO no /save-route (fora do lock, ainda no request —
# a CPU do Cloud Run só é garantida durante requests) e persistido no store
# (route_og/<id>.png), então o crawler do WhatsApp recebe na hora e o card
# sobrevive a restart de instância; o render on-the-fly fica de fallback pra
# rotas salvas antes do pré-render existir.
_ROUTE_OG_W, _ROUTE_OG_H = 1200, 630
_ROUTE_OG_KEY = "route_og/{rid}.png"
# Marca gravada no PNG (chunk tEXt) a cada mudança do DESENHO do card. Um blob
# guardado sem a marca atual é de um desenho antigo e é refeito no próximo GET
# — sem trocar a chave nem deixar órfão no bucket. v4: nome da rota e NENHUMA
# nota de crédito (decisão do coletivo, apesar das diretrizes de atribuição).
# v5: agulha pro sul.
_ROUTE_OG_MARK = ("amora", "og-v5")
_ROUTE_OG_MARK_BYTES = b"amora\x00og-v5"
# Margem de cima maior que as outras: o nome da rota mora ali (o app.js usa os
# mesmos números pra enquadrar o fundo).
_ROUTE_OG_PAD, _ROUTE_OG_PAD_TOP = 90, 130
_route_og_cache = {}            # (rid, updated) → bytes da imagem (PNG ou JPEG)
# Fundo do card mandado pelo navegador no /save-route: as camadas de mapa que a
# pessoa tinha ligadas, já enquadradas na rota (1200×630, Web Mercator, girado
# como for preciso pra rota sair grande). Sem ele o fundo é a Morros e Águas
# desenhada aqui, norte pra cima.
_ROUTE_BG_KEY = "route_bg/{rid}.jpg"
_ROUTE_BG_MAX_CHARS = 2_000_000     # data URL
_ROUTE_OG_CACHE_MAX = 32

# FGB via storage.googleapis.com, NÃO telhas.pedalhidrografi.co: a
# Cloudflare 403a user-agents não-browser (urllib), e do Cloud Run o GCS
# direto é mais perto de qualquer jeito. Mesmo arquivo.
_OG_HIDRO_FGB = "https://storage.googleapis.com/telhas/viario/south-america-hidro.fgb"
_OG_HIDRO_MAIN_KM2 = 150        # acima disso, só rio/canal/crista (como as miniaturas)
_OG_HIDRO_MAX_FEATURES = 2500
_OG_HIDRO_TIMEOUT_S = 12

# Faixas de intensidade do censo (fonte canônica: intensityFor em
# censo.html) + as cores da pill de lá: (teto exclusivo kJ, rótulo, bg, fg).
# NÃO chame de _intensity_for: esse nome é o helper de módulo (só o rótulo)
# usado pelo feed e pelo SSR — a colisão de nomes fazia o repr da tupla
# vazar pro <article> e pro RSS ("510 quilojaules (('Frito', …))").
_INTENSITY_BANDS = [
    (150,  "De boa",      (211, 242, 224), (20, 83, 45)),
    (300,  "Ok",          (230, 244, 207), (63, 98, 18)),
    (500,  "Endorfinado", (253, 238, 199), (138, 90, 6)),
    (1000, "Frito",       (255, 225, 212), (154, 52, 18)),
    (None, "Insano",      (251, 213, 213), (140, 31, 31)),
]


def _intensity_badge_for(kj):
    for cap, label, bg, fg in _INTENSITY_BANDS:
        if cap is None or kj < cap:
            return label, bg, fg


_og_fonts = {}      # arquivo → (bytes TTF, codepoints que a fonte tem)


def _og_font_data(name):
    """Fonte do próprio repo (web/fonts/, woff2) convertida pra TTF em memória
    via fontTools — Pillow não lê woff2. Conversão uma vez por processo."""
    if name not in _og_fonts:
        import io
        from fontTools.ttLib import TTFont
        f = TTFont(str(WEB / "fonts" / name))
        f.flavor = None
        buf = io.BytesIO()
        f.save(buf)
        _og_fonts[name] = (buf.getvalue(), frozenset(f.getBestCmap()))
    return _og_fonts[name]


def _og_font(size, name="ibm-plex-mono-600.woff2"):
    import io
    from PIL import ImageFont
    return ImageFont.truetype(io.BytesIO(_og_font_data(name)[0]), size)


def _draw_route_name(d, name, ss, max_w):
    """Nome da rota numa plaquinha no canto superior esquerdo: uma linha, a
    letra encolhendo até caber (e reticências se nem assim). Caracteres que a
    fonte não tem (emoji) saem — virariam quadradinhos."""
    face = "fredoka-600.woff2"
    have = _og_font_data(face)[1]
    name = name.replace("→", ">")
    text = " ".join("".join(c if ord(c) in have else " " for c in name).split())
    if not text:
        return
    px_, py_ = 22 * ss, 14 * ss
    size = 40 * ss
    font = _og_font(size, face)
    while size > 28 * ss and d.textlength(text, font=font) > max_w - 2 * px_:
        size -= 2 * ss
        font = _og_font(size, face)
    if d.textlength(text, font=font) > max_w - 2 * px_:
        while len(text) > 1 and d.textlength(text + "…", font=font) > max_w - 2 * px_:
            text = text[:-1]
        text = text.rstrip() + "…"
    # Altura pela métrica da fonte (não pela do texto): a plaquinha não muda de
    # tamanho conforme o nome tenha acento ou descendente.
    ascent, descent = font.getmetrics()
    x0, y0 = 36 * ss, 36 * ss
    x1 = x0 + d.textlength(text, font=font) + 2 * px_
    y1 = y0 + ascent + descent + 2 * py_
    d.rounded_rectangle([x0, y0, x1, y1], radius=18 * ss,
                        fill=(255, 255, 255), outline=(52, 60, 70), width=2 * ss)
    d.text((x0 + px_, y0 + py_), text, font=font, fill=(36, 42, 51))


def _draw_south_needle(d, cx, cy, ss, south=(0.0, 1.0)):
    """Agulha apontando pro SUL, com "S" (convenção do coletivo — a mesma da
    Arte de anúncio). `south` = direção unitária do sul na tela: pra baixo no
    card norte pra cima, inclinada no fundo girado."""
    ink, r = (36, 42, 51), 36 * ss
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(255, 255, 255),
              outline=(52, 60, 70), width=2 * ss)
    sx, sy = south

    def at(along, side=0):      # ao longo do sul / de lado, a partir do centro
        return (cx + (sx * along - sy * side) * ss, cy + (sy * along + sx * side) * ss)
    d.polygon([at(-29), at(-9, 8), at(-9, -8)], fill=(176, 184, 194))
    d.polygon([at(9), at(-9, 8), at(-9, -8)], fill=ink)
    d.text(at(22), "S", font=_og_font(19 * ss, "fredoka-600.woff2"), fill=ink, anchor="mm")


def _fetch_og_hidro(bb):
    """Feições da Morros e Águas pra bbox do card, numa thread com timeout —
    o /save-route não pode pendurar num range request lento. None = falhou/
    estourou o tempo (o card sai sem águas; melhor card sem fundo que save
    travado)."""
    out = {}

    def work():
        try:
            import flatgeobuf
            fc = flatgeobuf.load_http(
                _OG_HIDRO_FGB,
                bbox=(bb["west"], bb["south"], bb["east"], bb["north"]))
            out["feats"] = fc["features"] if isinstance(fc, dict) else list(fc)
        except Exception as e:  # noqa: BLE001
            print(f"[route-og] hidro FGB indisponível: {e}")
    t = threading.Thread(target=work, daemon=True)
    t.start()
    t.join(_OG_HIDRO_TIMEOUT_S)
    return out.get("feats")


def _bbox_area_km2(bb):
    """Área aproximada da bbox em km² — espelho do bboxAreaKm2 do app.js."""
    mid = math.radians((bb["south"] + bb["north"]) / 2)
    height = (bb["north"] - bb["south"]) * 111.32
    width = (bb["east"] - bb["west"]) * 111.32 * math.cos(mid)
    return abs(height * width)


def _og_hidro_style(p, main_only):
    """Espelho do hidroStyleFor do app.js (folha JOSM "Morros e Águas"):
    rio verde w5, demais águas ocre w3, crista laranja w3; tracejado quando
    em túnel/canalizado. main_only (bbox grande) filtra a renda ilegível."""
    tunnel = bool(p.get("tunnel")) and p.get("tunnel") != "no"
    if p.get("natural") == "ridge":
        return (239, 122, 48), 3, False
    ww = p.get("waterway")
    if ww == "river":
        return (166, 192, 69), 5, tunnel
    if main_only and ww not in ("canal", "riverbank"):
        return None
    if ww:
        return (221, 184, 79), 3, tunnel
    return None if main_only else ((136, 136, 136), 2, False)


def _draw_dashed(d, pts, fill, width, dash, gap):
    """Polyline tracejada — Pillow não tem dash nativo: caminha os segmentos
    acumulando distância e alterna a caneta a cada dash/gap px."""
    on, rem = True, dash
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        seg = math.hypot(x2 - x1, y2 - y1)
        pos = 0.0
        while pos < seg:
            step = min(rem, seg - pos)
            t0, t1 = pos / seg, (pos + step) / seg
            if on:
                d.line([(x1 + (x2 - x1) * t0, y1 + (y2 - y1) * t0),
                        (x1 + (x2 - x1) * t1, y1 + (y2 - y1) * t1)],
                       fill=fill, width=width)
            pos += step
            rem -= step
            if rem <= 0:
                on = not on
                rem = dash if on else gap


def _merc_xy(lat, lng):
    """Web Mercator normalizado em [0,1]² — o mesmo mercX/mercY do app.js."""
    s = math.sin(math.radians(max(-85.0511287798, min(85.0511287798, lat))))
    return (lng + 180) / 360, 0.5 - math.log((1 + s) / (1 - s)) / (4 * math.pi)


def _preview_corners(preview):
    """Cantos do fundo em (lat, lng): superior esquerdo, superior direito e
    inferior esquerdo. `bounds` [o, s, l, n] é o formato antigo (norte pra
    cima), de rotas já salvas e de app.js em cache. None = não dá pra usar."""
    try:
        if "corners" in preview:
            pts = [(float(a), float(b)) for a, b in preview["corners"]]
        else:
            west, south, east, north = (float(v) for v in preview["bounds"])
            if not (west < east and south < north):
                return None
            pts = [(north, west), (north, east), (south, west)]
    except (KeyError, TypeError, ValueError, OverflowError):
        return None
    if len(pts) != 3 or not all(-85.06 <= a <= 85.06 and -180 <= b <= 180 for a, b in pts):
        return None
    (x0, y0), (x1, y1), (x2, y2) = (_merc_xy(a, b) for a, b in pts)
    # Cantos alinhados (ou repetidos) não definem quadro nenhum.
    if abs((x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)) < 1e-15:
        return None
    return pts


def _parse_route_preview(p):
    """Valida o `preview` do /save-route ({image, corners}). Devolve
    (jpeg, meta) ou None — prévia ruim nunca impede o save."""
    prefix = "data:image/jpeg;base64,"
    if not isinstance(p, dict):
        return None
    data, corners = p.get("image"), _preview_corners(p)
    if (corners is None or not isinstance(data, str) or not data.startswith(prefix)
            or len(data) > _ROUTE_BG_MAX_CHARS):
        return None
    try:
        import io
        from PIL import Image
        img = Image.open(io.BytesIO(base64.b64decode(data[len(prefix):], validate=True)))
        # O tamanho sai do cabeçalho, ANTES de decodificar os pixels.
        if img.format != "JPEG" or img.size != (_ROUTE_OG_W, _ROUTE_OG_H):
            return None
        buf = io.BytesIO()
        img.convert("RGB").save(buf, "JPEG", quality=90)    # sem metadados
    except Exception as e:  # noqa: BLE001
        print(f"[route-og] prévia recusada: {e}")
        return None
    return buf.getvalue(), {"corners": [list(c) for c in corners]}


def _render_route_og(entry, background=None):
    """Card da rota. `background` = JPEG do /save-route (ver _ROUTE_BG_KEY),
    projetado pelos `entry["preview"]["bounds"]`; sem ele, Morros e Águas."""
    import io
    import rwgps
    from PIL import Image, ImageDraw
    latlngs = rwgps.amora_route_geometry(entry["state"])["latlngs"]
    ss = 2
    w, h, pad = _ROUTE_OG_W * ss, _ROUTE_OG_H * ss, _ROUTE_OG_PAD * ss
    pad_top = _ROUTE_OG_PAD_TOP * ss
    min_lat = min(p[0] for p in latlngs)
    max_lat = max(p[0] for p in latlngs)
    min_lng = min(p[1] for p in latlngs)
    max_lng = max(p[1] for p in latlngs)
    kx = math.cos(math.radians((min_lat + max_lat) / 2))
    span_x = max((max_lng - min_lng) * kx, 1e-6)
    span_y = max(max_lat - min_lat, 1e-6)
    s = min((w - 2 * pad) / span_x, (h - pad_top - pad) / span_y)
    ox = (w - span_x * s) / 2
    oy = pad_top + (h - pad_top - pad - span_y * s) / 2

    def to_px(la, lo):
        return (ox + (lo - min_lng) * kx * s, oy + (max_lat - la) * s)

    preview = entry.get("preview") if background else None
    img = None
    south = (0.0, 1.0)
    corners = _preview_corners(preview) if isinstance(preview, dict) else None
    if corners:
        try:
            img = Image.open(io.BytesIO(background)).convert("RGB").resize((w, h), Image.LANCZOS)
            (x0, y0), (xr, yr), (xb, yb) = (_merc_xy(*c) for c in corners)
            # p = canto + u·(borda de cima) + v·(borda esquerda)
            ux, uy, vx, vy = xr - x0, yr - y0, xb - x0, yb - y0
            det = ux * vy - uy * vx

            def to_px(la, lo):      # noqa: F811 — a projeção passa a ser a do fundo
                x, y = _merc_xy(la, lo)
                dx, dy = x - x0, y - y0
                return ((dx * vy - dy * vx) / det * w, (ux * dy - uy * dx) / det * h)
            # Sul = +y no Mercator, levado pra tela.
            sx, sy = -vx / det * w, ux / det * h
            south = (sx / math.hypot(sx, sy), sy / math.hypot(sx, sy))
        except Exception as e:  # noqa: BLE001
            print(f"[route-og] fundo do navegador falhou: {e}")
            img = None
    custom = img is not None
    pts = [to_px(la, lo) for la, lo in latlngs]

    if not custom:
        img = Image.new("RGB", (w, h), (238, 241, 244))     # --surface do app
    d = ImageDraw.Draw(img)

    # ── Basemap Morros e Águas: bbox GEO da viewBox INTEIRA (inversa da
    # projeção nos cantos), pra água preencher o card até as bordas.
    bb = {
        "west":  min_lng - ox / (kx * s),
        "east":  min_lng + (w - ox) / (kx * s),
        "north": max_lat + oy / s,
        "south": max_lat - (h - oy) / s,
    }
    main_only = _bbox_area_km2(bb) > _OG_HIDRO_MAIN_KM2
    hidro = [] if custom else (_fetch_og_hidro(bb) or [])
    drawn = 0
    for feat in hidro:
        if drawn >= _OG_HIDRO_MAX_FEATURES:
            break
        style = _og_hidro_style(feat.get("properties") or {}, main_only)
        if not style:
            continue
        rgb, weight, dashed = style
        geom = feat.get("geometry") or {}
        parts = [geom.get("coordinates")] if geom.get("type") == "LineString" \
            else geom.get("coordinates") if geom.get("type") == "MultiLineString" else []
        for coords in parts or []:
            if not isinstance(coords, list) or len(coords) < 2:
                continue
            ppts = [to_px(c[1], c[0]) for c in coords]   # FGB/GeoJSON: [lng,lat]
            # Fora do canvas inteiro → pula.
            if (max(p[0] for p in ppts) < 0 or min(p[0] for p in ppts) > w
                    or max(p[1] for p in ppts) < 0 or min(p[1] for p in ppts) > h):
                continue
            if dashed:
                _draw_dashed(d, ppts, rgb, weight * ss, 8 * ss, 10 * ss)
            else:
                d.line(ppts, fill=rgb, width=weight * ss, joint="curve")
            drawn += 1

    # ── Traçado por cima (casing branco, como as miniaturas).
    d.line(pts, fill=(255, 255, 255), width=17 * ss, joint="curve")   # casing
    d.line(pts, fill=(255, 91, 58), width=9 * ss, joint="curve")      # --route

    def dot(p, rgb, radius):
        rim = radius + 3 * ss
        d.ellipse([p[0] - rim, p[1] - rim, p[0] + rim, p[1] + rim],
                  fill=(255, 255, 255))
        d.ellipse([p[0] - radius, p[1] - radius, p[0] + radius, p[1] + radius],
                  fill=rgb)
    dot(pts[0], (46, 139, 87), 12 * ss)      # início (verde)
    dot(pts[-1], (179, 67, 30), 10 * ss)     # fim (laranja-escuro)

    # ── Badge de energia (quilojaules + faixa do censo), canto inferior
    # direito — pill com as cores da coluna Intensidade do censo. Só quando o
    # editor gravou stats.energyKj no save (o estado salvo não tem elevação).
    st = entry.get("stats") if isinstance(entry.get("stats"), dict) else None
    kj = st.get("energyKj") if st else None
    if isinstance(kj, (int, float)) and math.isfinite(kj):
        try:
            label, bg_rgb, fg_rgb = _intensity_badge_for(float(kj))
            text = f"{round(kj)} kJ · {label}"
            font = _og_font(24 * ss)
            tb = d.textbbox((0, 0), text, font=font)
            tw, th = tb[2] - tb[0], tb[3] - tb[1]
            px_, py_ = 18 * ss, 11 * ss
            x1, y1 = w - 36 * ss, h - 36 * ss
            x0, y0 = x1 - tw - 2 * px_, y1 - th - 2 * py_
            d.rounded_rectangle([x0, y0, x1, y1], radius=(th + 2 * py_) // 2,
                                fill=bg_rgb, outline=(255, 255, 255), width=2 * ss)
            d.text((x0 + px_ - tb[0], y0 + py_ - tb[1]), text, font=font, fill=fg_rgb)
        except Exception as e:  # noqa: BLE001 — sem fontTools/brotli, card sai sem badge
            print(f"[route-og] badge de energia falhou: {e}")

    try:        # canto inferior esquerdo (o direito é do badge)
        _draw_south_needle(d, (36 + 36) * ss, h - (36 + 36) * ss, ss, south)
    except Exception as e:  # noqa: BLE001 — sem fontTools/brotli, card sai sem agulha
        print(f"[route-og] agulha do sul falhou: {e}")

    try:        # o logo ocupa o canto direito: o nome vai até antes dele
        _draw_route_name(d, str(entry.get("name") or ""), ss, w - (36 + 120 + 24 + 36) * ss)
    except Exception as e:  # noqa: BLE001 — sem fontTools/brotli, card sai sem nome
        print(f"[route-og] nome da rota falhou: {e}")

    logo = Image.open(WEB / "img" / "amora-icon.png").convert("RGBA")
    lw = 120 * ss
    logo = logo.resize((lw, lw), Image.LANCZOS)
    img.paste(logo, (w - lw - 36 * ss, 36 * ss), logo)

    img = img.resize((_ROUTE_OG_W, _ROUTE_OG_H), Image.LANCZOS)
    if custom:
        # Fundo de tiles/relevo não cabe numa paleta: JPEG (o og.png passa a
        # sair como image/jpeg), com a mesma marca no comentário.
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=82, optimize=True, comment=_ROUTE_OG_MARK_BYTES)
        return buf.getvalue()
    # PNG-8 (paleta adaptativa): a arte é de cores chapadas, quantiza sem
    # perda visível e corta o peso ~3× — o WhatsApp rejeita og:image grande.
    img = img.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    from PIL import PngImagePlugin
    meta = PngImagePlugin.PngInfo()
    meta.add_text(*_ROUTE_OG_MARK)
    buf = io.BytesIO()
    img.save(buf, "PNG", optimize=True, pnginfo=meta)
    return buf.getvalue()


def _og_mimetype(data):
    return "image/png" if data.startswith(b"\x89PNG") else "image/jpeg"


def _og_cache_put(key, png):
    _route_og_cache[key] = png
    while len(_route_og_cache) > _ROUTE_OG_CACHE_MAX:
        _route_og_cache.pop(next(iter(_route_og_cache)))


_og_render_lock = threading.RLock()   # um render por vez (thread do save × GET lazy)


def _refresh_route_og(rid, r=None):
    """(Re)renderiza e PERSISTE o card OG da rota `rid` no store. Chamado em
    thread pelo /save-route (ver _refresh_route_og_async) e, lazy, no primeiro
    GET de uma rota antes do pré-render existir. Falha → apaga o blob antigo
    (melhor card nenhum do que o card de um traçado que já mudou) e devolve
    None. Serializado por _og_render_lock."""
    with _og_render_lock:
        return _render_and_store_route_og(rid, r)


def _refresh_route_og_async(rid, r):
    """Pré-render do card OG DEPOIS da resposta do /save-route: FGB por range
    request + Pillow levam ~2 s e o usuário esperava isso tudo pra ver o
    link/QR. Best-effort — o GET do og.png segue com o render lazy como rede
    de segurança (no Cloud Run a CPU fora de request é throttled e a thread
    pode demorar; o lazy cobre, e o _og_render_lock evita render duplo)."""
    def _run():
        try:
            _refresh_route_og(rid, r)
        except Exception as e:  # noqa: BLE001
            print(f"[route-og] pré-render em thread falhou pra {rid}: {e}")
    threading.Thread(target=_run, name=f"route-og-{rid}", daemon=True).start()


def _render_and_store_route_og(rid, r=None):
    if r is None:
        _, r = _find_saved_route(rid)
    if not isinstance(r, dict) or not isinstance(r.get("state"), dict):
        return None
    key = _ROUTE_OG_KEY.format(rid=rid)
    background = None
    if r.get("preview"):
        try:
            background = STORE.read_bytes(_ROUTE_BG_KEY.format(rid=rid))
        except Exception:  # noqa: BLE001
            background = None
    try:
        png = _render_route_og(r, background)
    except Exception as e:  # noqa: BLE001 — sem Pillow/estado degenerado
        print(f"[route-og] render falhou pra {rid}: {e}")
        try:
            STORE.delete(key)
        except Exception:  # noqa: BLE001
            pass
        _route_og_cache.pop((rid, r.get("updated") or ""), None)
        return None
    try:
        STORE.write_bytes(key, png, content_type=_og_mimetype(png))
    except Exception as e:  # noqa: BLE001
        print(f"[route-og] persistência falhou pra {rid}: {e}")
    _og_cache_put((rid, r.get("updated") or ""), png)
    return png


@app.get("/route/<slug>/og.png")
def route_og_png(slug):
    """Imagem do card de compartilhamento da rota. Ordem: cache em memória
    (id+updated) → blob pré-renderizado pelo /save-route → render lazy (rota
    salva antes do pré-render existir), que também persiste. A borda
    (Cloudflare) pode cachear por 1 h (max-age)."""
    slug = (slug or "").strip().lower()
    rid, r = _find_saved_route(slug)
    if not isinstance(r, dict) or not isinstance(r.get("state"), dict):
        abort(404)
    key = (rid, r.get("updated") or "")
    png = _route_og_cache.get(key)
    if png is None:
        try:
            png = STORE.read_bytes(_ROUTE_OG_KEY.format(rid=rid))
        except Exception:  # noqa: BLE001
            png = None
        if png is not None and _ROUTE_OG_MARK_BYTES not in png:
            png = None   # desenho antigo (sem o crédito): refaz e regrava abaixo
        if png is not None:
            _og_cache_put(key, png)
    if png is None:
        with _og_render_lock:
            # A thread do /save-route pode ter acabado de renderizar este card.
            png = _route_og_cache.get(key) or _refresh_route_og(rid, r)
    if png is None:
        abort(404)
    return Response(png, mimetype=_og_mimetype(png),
                    headers={"Cache-Control": "public, max-age=3600"})


_ROUTE_VIEW_MAX_CHARS = 4000


def _parse_route_view(v):
    """Camadas guardadas com a rota: {layers: {id: opacidade 0–100}, settings:
    {grupo: {chave: número|bool|null|nome}}}. Aqui só o formato e o tamanho; quem
    confere ids e faixas é o app (applyRouteView). None = nada a guardar."""
    if not isinstance(v, dict) or not isinstance(v.get("layers"), dict):
        return None
    name = re.compile(r"[A-Za-z0-9][A-Za-z0-9\-]{0,39}")

    def num(x):     # comparação (não isfinite): inteiro gigante não estoura
        return isinstance(x, (int, float)) and not isinstance(x, bool) and -1e9 < x < 1e9
    layers = {k: p for k, p in v["layers"].items()
              if name.fullmatch(k) and num(p) and 0 <= p <= 100}
    groups = v.get("settings") if isinstance(v.get("settings"), dict) else {}
    out = {"layers": layers, "settings": {
        g: {k: x for k, x in vals.items()
            if name.fullmatch(k) and (x is None or isinstance(x, bool) or num(x)
                                      or (isinstance(x, str) and name.fullmatch(x)))}
        for g, vals in groups.items() if name.fullmatch(g) and isinstance(vals, dict)}}
    return out if len(json.dumps(out)) <= _ROUTE_VIEW_MAX_CHARS else None


def _parse_route_source(v):
    """Origem de uma rota importada (scripts/migrar-rwgps.py): {url, date?
    AAAA-MM-DD}. None = rota desenhada aqui."""
    if not isinstance(v, dict) or not re.fullmatch(
            r"https://ridewithgps\.com/routes/\d{1,12}", str(v.get("url") or "")):
        return None
    out = {"url": v["url"]}
    try:
        day = datetime.strptime(str(v.get("date") or ""), "%Y-%m-%d")
        out["date"] = day.replace(tzinfo=timezone.utc).isoformat()
    except ValueError:
        pass
    return out


@app.post("/save-route")
def save_route():
    """Upsert de uma rota salva. Body JSON: {name, state, stats?, id?, preview?,
    view?, source?} (`source` = de onde a rota foi importada, ver
    _parse_route_source; `preview` = o fundo do card de link, ver _parse_route_preview;
    `view` = as camadas com que o link abre, ver _parse_route_view).
    Devolve {id, slug}. `state` é o objeto de snapshotForShare() do editor
    (wp + sg + rm + n); `stats` (ascentM/descentM/energyKj) vem do editor —
    o estado salvo não tem elevação, então é a única fonte de ↑ e kJ. Passar
    `id` (de uma rota existente) sobrescreve in-place; sem id, gera um. O
    NOME é obrigatório e único (case/acento-insensível, via slug): é ele que
    vira o link /route/<slug> — colisão com outra rota devolve 409 com o
    id/name da existente, e o cliente pergunta se o usuário quer atualizá-la
    (re-salva com esse id) ou trocar o nome.

    SEM @serialized de propósito: só o miolo read-modify-write roda sob o
    _state_lock. O resync dos tours (trava por conta própria) roda depois,
    fora do lock; o PRÉ-RENDER do card OG (FGB + Pillow — ~2 s) vai pra uma
    thread depois da resposta (ver _refresh_route_og_async)."""
    data = request.get_json(silent=True) or {}
    state = data.get("state")
    if (not isinstance(state, dict) or not isinstance(state.get("wp"), list)
            or not state["wp"]):
        return jsonify(error="state inválido (sem waypoints)"), 400
    name = str(data.get("name") or state.get("n") or "").strip()
    if not name:
        return jsonify(error="dê um nome à rota (é ele que vira o link)"), 400
    slug = _route_slug(name)
    if not slug:
        return jsonify(error="nome inválido pro link — use ao menos uma letra ou número"), 400
    rid = str(data.get("id") or "").strip() or uuid.uuid4().hex[:12]
    if not (1 <= len(rid) <= 32) or not all(c in "0123456789abcdef" for c in rid):
        return jsonify(error="id inválido (esperado hex)"), 400
    preview = _parse_route_preview(data.get("preview"))
    view = _parse_route_view(data.get("view"))
    with _state_lock:
        try:
            cat = _read_saved_routes(strict=True)
        except (ValueError, TypeError) as e:
            return jsonify(error=f"saved_routes.json corrompido, recusando salvar: {e}"), 500
        routes = cat.setdefault("routes", {})
        for other_id, other in routes.items():
            if other_id == rid or not isinstance(other, dict):
                continue
            if _entry_slug(other) == slug:
                # id/name da rota existente vão junto: o cliente pergunta se o
                # usuário quer ATUALIZÁ-LA (re-salva com esse id) ou renomear.
                return jsonify(
                    error=f'já existe uma rota chamada "{other.get("name") or slug}"',
                    slug=slug, id=other_id, name=other.get("name") or slug), 409
        existing = routes.get(rid)
        # Pontos ao lado da rota: um editor que não os conhece (rascunho reaberto,
        # app antigo) não os apaga. Tirar é mandar `pois: []`.
        old_pois = ((existing.get("state") or {}).get("pois")
                    if isinstance(existing, dict) else None)
        if "pois" not in state and old_pois:
            state["pois"] = old_pois
        now = datetime.now(timezone.utc).isoformat()
        # Stats do editor — só números finitos entram. energyKj alimenta o
        # badge do card OG e a faixa de intensidade (De boa…Insano).
        stats_in = data.get("stats")
        stats = None
        if isinstance(stats_in, dict):
            stats = {k: round(float(v), 1) for k, v in stats_in.items()
                     if k in ("ascentM", "descentM", "energyKj")
                     and isinstance(v, (int, float)) and math.isfinite(v)}
            stats = stats or None
        routes[rid] = {
            "name": name,
            "slug": slug,
            "state": state,
            "points": len(state["wp"]),
            "stats": stats,
            "created": (existing or {}).get("created") if isinstance(existing, dict) else None,
            "updated": now,
        }
        # Trazida de outro serviço: de onde veio e, na 1ª vez, a data do passeio
        # no lugar da de hoje (senão a importação enterra as rotas recentes).
        source = _parse_route_source(data.get("source")) or (
            existing.get("source") if isinstance(existing, dict) else None)
        if source:
            routes[rid]["source"] = source
            if not isinstance(existing, dict):
                routes[rid]["created"] = routes[rid]["updated"] = source.get("date") or now
        if not routes[rid]["created"]:
            routes[rid]["created"] = now
        # Prévia nova vale; sem ela, a antiga só se o traçado é o mesmo (senão o
        # fundo não casa mais com a rota).
        old = existing if isinstance(existing, dict) else {}
        old_state = old.get("state") or {}
        if preview:
            routes[rid]["preview"] = preview[1]
        elif (old.get("preview") and old_state.get("wp") == state.get("wp")
                and old_state.get("sg") == state.get("sg")):
            routes[rid]["preview"] = old["preview"]
        # As camadas não dependem do traçado: sem novas (salvo pela Arte de
        # anúncio, app antigo), ficam as de antes.
        if view or old.get("view"):
            routes[rid]["view"] = view or old["view"]
        try:
            _write_saved_routes(cat)
        except Exception as e:  # noqa: BLE001
            return jsonify(error=f"persistência: {e}"), 500
    print(f"[save-route] id={rid} slug={slug} pts={routes[rid]['points']} name={name!r}")
    # O fundo é gravado ANTES da resposta (quem cola o link já pede o card), e o
    # card antigo sai pra um GET apressado não o receber.
    try:
        if preview:
            STORE.write_bytes(_ROUTE_BG_KEY.format(rid=rid), preview[0], content_type="image/jpeg")
        STORE.delete(_ROUTE_OG_KEY.format(rid=rid))
    except Exception as e:  # noqa: BLE001 — sem o fundo, o card sai com as águas
        print(f"[save-route] prévia não gravada: {e}")
    # Passeios que usam esta rota salva como ph:linkRoute (provider amora)
    # ganham a geometria nova em routes.json na hora. Best-effort e local
    # (sem rede); _sync_tour_route trava o que precisa por conta própria.
    synced = 0
    try:
        synced = _resync_amora_route_tours(slug)
    except Exception as e:  # noqa: BLE001
        print(f"[save-route] resync de tours falhou: {e}")
    # Pré-render do card OG (WhatsApp/redes) em thread, depois da resposta.
    _refresh_route_og_async(rid, routes[rid])
    return jsonify(id=rid, slug=slug, syncedTours=synced)


@app.post("/delete-route/<rid>")
@serialized
def delete_route(rid):
    rid = (rid or "").strip()
    try:
        cat = _read_saved_routes(strict=True)
    except (ValueError, TypeError) as e:
        return jsonify(error=f"saved_routes.json corrompido, recusando apagar: {e}"), 500
    if rid not in cat.get("routes", {}):
        return jsonify(error="rota não encontrada", id=rid), 404
    del cat["routes"][rid]
    try:
        _write_saved_routes(cat)
    except Exception as e:  # noqa: BLE001
        return jsonify(error=f"persistência: {e}"), 500
    # Card OG pré-renderizado e o fundo dele saem junto (best-effort).
    for key in (_ROUTE_OG_KEY, _ROUTE_BG_KEY):
        try:
            STORE.delete(key.format(rid=rid))
        except Exception:  # noqa: BLE001
            pass
    print(f"[delete-route] id={rid}")
    return jsonify(id=rid, deleted=True)


# URL pública canônica — usada no feed RSS (links absolutos). Override por
# env pra quem servir o app em outro domínio.
SITE_URL = (os.environ.get("PUBLIC_BASE_URL")
            or "https://amora.pedalhidrografi.co").rstrip("/") + "/"

# Cache do XML do feed, chaveado pelo hash do tours.ttl — parsear 100 KB de
# Turtle por request seria caro; assim só re-renderiza quando o
# catálogo de tours muda (upload/delete de tour ou edição out-of-band).
_feed_cache = {"digest": None, "xml": None}
_feed_lock = threading.Lock()


def _fmt_moving_duration(dur):
    """xsd:duration 'PT3H30M' → '3h30' / 'PT45M' → '45min'. None se não parsear."""
    import re
    m = re.fullmatch(r"PT(?:(\d+)H)?(?:(\d+)M)?(?:[\d.]+S)?", str(dur))
    if not m or (m.group(1) is None and m.group(2) is None):
        return None
    h, mi = int(m.group(1) or 0), int(m.group(2) or 0)
    return f"{h}h{mi:02d}" if h else f"{mi}min"


def _person_name(g, p):
    """Nome de exibição: schema:name (nome real), senão schema:alternateName
    (apelido/handle), senão o slug opaco da IRI (pes:<slug8> → '<slug8>') como
    último recurso — alternateName é só Warning no PersonShape, não obrigatório."""
    from rdflib import Namespace
    SCHEMA = Namespace("https://schema.org/")
    name = g.value(p, SCHEMA.name)
    if name:
        return str(name)
    alt = g.value(p, SCHEMA.alternateName)
    if alt:
        return str(alt)
    return str(p).split("/")[-1].split("#")[-1]


def _tour_display_title(g, t):
    """dcterms:title com prefixo de série(s): "PH 95: …" / "PH 79 & BP 4: …".
    Código = slug da IRI da série (phd:PH → "PH"), como no app. Ordena por
    sequência decrescente pra série de longa data vir primeiro — o grafo RDF
    não preserva a ordem do Turtle."""
    from rdflib import Namespace
    PH = Namespace(PH_NS)
    DCT = Namespace("http://purl.org/dc/terms/")
    title = str(g.value(t, DCT.title) or t).strip()
    editions = []
    for assoc in g.objects(t, PH.inSeriesEdition):
        ev = g.value(assoc, PH.inEventSeries)
        seq = g.value(assoc, PH.sequenceInSeries)
        if ev is not None and seq is not None:
            code = str(ev).split("/")[-1].split("#")[-1]
            try:
                editions.append((code, int(seq)))
            except (TypeError, ValueError):
                pass
    editions.sort(key=lambda e: e[1], reverse=True)
    if editions:
        title = " & ".join(f"{c} {n}" for c, n in editions) + f": {title}"
    return title


def _tour_date_sort_key(dt):
    """Chave de ordenação p/ (None | datetime naive | datetime aware) sem
    TypeError: datetimes naive e aware não são comparáveis entre si, e um
    único dcterms:date sem timezone junto de outros com timezone derrubava
    /feed.xml e /sitemap.xml de vez (500 permanente até o dado ser corrigido).
    Datas naive são tratadas como UTC — mesma convenção do resto do backend."""
    if dt is None:
        return (False, 0.0)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return (True, dt.timestamp())


def _tours_with_identities_text():
    """tours.ttl + identities.ttl concatenados. Pós-split de catálogos, pessoas
    (schema:name/alternateName) vivem só em identities.ttl — qualquer render
    que resolve nomes de autoria (feed, página SSR do passeio) via
    prov:wasAttributedTo precisa das duas, senão _person_name cai pro slug
    opaco da IRI (pes:<slug8>) por falta da definição da pessoa no grafo."""
    tours = _load_dump_text("tours.ttl") or ""
    idents = _load_dump_text("identities.ttl") or ""
    return tours + "\n\n" + idents


def _build_feed_xml(tours_text):
    import re
    from email.utils import format_datetime
    from xml.sax.saxutils import escape
    from rdflib import Graph, Namespace, RDF

    def attr_escape(v):
        # escape() só cobre &/</> — sem isso um valor com `"` fecha o
        # atributo antes da hora (injeção de handler/atributo).
        return escape(v, {'"': "&quot;", "'": "&#39;"})

    PH = Namespace(PH_NS)
    SCHEMA = Namespace("https://schema.org/")
    DCT = Namespace("http://purl.org/dc/terms/")
    PROV = Namespace("http://www.w3.org/ns/prov#")

    g = Graph().parse(data=tours_text, format="turtle")

    tours = []
    for t in g.subjects(RDF.type, PH.Tour):
        date = g.value(t, DCT.date)
        try:
            dt = datetime.fromisoformat(str(date)) if date else None
        except ValueError:
            dt = None
        tours.append((dt, t))
    tours.sort(key=lambda x: _tour_date_sort_key(x[0]), reverse=True)

    items = []
    for dt, t in tours[:50]:
        title = _tour_display_title(g, t)

        ig = g.value(t, PH.linkInstagram)
        if ig and not mdhtml.safe_url(str(ig)):
            ig = None   # só http(s) vira link (o catálogo é escrito sem auth)
        # Sem post no IG, o link do item é a página canônica do passeio.
        _lslug = str(t)[len(PAS_NS):] if str(t).startswith(PAS_NS) else None
        link = (str(ig) if ig
                else f"{SITE_URL}passeio/{_tour_pretty_of(g, t) or _lslug}"
                if _lslug else SITE_URL)

        # Métricas pós-pedal (sem energia — ela vai junto da rota no corpo).
        metrics = []

        energy_line = None
        kj = g.value(t, PH.energyEstimate)
        if kj is not None:
            try:
                kj_val = float(kj)
            except (TypeError, ValueError):
                # Forma legada (IRI de QuantityValue) ou lixo — não 500a o
                # feed inteiro por causa de um tour com dado malformado.
                kj_val = None
            if kj_val is not None:
                intensity = _intensity_for(kj_val)
                energy_line = (f"{kj_val:.0f} quilojaules"
                               + (f" ({intensity})" if intensity else ""))

        # <description>: resumo plano — fallback pra leitores que ignoram
        # content:encoded.
        desc = " · ".join(metrics + ([energy_line] if energy_line else [])) \
            or "Passeio do Pedal Hidrográfico."

        # <content:encoded>: corpo rico em HTML — arte do anúncio, narrativa,
        # rota + energia, métricas, elaboradores.
        html = []
        img = g.value(t, SCHEMA.image)
        if img and mdhtml.safe_url(str(img)):
            html.append(f'<p><img src="{attr_escape(str(img))}" '
                        f'alt="{attr_escape(title)}" style="max-width:100%"/></p>')
        narrative = g.value(t, DCT.description)
        if narrative:
            for para in re.split(r"\r?\n+", str(narrative).strip()):
                if para.strip():
                    html.append(f"<p>{escape(para.strip())}</p>")
        route_ref = g.value(t, PH.linkRoute)
        route_url = g.value(route_ref, SCHEMA.url) if route_ref else None
        route_block = []
        if route_url and mdhtml.safe_url(str(route_url)):
            u = escape(str(route_url))
            route_block.append(f'Rota: <a href="{attr_escape(str(route_url))}">{u}</a>')
        if energy_line:
            route_block.append(escape(energy_line))
        if route_block:
            html.append("<p>" + "<br/>".join(route_block) + "</p>")
        if metrics:
            html.append(f"<p>{escape(' · '.join(metrics))}</p>")
        authors = sorted(_person_name(g, p) for p in g.objects(t, PROV.wasAttributedTo))
        if authors:
            html.append(f"<p>Alguns elaboradores: {escape(', '.join(authors))}</p>")
        # "]]>" dentro de CDATA encerraria a seção — quebra o token em duas.
        content = "\n".join(html).replace("]]>", "]]]]><![CDATA[>")

        # guid ESTÁVEL (F4): p/ passeios migrados emite o IRI legado
        # (phd:tour_<numid>), que é opaco e permanente — assim a troca do IRI
        # pra pas:<slug> não faz todos os itens reaparecerem como novos no RSS.
        _slug = str(t)[len(PAS_NS):] if str(t).startswith(PAS_NS) else None
        guid = (_legacy_tour_iri(_slug) if _slug else None) or str(t)

        items.append(
            "    <item>\n"
            f"      <title>{escape(title)}</title>\n"
            f"      <link>{escape(link)}</link>\n"
            f"      <guid isPermaLink=\"false\">{escape(guid)}</guid>\n"
            + (f"      <pubDate>{format_datetime(dt)}</pubDate>\n" if dt else "")
            + f"      <description>{escape(desc)}</description>\n"
            + (f"      <content:encoded><![CDATA[{content}]]></content:encoded>\n"
               if content else "")
            + "    </item>"
        )

    newest = next((dt for dt, _ in tours if dt), None)
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" '
        'xmlns:content="http://purl.org/rss/1.0/modules/content/" '
        'xmlns:webfeeds="http://webfeeds.org/rss/1.0">\n'
        "  <channel>\n"
        "    <title>Passeios Pedal Hidrográfico</title>\n"
        f"    <link>{escape(SITE_URL)}</link>\n"
        "    <description>Passeios do coletivo de ciclismo urbano Pedal "
        "Hidrográfico na Grande São Paulo — rotas, fotos e histórias.</description>\n"
        "    <language>pt-br</language>\n"
        f"    <atom:link href=\"{escape(SITE_URL)}feed.xml\" rel=\"self\" "
        "type=\"application/rss+xml\"/>\n"
        # Logo do canal — derivado 144px de web/logo-phidro.jpg (o original
        # de 3543px/5MB pesaria nos leitores de feed; o spec do RSS 2.0
        # limita a largura a 144 de todo jeito). Título deve casar com o
        # do canal.
        "    <image>\n"
        f"      <url>{escape(SITE_URL)}logo-phidro-144.jpg</url>\n"
        "      <title>Passeios Pedal Hidrográfico</title>\n"
        f"      <link>{escape(SITE_URL)}</link>\n"
        "      <width>144</width>\n"
        "      <height>144</height>\n"
        "    </image>\n"
        # A maioria dos leitores modernos IGNORA o <image> do RSS 2.0 e usa
        # a extensão webfeeds (Feedly & cia) ou o favicon do domínio do
        # <link>. O webfeeds:icon cobre o primeiro grupo; derivado 512px
        # (buscado uma vez só pelo agregador, peso importa menos).
        f"    <webfeeds:icon>{escape(SITE_URL)}logo-phidro-512.jpg</webfeeds:icon>\n"
        f"    <webfeeds:accentColor>0f1721</webfeeds:accentColor>\n"
        + (f"    <lastBuildDate>{format_datetime(newest)}</lastBuildDate>\n" if newest else "")
        + "\n".join(items) + "\n"
        "  </channel>\n"
        "</rss>\n"
    )


@app.get("/feed.xml")
def get_feed():
    """Feed RSS 2.0 dos passeios, derivado de tours.ttl (50 mais recentes).

    Cada item: título + data do tour, link pro post do IG quando houver
    (senão a home), métricas no description e a arte de anúncio quando o
    tour tiver schema:image. ETag igual aos demais mutáveis — leitores de
    feed revalidam de graça."""
    import hashlib
    text = _tours_with_identities_text()
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()
    with _feed_lock:
        if _feed_cache["digest"] != digest:
            _feed_cache["xml"] = _build_feed_xml(text)
            _feed_cache["digest"] = digest
        xml = _feed_cache["xml"]
    return _conditional(Response(xml, mimetype="application/rss+xml",
                                 headers={"Cache-Control": "no-cache"}))


# Sitemap dinâmico (sobrepõe o web/sitemap.xml estático, que fica como
# fallback de host estático): home, Memória, séries, vocabulário + uma URL por
# passeio (/passeio/<slug legível ou slug8> — o app abre o modal da rota).
# Passeios com data nas últimas 48 h ganham o bloco <news:news> do Google
# News; o cache expira em 1 h pra essa janela deslizar mesmo sem mudança no
# tours.ttl.
_NEWS_WINDOW_S = 48 * 3600
_sitemap_cache = {"digest": None, "xml": None, "built_at": None}


def _build_sitemap_xml(tours_text):
    from xml.sax.saxutils import escape
    from rdflib import Graph, Namespace, RDF

    PH = Namespace(PH_NS)
    DCT = Namespace("http://purl.org/dc/terms/")

    tours = []
    series = []
    if tours_text:
        g = Graph().parse(data=tours_text, format="turtle")
        # Séries (schema:EventSeries) com ao menos uma edição — /serie/<código>.
        for s in set(g.subjects(RDF.type, Namespace(SCHEMA_NS).EventSeries)):
            if str(s).startswith(SER_NS) and (None, PH.inEventSeries, s) in g:
                series.append(str(s)[len(SER_NS):])
        series.sort()
        for t in g.subjects(RDF.type, PH.Tour):
            date = g.value(t, DCT.date)
            try:
                dt = datetime.fromisoformat(str(date)) if date else None
            except ValueError:
                dt = None
            tour_id = str(t)[len(PAS_NS):] if str(t).startswith(PAS_NS) else str(t).rsplit("/", 1)[-1]
            title = str(g.value(t, DCT.title) or tour_id).strip()
            # URL anunciada = a canônica /passeio/<slug legível ou slug8>.
            tours.append((dt, _tour_pretty_of(g, t) or tour_id, title))
    tours.sort(key=lambda x: _tour_date_sort_key(x[0]), reverse=True)

    now = datetime.now(timezone.utc)
    urls = [
        "  <url>\n"
        f"    <loc>{escape(SITE_URL)}</loc>\n"
        "    <changefreq>weekly</changefreq>\n"
        "  </url>"
    ]
    # Memória Hidrográfica — a linha do tempo muda junto com o catálogo,
    # então o lastmod é a data do passeio mais recente.
    memoria = ["  <url>",
               f"    <loc>{escape(SITE_URL)}memoria</loc>"]
    newest = next((dt for dt, _, _ in tours if dt), None)
    if newest:
        memoria.append(f"    <lastmod>{newest.date().isoformat()}</lastmod>")
    memoria += ["    <changefreq>weekly</changefreq>", "  </url>"]
    urls.append("\n".join(memoria))
    # Séries (a lista de edições muda junto com o catálogo) e o vocabulário.
    # Galeria, pessoas e censo ficam de fora: são noindex por decisão.
    from urllib.parse import quote
    for code in series:
        lines = ["  <url>",
                 f"    <loc>{escape(SITE_URL)}serie/{escape(quote(code, safe=''))}</loc>"]
        if newest:
            lines.append(f"    <lastmod>{newest.date().isoformat()}</lastmod>")
        lines += ["    <changefreq>weekly</changefreq>", "  </url>"]
        urls.append("\n".join(lines))
    urls.append(f"  <url>\n    <loc>{escape(SITE_URL)}terms</loc>\n"
                "    <changefreq>monthly</changefreq>\n  </url>")
    # /rotas (índice das rotas salvas) e /camadas (documentação das camadas).
    # As /route/<slug> NÃO entram: a página redireciona por script pra
    # /#rt=<slug>, e um buscador que renderiza JS a trata como redirect pra
    # home — o índice é que carrega o texto delas.
    urls.append(f"  <url>\n    <loc>{escape(SITE_URL)}rotas</loc>\n"
                "    <changefreq>weekly</changefreq>\n  </url>")
    urls.append(f"  <url>\n    <loc>{escape(SITE_URL)}camadas</loc>\n"
                "    <changefreq>monthly</changefreq>\n  </url>")
    for dt, tour_id, title in tours:
        lines = ["  <url>",
                 f"    <loc>{escape(f'{SITE_URL}passeio/{tour_id}')}</loc>"]
        if dt:
            lines.append(f"    <lastmod>{dt.date().isoformat()}</lastmod>")
            # Google News só considera artigos das últimas ~48 h; usamos a
            # data do passeio como publication_date (anúncios futuros dentro
            # da janela também entram — o |Δ| cobre os dois lados).
            if (dt.tzinfo is not None
                    and abs((now - dt.astimezone(timezone.utc)).total_seconds())
                    < _NEWS_WINDOW_S):
                lines.append(
                    "    <news:news>\n"
                    "      <news:publication>\n"
                    "        <news:name>Pedal Hidrográfico</news:name>\n"
                    "        <news:language>pt</news:language>\n"
                    "      </news:publication>\n"
                    f"      <news:publication_date>{escape(dt.isoformat())}</news:publication_date>\n"
                    f"      <news:title>{escape(title)}</news:title>\n"
                    "    </news:news>"
                )
        lines.append("  </url>")
        urls.append("\n".join(lines))

    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"\n'
        '        xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n'
        + "\n".join(urls) + "\n"
        "</urlset>\n"
    )


@app.get("/sitemap.xml")
def get_sitemap():
    """Sitemap (com extensão Google News) renderizado de tours.ttl.

    Mesma mecânica de cache do feed, mais um TTL de 1 h porque o bloco
    de news depende do relógio, não só do conteúdo do catálogo."""
    import hashlib
    text = _load_dump_text("tours.ttl") or ""
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()
    now = datetime.now(timezone.utc)
    with _feed_lock:
        stale = (_sitemap_cache["digest"] != digest
                 or _sitemap_cache["built_at"] is None
                 or (now - _sitemap_cache["built_at"]).total_seconds() > 3600)
        if stale:
            _sitemap_cache["xml"] = _build_sitemap_xml(text)
            _sitemap_cache["digest"] = digest
            _sitemap_cache["built_at"] = now
        xml = _sitemap_cache["xml"]
    return _conditional(Response(xml, mimetype="application/xml",
                                 headers={"Cache-Control": "no-cache"}))


# ── Página por passeio (SSR mínimo) ───────────────────────────────────────
# GET /?tour=<id> devolve o index.html com <title>/description/canonical/OG
# trocados pros do passeio, um JSON-LD NewsArticle e um <article> com o
# corpo renderizado de tours.ttl — é o que crawlers e bots de preview (que
# não rodam JS) leem. No browser o app abre o modal da rota (deep link) e
# remove o <article>; o conteúdo SSR fica abaixo do mapa (grid 100vh),
# então não pisca pra usuários com JS.
_tours_graph_cache = {"digest": None, "graph": None}

_MONTHS_PT = ["janeiro", "fevereiro", "março", "abril", "maio", "junho",
              "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"]


def _tours_graph():
    """Grafo parseado de tours.ttl + identities.ttl (autoria via
    prov:wasAttributedTo resolve nome de pessoa — ver _tours_with_identities_text),
    cacheado por hash do texto (parsear ~100 KB de Turtle por request seria o
    custo dominante da página)."""
    import hashlib
    from rdflib import Graph
    text = _tours_with_identities_text()
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()
    with _feed_lock:
        if _tours_graph_cache["digest"] != digest:
            _tours_graph_cache["graph"] = Graph().parse(data=text, format="turtle")
            _tours_graph_cache["digest"] = digest
        return _tours_graph_cache["graph"]


def _render_tour_index(tour_id):
    """index.html com meta/OG/JSON-LD/<article> do passeio — None se o
    tour não existe no catálogo."""
    import json
    import re
    from html import escape as h
    from rdflib import Namespace, RDF, URIRef

    PH = Namespace(PH_NS)

    g = _tours_graph()
    t = URIRef(PAS_NS + tour_id)
    if (t, RDF.type, PH.Tour) not in g:
        return None

    # Fatos compartilhados com a representação Markdown (ver _tour_facts).
    d = _tour_facts(g, t)
    title, page_url, dt, date_label = d["title"], d["page_url"], d["dt"], d["date_label"]
    narrative, img_url, energy_line = d["narrative"], d["img_url"], d["energy_line"]
    authors = d["author_names"]

    # Descrição pra <meta>/OG: primeiro parágrafo da narrativa (truncado),
    # senão um resumo do que houver.
    if narrative:
        first = re.split(r"\r?\n+", narrative)[0].strip()
        meta_desc = first if len(first) <= 200 else first[:197].rstrip() + "…"
    else:
        bits = [b for b in (date_label, energy_line) if b]
        meta_desc = ("Passeio do Pedal Hidrográfico"
                     + (" — " + " · ".join(bits) if bits else "."))

    # <article> que o crawler lê (e quem está sem JS): o Markdown do passeio
    # (narrativa, ficha, fotos, dados — o mesmo da representação de agente),
    # convertido. O id é contrato com o app.js, que o tira do fluxo antes de
    # criar o mapa e, em passeio sem rota, o mostra numa folha.
    article = _ssr_article(_render_tour_markdown(tour_id), "tour-article",
                           "tour-article ssr-content", kind="tour")

    jsonld = {
        "@context": "https://schema.org",
        "@type": "NewsArticle",
        "headline": title,
        "mainEntityOfPage": page_url,
        "url": page_url,
        "inLanguage": "pt-BR",
        "publisher": {
            "@type": "Organization",
            "name": "Pedal Hidrográfico",
            "url": "https://pedalhidrografi.co/",
            "logo": {"@type": "ImageObject",
                     "url": f"{SITE_URL}logo-phidro-512.jpg"},
        },
    }
    if dt:
        jsonld["datePublished"] = dt.isoformat()
        jsonld["dateModified"] = dt.isoformat()
    if img_url:
        jsonld["image"] = [img_url]
    if meta_desc:
        jsonld["description"] = meta_desc
    if authors:
        jsonld["author"] = [{"@type": "Person", "name": n} for n in authors]
    html_text = _shell("index.html")[1]
    # Servido também em /passeio/<slug> (não só na raiz): o <base> faz as
    # URLs relativas do app (./app.js, ./data/…) resolverem na raiz do host,
    # como em pessoas.html. CSP tem base-uri 'self'; os href="#" do app são
    # todos preventDefault'ados, então o base não os transforma em navegação.
    if "<base " not in html_text:   # index.html já traz o <base> (idempotente)
        html_text = html_text.replace("<head>", '<head>\n    <base href="/">', 1)

    def attr(pattern, value, text):
        # lambda no replacement: o valor pode conter '\' e '\1' literais.
        return re.sub(pattern, lambda m: m.group(1) + value + m.group(2),
                      text, count=1)

    full_title = f"{title} — amora · Pedal Hidrográfico"
    html_text = re.sub(r"<title>.*?</title>",
                       lambda m: f"<title>{h(full_title)}</title>",
                       html_text, count=1, flags=re.S)
    html_text = attr(r'(<meta name="description" content=")[^"]*(")',
                     h(meta_desc), html_text)
    html_text = attr(r'(<link rel="canonical" href=")[^"]*(")',
                     h(page_url), html_text)
    html_text = attr(r'(<meta property="og:title" content=")[^"]*(")',
                     h(full_title), html_text)
    html_text = attr(r'(<meta property="og:description" content=")[^"]*(")',
                     h(meta_desc), html_text)
    html_text = attr(r'(<meta property="og:url" content=")[^"]*(")',
                     h(page_url), html_text)
    if img_url:
        # og:image = a variante web: o preview do WhatsApp/redes não baixa
        # mais um PNG de 3–10 MB (a variante nasce no 1º pedido do crawler).
        og_img = _art_variant_url(img_url, "web", absolute=True)
        html_text = attr(r'(<meta property="og:image" content=")[^"]*(")',
                         h(og_img or img_url), html_text)
        dims = _art_web_dims(img_url) if og_img else None
        if dims:
            # As da variante, quando este processo já as conhece — o crawler
            # monta o card sem esperar a imagem.
            html_text = attr(r'(<meta property="og:image:width" content=")[^"]*(")',
                             str(dims[0]), html_text)
            html_text = attr(r'(<meta property="og:image:height" content=")[^"]*(")',
                             str(dims[1]), html_text)
        else:
            # As dimensões fixas são do ícone 512×512 — não valem pra arte.
            html_text = re.sub(
                r'\s*<meta property="og:image:(?:width|height)" content="[^"]*" />',
                "", html_text)
    # O artigo entra no marcador, no TOPO do <body>: quem lê o HTML em ordem
    # (conversores HTML→texto dos LLMs) chega no conteúdo antes do chrome do
    # app. Visualmente ele segue na 3ª linha do grid do body.
    return _ssr_inject(html_text, article,
                       _alternate_links(page_url) + [_jsonld_tag(jsonld)])


# ── Markdown pra agentes: fatos de passeio + renderers ─────────────────────
# Accept: text/markdown nas páginas (ver _negotiated_format). Os renderers
# leem os mesmos grafos cacheados do SSR (_tours_graph: tours+identities;
# _load_catalog: os 4 dumps, pra mídia/lista/pessoa) e escrevem Markdown
# simples — links absolutos em SITE_URL, ficha em lista, narrativa em
# parágrafos. Nunca escapam o texto do catálogo: é dado do coletivo.

def _tour_facts(g, t):
    """Fatos de um passeio (grafo tours+identities) que as representações
    humana e de agente compartilham — SSR HTML, Markdown do passeio, Memória e
    home em Markdown. Best-effort campo a campo: dado malformado vira None,
    nunca derruba a página."""
    import re
    from rdflib import Namespace
    PH = Namespace(PH_NS)
    SCHEMA = Namespace("https://schema.org/")
    DCT = Namespace("http://purl.org/dc/terms/")
    PROV = Namespace("http://www.w3.org/ns/prov#")

    def dt_of(v):
        try:
            return datetime.fromisoformat(str(v)) if v else None
        except ValueError:
            return None

    def num(v):
        # Forma legada (IRI de QuantityValue) ou lixo → None, sem derrubar o
        # SSR do passeio inteiro por causa de um dado malformado.
        try:
            return float(v) if v is not None else None
        except (TypeError, ValueError):
            return None

    def count(v):
        try:
            return int(v) if v is not None else None
        except (TypeError, ValueError):
            return None

    def hhmm(secs):
        h, mi = int(secs // 3600), int(secs % 3600 // 60)
        return f"{h}h{mi:02d}" if h else f"{mi}min"

    tour_id = (str(t)[len(PAS_NS):] if str(t).startswith(PAS_NS)
               else str(t).rsplit("/", 1)[-1])
    pretty = _tour_pretty_of(g, t)
    dt = dt_of(g.value(t, DCT.date))
    narrative = str(g.value(t, DCT.description) or "").strip()
    img = g.value(t, SCHEMA.image)
    energy = num(g.value(t, PH.energyEstimate))
    intensity = _intensity_for(energy) if energy is not None else None
    route_ref = g.value(t, PH.linkRoute)
    route_url = g.value(route_ref, SCHEMA.url) if route_ref else None
    ig_url = g.value(t, PH.linkInstagram)
    authors = sorted(
        (_person_name(g, p),
         str(p)[len(PES_NS):] if str(p).startswith(PES_NS) else None)
        for p in g.objects(t, PROV.wasAttributedTo))
    editions = []
    for ed in g.objects(t, PH.inSeriesEdition):
        ev = g.value(ed, PH.inEventSeries)
        seq = g.value(ed, PH.sequenceInSeries)
        if ev is not None and seq is not None:
            editions.append((str(ev).split("/")[-1].split("#")[-1], str(seq)))
    editions.sort()
    departed = dt_of(g.value(t, PH.departedAt))
    arrived = dt_of(g.value(t, PH.arrivedAt))
    # Tempo total: derivado de chegada − saída quando os dois existem (e são
    # comparáveis — naive e aware não se subtraem); senão o literal
    # ph:totalDuration, que é o fallback por convenção.
    total = None
    if (departed and arrived
            and (departed.tzinfo is None) == (arrived.tzinfo is None)):
        secs = (arrived - departed).total_seconds()
        if secs > 0:
            total = hhmm(secs)
    if total is None:
        total_lit = g.value(t, PH.totalDuration)
        total = _fmt_moving_duration(total_lit) if total_lit else None
    moving_lit = g.value(t, PH.movingDuration)
    return {
        "id": tour_id, "pretty": pretty, "iri": str(t),
        "title": _tour_display_title(g, t),
        # URL canônica: o slug legível (schema:identifier) quando existe, senão
        # o slug8 — mesmo formato do sitemap/feed/compartilhar.
        "page_url": f"{SITE_URL}passeio/{pretty or tour_id}",
        "dt": dt,
        "date_label": (f"{dt.day} de {_MONTHS_PT[dt.month - 1]} de {dt.year}"
                       if dt else None),
        "narrative": narrative,
        "paragraphs": [p.strip() for p in re.split(r"\r?\n+", narrative) if p.strip()],
        "img_url": str(img) if img else None,
        "energy": energy, "intensity": intensity,
        "energy_line": ((f"{energy:.0f} quilojaules"
                         + (f" ({intensity})" if intensity else ""))
                        if energy is not None else None),
        "measured": num(g.value(t, PH.measuredEnergy)),
        "route_url": str(route_url) if route_url else None,
        "ig_url": str(ig_url) if ig_url else None,
        "authors": authors,                       # [(nome, slug | None)]
        "author_names": [a[0] for a in authors],
        "editions": editions,                     # [(código da série, nº)]
        "attendees": count(g.value(t, PH.countAttendee)),
        "newcomers": count(g.value(t, PH.countNewcomer)),
        "departed": departed, "arrived": arrived,
        "total": total,
        "moving": _fmt_moving_duration(moving_lit) if moving_lit else None,
    }


def _tours_sorted():
    """Todos os passeios como _tour_facts, mais recentes primeiro."""
    from rdflib import Namespace, RDF
    g = _tours_graph()
    facts = [_tour_facts(g, t) for t in g.subjects(RDF.type, Namespace(PH_NS).Tour)]
    facts.sort(key=lambda d: _tour_date_sort_key(d["dt"]), reverse=True)
    return facts


def _tour_md_meta_line(d):
    """Linha de fatos de um passeio (data · energia · gente · rota · IG) pras
    listas em Markdown (home, Memória)."""
    bits = []
    if d["date_label"]:
        bits.append(d["date_label"])
    if d["energy_line"]:
        bits.append(d["energy_line"].replace("quilojaules", "kJ"))
    if d["measured"] is not None:
        bits.append(f"{d['measured']:.0f} kJ medidos")
    if d["attendees"] is not None:
        bits.append(f"{d['attendees']} pessoas")
    if d["route_url"]:
        bits.append(f"[Rota]({d['route_url']})")
    if d["ig_url"]:
        bits.append(f"[Instagram]({d['ig_url']})")
    return " · ".join(bits)


# ── Mídia: índice do catálogo + legendas (compartilhados pelos renderers) ──

_media_idx = {"ref": None, "value": None, "building": False, "gen": 0}
_media_idx_lock = threading.Lock()


def _build_media_index(cat):
    """Resumo da mídia do catálogo `cat` (ver _media_index) — autocontido: só
    textos e números, nada que aponte pro grafo."""
    from collections import defaultdict
    from rdflib import Namespace, RDF, URIRef
    PH = Namespace(PH_NS)
    SCHEMA = Namespace(SCHEMA_NS)
    PROV = Namespace("http://www.w3.org/ns/prov#")
    videos = set(cat.subjects(RDF.type, PH.MotionImage))
    media = set(cat.subjects(RDF.type, PH.StillImage)) | videos
    by_tour, by_list = defaultdict(list), defaultdict(list)
    people = defaultdict(lambda: [0, 0])
    tour_lists = defaultdict(lambda: defaultdict(int))
    counts = [0, 0]
    for m in media:
        iri = str(m)
        if not iri.startswith(MED_NS):
            continue
        video = m in videos
        counts[video] += 1
        rec = (_media_instant(cat, m), iri[len(MED_NS):], video)
        tour = cat.value(m, PH.capturedDuring)
        if tour is not None:
            by_tour[str(tour)].append(rec)
        for p in cat.objects(m, PROV.wasAttributedTo):
            people[str(p)][video] += 1
        for lst in cat.objects(m, SCHEMA.isPartOf):
            if str(lst).startswith(LST_NS):
                by_list[str(lst)].append(rec)
                if tour is not None:
                    tour_lists[str(tour)][str(lst)] += 1

    def n_videos(recs):
        return sum(1 for r in recs if r[2])

    def list_name(l):
        return str(cat.value(URIRef(l), SCHEMA.name) or l[len(LST_NS):])

    tours = {}
    for t_iri, recs in by_tour.items():
        recs.sort(key=lambda r: (r[0] is None, r[0] or 0.0, r[1]))   # cronológica
        tours[t_iri] = {
            "videos": n_videos(recs), "stills": len(recs) - n_videos(recs),
            # A lista "Padrão" é o filtro default do mapa, não um álbum do passeio.
            "albums": sorted(((list_name(l), l[len(LST_NS):], n)
                              for l, n in tour_lists[t_iri].items()
                              if l != LST_NS + "padrao"),
                             key=lambda a: (a[0].casefold(), a[1])),
            "strip": [_media_md_thumb(cat, h, video, with_tour=False)
                      for _, h, video in recs[:TOUR_MD_MEDIA_STRIP]],
        }
    albums = [{"slug": l[len(LST_NS):], "name": list_name(l),
               "videos": n_videos(recs), "stills": len(recs) - n_videos(recs),
               "newest": max((r[0] for r in recs if r[0] is not None), default=0.0)}
              for l, recs in by_list.items()]
    return {"stills": counts[0], "videos": counts[1], "tours": tours,
            "albums": albums, "people": {k: tuple(v) for k, v in people.items()}}


def _refresh_media_index():
    try:
        cat = _load_catalog()
        value = _build_media_index(cat)
        with _media_idx_lock:
            _media_idx["ref"], _media_idx["value"] = weakref.ref(cat), value
            _media_idx["gen"] += 1
        return value
    finally:
        with _media_idx_lock:
            _media_idx["building"] = False


def _media_index(wait=False):
    """Resumo da mídia do catálogo — o que as páginas QUENTES (home, passeio,
    galeria, pessoas, censo) consultam em vez de varrer as ~10 mil mídias:
      stills / videos — totais do acervo;
      tours[iri do passeio] — {stills, videos, albums: [(nome, slug, nº)],
        strip: as primeiras miniaturas, já em Markdown};
      albums — [{slug, name, stills, videos, newest}], todas as listas;
      people[iri da pessoa] — (fotos, vídeos) que ela assina.

    NUNCA espera o catálogo: refazer o snapshot depois de uma gravação leva
    segundos (medido: 2,6 s com 167 mil triples; ~9 s o parse de um processo
    recém-iniciado) e a home e a página do passeio são o que abre no meio do
    pedal, com gente subindo foto — antes eram arquivo estático. Enquanto o
    snapshot não é o mesmo do resumo, sai o resumo anterior (segundos
    desatualizado) e uma thread — uma só — refaz os dois. Antes do primeiro
    resumo do processo sai None: quem chama monta a página sem a parte de
    mídia (o warm-up do boot já o deixa pronto). `wait=True` (pedido de
    agente, em Markdown) espera esse primeiro."""
    snap = _catalog_cache   # espiada sem lock: None = invalidado por uma gravação
    with _media_idx_lock:
        ref, value = _media_idx["ref"], _media_idx["value"]
        if (value is not None and snap is not None
                and ref is not None and ref() is snap):
            return value
        if value is not None or not wait:
            if not _media_idx["building"]:
                _media_idx["building"] = True
                threading.Thread(target=_refresh_media_index, name="media-index",
                                 daemon=True).start()
            return value
        _media_idx["building"] = True
    return _refresh_media_index()


def _media_gen():
    """Geração do resumo de mídia (0 = ainda não há) — token dos memos das
    páginas que o usam: resumo novo, página refeita."""
    return _media_idx["gen"]


def _count_media(stills, videos):
    """"64 fotos e 3 vídeos" / "1 foto" / "nenhuma mídia"."""
    bits = [f"{c} {w}{'s' if c != 1 else ''}"
            for c, w in ((stills, "foto"), (videos, "vídeo")) if c]
    return " e ".join(bits) if bits else "nenhuma mídia"


def _media_when(cat, m):
    """Data de uma mídia como texto — "06/10/2026 14:32" (hora de verdade),
    "06/10/2026 ≈14:32" (hora estimada pela posição) ou "06/10/2026" (só o
    dia). None sem data própria. A hora nunca é inventada."""
    from datetime import date
    from rdflib import Namespace
    d = cat.value(m, Namespace("http://purl.org/dc/terms/").date)
    v = d.toPython() if d is not None else None
    if isinstance(v, datetime):
        return v.strftime("%d/%m/%Y %H:%M")
    if isinstance(v, date):
        est = cat.value(m, Namespace(PH_NS).estimatedCaptureTime)
        ev = est.toPython() if est is not None else None
        return v.strftime("%d/%m/%Y") + (
            f" ≈{ev.strftime('%H:%M')}" if isinstance(ev, datetime) else "")
    return None


def _media_caption(cat, m, video, with_tour=True, with_when=True):
    """Legenda de uma mídia — "Foto de Fulana · PH 115: Adutora de Cotia ·
    06/10/2026 14:32". As mídias não têm legenda escrita: é o que o catálogo
    sabe delas (tipo, autoria, passeio, data)."""
    from rdflib import Namespace, RDF
    PH = Namespace(PH_NS)
    authors = sorted(_person_name(cat, p) for p in cat.objects(
        m, Namespace("http://www.w3.org/ns/prov#").wasAttributedTo))
    bits = [("Vídeo" if video else "Foto")
            + (f" de {', '.join(authors)}" if authors else "")]
    if with_tour:
        tour = cat.value(m, PH.capturedDuring)
        if tour is not None and (tour, RDF.type, PH.Tour) in cat:
            bits.append(_tour_display_title(cat, tour))
    when = _media_when(cat, m) if with_when else None
    if when:
        bits.append(when)
    return _md_inline(" · ".join(bits))


def _media_thumb_url(cat, m, h, video):
    """URL da miniatura de uma mídia (vídeo sem miniatura: None)."""
    from rdflib import Namespace
    if not video:
        return f"{SITE_URL}photos/{h}/thumb.jpg"
    thumb = str(cat.value(m, Namespace(SCHEMA_NS).thumbnail) or "")
    if not thumb or ".." in thumb or thumb.startswith("/"):
        return None
    return f"{SITE_URL}clips/{thumb}"


def _media_md_thumb(cat, h, video, **caption_opts):
    """Miniatura linkada pra página da mídia, em Markdown — ou, vídeo sem
    miniatura, só o link com a legenda."""
    from rdflib import URIRef
    m = URIRef(MED_NS + h)
    cap = mdhtml.md_escape(_media_caption(cat, m, video, **caption_opts))
    thumb = _media_thumb_url(cat, m, h, video)
    label = f"![{cap}]({thumb})" if thumb else cap
    return f"[{label}]({SITE_URL}midia/{h})"


TOUR_MD_MEDIA_STRIP = 12   # miniaturas na página do passeio


def _tour_media_md(tour_iri):
    """Seção "Fotos e vídeos" da página do passeio: quantas mídias, os álbuns
    em que estão e uma faixa com as primeiras (em ordem cronológica). [] se o
    passeio não tem mídia no acervo. Só lê o resumo (_media_index) — nunca
    espera o catálogo."""
    from urllib.parse import quote
    idx = _media_index()
    t = idx["tours"].get(tour_iri) if idx else None
    if not t:
        return []
    total = t["stills"] + t["videos"]
    out = ["## Fotos e vídeos", "",
           f"{_count_media(t['stills'], t['videos'])} deste passeio no acervo — cada "
           "uma tem a sua página, com data, local, autoria e licença."]
    if t["albums"]:
        out += ["", "Álbuns: " + " · ".join(
            f"[{_md_label(nm)}]({SITE_URL}imagens/lista/{quote(slug, safe='')}) ({n})"
            for nm, slug, n in t["albums"])]
    out += ["", " ".join(t["strip"])]
    tid = tour_iri[len(PAS_NS):]
    slug = _tour_pretty_maps()[1].get(tid, tid)
    more = f"… e mais {total - len(t['strip'])}. " if total > len(t["strip"]) else ""
    out += ["", f"{more}[Todas as fotos deste passeio na galeria]"
                f"({SITE_URL}imagens/passeio/{slug})."]
    return out + [""]


def _render_tour_markdown(tour_id):
    """A página do passeio em Markdown: narrativa, ficha completa (série,
    energias, horários, participantes), as fotos e os ponteiros pros dados —
    sem o chrome do app. É o que sai em `Accept: text/markdown` E, convertido,
    o <article> que o HTML da página carrega pra quem não roda JS
    (_render_tour_index). None se o passeio não existe."""
    from rdflib import Namespace, RDF, URIRef
    g = _tours_graph()
    t = URIRef(PAS_NS + tour_id)
    if (t, RDF.type, Namespace(PH_NS).Tour) not in g:
        return None
    d = _tour_facts(g, t)
    title = _md_inline(d["title"])
    out = [f"# {title}", "",
           " · ".join(b for b in (d["date_label"], "Pedal Hidrográfico") if b), ""]
    if d["img_url"]:
        # A variante web da arte (~300 KB) — o original chega a 3–10 MB.
        art = _art_variant_url(d["img_url"], "web", absolute=True) or d["img_url"]
        out += [f"![Arte do chamado — {mdhtml.md_escape(title)}]({art})", ""]
    for para in d["paragraphs"]:
        out += [para, ""]
    facts = []
    if d["dt"]:
        facts.append(f"- **Data:** {d['date_label']} (`{d['dt'].isoformat()}`)")
    for code, seq in d["editions"]:
        facts.append(f"- **Edição:** {code} {seq} — [série {code}]({SITE_URL}serie/{code})")
    if d["energy_line"]:
        facts.append("- **Energia estimada:** "
                     + d["energy_line"].replace("quilojaules", "kJ"))
    if d["measured"] is not None:
        facts.append(f"- **Energia medida:** {d['measured']:.0f} kJ")
    if d["departed"] or d["arrived"]:
        dep = d["departed"].strftime("%H:%M") if d["departed"] else "?"
        arr = d["arrived"].strftime("%H:%M") if d["arrived"] else "?"
        facts.append(f"- **Saída → chegada:** {dep} → {arr}"
                     + (f" ({d['total']} no total)" if d["total"] else ""))
    elif d["total"]:
        facts.append(f"- **Tempo total:** {d['total']}")
    if d["moving"]:
        facts.append(f"- **Tempo em movimento:** {d['moving']}")
    if d["attendees"] is not None:
        who = f"{d['attendees']} pessoas"
        if d["newcomers"] is not None:
            who += f", {d['newcomers']} pela primeira vez"
        facts.append(f"- **Participantes:** {who}")
    if d["route_url"]:
        facts.append(f"- **Rota:** <{d['route_url']}>")
    if d["ig_url"]:
        facts.append(f"- **Instagram:** <{d['ig_url']}>")
    if d["authors"]:
        names = ", ".join(
            f"[{_md_inline(n)}]({SITE_URL}pessoas/{s})" if s else _md_inline(n)
            for n, s in d["authors"])
        facts.append(f"- **Alguns elaboradores:** {names}")
    if facts:
        out += ["## Ficha", "", *facts, ""]
    try:
        out += _tour_media_md(d["iri"])
    except Exception as e:  # noqa: BLE001 — a faixa de fotos é best-effort
        print(f"[tour-md] mídias de {tour_id} falharam: {e}")
    out += ["## Dados", "",
            f"- **IRI:** `{d['iri']}`",
            f"- **RDF (Turtle):** [{d['page_url']}?format=ttl]({d['page_url']}?format=ttl)"
            " — ou `Accept: text/turtle` na mesma URL",
            f"- [Este passeio na Memória Hidrográfica]({SITE_URL}memoria#{d['id']})",
            f"- [Mapa do Pedal Hidrográfico]({SITE_URL})", ""]
    return "\n".join(out)


HOME_MD_RECENT_TOURS = 20
HOME_MD_SAVED_ROUTES = 30
HOME_MD_ALBUMS = 40


def _fmt_km(meters):
    return f"{meters / 1000:.1f} km".replace(".", ",")


def _saved_route_facts(r):
    """Fatos de uma rota salva que a listagem e a página dela mostram:
    distância (da geometria), subida e energia (gravadas pelo editor no save)."""
    _, dist = _route_preview_and_dist(r.get("state") or {})
    st = r.get("stats") if isinstance(r.get("stats"), dict) else {}

    def num(k):
        v = st.get(k)
        return v if isinstance(v, (int, float)) and math.isfinite(v) else None
    asc, kj = num("ascentM"), num("energyKj")
    bits = []
    if dist:
        bits.append(_fmt_km(dist))
    if asc is not None:
        bits.append(f"↑{round(asc)} m")
    if kj is not None:
        bits.append(f"{round(kj)} kJ ({_intensity_for(float(kj))})")
    return {"dist": dist, "ascent": asc, "kj": kj, "line": " · ".join(bits)}


def _saved_routes_md_items(limit):
    """(linhas de lista das rotas salvas mais recentes, total). O catálogo de
    rotas mora no store (uma leitura do bucket por chamada) — quem chama
    memoiza com TTL."""
    routes = [(rid, r) for rid, r in _read_saved_routes().get("routes", {}).items()
              if isinstance(r, dict) and isinstance(r.get("state"), dict)]
    routes.sort(key=lambda kv: kv[1].get("updated") or kv[1].get("created") or "",
                reverse=True)
    items = []
    for _, r in routes[:limit]:
        slug = _entry_slug(r)
        if not slug:
            continue
        line = _saved_route_facts(r)["line"]
        items.append(f"- [{_md_label(r.get('name') or slug)}]({SITE_URL}route/{slug})"
                     + (f" — {line}" if line else ""))
    return items, len(routes)


def _home_sections_md():
    """O acervo em listas — passeios recentes, séries, fotos e álbuns, rotas
    salvas, pessoas —, cada item linkando pra sua página. É o miolo da home
    nas duas representações: depois do llms.txt em Markdown (agentes) e
    depois da apresentação em HTML (crawlers e quem está sem JS)."""
    from urllib.parse import quote
    from rdflib import Namespace, RDF, URIRef
    PH = Namespace(PH_NS)
    SCHEMA = Namespace(SCHEMA_NS)
    DCT = Namespace("http://purl.org/dc/terms/")
    out = ["## Passeios recentes", ""]
    try:
        tours = _tours_sorted()
    except Exception as e:  # noqa: BLE001
        print(f"[home] catálogo de passeios falhou: {e}")
        tours = []
    for d in tours[:HOME_MD_RECENT_TOURS]:
        out.append(f"- [{_md_label(d['title'])}]({d['page_url']}) — {_tour_md_meta_line(d)}")
    if tours:
        out += ["", f"Todos os {len(tours)} passeios, com a narrativa de cada um: "
                    f"[Memória Hidrográfica]({SITE_URL}memoria)."]
    else:
        out.append("(catálogo de passeios indisponível no momento)")

    try:
        g = _tours_graph()
        series = []
        for s in set(g.subjects(RDF.type, SCHEMA.EventSeries)):
            if not str(s).startswith(SER_NS):
                continue
            n = sum(1 for _ in g.subjects(PH.inEventSeries, s))
            series.append((n, str(s)[len(SER_NS):], str(g.value(s, DCT.title) or "")))
        series.sort(key=lambda x: (-x[0], x[1]))
        if series:
            out += ["", "## Séries de passeios", ""]
            for n, code, title in series:
                out.append(f"- [{_md_label(code + (' — ' + title if title else ''))}]"
                           f"({SITE_URL}serie/{quote(code, safe='')}) — "
                           f"{n} ediç{'ões' if n != 1 else 'ão'}")
    except Exception as e:  # noqa: BLE001
        print(f"[home] séries falharam: {e}")

    try:
        idx = _media_index() or {"stills": 0, "videos": 0, "albums": []}
        total = (f"O acervo tem {_count_media(idx['stills'], idx['videos'])}, quase "
                 "todos ligados a um passeio" if idx["stills"] or idx["videos"]
                 else "As fotos e os vídeos do acervo são ligados a um passeio")
        out += ["", "## Fotos e vídeos", "",
                f"{total} (a página de cada passeio mostra os seus). "
                f"[Galeria]({SITE_URL}imagens.html) — álbuns e mídias por passeio."]
        albums = sorted((a for a in idx["albums"] if a["slug"] != "padrao"),
                        key=lambda a: (-a["newest"], a["name"]))
        if albums:
            out += ["", "Álbuns mais recentes:", ""]
            for a in albums[:HOME_MD_ALBUMS]:
                out.append(f"- [{_md_label(a['name'])}]({SITE_URL}imagens/lista/"
                           f"{quote(a['slug'], safe='')}) — "
                           f"{_count_media(a['stills'], a['videos'])}")
    except Exception as e:  # noqa: BLE001
        print(f"[home] mídia falhou: {e}")

    try:
        items, total = _memo("home-saved-routes", (),
                             lambda: _saved_routes_md_items(HOME_MD_SAVED_ROUTES), ttl=120)
        if items:
            out += ["", "## Rotas traçadas", "",
                    "Rotas salvas no editor de traçado do amora (as mais recentes "
                    f"de {total}) — cada uma abre no mapa e traz distância, subida e "
                    "energia estimada:", "", *items,
                    "", f"[Todas as rotas traçadas]({SITE_URL}rotas)."]
    except Exception as e:  # noqa: BLE001
        print(f"[home] rotas salvas falharam: {e}")

    out += ["", "## Pessoas", "",
            f"[Quem aparece no acervo]({SITE_URL}pessoas.html) — quem elaborou os "
            "passeios e assinou as fotos.", ""]
    return "\n".join(out)


def _home_sections_cached():
    # Passeio novo aparece na hora (o grafo de passeios é a versão); o resto
    # (mídia, rotas salvas) em até 2 min.
    return _memo("home-sections", (_tours_graph(),), _home_sections_md, ttl=120,
                 token=_media_gen())


def _render_home_markdown():
    """A home em Markdown (Accept: text/markdown em `/`): o llms.txt — o guia
    do site pra agentes, que já é Markdown — mais o acervo em listas (ver
    _home_sections_md), cada item linkando pra sua página (que também negocia
    Markdown)."""
    guide = (WEB / "llms.txt").read_text(encoding="utf-8").strip()
    return guide + "\n\n" + _home_sections_cached()


_HOME_INTRO_MD = """# amora — o mapa do Pedal Hidrográfico

O amora é o mapa do Pedal Hidrográfico, coletivo de ciclismo urbano da Grande
São Paulo que pedala seguindo rios, córregos e divisores de água. Aqui ficam
as rotas de todos os passeios, as fotos e os vídeos feitos neles, um editor
pra traçar rotas (com exportação em GPX) e uma simulação da energia que cada
pedalada pede, em quilojaules. Tudo é publicado como dados abertos.

O mapa tem [camadas]({SITE}camadas) de relevo, de águas, de transporte e
mapas históricos de São Paulo, como o de 1850 e as fotos aéreas de 1930.
""".replace("{SITE}", SITE_URL)

_HOME_DATA_MD = f"""## Dados abertos

Todo o acervo é publicado em RDF/Turtle e cada página responde também em
Markdown (`?format=md`) e, quando descreve uma coisa do acervo, em Turtle
(`?format=ttl`).

- [llms.txt]({SITE_URL}llms.txt) — guia do site pra agentes e LLMs
- [Manifesto VoID]({SITE_URL}data/data_graphs.ttl) — todos os dumps RDF
- [Vocabulário ph:]({SITE_URL}terms) — as classes e propriedades do acervo
- [Feed RSS dos passeios]({SITE_URL}feed.xml)
- [openapi.json]({SITE_URL}openapi.json) — a API HTTP de leitura
- [Novidades do amora]({SITE_URL}changelog.html) · [Privacidade]({SITE_URL}privacidade.html)
"""


# Os outros apps do coletivo, com <a href> de verdade no HTML que os
# buscadores leem: é o caminho de descoberta deles (o busão não tinha link de
# página nenhuma — só strings dentro do app.js). A mesma lista vai no
# llms.txt, que é a home em Markdown; mudou aqui, mude lá.
_HOME_SIBLINGS_MD = """## Outros mapas e ferramentas do coletivo

- [levabici](https://levabici.pedalhidrografi.co/) — avaliações de quem levou a bicicleta em ônibus, avião, trem e barca no Brasil
- [Câmera Topográfica](https://cameratopo.pedalhidrografi.co/) — relevo em paleta cíclica realçada pela declividade, com tiles XYZ abertos
- [Simujaules](https://simujaules.pedalhidrografi.co/) — simulador de campos de energia do pedalar sobre modelos de elevação
- [Bici Busão Sampa](https://busao.bicisampa.info/) — mapa ao vivo dos ônibus, metrô e trens da Grande São Paulo que levam bicicleta
- [Wiki do Pedal Hidrográfico](https://pedalhidrografi.co/) — o que é o coletivo, tutoriais e mapas
- [Bicicleta no Sítio Urbano de São Paulo](https://bicisampa.info/) — wiki sobre a bicicleta em São Paulo
"""


def _render_home_html():
    """index.html com o conteúdo da home pra quem não roda JS: a
    apresentação + o acervo em listas (_home_sections_md) + os ponteiros pros
    dados. O bloco usa o MESMO id do artigo do passeio (#tour-article): é o
    que o app.js — inclusive um app.js velho no cache HTTP de quem não tem
    service worker — já tira do fluxo antes de criar o mapa; com outro id, o
    bloco entraria no grid do body e espremeria o mapa. O que os distingue é
    o data-ssr ("home" × "tour"): esta resposta é também o shell que o
    service worker pré-cacheia e serve em /passeio/<slug>, e lá o app não
    pode tomar o bloco da home pelo artigo do passeio."""
    version, shell = _shell("index.html")

    def build():
        md = (_HOME_INTRO_MD + "\n" + _home_sections_md() + "\n"
              + _HOME_DATA_MD + "\n" + _HOME_SIBLINGS_MD)
        return _ssr_inject(
            shell, _ssr_article(md, "tour-article", "tour-article ssr-content",
                                kind="home"),
            _alternate_links(SITE_URL, turtle=False))
    return _memo(("home-html", version), (_tours_graph(),), build, ttl=120,
                 token=_media_gen())



# ── Páginas de documentação geradas: /camadas e /rotas ──────────────────────
# Duas páginas que NÃO são o app: texto que descreve o que o mapa tem, pra
# quem chega pela busca (ou por um LLM) e não vai abrir o painel de camadas.
# Seguem a regra do "conteúdo sem JS": um renderer em Markdown, servido cru em
# Accept: text/markdown e convertido por mdhtml no HTML (_doc_page_html).

# O que o painel de Camadas do app.js oferece (LAYER_GROUPS + OVERLAY_LAYERS),
# com os rótulos de lá. É texto escrito à mão: mudou um grupo, um rótulo ou a
# fonte de uma camada no app.js, mude aqui.
_LAYERS_MD = """# Camadas do mapa do amora

O [amora](@@SITE@@) é o mapa do Pedal Hidrográfico, coletivo de ciclismo urbano da Grande São Paulo que pedala seguindo rios, córregos e divisores de água. Além das rotas dos passeios, o mapa sobrepõe camadas de relevo, de águas, de transporte e mapas históricos de São Paulo. Cada camada pode ser ligada, desligada e ter a opacidade ajustada no painel **Camadas** do mapa, o que permite comparar um mapa antigo com as ruas e o relevo de hoje.

## Mapas históricos de São Paulo

- **Mapa 1850** — mapa histórico de São Paulo, georreferenciado, que o coletivo serve em telhas. Endereço das telhas (XYZ), pra usar em outros programas: `https://telhas.pedalhidrografi.co/1850/{z}/{x}/{y}.png`.
- **SARA 1930** — mosaico das fotos aéreas do levantamento SARA Brasil, de 1930, servido pelo GeoSampa, da Prefeitura de São Paulo (WMS, camada `SaraBrasil_1930`).
- **Enchente 1929** — a mancha que a cota de 724 metros alcança sobre o relevo de hoje, nas calhas do Tietê, do Pinheiros e do Tamanduateí. É um modelo do coletivo sobre o relevo atual, não um registro da época. Disponível em [GeoJSON](@@SITE@@geo/enchente-1929.geojson).

## Relevo e águas

- **Topografia Colorida Grande Sampa** — o relevo da Região Metropolitana de São Paulo em cores, feito pelo coletivo. Telhas: `https://telhas.pedalhidrografi.co/rmsampa-v2/{z}/{x}/{y}.png`.
- **Relevo Colorido Câmera Topográfica** — elevação em paleta cíclica realçada pela declividade, do mundo todo, servida pela [Câmera Topográfica](https://cameratopo.pedalhidrografi.co/).
- **Morros e Águas** — rios, córregos, canais e cristas do OpenStreetMap, desenhados sobre o relevo. Cobre a América do Sul.

## Pedal Hidrográfico

- **Rotas do Censo Hidrográfico** — a rota de cada passeio do coletivo. A [Memória Hidrográfica](@@SITE@@memoria) lista todos.
- **Rotas salvas no Amora** — rotas traçadas no editor do mapa. Veja [todas as rotas](@@SITE@@rotas).
- **Onde comer (wiki)** — lugares pra comer no caminho, mantidos [no wiki do coletivo](https://pedalhidrografi.co/wiki/Onde_comer).
- **Imagens contribuídas**, **Vídeo animado** e **Loop de áudio** — fotos, vídeos e sons dos passeios, no lugar onde foram feitos.
- **Mosaico de fotos** — fotos e vídeos sorteados da galeria, pequenos, perto de onde foram feitos (quem não tem lugar marcado fica na rota do passeio). É um experimento de arte, com lugares aproximados.
- **Pessoas ao vivo** — quem escolheu compartilhar a própria posição durante um pedal.

## Infraestrutura bicicletável

- **Bicicletários** e **Paraciclos** — onde deixar a bicicleta, com o acesso e o horário.
- **Ônibus com bicicleta** e **Metrô e trens** — as linhas da Grande São Paulo que levam bicicleta. Os dados destas quatro camadas vêm do [Bici Busão Sampa](https://busao.bicisampa.info/).
- **Cicloinfra OSM** — ciclovias e ciclofaixas do OpenStreetMap.
- **Viário OSM** — todas as ruas e caminhos do OpenStreetMap, no mundo todo, a partir do zoom 10; a espessura das linhas se ajusta nas configurações da camada.

## Infraestrutura material

Quatro camadas do [OpenInfraMap](https://openinframap.org/): **Energia**, **Água e esgoto**, **Telecom** e **Petróleo e gás**.

## Mapas base e camadas próprias

- **OpenStreetMap**, **OpenStreetMap claro** (em cinza, pro que vai por cima aparecer mais), **Positron** e **Voyager** (da [CARTO](https://carto.com/attribution/), com dados do OpenStreetMap) e **Satélite** são os mapas de fundo.
- **Custom XYZ** e **Custom WMS** permitem acrescentar ao mapa uma camada de telhas de qualquer endereço.

## Usar estas camadas em outro lugar

As telhas do coletivo (relevo colorido e o mapa de 1850) seguem o padrão XYZ e funcionam em programas como o QGIS e o OsmAnd. O wiki explica como: [Telhas](https://pedalhidrografi.co/wiki/Telhas) e [Como usar mapas no celular](https://pedalhidrografi.co/wiki/Como_usar_mapas_no_celular). Os tiles da Câmera Topográfica têm parâmetros próprios, descritos no [guia dela](https://cameratopo.pedalhidrografi.co/llms.txt).

## De onde vêm os dados e as licenças

O mapa de fundo **OpenStreetMap**, as camadas **Morros e Águas**, **Cicloinfra OSM** e **Viário OSM**, as do OpenInfraMap, as de transporte e de onde deixar a bicicleta, a busca de lugares e as rotas calculadas no editor usam dados do OpenStreetMap: [© OpenStreetMap](https://www.openstreetmap.org/copyright), de quem contribui com ele, sob a [Open Database License (ODbL)](https://opendatacommons.org/licenses/odbl/1-0/).

O amora publica os extratos que ele mesmo lê: vias do mundo todo, cursos d'água, cristas e ciclovias da América do Sul e o oceano do mundo, em FlatGeobuf, em `https://fabdem.pedalhidrografi.co/viario/<nome>.fgb` (`south-america-viario`, `south-america-hidro`, `south-america-cicloinfra`, `south-america-water-areas`, `south-america-water-rivers`, `world-sea`; o resto do mundo em partes, como `world-viario-europe-w`), e a malha viária da Grande São Paulo em `https://telhas.pedalhidrografi.co/viario/sampa-viario-graph.bin`. São bancos de dados derivados do OpenStreetMap e seguem sob a mesma licença: quem usar dá o crédito ao OpenStreetMap e, se alterar os dados, distribui o resultado sob a ODbL. O aviso que acompanha os arquivos fica em `https://fabdem.pedalhidrografi.co/viario/LICENSE.txt`.

As outras fontes de cada camada estão em **Mais › Ajuda**, na parte Créditos e licenças, no mapa.
"""

_ROUTES_INDEX_MAX = 2000   # teto de segurança da listagem do /rotas


def _render_layers_markdown():
    return _LAYERS_MD.replace("@@SITE@@", SITE_URL)


def _render_routes_index_markdown():
    """/rotas em Markdown: TODAS as rotas salvas (a home lista só as mais
    recentes), mais novas primeiro, cada uma com distância, subida e energia.
    Mesmas linhas da home (_saved_routes_md_items)."""
    items, total = _memo("routes-index", (),
                         lambda: _saved_routes_md_items(_ROUTES_INDEX_MAX), ttl=120)
    out = ["# Rotas traçadas no amora", "",
           "Rotas salvas no editor de traçado do [amora](" + SITE_URL + "), o mapa "
           "do Pedal Hidrográfico, das mais recentes pras mais antigas. Qualquer "
           "pessoa pode traçar e salvar uma rota; cada uma abre no mapa e traz "
           "distância, subida acumulada e a energia estimada da pedalada, em "
           "quilojaules.", ""]
    if items:
        out += [f"## {total} rota{'s' if total != 1 else ''}", "", *items, ""]
    else:
        out += ["Nenhuma rota salva ainda.", ""]
    out += ["## Mais", "",
            f"- As rotas dos passeios do coletivo ficam na [Memória Hidrográfica]({SITE_URL}memoria).",
            f"- A mesma lista, em JSON: [saved-routes]({SITE_URL}saved-routes).",
            f"- Pra traçar uma rota, abra o [mapa]({SITE_URL}) e toque em **Traçar**.",
            ""]
    return "\n".join(out)


def _doc_page_html(md, title, desc, path):
    """HTML de uma página de documentação: o Markdown dela convertido por
    mdhtml, no estilo escuro de /terms e /serie. Página própria (não é o
    shell do app): não tem o que o service worker pré-cacheia."""
    import html as _html
    esc = _html.escape
    page_url = SITE_URL + path
    jsonld = _jsonld_tag({
        "@context": "https://schema.org", "@type": "WebPage",
        "@id": page_url, "url": page_url, "name": title, "description": desc,
        "inLanguage": "pt-BR",
        "isPartOf": {"@id": SITE_URL + "#website"},
    })
    body = mdhtml.md_to_html(md, rewrite_url=_site_relative)
    return f"""<!doctype html><html lang="pt-BR"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>{esc(title)}</title>
<meta name="description" content="{esc(desc)}">
<link rel="canonical" href="{esc(page_url)}">
<link rel="alternate" type="text/markdown" href="{esc(page_url)}?format=md">
<meta property="og:type" content="article">
<meta property="og:site_name" content="amora · Pedal Hidrográfico">
<meta property="og:title" content="{esc(title)}">
<meta property="og:description" content="{esc(desc)}">
<meta property="og:url" content="{esc(page_url)}">
<meta property="og:image" content="{esc(SITE_URL)}icon-512.png">
<meta property="og:locale" content="pt_BR">
<meta name="twitter:card" content="summary">
{jsonld}
<base href="/">
{_DOC_PAGE_LINKS}
<style>
{_DOC_PAGE_CSS}
.wrap{{max-width:720px}}
ul{{padding-left:1.2rem}}
li{{margin:.35rem 0}}
code{{word-break:break-all}}
</style></head><body><div class="wrap">
{_DOC_PAGE_NAV}
<article class="ssr-content">
{body}
</article>
{_DOC_PAGE_FOOTER}
</div></body></html>"""


def _doc_page(render_md, title, desc, path):
    """Markdown em Accept: text/markdown (ou ?format=md); senão o HTML."""
    md = render_md()
    if _wants_markdown(request):
        return _markdown_response(md)
    return _negotiated(Response(_doc_page_html(md, title, desc, path),
                                mimetype="text/html",
                                headers={"Cache-Control": "no-cache"}))


@app.get("/camadas")
def layers_page():
    """As camadas do mapa, descritas em texto — inclusive os mapas históricos
    de São Paulo (1850, SARA 1930, enchente de 1929) e as telhas reutilizáveis."""
    return _doc_page(
        _render_layers_markdown,
        "Camadas do mapa do amora — relevo, águas e mapas históricos de São Paulo",
        "As camadas do amora, o mapa do Pedal Hidrográfico: mapa de São Paulo de "
        "1850, SARA 1930, enchente de 1929, relevo colorido, rios e transporte.",
        "camadas")


@app.get("/rotas")
def routes_index_page():
    """Índice de todas as rotas salvas no editor de traçado."""
    return _doc_page(
        _render_routes_index_markdown,
        "Rotas de bicicleta traçadas no amora — Pedal Hidrográfico",
        "Rotas de bicicleta traçadas no amora, o mapa do Pedal Hidrográfico, com "
        "distância, subida e energia estimada em quilojaules.",
        "rotas")


# Os nomes em inglês que um link de fora tende a chutar (301: a URL é a pt-BR).
@app.get("/layers")
def layers_alias():
    return redirect("/camadas", code=301)


@app.get("/routes")
def routes_alias():
    return redirect("/rotas", code=301)


def _render_person_markdown(slug, wait=True):
    """Ficha da pessoa em Markdown: nome/apelido/links (identities.ttl), os
    passeios que elaborou (tours.ttl) e quantas mídias assinou (o resumo de
    mídia — `wait=False`, do HTML, não espera o primeiro: sai sem a seção).
    None se a pessoa não existe."""
    from rdflib import Namespace, RDF, RDFS, URIRef
    SCHEMA = Namespace("https://schema.org/")
    PROV = Namespace("http://www.w3.org/ns/prov#")
    PH = Namespace(PH_NS)
    g = _tours_graph()
    p = URIRef(PES_NS + slug)
    if (p, RDF.type, SCHEMA.Person) not in g:
        return None
    name = _md_inline(_person_name(g, p))
    out = [f"# {name}", "", "Pessoa do Pedal Hidrográfico.", ""]
    facts = []
    alt = g.value(p, SCHEMA.alternateName)
    if alt and _md_inline(alt) != name:
        facts.append(f"- **Apelido:** {_md_inline(alt)}")
    for pred, label in ((RDFS.seeAlso, "Ver também"), (SCHEMA.sameAs, "Mesmo que"),
                        (SCHEMA.url, "Site")):
        for o in sorted(str(o) for o in g.objects(p, pred)):
            facts.append(f"- **{label}:** <{o}>")
    if facts:
        out += [*facts, ""]
    tours = [_tour_facts(g, t) for t in g.subjects(PROV.wasAttributedTo, p)
             if (t, RDF.type, PH.Tour) in g]
    tours.sort(key=lambda d: _tour_date_sort_key(d["dt"]), reverse=True)
    out += [f"## Passeios elaborados ({len(tours)})", ""]
    for d in tours:
        out.append(f"- [{_md_label(d['title'])}]({d['page_url']}) — {_tour_md_meta_line(d)}")
    if not tours:
        out.append("Nenhum passeio registrado com esta pessoa na elaboração.")
    try:
        idx = _media_index(wait)
        stills, videos = idx["people"].get(str(p), (0, 0)) if idx else (0, 0)
        if idx:
            out += ["", "## Mídias", "",
                    f"Assinou {stills} foto{'s' if stills != 1 else ''} e {videos} "
                    f"vídeo{'s' if videos != 1 else ''} do acervo "
                    f"([galeria]({SITE_URL}imagens.html))."]
    except Exception as e:  # noqa: BLE001
        print(f"[person-md] contagem de mídias falhou pra {slug}: {e}")
    out += ["", "## Dados", "",
            f"- **IRI:** `{PES_NS}{slug}`",
            f"- **RDF (Turtle):** [{SITE_URL}pessoas/{slug}?format=ttl]"
            f"({SITE_URL}pessoas/{slug}?format=ttl) — ou `Accept: text/turtle` na mesma URL",
            f"- [Todas as pessoas do acervo]({SITE_URL}pessoas.html)", ""]
    return "\n".join(out)


def _render_people_markdown(wait=True):
    """Índice de pessoas em Markdown: cada pessoa do acervo com quantos
    passeios elaborou e quantas mídias assina, linkando pra ficha dela."""
    from rdflib import Namespace, RDF
    SCHEMA = Namespace(SCHEMA_NS)
    PROV = Namespace("http://www.w3.org/ns/prov#")
    PH = Namespace(PH_NS)
    g = _tours_graph()
    signed = (_media_index(wait) or {}).get("people", {})
    people = []
    for p in set(g.subjects(RDF.type, SCHEMA.Person)):
        if not str(p).startswith(PES_NS):
            continue
        n_tours = sum(1 for t in g.subjects(PROV.wasAttributedTo, p)
                      if (t, RDF.type, PH.Tour) in g)
        stills, videos = signed.get(str(p), (0, 0))
        people.append((_person_name(g, p), str(p)[len(PES_NS):], n_tours, stills, videos))
    people.sort(key=lambda x: (x[0].casefold(), x[1]))
    n = len(people)
    out = ["# Pessoas do Pedal Hidrográfico", "",
           f"Quem aparece no acervo — {n} pessoa{'s' if n != 1 else ''}. Cada nome "
           "leva à ficha da pessoa: os passeios que elaborou e as mídias que assina.", ""]
    for name, slug, n_tours, stills, videos in people:
        bits = []
        if n_tours:
            bits.append(f"{n_tours} passeio{'s' if n_tours != 1 else ''} "
                        f"elaborado{'s' if n_tours != 1 else ''}")
        if stills or videos:
            bits.append(_count_media(stills, videos))
        out.append(f"- [{_md_label(name)}]({SITE_URL}pessoas/{slug})"
                   + (f" — {' · '.join(bits)}" if bits else ""))
    if not people:
        out.append("Nenhuma pessoa no catálogo.")
    out += ["", "## Dados", "",
            f"- [identities.ttl]({SITE_URL}data/identities.ttl) — todas as pessoas "
            "(`schema:Person`) em RDF/Turtle",
            f"- [Mapa do Pedal Hidrográfico]({SITE_URL})", ""]
    return "\n".join(out)


LIST_MD_MAX_MEDIA = 400   # álbum maior que isso: o resto fica no Turtle


def _media_md_lines(cat, seq, with_tour=True):
    """As linhas de uma lista numerada de mídias em Markdown: a miniatura
    linkada pra página dela, a legenda e (`with_tour`) o passeio."""
    from rdflib import Namespace, RDF, URIRef
    PH = Namespace(PH_NS)
    out = []
    for k, iri in enumerate(seq, 1):
        m = URIRef(iri)
        h = iri[len(MED_NS):]
        video = (m, RDF.type, PH.MotionImage) in cat
        line = (f"- {_media_md_thumb(cat, h, video, with_tour=False, with_when=False)} "
                f"{k}. {_media_caption(cat, m, video, with_tour=False)}")
        tour = cat.value(m, PH.capturedDuring) if with_tour else None
        if tour is not None and (tour, RDF.type, PH.Tour) in cat:
            tid = str(tour)[len(PAS_NS):] if str(tour).startswith(PAS_NS) else str(tour)
            line += (f" · [{_md_label(_tour_display_title(cat, tour))}]"
                     f"({SITE_URL}passeio/{_tour_pretty_of(cat, tour) or tid})")
        out.append(line)
    return out


def _render_tour_photos_markdown(tid):
    """As fotos e vídeos de um passeio em Markdown (/imagens/passeio/<slug>),
    na ordem da galeria. None se o passeio não existe."""
    from rdflib import Namespace, RDF, URIRef
    PH = Namespace(PH_NS)
    cat = _load_catalog()
    tour = URIRef(PAS_NS + tid)
    if (tour, RDF.type, PH.Tour) not in cat:
        return None
    seq = [r[1] for r in _canonical_media_rows(cat, cat.subjects(PH.capturedDuring, tour))
           if r[1].startswith(MED_NS)]
    total = len(seq)
    videos = sum(1 for iri in seq if (URIRef(iri), RDF.type, PH.MotionImage) in cat)
    page = f"{SITE_URL}passeio/{_tour_pretty_of(cat, tour) or tid}"
    out = [f"# Fotos de {_md_inline(_tour_display_title(cat, tour))}", "",
           f"{_count_media(total - videos, videos).capitalize()} deste passeio no acervo do "
           f"Pedal Hidrográfico · [página do passeio]({page}).", ""]
    if seq:
        out += ["## Mídias", "", *_media_md_lines(cat, seq[:LIST_MD_MAX_MEDIA], with_tour=False)]
    if total > LIST_MD_MAX_MEDIA:
        out += ["", f"… e mais {total - LIST_MD_MAX_MEDIA} — a lista completa está em "
                    f"[images.ttl]({SITE_URL}data/images.ttl)."]
    out += ["", "## Dados", "",
            f"- **IRI do passeio:** `{PAS_NS}{tid}`",
            f"- **RDF (Turtle) do passeio:** [{page}?format=ttl]({page}?format=ttl)",
            f"- [Toda a galeria]({SITE_URL}imagens.html)", ""]
    return "\n".join(out)


def _render_list_markdown(slug, n=None):
    """Lista/álbum em Markdown: nome + as mídias (com schema:isPartOf → a
    lista), na ordem canônica do álbum (_album_sequence — a mesma numeração
    de /imagens/lista/<slug>/<n>), cada uma com a miniatura linkada pra sua
    página, a data e o passeio. Com `n`, a n-ésima mídia vem em destaque antes
    da lista. Lê o catálogo cacheado. None se a lista não existe."""
    from urllib.parse import quote
    from rdflib import Namespace, RDF, URIRef
    SCHEMA = Namespace(SCHEMA_NS)
    PH = Namespace(PH_NS)
    cat = _load_catalog()
    lu = URIRef(LST_NS + slug)
    if (lu, None, None) not in cat:
        return None
    name = _md_inline(cat.value(lu, SCHEMA.name) or slug)
    desc = cat.value(lu, SCHEMA.description)
    seq = _album_sequence(cat, str(lu))
    total = len(seq)
    album_url = f"{SITE_URL}imagens/lista/{quote(slug, safe='')}"
    videos = sum(1 for iri in seq if (URIRef(iri), RDF.type, PH.MotionImage) in cat)
    out = [f"# {name}", "",
           f"Álbum do acervo do Pedal Hidrográfico (`lst:{slug}`) · "
           f"{_count_media(total - videos, videos)}.", ""]
    if desc:
        out += [str(desc).strip(), ""]

    def is_video(m):
        return (m, RDF.type, PH.MotionImage) in cat

    if n and 1 <= n <= total:
        m = URIRef(seq[n - 1])
        h = seq[n - 1][len(MED_NS):]
        out += [f"## Mídia {n} de {total}", "",
                _media_md_thumb(cat, h, is_video(m)), "",
                f"{_media_caption(cat, m, is_video(m))} — "
                f"[página desta mídia]({SITE_URL}midia/{h}).", ""]
    out += ["## Mídias", "", *_media_md_lines(cat, seq[:LIST_MD_MAX_MEDIA])]
    if not seq:
        out.append("Lista vazia.")
    elif total > LIST_MD_MAX_MEDIA:
        out += ["", f"… e mais {total - LIST_MD_MAX_MEDIA} mídias — a lista completa "
                    "está na representação Turtle (abaixo)."]
    out += ["", "## Dados", "",
            f"- **IRI:** `{LST_NS}{slug}`",
            f"- **RDF (Turtle):** [{SITE_URL}listas/{slug}?format=ttl]"
            f"({SITE_URL}listas/{slug}?format=ttl) — ou `Accept: text/turtle` na mesma URL",
            f"- [Este álbum na galeria]({album_url}) · "
            f"[todos os álbuns]({SITE_URL}imagens.html)", ""]
    return "\n".join(out)


def _render_gallery_markdown(wait=True):
    """Índice da galeria em Markdown: os totais do acervo de mídia, os álbuns
    e as mídias por passeio — o caminho até cada foto sem rodar o app. Só lê
    o resumo (_media_index) e o grafo de passeios."""
    from urllib.parse import quote
    from rdflib import Namespace, RDF, URIRef
    PH = Namespace(PH_NS)
    DCT = Namespace("http://purl.org/dc/terms/")
    g = _tours_graph()
    idx = _media_index(wait)
    if idx is None:
        return None
    out = ["# Galeria — fotos e vídeos do Pedal Hidrográfico", "",
           f"O acervo tem {_count_media(idx['stills'], idx['videos'])}. Cada mídia tem "
           f"a sua página (`{SITE_URL}midia/<hash>`), com data, local, autoria e "
           "licença — em geral CC BY-SA 4.0. Os álbuns e os passeios abaixo levam "
           "até elas.", ""]
    albums = sorted(idx["albums"], key=lambda a: (a["name"].casefold(), a["slug"]))
    if albums:
        out += [f"## Álbuns ({len(albums)})", ""]
        for a in albums:
            out.append(f"- [{_md_label(a['name'])}]({SITE_URL}imagens/lista/"
                       f"{quote(a['slug'], safe='')}) — "
                       f"{_count_media(a['stills'], a['videos'])}")
        out.append("")
    tours = []
    for t_iri, t in idx["tours"].items():
        tour = URIRef(t_iri)
        if (tour, RDF.type, PH.Tour) not in g:
            continue
        tid = t_iri[len(PAS_NS):] if t_iri.startswith(PAS_NS) else t_iri
        tours.append((str(g.value(tour, DCT.date) or ""), _tour_display_title(g, tour),
                      _tour_pretty_of(g, tour) or tid, t))
    tours.sort(key=lambda x: (x[0], x[1]), reverse=True)
    if tours:
        out += [f"## Por passeio ({len(tours)})", "",
                "A página de cada passeio mostra as suas fotos e os álbuns em que estão.", ""]
        for date, title, slug, t in tours:
            out.append(f"- [{_md_label(title)}]({SITE_URL}passeio/{slug})"
                       + (f" — {date[:10]}" if date else "")
                       + f" · {_count_media(t['stills'], t['videos'])}")
        out.append("")
    out += ["## Dados", "",
            f"- [images.ttl]({SITE_URL}data/images.ttl) — todas as mídias "
            "(`ph:StillImage`, `ph:MotionImage`) em RDF/Turtle",
            f"- [lists.ttl]({SITE_URL}data/lists.ttl) — os álbuns (`schema:Collection`)",
            f"- [Mapa do Pedal Hidrográfico]({SITE_URL})", ""]
    return "\n".join(out)


def _render_media_markdown(local):
    """Ficha de uma mídia (foto/vídeo) em Markdown: tipo, data, local, passeio,
    autoria, licença, listas e arquivos. Lê o catálogo cacheado. None se a
    mídia não existe."""
    from rdflib import Namespace, RDF, URIRef
    SCHEMA = Namespace(SCHEMA_NS)
    PH = Namespace(PH_NS)
    DCT = Namespace("http://purl.org/dc/terms/")
    PROV = Namespace("http://www.w3.org/ns/prov#")
    PAV = Namespace("http://purl.org/pav/")
    EXIF = Namespace("http://www.w3.org/2003/12/exif/ns#")
    cat = _load_catalog()
    m = URIRef(MED_NS + local)
    is_video = (m, RDF.type, PH.MotionImage) in cat
    is_still = (m, RDF.type, PH.StillImage) in cat
    if not (is_video or is_still):
        return None
    kind = "Vídeo" if is_video else "Foto"

    def person_link(p):
        nm = _md_label(_person_name(cat, p))
        if str(p).startswith(PES_NS):
            return f"[{nm}]({SITE_URL}pessoas/{str(p)[len(PES_NS):]})"
        return nm

    # O título é a legenda (tipo, autoria, passeio, data) — as mídias não têm
    # legenda escrita; a imagem vem logo abaixo (vídeo: a miniatura, linkada
    # pro arquivo de 360p).
    caption = _media_caption(cat, m, is_video)
    alt = mdhtml.md_escape(caption)
    out = [f"# {caption}", ""]
    if is_video:
        from urllib.parse import quote
        thumb = _media_thumb_url(cat, m, local, True)
        clip = str(cat.value(m, PH.video360p) or cat.value(m, PH.video720p) or "")
        if thumb:
            img = f"![{alt}]({thumb})"
            ok = clip and ".." not in clip and not clip.startswith("/")
            out += [f"[{img}]({SITE_URL}clips/{quote(clip)})" if ok else img, ""]
    else:
        out += [f"![{alt}]({SITE_URL}photos/{local}/large.jpg)", ""]
    out += [f"{kind} do acervo do Pedal Hidrográfico (`med:{local}` — o hash é a "
            "identidade da mídia; o tipo vem da classe).", ""]
    facts = []
    date = cat.value(m, DCT.date)
    if date:
        facts.append(f"- **Data:** {_md_inline(date)}")
    else:
        when = cat.value(m, PH.estimatedCaptureTime)
        if when:
            facts.append(f"- **Hora estimada pela posição:** {_md_inline(when)}")
    geo = cat.value(m, SCHEMA.locationCreated)
    if geo is not None:
        lat, lng = cat.value(geo, SCHEMA.latitude), cat.value(geo, SCHEMA.longitude)
        if lat is not None and lng is not None:
            facts.append(f"- **Local:** {lat}, {lng} "
                         f"([OpenStreetMap](https://www.openstreetmap.org/"
                         f"?mlat={lat}&mlon={lng}#map=17/{lat}/{lng}))")
    tour = cat.value(m, PH.capturedDuring)
    if tour is not None:
        tid = str(tour)[len(PAS_NS):] if str(tour).startswith(PAS_NS) else str(tour)
        if (tour, RDF.type, PH.Tour) in cat:
            facts.append(f"- **Passeio:** [{_md_inline(_tour_display_title(cat, tour))}]"
                         f"({SITE_URL}passeio/{_tour_pretty_of(cat, tour) or tid})")
        else:
            facts.append(f"- **Passeio:** `{tour}`")
    authors = sorted(person_link(p) for p in cat.objects(m, PROV.wasAttributedTo))
    if authors:
        facts.append(f"- **Autoria:** {', '.join(authors)}")
    providers = sorted(person_link(p) for p in cat.objects(m, PAV.providedBy))
    if providers:
        facts.append(f"- **Enviado por:** {', '.join(providers)}")
    lic = cat.value(m, DCT.license)
    if lic:
        facts.append(f"- **Licença:** <{lic}>")
    lists = sorted((str(cat.value(l, SCHEMA.name) or str(l)[len(LST_NS):]), str(l))
                   for l in cat.objects(m, SCHEMA.isPartOf))
    if lists:
        facts.append("- **Listas:** " + ", ".join(
            f"[{_md_inline(nm)}]({SITE_URL}listas/{iri[len(LST_NS):]})"
            if iri.startswith(LST_NS) else _md_inline(nm) for nm, iri in lists))
    if is_video:
        dur = cat.value(m, SCHEMA.duration)
        if dur:
            facts.append(f"- **Duração:** `{dur}`")
        res = sorted(str(r) for r in cat.objects(m, PH.availableResolution))
        if res:
            facts.append(f"- **Versões:** {', '.join(res)}")
    else:
        focal = cat.value(m, EXIF.focalLengthIn35mmFilm)
        if focal is not None:
            facts.append(f"- **Distância focal (equiv. 35 mm):** {focal} mm")
        bearing = cat.value(m, EXIF.gpsImgDirection)
        if bearing is not None:
            facts.append(f"- **Rumo da câmera:** {bearing}°")
    if facts:
        out += ["## Ficha", "", *facts, ""]
    files = []
    if is_video:
        for pred, label in ((PH.video720p, "720p"), (PH.video360p, "360p"),
                            (PH.audio, "áudio"), (SCHEMA.thumbnail, "miniatura")):
            v = cat.value(m, pred)
            if v:
                files.append(f"- {label}: {SITE_URL}clips/{v}")
    else:
        files += [f"- grande: {SITE_URL}photos/{local}/large.jpg",
                  f"- miniatura: {SITE_URL}photos/{local}/thumb.jpg",
                  f"- original: `{SITE_URL}photos/{local}/original.<ext>` "
                  "(extensão do arquivo enviado)"]
    out += ["## Arquivos", "", *files, "",
            "## Dados", "",
            f"- **IRI:** `{MED_NS}{local}`",
            f"- **RDF (Turtle):** [{SITE_URL}midia/{local}?format=ttl]"
            f"({SITE_URL}midia/{local}?format=ttl) — ou `Accept: text/turtle` na mesma URL",
            f"- [Na galeria]({SITE_URL}imagens.html?pick={local}) · "
            f"[todos os álbuns]({SITE_URL}imagens.html)", ""]
    return "\n".join(out)


def _media_page_meta(local):
    """O que o HTML da página de uma mídia leva além do corpo: título,
    descrição, imagem de preview e o JSON-LD (schema.org ImageObject ou
    VideoObject — com licença, autoria e local, o que os buscadores de imagem
    leem). None se a mídia não existe."""
    from urllib.parse import quote
    from rdflib import Namespace, RDF, URIRef
    SCHEMA = Namespace(SCHEMA_NS)
    PH = Namespace(PH_NS)
    DCT = Namespace("http://purl.org/dc/terms/")
    PROV = Namespace("http://www.w3.org/ns/prov#")
    cat = _load_catalog()
    m = URIRef(MED_NS + local)
    video = (m, RDF.type, PH.MotionImage) in cat
    if not video and (m, RDF.type, PH.StillImage) not in cat:
        return None
    caption = _media_caption(cat, m, video)
    page_url = f"{SITE_URL}midia/{local}"
    desc = caption + " — acervo do Pedal Hidrográfico"
    ld = {"@context": "https://schema.org",
          "@type": "VideoObject" if video else "ImageObject",
          "@id": MED_NS + local, "name": caption, "description": desc,
          "url": page_url, "mainEntityOfPage": page_url, "inLanguage": "pt-BR"}
    date = cat.value(m, DCT.date)
    if date:
        ld["dateCreated"] = str(date)
        if video:
            ld["uploadDate"] = str(date)
    lic = cat.value(m, DCT.license)
    if lic:
        ld["license"] = str(lic)
        ld["acquireLicensePage"] = page_url
    authors = sorted((_person_name(cat, p), str(p))
                     for p in cat.objects(m, PROV.wasAttributedTo))
    if authors:
        ld["creator"] = [
            {"@type": "Person", "name": nm,
             **({"url": f"{SITE_URL}pessoas/{iri[len(PES_NS):]}"}
                if iri.startswith(PES_NS) else {})}
            for nm, iri in authors]
        ld["creditText"] = ", ".join(nm for nm, _ in authors)
        ld["copyrightNotice"] = ld["creditText"]
    geo = cat.value(m, SCHEMA.locationCreated)
    if geo is not None:
        lat, lng = cat.value(geo, SCHEMA.latitude), cat.value(geo, SCHEMA.longitude)
        try:
            ld["contentLocation"] = {"@type": "Place", "geo": {
                "@type": "GeoCoordinates",
                "latitude": float(lat), "longitude": float(lng)}}
        except (TypeError, ValueError):
            pass
    thumb = _media_thumb_url(cat, m, local, video)
    if thumb:
        ld["thumbnailUrl"] = thumb
    if video:
        clip = str(cat.value(m, PH.video360p) or cat.value(m, PH.video720p) or "")
        if clip and ".." not in clip and not clip.startswith("/"):
            ld["contentUrl"] = f"{SITE_URL}clips/{quote(clip)}"
        dur = cat.value(m, SCHEMA.duration)
        if dur:
            ld["duration"] = str(dur)
    else:
        ld["contentUrl"] = f"{SITE_URL}photos/{local}/large.jpg"
    return {"title": caption, "description": desc, "url": page_url, "jsonld": ld,
            "image": (f"{SITE_URL}imagens/og/{local}.jpg"
                      if _media_og_has_source(cat, m) else None)}


def _gallery_page(md, meta, jsonld=None, turtle=True, set_title=True):
    """imagens.html (a galeria) com o conteúdo de uma das suas páginas — o
    índice, um álbum ou uma mídia — pra quem não roda JS: o <title> e as tags
    de preview da página e o Markdown dela convertido no <article>. A galeria
    remove o bloco quando termina de montar a grade."""
    _, shell = _shell("imagens.html")
    head = _head_meta(meta["title"], meta.get("description"), meta["url"],
                      meta.get("image"), meta.get("alt"))
    if meta.get("image"):
        head += ['<meta property="og:image:type" content="image/jpeg">',
                 f'<meta property="og:image:width" content="{_MEDIA_OG_W}">',
                 f'<meta property="og:image:height" content="{_MEDIA_OG_H}">']
    head += _alternate_links(meta["url"], turtle=turtle)
    if jsonld:
        head.append(_jsonld_tag(jsonld))
    html_text = (_set_title(shell, f"{meta['title']} — Galeria — Pedal Hidrográfico")
                 if set_title else shell)
    return _ssr_inject(html_text, _ssr_article(md), head)


def _render_media_page(local):
    """A página HTML de uma mídia (/midia/<hash>). None se ela não existe."""
    meta = _media_page_meta(local)
    md = _render_media_markdown(local) if meta else None
    if md is None:
        return None
    return _gallery_page(md, meta, meta["jsonld"])


def _render_gallery_index_page():
    """A página HTML do índice da galeria (/imagens.html)."""
    idx = _media_index()
    if idx is None:   # processo recém-iniciado: ainda não há resumo → shell puro
        return None
    meta = {"title": "Fotos e vídeos do Pedal Hidrográfico",
            "description": (f"Galeria do acervo do Pedal Hidrográfico: "
                            f"{_count_media(idx['stills'], idx['videos'])} dos "
                            "passeios, em álbuns e por passeio."),
            "url": f"{SITE_URL}imagens.html"}
    md = _memo("gallery-md", (_tours_graph(),),
               lambda: _render_gallery_markdown(wait=False), ttl=120, token=_media_gen())
    if md is None:
        return None
    return _gallery_page(md, meta, turtle=False, set_title=False)


def _render_person_page(slug):
    """pessoas.html com a ficha da pessoa (/pessoas/<slug>) pra quem não roda
    JS, mais o JSON-LD (schema.org ProfilePage). None se ela não existe."""
    from rdflib import Namespace, RDFS, URIRef
    md = _render_person_markdown(slug, wait=False)
    if md is None:
        return None
    SCHEMA = Namespace(SCHEMA_NS)
    g = _tours_graph()
    p = URIRef(PES_NS + slug)
    name = _person_name(g, p)
    page_url = f"{SITE_URL}pessoas/{slug}"
    person = {"@type": "Person", "@id": PES_NS + slug, "name": name, "url": page_url}
    alt = g.value(p, SCHEMA.alternateName)
    if alt and str(alt) != name:
        person["alternateName"] = str(alt)
    same = sorted({str(o) for pred in (SCHEMA.sameAs, RDFS.seeAlso, SCHEMA.url)
                   for o in g.objects(p, pred) if mdhtml.safe_url(str(o))})
    if same:
        person["sameAs"] = same
    ld = {"@context": "https://schema.org", "@type": "ProfilePage",
          "url": page_url, "inLanguage": "pt-BR", "mainEntity": person}
    desc = f"{name} no acervo do Pedal Hidrográfico: passeios que elaborou e mídias que assina."
    _, shell = _shell("pessoas.html")
    head = (_head_meta(name, desc, page_url, og_type="profile")
            + _alternate_links(page_url) + [_jsonld_tag(ld)])
    return _ssr_inject(_set_title(shell, f"{name} — Pessoas — Pedal Hidrográfico"),
                       _ssr_article(md), head)


def _render_people_page():
    """pessoas.html com o índice de pessoas (/pessoas.html) pra quem não roda JS."""
    page_url = f"{SITE_URL}pessoas.html"
    md = _memo("people-md", (_tours_graph(),),
               lambda: _render_people_markdown(wait=False), ttl=120, token=_media_gen())
    _, shell = _shell("pessoas.html")
    head = (_head_meta("Pessoas do Pedal Hidrográfico",
                       "Quem aparece no acervo do Pedal Hidrográfico: quem elaborou "
                       "os passeios e assinou as fotos e os vídeos.", page_url)
            + _alternate_links(page_url, turtle=False))
    return _ssr_inject(shell, _ssr_article(md), head)


def _render_route_markdown(slug, r):
    """Uma rota salva do editor de traçado (`r`, a entrada dela no catálogo)
    em Markdown: o desenho, a ficha (distância, subida, energia, começo e
    fim), os pontos de interesse, os passeios que a usam e como abri-la."""
    import rwgps
    from rdflib import Namespace, RDF
    name = _md_inline(r.get("name") or slug)
    page_url = f"{SITE_URL}route/{slug}"
    f = _saved_route_facts(r)
    out = [f"# {name}", "",
           "Rota traçada no amora, o mapa do Pedal Hidrográfico"
           + (f" — {f['line']}." if f["line"] else "."), "",
           f"![Traçado da rota {mdhtml.md_escape(name)}]({page_url}/og.png)", ""]
    facts = []
    if f["dist"]:
        facts.append(f"- **Distância:** {_fmt_km(f['dist'])}")
    if f["ascent"] is not None:
        facts.append(f"- **Subida acumulada:** {round(f['ascent'])} m")
    if f["kj"] is not None:
        facts.append(f"- **Energia estimada:** {round(f['kj'])} kJ "
                     f"({_intensity_for(float(f['kj']))})")
    try:
        geom = rwgps.amora_route_geometry(r["state"])
    except Exception:  # noqa: BLE001 — estado que não decodifica: só a ficha
        geom = {"latlngs": [], "pois": []}
    pts = geom["latlngs"]

    def place(pt):
        lat, lng = round(pt[0], 5), round(pt[1], 5)
        return (f"{lat}, {lng} ([OpenStreetMap](https://www.openstreetmap.org/"
                f"?mlat={lat}&mlon={lng}#map=16/{lat}/{lng}))")
    if pts:
        facts += [f"- **Começo:** {place(pts[0])}", f"- **Fim:** {place(pts[-1])}"]
    when = str(r.get("updated") or r.get("created") or "")[:10]
    if when:
        facts.append(f"- **Atualizada em:** {when}")
    try:
        g = _tours_graph()
        PH = Namespace(PH_NS)
        SCHEMA = Namespace(SCHEMA_NS)
        for t, ref in sorted(g.subject_objects(PH.linkRoute)):
            url = g.value(ref, SCHEMA.url)
            if (url and rwgps.extract_amora_slug(str(url)) == slug
                    and (t, RDF.type, PH.Tour) in g):
                d = _tour_facts(g, t)
                facts.append(f"- **Passeio nesta rota:** [{_md_label(d['title'])}]"
                             f"({d['page_url']})"
                             + (f" — {d['date_label']}" if d["date_label"] else ""))
    except Exception as e:  # noqa: BLE001
        print(f"[route-md] passeios da rota {slug} falharam: {e}")
    if facts:
        out += ["## Ficha", "", *facts, ""]
    pois = [p for p in geom["pois"] if p.get("name")]
    if pois:
        out += ["## Pontos de interesse", ""]
        out += [f"- {_md_label(p['name'])} — {p['lat']}, {p['lng']}" for p in pois]
        out.append("")
    out += ["## Abrir", "",
            f"- [Abrir esta rota no mapa do amora]({SITE_URL}#rt={slug}) — dá pra "
            "editar e exportar em GPX",
            f"- [Traçado completo (JSON)]({SITE_URL}saved-route/{slug}) — os pontos "
            "e a geometria (polyline) de cada trecho",
            f"- [Mapa do Pedal Hidrográfico]({SITE_URL})", ""]
    return "\n".join(out)


def _render_censo_markdown(wait=True):
    """O Censo Hidrográfico em Markdown: uma tabela com as métricas de cada
    passeio (gente, energia, tempos, mídias), mais recentes primeiro."""
    tours = _tours_sorted()
    by_tour = (_media_index(wait) or {}).get("tours", {})

    def cell(v):
        return "" if v is None else str(v)

    def kj(v):
        return "" if v is None else f"{v:.0f}"
    people = [d["attendees"] for d in tours if d["attendees"] is not None]
    new = [d["newcomers"] for d in tours if d["newcomers"] is not None]
    out = ["# Censo Hidrográfico", "",
           f"As métricas dos {len(tours)} passeios do Pedal Hidrográfico, mais "
           "recentes primeiro. Energia em quilojaules (kJ): a estimada pelo modelo "
           "do amora pra rota e a medida numa gravação do pedal.", ""]
    if people:
        out += [f"Somando os {len(people)} passeios com contagem: {sum(people)} "
                f"participações" + (f", {sum(new)} delas de gente pedalando com o "
                                    "coletivo pela primeira vez" if new else "") + ".", ""]
    out += ["| Passeio | Data | Participantes | Pela 1ª vez | kJ estimados | kJ medidos "
            "| Tempo total | Em movimento | Mídias |",
            "|---|---|---|---|---|---|---|---|---|"]
    for d in tours:
        t = by_tour.get(d["iri"])
        n_media = t["stills"] + t["videos"] if t else 0
        out.append("| " + " | ".join((
            f"[{_md_label(d['title'])}]({d['page_url']})",
            d["dt"].date().isoformat() if d["dt"] else "",
            cell(d["attendees"]), cell(d["newcomers"]),
            kj(d["energy"]), kj(d["measured"]),
            cell(d["total"]), cell(d["moving"]),
            str(n_media) if n_media else "")) + " |")
    out += ["", "## Dados", "",
            f"- [tours.ttl]({SITE_URL}data/tours.ttl) — o catálogo de passeios em RDF/Turtle",
            f"- [Memória Hidrográfica]({SITE_URL}memoria) — os mesmos passeios, com a narrativa",
            f"- [Mapa do Pedal Hidrográfico]({SITE_URL})", ""]
    return "\n".join(out)


def _render_censo_page():
    """censo.html com a tabela de métricas pra quem não roda JS."""
    md = _memo("censo-md", (_tours_graph(),),
               lambda: _render_censo_markdown(wait=False), ttl=120, token=_media_gen())
    _, shell = _shell("censo.html")
    return _ssr_inject(shell, _ssr_article(md),
                       _alternate_links(f"{SITE_URL}censo.html", turtle=False))


def _html_shell_markdown(p):
    """Markdown mínimo pra uma página do app que se compõe client-side
    (galeria, censo, pessoas, formulários): título + descrição da própria
    página e os ponteiros pros dados que ela consome — o que um agente
    consegue usar, em vez de um shell HTML vazio de conteúdo."""
    import re
    from html import unescape
    text = (WEB / p).read_text(encoding="utf-8")
    m = re.search(r"<title>(.*?)</title>", text, re.S)
    title = _md_inline(unescape(m.group(1))) if m else p
    m = re.search(r'<meta name="description" content="([^"]*)"', text)
    desc = unescape(m.group(1)).strip() if m else None
    out = [f"# {title}", ""]
    if desc:
        out += [desc, ""]
    out += [f"Esta página ({SITE_URL}{p}) é uma aplicação que se monta no navegador "
            "a partir dos dados abertos do acervo; sua versão Markdown é só este "
            "resumo. Pra ler o acervo em si:", "",
            f"- [llms.txt]({SITE_URL}llms.txt) — guia do site pra agentes (a home em "
            "Markdown traz o mesmo guia + os passeios recentes)",
            f"- [data_graphs.ttl]({SITE_URL}data/data_graphs.ttl) — manifesto VoID com "
            "todos os dumps RDF",
            f"- [Memória Hidrográfica]({SITE_URL}memoria) — todos os passeios com "
            "narrativa (também em Markdown)",
            f"- [openapi.json]({SITE_URL}openapi.json) — descrição da API HTTP", ""]
    return "\n".join(out)


# ── Memória Hidrográfica (SSR da linha do tempo) ──────────────────────────
# GET /memoria.html injeta uma versão texto da linha do tempo no lugar do
# marcador <!-- SSR:MEMORIA --> — é o que crawlers e quem está sem JS leem
# (a página compõe tudo client-side dos dumps, que o robots.txt bloqueava
# pro renderer do Google; ver get_data_ttl). Com JS, o script da página
# remove o nó #memoria-ssr depois de compor a linha do tempo viva.
_memoria_cache = {"digest": None, "html": None}


def _build_memoria_ssr():
    """<section id="memoria-ssr"> com um <article> por passeio (texto só:
    título, data, energia, rota, narrativa) — mais recentes primeiro."""
    import re
    from html import escape as h
    from rdflib import Namespace, RDF

    PH = Namespace(PH_NS)
    SCHEMA = Namespace("https://schema.org/")
    DCT = Namespace("http://purl.org/dc/terms/")

    g = _tours_graph()
    items = []
    for t in g.subjects(RDF.type, PH.Tour):
        date = g.value(t, DCT.date)
        try:
            dt = datetime.fromisoformat(str(date)) if date else None
        except ValueError:
            dt = None
        items.append((dt, t))
    items.sort(key=lambda x: _tour_date_sort_key(x[0]), reverse=True)

    def kj_float(v):
        try:
            return float(v) if v is not None else None
        except (TypeError, ValueError):
            return None

    n = len(items)
    out = ['<section id="memoria-ssr">',
           f'  <p class="meta">{n} passeio{"s" if n != 1 else ""} — '
           "versão texto da linha do tempo; com JavaScript ela vira a "
           "versão completa, com artes e galerias.</p>"]
    for dt, t in items:
        slug = (str(t)[len(PAS_NS):] if str(t).startswith(PAS_NS)
                else str(t).rsplit("/", 1)[-1])
        title = _tour_display_title(g, t)
        # Âncora = slug8 (estável, usado por memoria.html#<slug8>); o link
        # navegável usa o slug legível quando existe.
        out.append(f'  <article id="{h(slug)}">')
        out.append(f'    <h2><a href="{h(SITE_URL)}passeio/'
                   f'{h(_tour_pretty_of(g, t) or slug)}">'
                   f"{h(title)}</a></h2>")
        if dt:
            date_label = f"{dt.day} de {_MONTHS_PT[dt.month - 1]} de {dt.year}"
            out.append(f'    <p class="meta"><time datetime="{h(dt.isoformat())}">'
                       f"{h(date_label)}</time></p>")
        facts = []
        est = kj_float(g.value(t, PH.energyEstimate))
        med = kj_float(g.value(t, PH.measuredEnergy))
        if est is not None:
            label = _intensity_for(est)
            facts.append(f"{est:.0f} quilojaules"
                         + (f" ({label})" if label else ""))
        if med is not None:
            facts.append(f"{med:.0f} kJ medidos")
        # Só URL http(s) vira link (mdhtml.safe_url): o catálogo é escrito sem
        # auth, e um `javascript:` aqui seria um link clicável na página.
        route_ref = g.value(t, PH.linkRoute)
        route_url = g.value(route_ref, SCHEMA.url) if route_ref else None
        if route_url and mdhtml.safe_url(str(route_url)):
            facts.append(f'Rota: <a href="{h(str(route_url))}">'
                         f"{h(str(route_url))}</a>")
        ig_url = g.value(t, PH.linkInstagram)
        if ig_url and mdhtml.safe_url(str(ig_url)):
            facts.append(f'<a href="{h(str(ig_url))}">Post no Instagram</a>')
        if facts:
            out.append('    <p class="meta">' + " · ".join(facts) + "</p>")
        narrative = str(g.value(t, DCT.description) or "").strip()
        for para in re.split(r"\r?\n+", narrative):
            if para.strip():
                out.append(f"    <p>{h(para.strip())}</p>")
        out.append("  </article>")
    out.append("</section>")
    return "\n".join(out)


def _render_memoria_html():
    """memoria.html com o SSR injetado, cacheado pelo hash do catálogo
    (mesma mecânica do feed/sitemap). O build roda FORA do _feed_lock —
    _tours_graph() o adquire internamente e o lock não é reentrante."""
    import hashlib
    text = _tours_with_identities_text()
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()
    with _feed_lock:
        if _memoria_cache["digest"] == digest and _memoria_cache["html"]:
            return _memoria_cache["html"]
    section = _build_memoria_ssr()
    html_text = (WEB / "memoria.html").read_text(encoding="utf-8")
    marker = "<!-- SSR:MEMORIA -->"
    if marker in html_text:
        html_text = html_text.replace(marker, section, 1)
    with _feed_lock:
        _memoria_cache["digest"] = digest
        _memoria_cache["html"] = html_text
    return html_text


_memoria_md_cache = {"digest": None, "md": None}


def _build_memoria_markdown():
    """A Memória Hidrográfica em Markdown: um bloco por passeio (título
    linkado, linha de fatos, narrativa), mais recentes primeiro — o mesmo
    conteúdo do SSR, sem o chrome da página."""
    tours = _tours_sorted()
    n = len(tours)
    out = ["# Memória Hidrográfica", "",
           f"A linha do tempo dos passeios do Pedal Hidrográfico — {n} "
           f"passeio{'s' if n != 1 else ''}, mais recentes primeiro. Cada título "
           "linka pra página do passeio, que também responde em Markdown "
           "(`Accept: text/markdown`) e Turtle (`Accept: text/turtle`).", ""]
    for d in tours:
        out += [f"## [{_md_inline(d['title'])}]({d['page_url']})", ""]
        meta = _tour_md_meta_line(d)
        if meta:
            out += [meta, ""]
        for para in d["paragraphs"]:
            out += [para, ""]
    out += [f"Mapa: <{SITE_URL}> · dados: [data_graphs.ttl]({SITE_URL}data/data_graphs.ttl)", ""]
    return "\n".join(out)


def _render_memoria_markdown():
    """Markdown da Memória cacheado pelo hash do catálogo (mesma mecânica do
    HTML SSR; build fora do _feed_lock — _tours_graph o adquire)."""
    import hashlib
    text = _tours_with_identities_text()
    digest = hashlib.sha1(text.encode("utf-8")).hexdigest()
    with _feed_lock:
        if _memoria_md_cache["digest"] == digest and _memoria_md_cache["md"]:
            return _memoria_md_cache["md"]
    md = _build_memoria_markdown()
    with _feed_lock:
        _memoria_md_cache["digest"] = digest
        _memoria_md_cache["md"] = md
    return md


@app.get("/memoria.html")
def memoria_legacy():
    """A Memória mora em /memoria (v404; canônica, sitemap, links internos).
    O .html antigo redireciona PERMANENTEMENTE, preservando a query; o
    fragmento (#<slug8> das âncoras por passeio) o navegador carrega sozinho.
    Navegação via SW: o fetch em modo 'manual' devolve opaqueredirect (não
    cacheável), o navegador segue — mesmo caminho dos 303 de ?tour=."""
    qs = request.query_string.decode("utf-8", errors="replace")
    return redirect("/memoria" + (f"?{qs}" if qs else ""), code=301)


@app.get("/memoria")
def memoria_page():
    """memoria.html com a linha do tempo pré-renderizada — best-effort:
    qualquer falha degrada pro arquivo estático (a página compõe tudo
    client-side de qualquer jeito). Accept: text/markdown → a linha do tempo
    inteira em Markdown (falha degrada pro resumo genérico da página)."""
    if _wants_markdown(request):
        try:
            return _markdown_response(_render_memoria_markdown())
        except Exception:  # noqa: BLE001
            app.logger.exception("[memoria] Markdown falhou; servindo o resumo")
            return _markdown_response(_html_shell_markdown("memoria.html"))
    try:
        html_text = _render_memoria_html()
    except Exception:  # noqa: BLE001
        app.logger.exception("[memoria] SSR falhou; servindo o estático")
        return web_files("memoria.html")
    return _negotiated(Response(html_text, mimetype="text/html",
                                headers={"Cache-Control": "no-cache"}))


@app.get("/subir")
def subir_page():
    """Envio SIMPLIFICADO de fotos (web/subir.html): só autora (opcional) +
    fotos, que sobem ao serem escolhidas — sem botão Enviar. Tudo o mais é o
    default do upload_images.html (mesmo POST /upload-image). O caminho curto
    /subir é a URL que circula no grupo; o mesmo arquivo responde em
    /subir.html pelo handler estático."""
    return web_files("subir.html")


@app.get("/<path:p>")
def web_files(p):
    """Estáticos de web/ — inclui ./data/{shapes,ontology,tours}.ttl e tudo
    o que não é mutável. Os mutáveis (/data/*, photos/*, clips/*…) têm
    handlers próprios acima e nunca caem aqui."""
    if (WEB / p).is_file():
        # Accept: text/markdown numa página do app (galeria, censo, forms):
        # resumo + ponteiros pros dados, em vez do shell vazio de conteúdo.
        if p.endswith(".html") and _wants_markdown(request):
            return _markdown_response(_html_shell_markdown(p))
        resp = send_from_directory(WEB, p)
        if p.endswith(".ttl") or p.endswith(".json"):
            resp.headers["Cache-Control"] = "no-cache"
        return resp
    abort(404)


# NOTA: este handler NÃO usa @serialized (nem /upload-video — mesma divisão;
# o Tour CRUD trava a seção crítica explicitamente). O _state_lock global serializaria TAMBÉM a transferência do corpo
# (originais de vários MB) e as gravações de blob — fazendo um lote de N fotos
# subir estritamente em série. Aqui o trabalho é dividido por lock:
#  - transferência do corpo (Werkzeug faz o parse do multipart no 1º acesso a
#    request.form/files) e gravação dos 3 blobs no store: FORA de qualquer lock
#    (I/O — solta o GIL; sobrepõe entre requests concorrentes + com o cliente
#    mandando vários em voo);
#  - validação SHACL: sob _validate_lock (pyshacl não é thread-safe e é CPU-
#    bound — serializada à parte, sem travar o RMW);
#  - read-modify-write do catálogo: sob _state_lock (curto), com re-checagem
#    TOCTOU da colisão cross-type. Mesmo espírito do fetch RWGPS do Tour CRUD.
# Seguro porque validate_image_ttl só LÊ o snapshot cacheado (nunca o muta), as
# keys de blob são content-addressed por phash (idempotentes) e o upsert lê
# images.ttl fresco sob o lock.
@app.post("/upload-image")
def upload_image():
    # `ttl` pode vir como campo de formulário ou como arquivo. (O acesso a
    # request.form/files aqui dispara a transferência/parse do corpo inteiro —
    # de propósito FORA dos locks, pra sobrepor entre uploads concorrentes.)
    ttl_text = _request_ttl()
    if not ttl_text:
        return jsonify(error="ttl ausente"), 400

    # Validação FORA do _state_lock. O parse/merge (por-call, local) roda
    # concorrente; só a chamada pyshacl.validate() lá dentro serializa sob
    # _validate_lock (thread-safety) — compartilhado com vídeo/tour.
    try:
        ok, phash, errors = validate_image_ttl(ttl_text)
    except Exception as e:  # noqa: BLE001
        return jsonify(error=f"parse: {e}"), 400
    if not ok:
        return jsonify(error="shacl", details=errors, phash=phash), 400

    # Variantes — pelo menos uma é obrigatória. Blobs gravados FORA do lock
    # (keys content-addressed por phash — idempotente).
    written = []
    for variant in ("original", "large", "thumb"):
        f = request.files.get(variant)
        if not f:
            continue
        # `large` e `thumb` são sempre re-encodadas em JPEG; `original`
        # preserva extensão (heic/png/jpg).
        if variant == "original":
            ext = (os.path.splitext(f.filename or "")[1].lstrip(".") or "jpg").lower()
            if ext not in ("jpg", "jpeg", "png", "heic", "heif"):
                ext = "jpg"
            if ext == "jpeg":
                ext = "jpg"
        else:
            ext = "jpg"
        key = f"photos/{phash}/{variant}.{ext}"
        # MIME por extensão; deixamos o store inferir se ausente.
        ct = {
            "jpg": "image/jpeg", "png": "image/png",
            "heic": "image/heic", "heif": "image/heif",
        }.get(ext)
        data = f.read()
        STORE.write_bytes(key, data, content_type=ct)
        written.append(f"{variant}.{ext}")
    if not written:
        return jsonify(error="nenhuma variante de imagem enviada"), 400

    def _cleanup_orphans():
        # Blobs já gravados sem triples = órfãos invisíveis. Limpa best-effort
        # (re-upload regrava as mesmas keys de qualquer jeito).
        try:
            STORE.delete_prefix(f"photos/{phash}/")
        except Exception as e2:  # noqa: BLE001
            print(f"[upload-image] aviso limpando órfãos de {phash}: {e2}")

    # Single-file mode: upsert no images.ttl, deduplicando por phash. Só o RMW do
    # catálogo é serializado (sob _state_lock); o timestamp da activity é gerado
    # aqui dentro pra garantir IRI única entre uploads concorrentes.
    from rdflib import RDF as _RDF, URIRef as _URIRef
    _img_uri = _URIRef(MED_NS + phash)
    _motion = _URIRef(PH_NS + "MotionImage")
    collision = False
    upload_local = None
    try:
        with _state_lock:
            # Re-checagem TOCTOU: a colisão cross-type foi checada na validação
            # FORA do lock — re-confere contra o catálogo ATUAL antes de gravar.
            if (_img_uri, _RDF.type, _motion) in _load_catalog():
                collision = True
            else:
                upload_local = _upload_filename()[:-len(".ttl")]   # phd:upload_TIMESTAMP
                audit_block  = _build_audit_ttl(upload_local, phash)
                _upsert_media(MED_NS + phash, ttl_text + audit_block,
                              drop_activities=True)
                _invalidate_catalog()
    except Exception as e:  # noqa: BLE001
        _cleanup_orphans()
        return _persist_error(e, phash=phash, files=written)
    if collision:
        _cleanup_orphans()
        return jsonify(
            error=f"colisão: med:{phash} já existe como VÍDEO (ph:MotionImage) — "
                  f"phash colidiu com um vhash.", phash=phash,
        ), 409
    print(f"[upload-image] phash={phash} files={written} activity={upload_local}")
    return jsonify(phash=phash, files=written, activity=upload_local, ok=True)


# NOTA: sem @serialized, pelo mesmo motivo do /upload-image (ver a nota lá):
# o lock global cobria a transferência do corpo (webms de vários MB) e as
# gravações de blob, então cada clipe em voo bloqueava TODAS as outras
# mutações pelo tempo do upload. Agora corpo + validação + blobs rodam fora do
# lock; só o RMW do catálogo (com re-checagem TOCTOU da colisão cross-type)
# roda sob _state_lock.
# ── Vídeo: gravação dos blobs + pré-envio (staging) ──────────────────────
# O form prepara o vídeo em segundo plano e PRÉ-ENVIA os blobs pra
# `POST /stage-video/<vhash>` assim que ficam prontos; o `/upload-video` final
# então só traz o TTL (`staged=1`). Chaves são as FINAIS (`clips/<vhash>.*`,
# content-addressed pelo vhash — idempotente), mais um marcador
# `clips/_staging/<vhash>` com o instante do pré-envio. Um pré-envio que nunca
# vira upload (card removido, aba fechada) é varrido depois de
# STAGING_MAX_AGE_S se o vhash não estiver no catálogo — na hora pelo
# `/discard` (best-effort do cliente), senão pela varredura (boot + 1×/h).
STAGING_PREFIX = "clips/_staging/"
STAGING_MAX_AGE_S = int(os.environ.get("STAGING_MAX_AGE_S") or 6 * 3600)
# Variantes de um clipe: campo do form → sufixos aceitos (o 1º é o default
# quando o nome enviado não diz o contêiner) → content-type de cada um. WebM
# é o formato de sempre; MP4/M4A (H.264 + AAC) é o que o MediaRecorder do
# Safari grava antes do iOS 18.4 (sem writer WebM) — o form escolhe o sufixo
# pelo contêiner real do blob e manda no NOME do arquivo.
_CLIP_VARIANTS = (
    # form field, ((sufixo da chave, content-type), ...)
    ("audio", (("audio.webm", "audio/webm"), ("audio.m4a", "audio/mp4"))),
    ("thumb", (("thumb.jpg", "image/jpeg"),)),
    ("video360", (("360p.webm", "video/webm"), ("360p.mp4", "video/mp4"))),
    ("video720", (("720p.webm", "video/webm"), ("720p.mp4", "video/mp4"))),
)
# Extensão do nome enviado → família do contêiner.
_CLIP_EXT_FAMILY = {"webm": "webm", "m4a": "mp4", "mp4": "mp4", "m4v": "mp4",
                    "mov": "mp4", "jpg": "jpg", "jpeg": "jpg"}
_last_staging_sweep = 0.0


def _clip_keys(vid_id):
    """TODAS as chaves possíveis de um clipe (webm E mp4) — pra descarte,
    varredura e fechamento do pré-envio apagarem qualquer uma."""
    return [f"clips/{vid_id}.{suffix}"
            for _, variants in _CLIP_VARIANTS for suffix, _ in variants]


def _sniff_container(data):
    """'webm' (EBML/Matroska), 'mp4' (ISO BMFF: 'ftyp' no byte 4) ou None."""
    head = bytes(data[:12])
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return "webm"
    if head[4:8] == b"ftyp":
        return "mp4"
    return None


def _clip_variant_for(field, variants, filename, data):
    """(sufixo, content-type) de um arquivo recebido. O sufixo vem do NOME
    (é o que o TTL referencia); o content-type, dos BYTES quando dá pra saber —
    um cliente que manda MP4 com nome .webm (ex.: o /subir antes de nomear
    pelo blob) ainda é servido com o tipo certo pelo bucket."""
    ext = (filename or "").rsplit(".", 1)[-1].lower() if "." in (filename or "") else ""
    fam = _CLIP_EXT_FAMILY.get(ext)
    suffix, ctype = variants[0]
    for s, c in variants:
        if _CLIP_EXT_FAMILY.get(s.rsplit(".", 1)[-1]) == fam:
            suffix, ctype = s, c
            break
    sniffed = _sniff_container(data) if field != "thumb" else None
    if sniffed:
        kind = "audio" if field == "audio" else "video"
        ctype = f"{kind}/{'webm' if sniffed == 'webm' else 'mp4'}"
    return suffix, ctype


def _media_in_catalog(vid_id):
    """O IRI de mídia (foto OU vídeo) já tem tipo no catálogo?"""
    from rdflib import RDF, URIRef
    return (URIRef(MED_NS + vid_id), RDF.type, None) in _load_catalog()


def _planned_clip_keys(vid_id):
    """As chaves que `_write_clip_blobs` gravaria com os arquivos DESTE envio
    (o sufixo só depende do nome — nada é lido aqui)."""
    keys = []
    for field, variants in _CLIP_VARIANTS:
        f = request.files.get(field)
        if f:
            suffix, _ = _clip_variant_for(field, variants, f.filename, b"")
            keys.append(f"clips/{vid_id}.{suffix}")
    return keys


def _write_clip_blobs(vid_id):
    """Lê os blobs de `request.files` e grava todos EM PARALELO (eram quatro
    round-trips em série no GCS). Devolve as chaves gravadas."""
    from concurrent.futures import ThreadPoolExecutor
    jobs = []
    for field, variants in _CLIP_VARIANTS:
        f = request.files.get(field)
        if f:
            data = f.read()
            suffix, ctype = _clip_variant_for(field, variants, f.filename, data)
            jobs.append((f"clips/{vid_id}.{suffix}", data, ctype))
    if not jobs:
        return []
    with ThreadPoolExecutor(max_workers=len(jobs)) as ex:
        # list() re-levanta a primeira exceção de gravação
        list(ex.map(lambda j: STORE.write_bytes(j[0], j[1], content_type=j[2]), jobs))
    return [k for k, _, _ in jobs]


def _clip_keys_from_ttl(ttl_text, vid_id):
    """Chaves de blob que o TTL do vídeo referencia (ph:audio, ph:video360p,
    ph:video720p, schema:thumbnail — relativas a clips/). Valores fora do
    padrão `<vhash>.<sufixo>` levantam ValueError (o TTL vem do cliente)."""
    from rdflib import Graph, URIRef
    g = Graph()
    g.parse(data=ttl_text, format="turtle")
    subj = URIRef(MED_NS + vid_id)
    allowed = {f"{vid_id}.{suffix}"
               for _, variants in _CLIP_VARIANTS for suffix, _ in variants}
    keys = []
    for pred in (PH_NS + "audio", PH_NS + "video360p", PH_NS + "video720p",
                 "https://schema.org/thumbnail"):
        for o in g.objects(subj, URIRef(pred)):
            rel = str(o).strip()
            if rel not in allowed:
                raise ValueError(f"caminho de blob inesperado no TTL: {rel!r}")
            keys.append(f"clips/{rel}")
    return keys


def _sweep_staging(max_age_s=STAGING_MAX_AGE_S):
    """Apaga pré-envios abandonados: marcador mais velho que max_age_s cujo
    vhash NÃO está no catálogo → blobs + marcador vão embora; se está no
    catálogo (upload concluiu e o marcador sobrou), só o marcador."""
    try:
        keys = STORE.list_keys(STAGING_PREFIX)
    except Exception as e:  # noqa: BLE001
        print(f"[staging] varredura: não listou {STAGING_PREFIX}: {e}")
        return 0
    if not keys:
        return 0
    now = datetime.now(timezone.utc)
    n = 0
    for key in keys:
        vid_id = key.rsplit("/", 1)[-1]
        if not _is_hash16(vid_id):
            continue
        try:
            stamp = datetime.fromisoformat((STORE.read_text(key) or "").strip())
        except Exception:  # noqa: BLE001
            stamp = None
        if stamp is not None and (now - stamp).total_seconds() < max_age_s:
            continue
        try:
            if not _media_in_catalog(vid_id):
                for k in _clip_keys(vid_id):
                    STORE.delete(k)
            STORE.delete(key)
            n += 1
        except Exception as e:  # noqa: BLE001
            print(f"[staging] varredura: falha em {vid_id}: {e}")
    if n:
        print(f"[staging] varredura apagou {n} pré-envio(s) abandonado(s)")
    return n


def _maybe_sweep_staging_async(min_interval_s=3600):
    global _last_staging_sweep
    import time as _time
    now = _time.monotonic()
    if now - _last_staging_sweep < min_interval_s:
        return
    _last_staging_sweep = now
    threading.Thread(target=_sweep_staging, name="staging-sweep", daemon=True).start()


@app.post("/stage-video/<vid_id>")
def stage_video(vid_id):
    """Pré-envio dos blobs de um vídeo ainda não catalogado (ver bloco acima).
    Mesmos campos de arquivo do /upload-video, sem TTL — e QUALQUER subconjunto
    deles: um clipe que não cabe numa requisição (o Cloud Run recusa corpo
    > 32 MiB em HTTP/1) sobe em várias, e o /upload-video com `staged=1`
    confere que todos os arquivos que o TTL referencia chegaram."""
    vid_id = (vid_id or "").strip().lower()
    if not _is_hash16(vid_id):
        return jsonify(error="id inválido (esperado vhash de 16 hex)"), 400
    if not any(request.files.get(field) for field, _ in _CLIP_VARIANTS):
        return jsonify(error="nenhum arquivo do clipe no envio"), 400
    # Nunca sobrescreve blobs de mídia já catalogada (o form deduplica antes,
    # mas o servidor não confia nisso).
    if _media_in_catalog(vid_id):
        return jsonify(error=f"med:{vid_id} já existe no catálogo", id=vid_id), 409
    try:
        written = _write_clip_blobs(vid_id)
        STORE.write_text(STAGING_PREFIX + vid_id, datetime.now(timezone.utc).isoformat(),
                         content_type="text/plain")
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        return jsonify(error=f"pré-envio: {e}", id=vid_id), 500
    _maybe_sweep_staging_async()
    print(f"[stage-video] id={vid_id} files={written}")
    return jsonify(id=vid_id, files=written, staged=True, ok=True)


@app.post("/stage-video/<vid_id>/discard")
def discard_staged_video(vid_id):
    """Apaga um pré-envio não confirmado (card removido / aba fechada). Só
    mexe em vhash COM marcador e SEM entrada no catálogo."""
    vid_id = (vid_id or "").strip().lower()
    if not _is_hash16(vid_id):
        return jsonify(error="id inválido"), 400
    marker = STAGING_PREFIX + vid_id
    if not STORE.exists(marker):
        return jsonify(ok=True, discarded=False)
    discarded = False
    if not _media_in_catalog(vid_id):
        for k in _clip_keys(vid_id):
            STORE.delete(k)
        discarded = True
    STORE.delete(marker)
    return jsonify(ok=True, discarded=discarded)


@app.post("/upload-video")
def upload_video():
    """Recebe um clipe já processado no browser:
      - `audio`     : opus em webm, ou AAC em m4a (sempre presente)
      - `video360`  : webm (ou mp4) 360p (opcional, audio-only mode)
      - `video720`  : webm (ou mp4) 720p (opcional, audio-only mode)
      (o sufixo gravado — .webm | .mp4/.m4a — vem do nome do arquivo enviado;
      ver _CLIP_VARIANTS)
      - `ttl`       : TTL auto-suficiente com 1 ph:MotionImage e seus metadados
      - `id`        : pHash de vídeo (16 hex)
      - `staged`    : "1" → os blobs já subiram via /stage-video; só o TTL vem
    Valida com SHACL (MotionImageShape), persiste os arquivos em `clips/<id>.*`
    e mescla os triples em `data/images.ttl` (que serve imagens E vídeos — o
    tipo vem da CLASSE StillImage/MotionImage, não do IRI)."""
    ttl_text = _request_ttl()
    if not ttl_text:
        return jsonify(error="ttl ausente"), 400

    vid_id = (request.form.get("id") or "").strip().lower()
    if not _is_hash16(vid_id):
        return jsonify(error="id inválido (esperado vhash de 16 hex)"), 400

    staged = (request.form.get("staged") or "").strip().lower() in ("1", "true")
    # Audio é obrigatório (a SHACL MotionImageShape exige ph:audio).
    if not staged and not request.files.get("audio"):
        return jsonify(error="audio ausente (sempre obrigatório)"), 400

    # Valida antes de gravar — evita lixo em disco se o TTL não bate com a id.
    # Um TTL malformado faz o parse levantar → 400 limpo em vez de 500.
    try:
        ok, vhash, errors = validate_video_ttl(ttl_text)
    except Exception as e:  # noqa: BLE001
        return jsonify(error=f"parse: {e}"), 400
    if not ok and not vhash:
        return jsonify(error="; ".join(errors)), 400
    if vhash != vid_id:
        return jsonify(error=f"id (form) {vid_id} != vhash (ttl) {vhash}"), 400
    if not ok:
        return jsonify(error="SHACL violations", details=errors), 422

    marker = STAGING_PREFIX + vid_id
    had_marker = STORE.exists(marker)
    if staged:
        # Blobs já no servidor (pré-envio): confere que os que o TTL referencia
        # existem — varridos/perdidos → 409 e o cliente reenvia com os blobs.
        try:
            written = _clip_keys_from_ttl(ttl_text, vid_id)
        except Exception as e:  # noqa: BLE001
            return jsonify(error=str(e)), 400
        missing = [k for k in written if not STORE.exists(k)]
        if missing:
            return jsonify(error="pré-envio não encontrado no servidor",
                           code="staging-missing", missing=missing, id=vid_id), 409
    else:
        # O TTL só pode referenciar nomes do padrão `<vhash>.<sufixo>` — e o
        # áudio/vídeo que ele cita tem que estar NESTE envio (ou já no store):
        # com dois contêineres possíveis (webm | mp4/m4a), um TTL dizendo .webm
        # com o arquivo enviado como .mp4 viraria referência quebrada.
        try:
            referenced = _clip_keys_from_ttl(ttl_text, vid_id)
        except Exception as e:  # noqa: BLE001
            return jsonify(error=str(e)), 400
        planned = set(_planned_clip_keys(vid_id))
        missing = [k for k in referenced
                   if k not in planned and not k.endswith(".thumb.jpg") and not STORE.exists(k)]
        if missing:
            return jsonify(error="o TTL referencia arquivo(s) que não vieram no envio: "
                                 + ", ".join(k.rsplit("/", 1)[-1] for k in missing),
                           id=vid_id), 400
        # Grava (fora do lock; keys content-addressed pelo vhash — idempotente):
        # áudio sempre; vídeos só se vieram (audio-only mode); thumb
        # opcional. Todos em paralelo.
        try:
            written = _write_clip_blobs(vid_id)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            return jsonify(error=f"gravação dos blobs: {e}", id=vid_id), 500

    def _cleanup_orphans():
        # Blobs já gravados sem triples = órfãos invisíveis. Limpa best-effort.
        for key in written:
            try:
                STORE.delete(key)
            except Exception as e2:  # noqa: BLE001
                print(f"[upload-video] aviso limpando órfão {key}: {e2}")

    # RMW do catálogo sob o lock, com re-checagem TOCTOU da colisão cross-type
    # (checada na validação FORA do lock — re-confere contra o catálogo ATUAL).
    from rdflib import RDF as _RDF, URIRef as _URIRef
    _vid_uri = _URIRef(MED_NS + vid_id)
    _still = _URIRef(PH_NS + "StillImage")
    collision = False
    try:
        with _state_lock:
            if (_vid_uri, _RDF.type, _still) in _load_catalog():
                collision = True
            else:
                _upsert_media(MED_NS + vid_id, ttl_text)
                _invalidate_catalog()
    except Exception as e:  # noqa: BLE001
        _cleanup_orphans()
        return _persist_error(e, id=vid_id, files=written)
    if collision:
        _cleanup_orphans()
        return jsonify(
            error=f"colisão: med:{vid_id} já existe como FOTO (ph:StillImage) — "
                  f"vhash colidiu com um phash.", id=vid_id,
        ), 409

    if had_marker:
        # Fecha o pré-envio: some o marcador e qualquer variante pré-enviada
        # que este upload NÃO referencia (ex.: 720p pré-enviado, HD desligado
        # antes do Enviar) — senão viraria blob órfão público.
        try:
            STORE.delete(marker)
            for k in _clip_keys(vid_id):
                if k not in written:
                    STORE.delete(k)
        except Exception as e:  # noqa: BLE001
            print(f"[upload-video] aviso fechando pré-envio de {vid_id}: {e}")
    print(f"[upload-video] id={vid_id} files={written}{' (pré-enviados)' if staged else ''}")
    return jsonify(id=vid_id, files=written, ok=True, staged=staged)


# ── Envio em duas fases (/subir): completar a mídia ───────────────────────
# O envio simplificado manda primeiro o que faz a mídia APARECER (foto: TTL +
# large + thumb; vídeo: TTL + áudio + 360p + thumb) e só depois, quando o lote
# inteiro já apareceu, o que pesa: o `original` da foto e o 720p do vídeo.
# Este endpoint recebe essa 2ª fase de uma mídia JÁ catalogada:
#   foto  — `original`: grava photos/<phash>/original.<ext>; o catálogo não
#           muda (a extensão não-jpg já está no schema:encodingFormat da fase 1);
#   vídeo — `video720`: grava clips/<vhash>.720p.<webm|mp4> e acrescenta
#           ph:video720p + ph:availableResolution "720p" à mídia (só esses dois
#           predicados — uma edição feita entre as fases sobrevive, o que um
#           /upload-video de novo, purge-and-replace, apagaria).
# Sem @serialized: corpo e blob fora do lock, como nos uploads.
@app.post("/complete-media/<hash_>")
def complete_media(hash_):
    from rdflib import Literal, RDF, URIRef
    hash_ = (hash_ or "").strip().lower()
    if not _is_hash16(hash_):
        return jsonify(error="hash inválido (esperado 16 hex)"), 400
    iri = URIRef(MED_NS + hash_)
    catalog = _load_catalog()
    is_still = (iri, RDF.type, URIRef(PH_NS + "StillImage")) in catalog
    is_motion = (iri, RDF.type, URIRef(PH_NS + "MotionImage")) in catalog
    if not (is_still or is_motion):
        return jsonify(error=f"mídia não encontrada: {hash_}"), 404

    if is_still:
        f = request.files.get("original")
        if not f:
            return jsonify(error="original ausente"), 400
        # Mídia limpa de propósito (anonimizada/comprimida): o original
        # devolveria o EXIF que a pessoa tirou.
        for flag in ("anonymized", "compressed"):
            if any(str(o).strip().lower() in ("true", "1")
                   for o in catalog.objects(iri, URIRef(PH_NS + flag))):
                return jsonify(error=f"mídia marcada ph:{flag} — não recebe original"), 409
        prefix = f"photos/{hash_}/"
        try:
            have = [k for k in STORE.list_keys(prefix)
                    if k.rsplit("/", 1)[-1].startswith("original.")]
        except Exception:  # noqa: BLE001
            have = []
        if have:   # já tem (re-tentativa depois de resposta perdida): não regrava
            return jsonify(ok=True, phash=hash_, existed=True,
                           files=[k.rsplit("/", 1)[-1] for k in have])
        ext = (os.path.splitext(f.filename or "")[1].lstrip(".") or "jpg").lower()
        if ext not in ("jpg", "jpeg", "png", "heic", "heif"):
            ext = "jpg"
        if ext == "jpeg":
            ext = "jpg"
        ct = {"jpg": "image/jpeg", "png": "image/png",
              "heic": "image/heic", "heif": "image/heif"}[ext]
        key = f"{prefix}original.{ext}"
        try:
            STORE.write_bytes(key, f.read(), content_type=ct)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            return jsonify(error=f"gravação do original: {e}", phash=hash_), 500
        # Excluída enquanto o original subia: não deixa blob órfão público.
        if (iri, RDF.type, None) not in _load_catalog():
            try:
                STORE.delete(key)
            except Exception as e2:  # noqa: BLE001
                print(f"[complete-media] aviso limpando órfão {key}: {e2}")
            return jsonify(error=f"mídia não encontrada: {hash_}"), 404
        print(f"[complete-media] foto {hash_} original.{ext}")
        return jsonify(ok=True, phash=hash_, files=[f"original.{ext}"])

    f = request.files.get("video720")
    if not f:
        return jsonify(error="video720 ausente"), 400
    variants = dict(_CLIP_VARIANTS)["video720"]
    data = f.read()
    suffix, ctype = _clip_variant_for("video720", variants, f.filename, data)
    key = f"clips/{hash_}.{suffix}"
    try:
        STORE.write_bytes(key, data, content_type=ctype)
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        return jsonify(error=f"gravação do 720p: {e}", id=hash_), 500
    gone = False
    p720 = URIRef(PH_NS + "video720p")
    try:
        with _mutating("images.ttl") as g:
            if (iri, RDF.type, URIRef(PH_NS + "MotionImage")) not in g:
                gone = True
            else:
                g.remove((iri, p720, None))
                g.add((iri, p720, Literal(f"{hash_}.{suffix}")))
                g.add((iri, URIRef(PH_NS + "availableResolution"), Literal("720p")))
        _invalidate_catalog()
    except Exception as e:  # noqa: BLE001
        try:
            STORE.delete(key)
        except Exception:  # noqa: BLE001
            pass
        return _persist_error(e, id=hash_)
    if gone:
        try:
            STORE.delete(key)
        except Exception as e2:  # noqa: BLE001
            print(f"[complete-media] aviso limpando órfão {key}: {e2}")
        return jsonify(error=f"mídia não encontrada: {hash_}"), 404
    print(f"[complete-media] vídeo {hash_} {suffix}")
    return jsonify(ok=True, id=hash_, files=[key])


def remove_video_from_uploads(vhash):
    """Lê os caminhos dos arquivos do vídeo, purga triples (vídeo + bnodes
    alcançáveis), persiste, e devolve (paths, n_triples) — pra que o caller
    delete os blobs no STORE."""
    from rdflib import URIRef
    vid_iri = URIRef(MED_NS + vhash)
    SCHEMA = "https://schema.org/"
    paths = []
    with _mutating("images.ttl") as catalog:
        for pred in (PH_NS + "audio", PH_NS + "video360p", PH_NS + "video720p",
                     SCHEMA + "thumbnail"):
            for o in catalog.objects(vid_iri, URIRef(pred)):
                paths.append(str(o))
        n = _purge_subject(catalog, vid_iri)
    return paths, n


@app.post("/delete-video/<vhash>")
@serialized
def delete_video(vhash):
    vhash = (vhash or "").strip().lower()
    if not _is_hash16(vhash):
        return jsonify(error="vhash inválido"), 400
    try:
        paths, removed_triples = remove_video_from_uploads(vhash)
        _invalidate_catalog()
    except Exception as e:  # noqa: BLE001
        return _persist_error(e, vhash=vhash)
    removed_files = 0
    for rel in paths:
        # `rel` é relativo a web/clips/ (ex.: "audio/IMG_X.m4a", "IMG_X.360p.mp4").
        # Vem do TTL armazenado (que qualquer cliente pode ter escrito — não
        # há auth), então sanitiza: um valor tipo "../app.js" viraria
        # web/app.js, dentro do root do store, e seria apagado de verdade.
        rel = str(rel).strip()
        if (not rel or rel.startswith(("/", "\\")) or "\\" in rel
                or ".." in rel.split("/") or "://" in rel):
            print(f"[delete-video] caminho suspeito ignorado: {rel!r}")
            continue
        key = f"clips/{rel}"
        try:
            STORE.delete(key)
            removed_files += 1
        except Exception as e:  # noqa: BLE001
            print(f"[delete-video] aviso ao remover {key}: {e}")
    print(f"[delete-video] vhash={vhash} files={removed_files} triples={removed_triples}")
    return jsonify(vhash=vhash, files=removed_files, triples=removed_triples)


@app.post("/delete-image/<phash>")
@serialized
def delete_image(phash):
    phash = (phash or "").strip().lower()
    if not _is_hash16(phash):
        return jsonify(error="phash inválido (esperado 16 hex)"), 400
    prefix = f"photos/{phash}/"
    removed_files = len(STORE.list_keys(prefix))
    # Triples primeiro, blobs depois (mesma ordem do delete-video): se a
    # purga do TTL falhar, os arquivos ainda existem e o catálogo continua
    # consistente — um retry conserta. Na ordem inversa, uma falha deixava
    # markers apontando pra imagens já apagadas (404 permanente).
    try:
        removed_triples = remove_image_from_uploads(phash)
        _invalidate_catalog()
    except Exception as e:  # noqa: BLE001
        return _persist_error(e, phash=phash, files=0)
    try:
        STORE.delete_prefix(prefix)
    except Exception as e:  # noqa: BLE001
        print(f"[delete-image] erro removendo {prefix}: {e}")
    print(f"[delete-image] phash={phash} files={removed_files} triples={removed_triples}")
    return jsonify(phash=phash, files=removed_files, triples=removed_triples)


def _do_update_media(kind, hash_):
    """Handler compartilhado de /update-image e /update-video: patch de
    metadados por-predicado (mode=patch), SEM reenvio de blobs. `kind` =
    'image'|'video'. Body: `ttl` (predicados alterados + eventuais
    schema:Collection inline) + `remove` (CURIEs de predicados a limpar)."""
    from rdflib import URIRef
    hash_ = (hash_ or "").strip().lower()
    if not _is_hash16(hash_):
        return jsonify(error=f"{kind} hash inválido (esperado 16 hex)"), 400
    ttl_text = _request_ttl()
    if not ttl_text:
        return jsonify(error="ttl ausente"), 400

    media_iri = MED_NS + hash_
    cls_local = "StillImage" if kind == "image" else "MotionImage"
    RDFT = URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#type")
    if (URIRef(media_iri), RDFT, URIRef(PH_NS + cls_local)) not in _load_catalog():
        return jsonify(error=f"{kind} não encontrado: {hash_}"), 404

    try:
        remove_preds = _expand_remove_preds(request.form.get("remove", ""))
        result_ttl = synthesize_media_patch(media_iri, ttl_text, remove_preds)
    except Exception as e:  # noqa: BLE001
        return jsonify(error=f"patch: {e}"), 400

    validator = validate_image_ttl if kind == "image" else validate_video_ttl
    try:
        ok, _hash, errors = validator(result_ttl)
    except Exception as e:  # noqa: BLE001
        return jsonify(error=f"parse: {e}"), 400
    if not ok:
        return jsonify(error="shacl", details=errors), 400

    try:
        _upsert_media(media_iri, result_ttl, route_persons=False)
        _invalidate_catalog()
    except Exception as e:  # noqa: BLE001
        return _persist_error(e)
    print(f"[update-{kind}] {hash_} remove={request.form.get('remove','')!r}")
    return jsonify(ok=True, **{("phash" if kind == "image" else "vhash"): hash_})


@app.post("/update-image/<phash>")
@serialized
def update_image(phash):
    return _do_update_media("image", phash)


@app.post("/update-video/<vhash>")
@serialized
def update_video(vhash):
    return _do_update_media("video", vhash)


@app.post("/assign-media-lists")
@serialized
def assign_media_lists():
    """Operação em lote de pertencimento a listas (galeria): adiciona/remove
    schema:isPartOf em várias mídias num único ciclo de lock. Body JSON:
    {iris:[...], add:[listIri...], remove:[listIri...], newLists:[{iri,name}...]}.
    Só toca phd:image_/phd:video_; add/remove/newLists só aceitam lst: (listas).
    Como isPartOf é a única aresta tocada (range schema:Collection, garantido
    pelas listas declaradas), o resultado é SHACL-válido por construção — não
    revalidamos cada nó (seria N validações no lote). As arestas isPartOf ficam
    em images.ttl; as Collections (defs de lista) vivem em lists.ttl."""
    from rdflib import URIRef, Literal
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify(error="body JSON ausente/inválido"), 400
    iris = body.get("iris") or []
    add = body.get("add") or []
    remove = body.get("remove") or []
    new_lists = body.get("newLists") or []
    if not isinstance(iris, list) or not iris:
        return jsonify(error="iris vazio"), 400
    if not isinstance(add, list) or not isinstance(remove, list):
        return jsonify(error="add/remove devem ser listas"), 400

    LIST_PREFIX = LST_NS
    ISPARTOF = URIRef(SCHEMA_NS + "isPartOf")
    RDFT = URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#type")
    COLLECTION = URIRef(SCHEMA_NS + "Collection")
    NAME = URIRef(SCHEMA_NS + "name")
    IMG_CLS = URIRef(PH_NS + "StillImage")
    VID_CLS = URIRef(PH_NS + "MotionImage")

    def _is_list(x):
        return isinstance(x, str) and x.startswith(LIST_PREFIX)
    def _is_media(x):
        # med:<16hex> — foto ou vídeo (o tipo vem da classe no catálogo).
        return isinstance(x, str) and x.startswith(MED_NS) and len(x[len(MED_NS):]) == 16
    if not all(_is_list(x) for x in add) or not all(_is_list(x) for x in remove):
        return jsonify(error="add/remove devem ser IRIs lst: (listas)"), 400
    for m in iris:
        if not _is_media(m):
            return jsonify(error=f"iri de mídia inválida: {m}"), 400

    # Grafos vivos (sob o lock do @serialized; ver _dump_graph). Toda validação
    # do body acontece ANTES de qualquer mutação — um 400 não pode deixar o
    # grafo em memória diferente do persistido.
    catalog = _dump_graph("images.ttl")
    # Listas (schema:Collection) vivem em lists.ttl — grafo à parte.
    lists_g = _dump_graph("lists.ttl")

    new_by_iri = {}
    for nl in new_lists:
        li = (nl or {}).get("iri")
        nm = (nl or {}).get("name")
        if not _is_list(li) or not nm:
            return jsonify(error=f"newList inválida: {nl}"), 400
        new_by_iri[li] = str(nm)
    # Toda lista em `add` precisa existir como Collection (range de isPartOf)
    # — já em lists.ttl ou declarada em newLists.
    for li in add:
        if (URIRef(li), RDFT, COLLECTION) not in lists_g and li not in new_by_iri:
            return jsonify(error=f"lista inexistente (declare em newLists): {li}"), 400

    # Garante que as listas novas existam como schema:Collection em lists.ttl
    # (persistem como sujeitos à parte, iguais a pessoas em identities.ttl).
    lists_dirty = False
    for li, nm in new_by_iri.items():
        lu = URIRef(li)
        if (lu, RDFT, COLLECTION) not in lists_g:
            lists_g.add((lu, RDFT, COLLECTION))
            lists_g.add((lu, NAME, Literal(nm)))
            lists_dirty = True

    touched = 0
    for m in iris:
        mu = URIRef(m)
        if (mu, RDFT, IMG_CLS) not in catalog and (mu, RDFT, VID_CLS) not in catalog:
            continue   # mídia inexistente — pula (idempotente)
        for li in remove:
            catalog.remove((mu, ISPARTOF, URIRef(li)))
        for li in add:
            catalog.add((mu, ISPARTOF, URIRef(li)))
        touched += 1

    if lists_dirty:
        _commit_dump("lists.ttl")
    _commit_dump("images.ttl")
    _invalidate_catalog()
    print(f"[assign-media-lists] iris={len(iris)} touched={touched} add={add} remove={remove}")
    return jsonify(ok=True, touched=touched)


@app.post("/update-person/<slug>")
@serialized
def update_person(slug):
    """Edita os metadados de uma pessoa em identities.ttl (fonte única).

    Pós-split, pessoas vivem SÓ em identities.ttl (tours/images apenas as
    referenciam). Form fields:
      - `alternateName` (obrigatório) — apelido/handle, o rótulo curto
      - `name` (opcional) — nome real (schema:name)
      - `url` (opcional) — página pessoal (schema:url)
      - `seeAlso` (opcional, repetível) — perfis/links relacionados
        (rdfs:seeAlso — Instagram, Mastodon, etc.; associa sem afirmar
        identidade, ao contrário de schema:sameAs)
    Reescreve só esses predicados; rdf:type e schema:mainEntityOfPage são
    preservados. url/seeAlso precisam ser http(s). Se a pessoa não existe mas é
    referenciada em algum catálogo, a definição é criada. O PersonShape é soft
    (não bloqueia). Sem routes.json, sem auth.
    """
    import re as _re
    from rdflib import URIRef, Literal
    slug = (slug or "").strip()
    if not slug or not all(c.isalnum() or c in "_-" for c in slug):
        return jsonify(error="slug inválido"), 400
    alt = (request.form.get("alternateName") or "").strip()
    real_name = (request.form.get("name") or "").strip()
    url = (request.form.get("url") or "").strip()
    see_also = [u.strip() for u in request.form.getlist("seeAlso") if u.strip()]
    if not alt:
        return jsonify(error="alternateName ausente (apelido é obrigatório)"), 400
    if len(alt) > 200 or len(real_name) > 200:
        return jsonify(error="nome longo demais (máx. 200)"), 400
    for u in ([url] if url else []) + see_also:
        if not _re.match(r"^https?://", u):
            return jsonify(error=f"URL inválida (precisa http/https): {u}"), 400

    person = URIRef(PES_NS + slug)
    RDFT = URIRef("http://www.w3.org/1999/02/22-rdf-syntax-ns#type")
    # schema.org aparece nas duas formas (https/http) no acervo — trata ambas.
    PERSON_CLS = (URIRef(SCHEMA_NS + "Person"), URIRef("http://schema.org/Person"))
    def _sc(local):
        return (URIRef(SCHEMA_NS + local), URIRef("http://schema.org/" + local))
    ALT_P, NAME_P, URL_P = _sc("alternateName"), _sc("name"), _sc("url")
    SEEALSO = URIRef("http://www.w3.org/2000/01/rdf-schema#seeAlso")

    idg = _dump_graph("identities.ttl")   # grafo vivo — sob o lock do @serialized
    defined = (any((person, RDFT, c) in idg for c in PERSON_CLS)
               or any((person, p, None) in idg for p in ALT_P))
    if not defined and (None, None, person) not in _load_catalog():
        # Nem definida em identities nem referenciada em lugar nenhum.
        return jsonify(error=f"pessoa desconhecida: {slug}"), 404

    def _clear(preds):
        for p in preds:
            for o in list(idg.objects(person, p)):
                idg.remove((person, p, o))
    _clear(ALT_P); idg.add((person, URIRef(SCHEMA_NS + "alternateName"), Literal(alt)))
    _clear(NAME_P)
    if real_name:
        idg.add((person, URIRef(SCHEMA_NS + "name"), Literal(real_name)))
    _clear(URL_P)
    if url:
        idg.add((person, URIRef(SCHEMA_NS + "url"), URIRef(url)))
    for o in list(idg.objects(person, SEEALSO)):
        idg.remove((person, SEEALSO, o))
    for u in see_also:
        idg.add((person, SEEALSO, URIRef(u)))
    if not any((person, RDFT, c) in idg for c in PERSON_CLS):
        idg.add((person, RDFT, URIRef(SCHEMA_NS + "Person")))
    _commit_dump("identities.ttl")
    _invalidate_catalog()
    print(f"[update-person] {slug} alt={alt!r} name={real_name!r} "
          f"url={bool(url)} seeAlso={len(see_also)}")
    return jsonify(ok=True, slug=slug, alternateName=alt, name=real_name,
                   url=url, seeAlso=see_also, files=["identities.ttl"])


@app.post("/upload-tour")
def upload_tour():
    """Cria/atualiza 1 ph:Tour em tours.ttl.

    Espera `ttl` (form field ou file) com exatamente 1 `pas:<slug> a ph:Tour`
    + opcionalmente declarações novas de `phd:assoc_*`, `phd:pessoa*`, etc.

    Dois modos (form field `mode`):
      - `replace` (padrão): o TTL é o estado COMPLETO do tour — purge-and-
        replace de todos os triples do IRI. Certo pra criação.
      - `patch`: merge-patch por predicado — só os predicados afirmados no
        TTL (mais os listados no form field `remove`, CURIEs/IRIs separados
        por vírgula) substituem os existentes; o resto do tour sobrevive
        intacto. Certo pra edição: o cliente não precisa round-tripar
        predicados que não conhece. Com `announcement`, o schema:image atual
        também é substituído pela URL fresca. O SHACL valida o estado final.

    Opcionalmente, `announcement` (file): salvo em
    `tour_assets/<tour_id>/announcement.<ext>` no store e injetado como
    `schema:image <URL>` no TTL antes de persistir — com as variantes leves
    `announcement.{web,thumb}.jpg` ao lado (ver _render_art_variants).

    Depois de persistir, sincroniza routes.json: se o tour tem `ph:linkRoute`
    → RideWithGPS, busca a geometria e faz upsert da rota; senão remove a
    entrada órfã. O fetch (IO de rede) roda FORA do lock — por isso este
    handler não usa `@serialized` no corpo inteiro, só envolve a seção crítica
    (validação + escrita do tours.ttl) em `with _state_lock`.

    Sem auth — mesma política do resto da API.
    """
    ttl_text = _request_ttl()
    if not ttl_text:
        return jsonify(error="ttl ausente"), 400

    mode = (request.form.get("mode") or "replace").strip().lower()
    if mode not in ("replace", "patch"):
        return jsonify(error=f"mode inválido: {mode!r} (replace|patch)"), 400

    # Variantes leves da arte (ver _render_art_variants): o render — CPU,
    # dezenas a centenas de ms — roda aqui, FORA do _state_lock; lá dentro só
    # a gravação, junto com a do original.
    ann_file = request.files.get("announcement")
    ann_bytes = ann_file.read() if ann_file and ann_file.filename else None
    ann_variants = None
    if ann_bytes:
        try:
            ann_variants = _render_art_variants(ann_bytes)
        except Exception as e:  # noqa: BLE001 — HEIC/corrompida/animada: só o original
            print(f"[upload-tour] arte sem variantes leves: {e}")
    art_variants_written = False

    # Seção crítica: validação + announcement + escrita do tours.ttl, tudo
    # serializado. O fetch da rota acontece depois, sem o lock. O patch é
    # sintetizado aqui dentro (lê tours.ttl) pra não perder updates entre a
    # leitura do estado atual e a escrita do resultado.
    with _state_lock:
        if mode == "patch":
            ann = request.files.get("announcement")
            try:
                remove_preds = _expand_remove_preds(request.form.get("remove"))
                _tid, ttl_text = synthesize_tour_patch(
                    ttl_text, remove_preds,
                    replace_image=bool(ann and ann.filename))
            except ValueError as e:
                return jsonify(error=str(e)), 400
            except Exception as e:  # noqa: BLE001
                return jsonify(error=f"patch: {e}"), 400
        try:
            ok, tour_id, errors = validate_tour_ttl(ttl_text)
        except Exception as e:  # noqa: BLE001
            return jsonify(error=f"parse: {e}"), 400
        if not ok:
            return jsonify(error="shacl", details=errors, tour_id=tour_id), 400

        # Slug legível (schema:identifier) — mintado na criação, re-herdado
        # nos saves seguintes; ver _ensure_tour_slug. Best-effort: uma falha
        # no mint não derruba o save (o slug8 segue sendo o endereço), mas um
        # identifier postado que colide com outro passeio é rejeitado.
        try:
            ttl_text = _ensure_tour_slug(ttl_text, tour_id)
        except ValueError as e:
            return jsonify(error=str(e), tour_id=tour_id), 400
        except Exception as e:  # noqa: BLE001
            print(f"[upload-tour] aviso mintando slug de {tour_id}: {e}")

        # Upload opcional do anúncio: salva no store e injeta `schema:image`.
        announcement_url = None
        f = request.files.get("announcement")
        if f and f.filename:
            ext = (os.path.splitext(f.filename or "")[1].lstrip(".") or "jpg").lower()
            if ext not in ("jpg", "jpeg", "png", "webp", "gif", "heic", "heif"):
                ext = "jpg"
            if ext == "jpeg":
                ext = "jpg"
            key = f"tour_assets/{tour_id}/announcement.{ext}"
            ct = {
                "jpg": "image/jpeg", "png": "image/png",
                "webp": "image/webp", "gif": "image/gif",
                "heic": "image/heic", "heif": "image/heif",
            }.get(ext, "application/octet-stream")
            try:
                STORE.write_bytes(key, ann_bytes or b"", content_type=ct)   # lido antes do lock
            except Exception as e:  # noqa: BLE001
                return jsonify(
                    error=f"persistência announcement: {e}", tour_id=tour_id,
                ), 500
            # URL ABSOLUTA obrigatoriamente: um caminho relativo
            # ("./tour_assets/…") injetado como IRI no TTL é resolvido pelo
            # rdflib contra o CWD do processo na re-serialização → vira
            # file:///… inutilizável.
            #
            # A ordem importa. `request.host_url` é o ÚLTIMO recurso porque ele
            # grava no catálogo o host pelo qual ESTE cliente chegou — e um
            # backend de desenvolvimento assa `http://localhost:8080/…` num
            # dado que depois sobe pra produção pelo `deploy-cloudrun.sh
            # --state` (foi o que aconteceu com o PH/96). Quem auto-hospeda
            # deve setar PUBLIC_BASE_URL com o host público de verdade.
            announcement_url = (
                STORE.public_url(key)
                or (PUBLIC_BASE_URL
                    and f"{PUBLIC_BASE_URL}/tour_assets/{tour_id}/announcement.{ext}")
                or (request.host_url.rstrip("/")
                    + f"/tour_assets/{tour_id}/announcement.{ext}"))
            # Injeta schema:image se ainda não estiver no TTL (cliente pode
            # ter posto um URL externo; respeitamos a escolha do cliente).
            # Checagem via triple (não substring): um TTL usando a IRI completa
            # `<https://schema.org/image>` passava no teste antigo de substring
            # `"schema:image" in ttl_text` e ganhava um image duplicado.
            from rdflib import Graph as _RdfGraph, URIRef as _URIRef
            _tour_uri = _URIRef(PAS_NS + tour_id)
            _img_preds = (_URIRef("https://schema.org/image"), _URIRef("http://schema.org/image"))
            _overwrote_image = False
            try:
                _g = _RdfGraph().parse(data=ttl_text, format="turtle")
                _has_image = any((_tour_uri, p, None) in _g for p in _img_preds)
                # schema:image mantido pelo cliente que aponta pra ESTA chave:
                # o upload acabou de sobrescrever a arte do catálogo.
                _overwrote_image = any(str(o).endswith("/" + key)
                                       for p in _img_preds for o in _g.objects(_tour_uri, p))
            except Exception:  # noqa: BLE001
                _has_image = "schema:image" in ttl_text  # fallback conservador
            if not _has_image:
                # IRI completa no subject: o TTL pode ser sintetizado pelo
                # mode=patch (serialização rdflib), que não garante o
                # prefixo pas: — a forma <...> é válida em qualquer doc.
                inject = (
                    f"\n# Imagem do anúncio (uploaded server-side)\n"
                    f"<{PAS_NS}{tour_id}> <https://schema.org/image> "
                    f"<{announcement_url}> .\n"
                )
                ttl_text = ttl_text + inject
            if not _has_image or _overwrote_image:
                # A arte do catálogo passa a ser esta: as variantes vão pro
                # store ANTES do upsert — o catálogo nunca aponta pra arte
                # nova com as variantes da anterior no lugar.
                _store_uploaded_art_variants(tour_id, key, ann_variants)
                art_variants_written = True

        try:
            upsert_tour_in_tours_ttl(ttl_text, tour_id)
            _invalidate_catalog()
        except Exception as e:  # noqa: BLE001
            # Anúncio já gravado sem triples referenciando-o = órfão invisível.
            # Limpa best-effort (mesmo padrão do upload-image/upload-video).
            if f and f.filename:
                try:
                    STORE.delete(key)
                except Exception as e2:  # noqa: BLE001
                    print(f"[upload-tour] aviso limpando anúncio órfão de {tour_id}: {e2}")
                if art_variants_written:
                    # Retratam o upload que não entrou: o próximo pedido
                    # re-deriva do original que o catálogo segue apontando.
                    with _art_dir_lock(tour_id):
                        _drop_art_variants(tour_id)
            return _persist_error(e, tour_id=tour_id)

    # Fora do lock: sincroniza a geometria da rota (best-effort, IO de rede).
    # O try/except garante que NENHUMA falha aqui (import, storage, bug)
    # transforma um save bem-sucedido do tour em 500.
    try:
        route_status = _sync_tour_route(tour_id)
    except Exception as e:  # noqa: BLE001
        route_status = {"status": "error", "error": str(e)}
        print(f"[upload-tour] erro sincronizando routes.json: {e}")
    print(f"[upload-tour] tour_id={tour_id} announcement={announcement_url} "
          f"route={route_status.get('status')}")
    return jsonify(
        tour_id=tour_id, announcement_url=announcement_url,
        route=route_status, mode=mode, ok=True,
    )


@app.post("/delete-tour/<tour_id>")
@serialized
def delete_tour(tour_id):
    """Remove um ph:Tour (e seus bnodes) do tours.ttl + apaga seus assets
    (tour_assets/<id>/) do store. Não toca em pessoas/séries — git history
    preserva e elas podem ser referenciadas por outros tours."""
    tour_id = (tour_id or "").strip()
    if not tour_id or not all(c.isalnum() or c in "_-" for c in tour_id):
        return jsonify(error="tour_id inválido"), 400
    asset_prefix = f"tour_assets/{tour_id}/"
    removed_assets = len(STORE.list_keys(asset_prefix))
    # Triples primeiro, assets depois (mesma ordem do delete-image): se a
    # purga do TTL falhar, os assets ainda existem e `schema:image` continua
    # apontando pra algo válido — um retry conserta. Na ordem inversa, uma
    # falha deixava o tour com `schema:image` quebrado (assets já apagados)
    # até o próximo retry.
    try:
        removed_triples = remove_tour_from_tours_ttl(tour_id)
        _invalidate_catalog()
    except Exception as e:  # noqa: BLE001
        return _persist_error(e, tour_id=tour_id, assets=0)
    try:
        STORE.delete_prefix(asset_prefix)
    except Exception as e:  # noqa: BLE001
        print(f"[delete-tour] erro removendo {asset_prefix}: {e}")
    # Remove a entrada do tour de routes.json (sem IO de rede — lock curto).
    try:
        removed_routes = _remove_tour_route(tour_id)
    except Exception as e:  # noqa: BLE001
        removed_routes = 0
        print(f"[delete-tour] erro removendo rota de routes.json: {e}")
    print(f"[delete-tour] tour_id={tour_id} assets={removed_assets} "
          f"triples={removed_triples} routes={removed_routes}")
    return jsonify(tour_id=tour_id, assets=removed_assets,
                   triples=removed_triples, routes=removed_routes)


# ── Garmin (Connect IQ) ──────────────────────────────────────────────────
# Lista/ficha/percurso FIT pro app do relógio, fila "enviadas por você" e a
# leitura enxuta das posições ao vivo — tudo em backend/garmin.py, que lê os
# helpers deste módulo por atributo (por isso o registro fica no fim).
import sys as _sys  # noqa: E402
import garmin as _garmin  # noqa: E402
_garmin.register(app, _sys.modules[__name__])


# ── Aquecimento (boot) ───────────────────────────────────────────────────
# O validador (pyshacl + shapes/ontology) e o catálogo eram carregados na
# PRIMEIRA mutação — quem subia a primeira foto depois de um deploy/idle do
# Cloud Run pagava imports + leitura de todos os dumps do bucket. Uma thread
# no boot faz isso em paralelo com o primeiro request (best-effort; os locks
# serializam se um request chegar antes). PHIDRO_NO_WARMUP=1 desliga (scripts
# que importam este módulo só pelas funções).
def _warm_caches():
    import time as _time
    t0 = _time.monotonic()
    try:
        _images_geo_text()        # primeiro: é o que o mapa de quem acordou o servidor espera
        _load_validator()
        _load_catalog()
        _media_index(wait=True)   # o resumo que a home e os passeios consultam
        print(f"[warmup] validador + catálogo + resumo de mídia prontos em "
              f"{_time.monotonic() - t0:.1f}s")
        _sweep_staging()
    except Exception as e:  # noqa: BLE001
        print(f"[warmup] falhou (segue lazy): {e}")


if not os.environ.get("PHIDRO_NO_WARMUP"):
    threading.Thread(target=_warm_caches, name="warmup", daemon=True).start()


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 8000)))
