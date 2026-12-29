"""Garmin LiveTrack → "Pessoas ao vivo".

Quem tem um Edge/Forerunner com LiveTrack automático já transmite a posição
pro Garmin em todo pedal. Este módulo lê a página PÚBLICA do perfil LiveTrack
(`live.garmin.com/<perfil>`, privacidade "Todos") de quem PEDIU pra aparecer e
põe os pontos no mesmo estado efêmero da localização ao vivo do amora: mapa,
rastro, popup e o campo "Pessoas" do Garmin funcionam sem saber a origem.

Configuração: env `AMORA_LIVETRACK="Apelido=perfil;Outra pessoa=perfil2"`
(`perfil` = o fim do endereço, ou o endereço inteiro). Vazio = desligado,
nenhuma requisição sai. É lista do servidor, e não um campo no site, porque o
amora não tem login: um campo aberto deixaria qualquer um pôr no mapa a posição
de outra pessoa.

Como lê (12/2026) — o Garmin não tem API de LiveTrack, isto é HTML e pode
quebrar sem aviso:
  1. a página do perfil, durante um pedal, traz um redirecionamento pra
     `/session/<uuid>/token/<hex>`; sem pedal, não traz;
  2. a página da sessão traz os pontos no próprio HTML (`trackPoints`, no
     payload do Next.js), do início do pedal até agora.
São dois GETs comuns. A API JSON por trás da página recusa (403) quem não é a
página dela: NÃO imitar o cabeçalho dela aqui. Um 401/403/429 numa página
também é um "não": espera uma hora.

Só busca enquanto alguém está olhando: `refresh()` é chamado pelas leituras das
posições. No Cloud Run a CPU só existe durante um pedido, então o pedido que
dispara a busca espera até `WAIT_S` por ela.

Nada além de posição e hora sai daqui: o nome completo, a foto, os batimentos e
o token da sessão, que também estão na página, são descartados.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime

BASE = "https://live.garmin.com"
TIMEOUT_S = 10
WAIT_S = 3.0                 # quanto a leitura que disparou a busca espera
MAX_BYTES = 8 * 1024 * 1024
MAX_PROFILES = 20
LIVE_EVERY_S = 30            # com pontos chegando
IDLE_EVERY_S = 120           # sem pedal
FRESH_S = 300                # sem ponto novo há mais que isto: olha o perfil de novo
REFUSED_S = 3600             # 401/403/429
MAX_BACKOFF_S = 900
MIN_GAP_S = 20               # o Garmin manda 1 ponto/10 s; assim 500 pontos dão ~3 h

_SLUG_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._\-]{0,63}")
_SESSION_RE = re.compile(r"/session/[0-9a-fA-F\-]{36}/token/[0-9A-Fa-f]{8,64}")
_REDIRECT_RE = re.compile(r'<meta id="__next-page-redirect"[^>]*?url=([^"]+)"')
_PUSH_RE = re.compile(r'self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)')


def parse_config(text):
    """`"Apelido=perfil;perfil2"` → [(apelido, perfil), …]. Entrada inválida é
    ignorada com um aviso; sem apelido, vale o próprio perfil."""
    out, seen = [], set()
    for raw in re.split(r"[;,\n]", text or ""):
        raw = raw.strip()
        if not raw:
            continue
        name, _, ref = raw.rpartition("=")
        slug = re.sub(r"^(https?://)?live(track)?\.garmin\.com/", "", ref.strip()).strip("/")
        if not _SLUG_RE.fullmatch(slug):
            print("[livetrack] entrada ignorada em AMORA_LIVETRACK (perfil inválido)")
            continue
        if slug.lower() in seen:
            continue
        seen.add(slug.lower())
        out.append((name.strip()[:40] or slug[:40], slug))
    return out[:MAX_PROFILES]


def person_id(slug):
    """Id estável da pessoa em /live-locations (hex, como os outros)."""
    return hashlib.sha256(b"garmin-livetrack:" + slug.lower().encode()).hexdigest()[:32]


def active_session(html):
    """Caminho da sessão em curso na página do perfil, ou None sem pedal."""
    m = _REDIRECT_RE.search(html)
    s = m and _SESSION_RE.fullmatch(m.group(1))
    return s.group(0) if s else None


def track_points(html):
    """[(epoch_s, lat, lng), …] em ordem, da página da sessão. ValueError se a
    página não tem a forma esperada (≠ sessão ainda sem pontos → [])."""
    text = "".join(json.loads(m) for m in _PUSH_RE.findall(html))
    dec = json.JSONDecoder()
    pts, found = {}, False
    for m in re.finditer(r'"trackPoints":(?=\[)', text):
        found = True
        for p in dec.raw_decode(text, m.end())[0]:
            try:
                pos = p["position"]
                lat, lng = float(pos["lat"]), float(pos["lon"])
                ts = datetime.fromisoformat(p["dateTime"].replace("Z", "+00:00")).timestamp()
            except (KeyError, TypeError, ValueError, AttributeError):
                continue                      # ponto sem GPS
            if math.isfinite(lat) and math.isfinite(lng) and abs(lat) <= 90 and abs(lng) <= 180:
                pts[ts] = (ts, lat, lng)
    if not found:
        raise ValueError("página da sessão sem trackPoints")
    return [pts[k] for k in sorted(pts)]


def thin(points, gap_s=MIN_GAP_S):
    """Um ponto a cada `gap_s`, sempre com o último."""
    out = []
    for p in points:
        if not out or p[0] - out[-1][0] >= gap_s:
            out.append(p)
    if points and out[-1] is not points[-1]:
        out.append(points[-1])
    return out


def fetch(path):
    req = urllib.request.Request(BASE + path, headers={
        "User-Agent": "amora", "Accept": "text/html"})
    with urllib.request.urlopen(req, timeout=TIMEOUT_S) as r:
        data = r.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("página grande demais")
    return data.decode("utf-8", "replace")


class Poller:
    """Um por processo. `store(id, apelido, pontos)` recebe só pontos novos."""

    def __init__(self, profiles, store, fetch=fetch, clock=time.time):
        self._store, self._fetch, self._clock = store, fetch, clock
        self._lock = threading.Lock()
        self._busy = None                     # thread em voo (uma por vez)
        self._people = [{"name": n, "slug": s, "id": person_id(s), "session": None,
                         "last": 0.0, "next": 0.0, "fails": 0} for n, s in profiles]

    def refresh(self, wait=WAIT_S):
        """Busca quem está na hora. Nunca levanta; espera no máximo `wait`."""
        if not self._people:
            return
        with self._lock:
            if self._busy is not None and self._busy.is_alive():
                return                        # quem disparou é que espera
            now = self._clock()
            due = [p for p in self._people if p["next"] <= now]
            if not due:
                return
            t = self._busy = threading.Thread(target=self._run, args=(due,),
                                              name="livetrack", daemon=True)
            t.start()
        t.join(wait)

    def _run(self, due):
        for p in due:
            try:
                self._poll(p)
                p["fails"] = 0
            except Exception as e:  # noqa: BLE001 — página de terceiro: nunca derruba a leitura
                p["session"] = None
                p["fails"] += 1
                code = getattr(e, "code", None)
                delay = (REFUSED_S if code in (401, 403, 429)
                         else min(MAX_BACKOFF_S, 60 * 2 ** min(4, p["fails"] - 1)))
                p["next"] = self._clock() + delay
                # Sem o perfil nem a URL: o log não guarda link de sessão.
                print(f"[livetrack] leitura falhou ({type(e).__name__} {code or ''}); "
                      f"de novo em {delay} s")

    def _poll(self, p):
        if p["session"] is None:
            p["session"] = active_session(self._fetch("/" + p["slug"]))
        if p["session"] is not None:
            new = [q for q in track_points(self._fetch(p["session"])) if q[0] > p["last"]]
            if new:
                self._store(p["id"], p["name"], thin(new))
                p["last"] = new[-1][0]
        now = self._clock()
        live = p["session"] is not None and now - p["last"] < FRESH_S
        if not live:
            p["session"] = None               # acabou, ou começou outro pedal
        p["next"] = now + (LIVE_EVERY_S if live else IDLE_EVERY_S)


def from_env(store):
    return Poller(parse_config(os.environ.get("AMORA_LIVETRACK")), store)
