#!/usr/bin/env python3
"""Mosaico de fotos sobre São Paulo — experimento de arte, não cartografia.

As mídias da galeria (fotos e as miniaturas dos vídeos — todas, ou uma
amostra sorteada) entram pequenas numa imagem grande, cada uma na proporção
que tem (sem recorte, fora o arredondamento pra grade). Cada uma tem um
ATRATOR, o ponto do mapa pra onde ela quer ir:

  1. a própria coordenada (schema:locationCreated), se cai dentro do quadro;
  2. senão, um ponto sorteado na rota do passeio dela (routes.json);
  3. senão, perto de uma foto com coordenada do MESMO passeio;
  4. senão, um ponto sorteado em qualquer rota do coletivo.

O quadro é uma grade fina (--unit px); cada mídia ocupa um retângulo de
células e fica na vaga livre mais próxima do atrator dela. Onde muita foto
quer o mesmo lugar (pontos de encontro) nasce uma mancha; ao longo das rotas,
um fio de fotos.

Por baixo vão as águas e as cristas da "Morros e Águas" (o mesmo FlatGeobuf
da camada do mapa — dado do OpenStreetMap, por isso o crédito escrito no
canto) e as rotas dos passeios, bem fracas.

Uso:
  pip install rdflib pillow numpy flatgeobuf
  python scripts/build-mosaic.py                      # ensaio: 5000 px, amostra sorteada, fotos de até 100 px
  python scripts/build-mosaic.py --count 800 --seed outra
  python scripts/build-mosaic.py --size 30000 --max-dim 30 --count 0   # o acervo inteiro

Lê tudo do servidor (--base, produção por padrão): só leitura, nada é gravado
lá. As miniaturas ficam em ignore/mosaic-cache/ — a 2ª rodada não baixa nada.
Saída em ignore/ (a imagem, uma prévia JPEG e um .json com a posição de cada mídia).

--layer DIR é OUTRO produto: em vez da imagem, assa os arquivos estáticos que a
camada "Mosaico de fotos" do mapa lê (web/lib/mosaic.js) — sem backend:

  index.json      toda mídia com miniatura: [hash, tipo, largura, altura, casa,
                  passeio, lat, lng(, miniatura do vídeo)] + a lista de folhas;
  <sha16>.jpg     as FOLHAS: 1024×1024 px, 32×32 casas de 32 px, uma miniatura
                  por casa (esticada pra casa inteira — o navegador a desenha na
                  proporção certa). É o que o mapa mostra de longe; de perto ele
                  troca pela thumb.jpg de cada mídia.

ONDE cada foto fica não é decidido aqui: o navegador encaixa
(web/lib/mosaic-layout.js). Cada mídia mantém a casa que tinha no índice
anterior (o do DIR, senão o publicado em --layer-url), então numa nova rodada só
muda a folha que ganhou ou perdeu mídia — o nome da folha é o hash do conteúdo.
Mídia apagada do acervo sai do índice e da folha. Publicar = espelhar o DIR
(com remoção do que sobrou lá — é o que tira do ar a folha antiga):

  python scripts/build-mosaic.py --layer ignore/mosaico --refresh
  gcloud storage rsync -r --delete-unmatched-destination-objects \
      --cache-control="public,max-age=86400" ignore/mosaico gs://telhas/mosaico
  gcloud storage objects update gs://telhas/mosaico/index.json \
      --cache-control="public,max-age=300"
"""
import argparse
import hashlib
import io
import json
import math
import random
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

ROOT = Path(__file__).resolve().parent.parent
PH = "https://id.pedalhidrografi.co/terms#"
SCHEMA = "https://schema.org/"
HIDRO_FGB = "https://storage.googleapis.com/telhas/viario/south-america-hidro.fgb"
# A Cloudflare na frente do amora recusa o user-agent padrão do urllib.
UA = "Mozilla/5.0 (compatible; amora-build-mosaic)"
SE = (-23.5503, -46.6339)            # Praça da Sé — só pra achar "a região de SP"

BG = (16, 18, 20)
# Folha "Morros e Águas" (hidroStyleFor no app.js), escurecida pra ficar no fundo.
RIVER = (166, 192, 69)
WATER = (221, 184, 79)
RIDGE = (239, 122, 48)
ROUTE = (255, 255, 255)
CREDIT = (150, 150, 150)
OSM_IMAGE_CREDIT = "© OpenStreetMap · openstreetmap.org/copyright"

Image.MAX_IMAGE_PIXELS = None

# --layer: formato das folhas. Mudou aqui → mude o leitor (web/lib/mosaic.js lê
# cell/cols/per do índice, mas confira) e suba LAYER_VERSION.
LAYER_VERSION = 1
LAYER_CELL = 32                 # lado da casa, px
LAYER_COLS = 32                 # casas por linha (e linhas por folha)
LAYER_QUALITY = 82
LAYER_BG = (24, 26, 28)
LAYER_URL = "https://telhas.pedalhidrografi.co/mosaico"


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def fetch(url, timeout=60):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(), r.geturl()


def cached_text(url, path, refresh):
    if refresh or not path.exists():
        data, _ = fetch(url)
        path.write_bytes(data)
    return path.read_text(encoding="utf-8")


# ---------------------------------------------------------------- catálogo

def load_media(ttl_text, with_videos):
    """[{hash, kind, lat, lng, tour, thumb}] — thumb é o caminho no servidor."""
    import rdflib
    from rdflib import RDF, URIRef
    g = rdflib.Graph()
    g.parse(data=ttl_text, format="turtle")
    loc, lat_p, lng_p = (URIRef(SCHEMA + n) for n in ("locationCreated", "latitude", "longitude"))
    during, thumb_p = URIRef(PH + "capturedDuring"), URIRef(SCHEMA + "thumbnail")
    classes = [("StillImage", "photo")] + ([("MotionImage", "video")] if with_videos else [])
    out, seen = [], set()
    for cls, kind in classes:
        for m in g.subjects(RDF.type, URIRef(PH + cls)):
            h = str(m).rsplit("/", 1)[-1]
            for prefix in ("image_", "video_"):
                h = h.removeprefix(prefix)
            if h in seen:
                continue
            seen.add(h)
            lat = lng = None
            geo = g.value(m, loc)
            if geo is not None and g.value(geo, lat_p) is not None:
                lat, lng = float(g.value(geo, lat_p)), float(g.value(geo, lng_p))
                if abs(lat) < 1e-6 and abs(lng) < 1e-6:      # GPS 0/0 não é lugar
                    lat = lng = None
            tour = g.value(m, during)
            if kind == "photo":
                thumb = f"photos/{h}/thumb.jpg"
            else:
                t = g.value(m, thumb_p)
                if t is None:
                    continue
                thumb = f"clips/{t}"
            out.append({"hash": h, "kind": kind, "lat": lat, "lng": lng,
                        "tour": str(tour) if tour is not None else None, "thumb": thumb})
    out.sort(key=lambda r: r["hash"])
    return out


# ---------------------------------------------------------------- projeção

def merc_y(lat):
    return math.log(math.tan(math.pi / 4 + math.radians(lat) / 2))


class Frame:
    """Quadro quadrado em Web Mercator: centro + lado em km → px."""

    def __init__(self, lat, lng, span_km, size):
        self.size = size
        half_lng = span_km / 2 / (111.32 * math.cos(math.radians(lat)))
        self.west, self.east = lng - half_lng, lng + half_lng
        half_y = math.radians(half_lng)                 # mesmo vão em x e y (mercator)
        yc = merc_y(lat)
        self.y_top, self.y_bot = yc + half_y, yc - half_y
        self.north = math.degrees(2 * math.atan(math.exp(self.y_top)) - math.pi / 2)
        self.south = math.degrees(2 * math.atan(math.exp(self.y_bot)) - math.pi / 2)
        self.m_per_px = span_km * 1000 / size

    def xy(self, lat, lng):
        x = (lng - self.west) / (self.east - self.west) * self.size
        y = (self.y_top - merc_y(lat)) / (self.y_top - self.y_bot) * self.size
        return x, y

    def xy_array(self, latlngs):
        a = np.asarray(latlngs, dtype=float)
        x = (a[:, 1] - self.west) / (self.east - self.west) * self.size
        my = np.log(np.tan(np.pi / 4 + np.radians(a[:, 0]) / 2))
        y = (self.y_top - my) / (self.y_top - self.y_bot) * self.size
        return np.column_stack([x, y])

    def inside(self, x, y):
        return 0 <= x < self.size and 0 <= y < self.size


def km_from(lat, lng, ref):
    dy = (lat - ref[0]) * 111.32
    dx = (lng - ref[1]) * 111.32 * math.cos(math.radians(ref[0]))
    return math.hypot(dx, dy)


def auto_frame(media, routes, radius_km, cover):
    """Centro = a mediana do acervo da região de SP (o miolo fica no meio);
    lado = o quadrado em volta dela que abraça `cover` (fração) dos pontos.
    O que fica de fora — a viagem pro litoral, a foto de outro país — não
    estica o quadro: vai parar numa rota (passos 2–4 do atrator)."""
    pts = [(m["lat"], m["lng"]) for m in media if m["lat"] is not None]
    for r in routes.values():
        pts.extend((p[0], p[1]) for p in r[::5])
    pts = np.array([p for p in pts if km_from(p[0], p[1], SE) <= radius_km])
    if not len(pts):
        return SE[0], SE[1], 60.0
    lat, lng = np.median(pts[:, 0]), np.median(pts[:, 1])
    dy = np.abs(pts[:, 0] - lat) * 111.32
    dx = np.abs(pts[:, 1] - lng) * 111.32 * math.cos(math.radians(lat))
    return float(lat), float(lng), float(2 * np.quantile(np.maximum(dx, dy), cover))


# ---------------------------------------------------------------- atratores

class RouteSampler:
    """Sorteia pontos ao longo de uma polilinha (em px), só nos trechos que
    estão dentro do quadro, com probabilidade proporcional ao comprimento."""

    def __init__(self, xy, size):
        a, b = xy[:-1], xy[1:]
        mid = (a + b) / 2
        ok = (mid[:, 0] >= 0) & (mid[:, 0] < size) & (mid[:, 1] >= 0) & (mid[:, 1] < size)
        self.a, self.b = a[ok], b[ok]
        length = np.hypot(*(self.b - self.a).T)
        self.cum = np.cumsum(length)
        self.total = float(self.cum[-1]) if len(self.cum) else 0.0

    def sample(self, rng):
        i = min(int(np.searchsorted(self.cum, rng.random() * self.total)), len(self.cum) - 1)
        t = rng.random()
        return tuple(self.a[i] + (self.b[i] - self.a[i]) * t)


def attractors(media, routes, frame, seed, spread):
    """Põe em cada mídia `xy` (px) e `how` (geo | route | tour | any)."""
    samplers = {}
    for iri, latlngs in routes.items():
        if len(latlngs) >= 2:
            s = RouteSampler(frame.xy_array([p[:2] for p in latlngs]), frame.size)
            if s.total > 0:
                samplers[iri] = s
    if not samplers:
        sys.exit("nenhuma rota cai dentro do quadro — confira --center/--span-km")
    everything = RouteSampler.__new__(RouteSampler)
    everything.a = np.concatenate([s.a for s in samplers.values()])
    everything.b = np.concatenate([s.b for s in samplers.values()])
    everything.cum = np.cumsum(np.hypot(*(everything.b - everything.a).T))
    everything.total = float(everything.cum[-1])

    by_tour_geo = {}
    for m in media:
        m["xy"] = None
        if m["lat"] is not None:
            x, y = frame.xy(m["lat"], m["lng"])
            if frame.inside(x, y):
                m["xy"], m["how"] = (x, y), "geo"
                if m["tour"]:
                    by_tour_geo.setdefault(m["tour"], []).append((x, y))
    for m in media:
        if m["xy"] is not None:
            continue
        # Sorteio por mídia (semente + hash): uma foto nova no acervo não
        # embaralha as que já estavam no mosaico.
        rng = random.Random(f"{seed}:{m['hash']}")
        if m["tour"] in samplers:
            m["xy"], m["how"] = samplers[m["tour"]].sample(rng), "route"
        elif m["tour"] in by_tour_geo:
            x, y = rng.choice(by_tour_geo[m["tour"]])
            m["xy"] = (min(max(x + rng.gauss(0, spread), 0), frame.size - 1),
                       min(max(y + rng.gauss(0, spread), 0), frame.size - 1))
            m["how"] = "tour"
        else:
            m["xy"], m["how"] = everything.sample(rng), "any"


# ---------------------------------------------------------------- grade

def measure(media, max_dim, unit):
    """Tamanho de cada mídia em células: lado maior = max_dim, o outro na
    proporção da miniatura, os dois arredondados pra grade (é o único recorte)."""
    good = []
    for m in media:
        try:
            with Image.open(m["file"]) as im:
                w, h = im.size
                if (im.getexif().get(0x0112) or 1) >= 5:      # orientação EXIF deitada
                    w, h = h, w
        except Exception:  # noqa: BLE001 — miniatura corrompida não derruba o mosaico
            continue
        k = max_dim / max(w, h)
        m["wu"] = max(1, round(w * k / unit))
        m["hu"] = max(1, round(h * k / unit))
        good.append(m)
    return good


def layout(media, grid, unit, seed):
    """Cada mídia na vaga livre (retângulo wu×hu de células) mais próxima do
    atrator. Quem tem coordenada própria escolhe primeiro; dentro de cada
    leva, ordem embaralhada (fixa pela semente) — senão as manchas cresceriam
    em ordem de hash. Devolve as que não couberam."""
    occupied = np.zeros((grid, grid), dtype=np.int32)
    order = sorted(media, key=lambda m: (m["how"] != "geo",
                                         hashlib.md5(f"{seed}:{m['hash']}".encode()).hexdigest()))
    left_out = []
    for m in order:
        wu, hu = m["wu"], m["hu"]
        # canto superior esquerdo desejado, em células
        fx, fy = m["xy"][0] / unit - wu / 2, m["xy"][1] / unit - hu / 2
        cx = min(max(int(round(fx)), 0), grid - wu)
        cy = min(max(int(round(fy)), 0), grid - hu)
        reach = 3 * max(wu, hu)
        while True:
            x0, y0 = max(cx - reach, 0), max(cy - reach, 0)
            x1, y1 = min(cx + reach, grid - wu), min(cy + reach, grid - hu)
            # soma da ocupação em cada janela wu×hu (imagem integral local)
            win = occupied[y0:y1 + hu, x0:x1 + wu]
            ii = np.zeros((win.shape[0] + 1, win.shape[1] + 1), dtype=np.int64)
            ii[1:, 1:] = win.cumsum(0).cumsum(1)
            busy = ii[hu:, wu:] - ii[:-hu, wu:] - ii[hu:, :-wu] + ii[:-hu, :-wu]
            ys, xs = np.nonzero(busy == 0)
            whole = x0 == 0 and y0 == 0 and x1 == grid - wu and y1 == grid - hu
            if len(xs):
                d = (xs + x0 - fx) ** 2 + (ys + y0 - fy) ** 2
                best = int(np.argmin(d))
                # Só vale o achado dentro do círculo inscrito na janela: o
                # canto dela é mais longe que uma vaga logo além da borda.
                if d[best] <= reach ** 2 or whole:
                    nx, ny = int(xs[best]) + x0, int(ys[best]) + y0
                    occupied[ny:ny + hu, nx:nx + wu] = 1
                    m["cell"] = (nx, ny)
                    break
            if whole:
                left_out.append(m)
                break
            reach *= 2
    return left_out


# ---------------------------------------------------------------- miniaturas

def download_thumbs(media, base, cache, workers):
    cache.mkdir(parents=True, exist_ok=True)
    # O servidor hospedado responde /photos e /clips com 302 pro bucket:
    # descobre o destino uma vez e baixa direto de lá (10 mil 302 a menos).
    media_base = base
    probe = next((m for m in media if m["kind"] == "photo"), None)
    if probe:
        try:
            _, final = fetch(f"{base}/{probe['thumb']}")
            if final.endswith(probe["thumb"]):
                media_base = final[: -len(probe["thumb"])].rstrip("/")
        except (urllib.error.URLError, OSError):
            pass

    def one(m):
        path = cache / (m["hash"] + ".jpg")
        m["file"] = path
        if path.exists() and path.stat().st_size > 0:
            return True
        for attempt in range(3):
            try:
                data, _ = fetch(f"{media_base}/{urllib.request.quote(m['thumb'])}", timeout=30)
                path.write_bytes(data)
                return True
            except urllib.error.HTTPError as e:
                if e.code in (403, 404):
                    return False
            except (urllib.error.URLError, OSError):
                pass
            time.sleep(1 + attempt)
        return False

    todo = sum(1 for m in media if not (cache / (m["hash"] + ".jpg")).exists())
    if todo:
        log(f"baixando {todo} miniaturas de {media_base} …")
    with ThreadPoolExecutor(workers) as pool:
        ok = list(pool.map(one, media))
    return [m for m, good in zip(media, ok) if good], [m for m, good in zip(media, ok) if not good]


def make_tile(path, w, h):
    with Image.open(path) as im:
        im = ImageOps.exif_transpose(im).convert("RGB")
        return ImageOps.fit(im, (w, h), Image.LANCZOS)


# ---------------------------------------------------------------- fundo

def dim(color, k):
    return tuple(int(BG[i] + (color[i] - BG[i]) * k) for i in range(3))


def draw_underlay(canvas, frame, routes, water, route_alpha, water_alpha):
    d = ImageDraw.Draw(canvas)
    unit = max(3.0 / frame.m_per_px, 0.3)     # traços pensados pra 3 m/px
    main_only = frame.m_per_px > 8            # quadro grosso: riacho vira renda ilegível
    drew_osm = False
    if water:
        try:
            import flatgeobuf
            log("lendo águas e cristas (FlatGeobuf, só o quadro) …")
            fc = flatgeobuf.load_http(HIDRO_FGB, bbox=(frame.west, frame.south, frame.east, frame.north))
            feats = fc["features"] if isinstance(fc, dict) else list(fc)
        except Exception as e:  # noqa: BLE001 — sem rede/pacote o mosaico sai sem águas
            log(f"  sem águas ({e})")
            feats = []
        styled = []
        for f in feats:
            p = f.get("properties") or {}
            ww = p.get("waterway")
            if p.get("natural") == "ridge":
                style = (2, RIDGE, 3.0, 0.55)
            elif ww == "river":
                style = (3, RIVER, 6.0, 1.0)
            elif ww == "canal":
                style = (1, WATER, 2.5, 0.6)
            elif ww == "stream":
                style = (1, WATER, 2.5, 0.35 if main_only else 0.6)
            elif ww and not main_only:
                style = (0, WATER, 1.5, 0.4)
            else:
                continue
            geom = f.get("geometry") or {}
            lines = (geom.get("coordinates") if geom.get("type") == "MultiLineString"
                     else [geom.get("coordinates")] if geom.get("type") == "LineString" else [])
            for line in lines:
                if line and len(line) >= 2:
                    styled.append((style, line))
        styled.sort(key=lambda s: s[0][0])
        for (_, color, width, k), line in styled:
            xy = frame.xy_array([(c[1], c[0]) for c in line])
            d.line([tuple(p) for p in xy], fill=dim(color, k * water_alpha),
                   width=max(1, round(width * unit)), joint="curve")
        drew_osm = bool(styled)
        log(f"  {len(styled)} linhas d'água e cristas")
    if route_alpha > 0:
        for latlngs in routes.values():
            if len(latlngs) >= 2:
                xy = frame.xy_array([p[:2] for p in latlngs])
                d.line([tuple(p) for p in xy], fill=dim(ROUTE, route_alpha),
                       width=max(1, round(2 * unit)), joint="curve")
    return drew_osm


def credit_font(px):
    """IBM Plex Mono do repo (woff2 → TTF via fontTools, como o card de rota);
    sem fontTools, a fonte embutida do Pillow."""
    try:
        from fontTools.ttLib import TTFont
        f = TTFont(str(ROOT / "web" / "fonts" / "ibm-plex-mono-600.woff2"))
        f.flavor = None
        buf = io.BytesIO()
        f.save(buf)
        buf.seek(0)
        return ImageFont.truetype(buf, px)
    except Exception:  # noqa: BLE001
        return ImageFont.load_default(px)


def draw_credit(canvas, lines, size):
    d = ImageDraw.Draw(canvas)
    px = max(11, round(size / 220))
    font = credit_font(px)
    pad = round(px * 1.2)
    y = size - pad - round(px * 1.35) * len(lines)
    for line in lines:
        d.text((pad, y), line, fill=CREDIT, font=font)
        y += round(px * 1.35)


# ---------------------------------------------------------------- principal

# ---------------------------------------------------------------- camada do mapa

def layer_cell(path):
    """Miniatura → (casa esticada, largura, altura). As dimensões são as da
    miniatura como o navegador a mostra (orientação EXIF aplicada)."""
    with Image.open(path) as im:
        im.draft("RGB", (LAYER_CELL * 2, LAYER_CELL * 2))     # decodifica o JPEG já reduzido
        im = ImageOps.exif_transpose(im).convert("RGB")
        w, h = im.size
        return im.resize((LAYER_CELL, LAYER_CELL), Image.LANCZOS), w, h


def layer_dims(path):
    with Image.open(path) as im:
        w, h = im.size
        if (im.getexif().get(0x0112) or 1) >= 5:
            w, h = h, w
        return w, h


def previous_layer_index(out_dir, url):
    """Índice da rodada anterior — é dele que saem as casas que cada mídia já
    tinha. Do diretório de saída; senão, o publicado; senão, nenhum."""
    local = out_dir / "index.json"
    try:
        if local.exists():
            return json.loads(local.read_text(encoding="utf-8")), str(local)
        if url:
            data, _ = fetch(f"{url.rstrip('/')}/index.json", timeout=60)
            return json.loads(data.decode("utf-8")), url
    except (urllib.error.URLError, OSError, ValueError) as e:
        log(f"  sem índice anterior ({e}) — casas novas pra todo mundo")
    return None, None


def bake_layer(media, out_dir, prev, workers):
    """Grava index.json + folhas em out_dir. `media` já vem com `file`."""
    per = LAYER_COLS * LAYER_COLS
    out_dir.mkdir(parents=True, exist_ok=True)

    def one(m):
        try:
            return layer_cell(m["file"])
        except Exception as e:  # noqa: BLE001 — miniatura corrompida fica de fora
            log(f"  miniatura ilegível {m['hash']}: {e}")
            return None

    with ThreadPoolExecutor(workers) as pool:
        cells = list(pool.map(one, media))
    good = [(m, c) for m, c in zip(media, cells) if c is not None]

    # Casas: quem já tinha, mantém; mídia nova ocupa primeiro os buracos de
    # mídia apagada, depois o fim. Assim só a folha que mudou muda de nome.
    slot = {}
    if (prev and prev.get("v") == LAYER_VERSION and prev.get("cell") == LAYER_CELL
            and prev.get("cols") == LAYER_COLS):
        alive = {m["hash"] for m, _ in good}
        for row in prev.get("media", []):
            if row[0] in alive and isinstance(row[4], int) and row[4] >= 0:
                slot.setdefault(row[0], row[4])
        if len(set(slot.values())) != len(slot):        # índice anterior inconsistente
            slot = {}
    taken = set(slot.values())
    top = max(taken, default=-1)
    holes = [s for s in range(top + 1) if s not in taken]
    kept = len(slot)
    for m, _ in good:
        if m["hash"] not in slot:
            if holes:
                slot[m["hash"]] = holes.pop(0)
            else:
                top += 1
                slot[m["hash"]] = top

    n_pages = (max(slot.values(), default=-1) // per) + 1
    sheets = [Image.new("RGB", (LAYER_COLS * LAYER_CELL,) * 2, LAYER_BG) for _ in range(n_pages)]
    for m, (cell, _w, _h) in good:
        pi, si = divmod(slot[m["hash"]], per)
        sheets[pi].paste(cell, ((si % LAYER_COLS) * LAYER_CELL, (si // LAYER_COLS) * LAYER_CELL))
    pages = []
    for im in sheets:
        buf = io.BytesIO()
        # 4:4:4 e casas múltiplas do bloco do JPEG: nada vaza pra casa vizinha.
        im.save(buf, "JPEG", quality=LAYER_QUALITY, subsampling=0, optimize=True)
        data = buf.getvalue()
        name = hashlib.sha1(data).hexdigest()[:16]
        target = out_dir / f"{name}.jpg"
        if not target.exists() or target.read_bytes() != data:
            target.write_bytes(data)
        pages.append(name)

    tours, rows = {}, []
    for m, (_cell, w, h) in good:
        ti = tours.setdefault(m["tour"], len(tours)) if m["tour"] else -1
        row = [m["hash"], 1 if m["kind"] == "video" else 0, w, h, slot[m["hash"]], ti,
               None if m["lat"] is None else round(m["lat"], 6),
               None if m["lng"] is None else round(m["lng"], 6)]
        if m["kind"] == "video":
            row.append(m["thumb"].removeprefix("clips/"))
        rows.append(row)
    index = {"v": LAYER_VERSION, "cell": LAYER_CELL, "cols": LAYER_COLS, "per": per,
             "baked": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
             "pages": pages, "tours": list(tours), "media": rows}
    (out_dir / "index.json").write_text(json.dumps(index, separators=(",", ":"), ensure_ascii=False),
                                        encoding="utf-8")
    # Folhas de rodadas anteriores que não valem mais: saem do diretório (é o
    # que faz o espelhamento tirá-las do ar — uma delas pode ter foto apagada).
    stale = [p for p in out_dir.glob("*.jpg") if p.stem not in set(pages)]
    for p in stale:
        p.unlink()
    size = sum((out_dir / f"{k}.jpg").stat().st_size for k in set(pages))
    log(f"camada: {len(rows)} mídias em {len(pages)} folhas ({size / 1e6:.1f} MB) · "
        f"{kept} mantiveram a casa, {len(rows) - kept} novas · {len(stale)} folhas antigas removidas · "
        f"índice {(out_dir / 'index.json').stat().st_size / 1e3:.0f} kB")
    return index


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base", default="https://amora.pedalhidrografi.co", help="servidor de onde ler catálogo, rotas e miniaturas")
    ap.add_argument("--size", type=int, default=5000, help="lado da imagem em px (padrão 5000)")
    ap.add_argument("--max-dim", type=int, help="lado MAIOR de cada foto em px (padrão: size/50)")
    ap.add_argument("--count", type=int, default=1500, help="quantas mídias sortear do acervo (0 = todas)")
    ap.add_argument("--unit", type=int, help="grade de encaixe em px; os lados das fotos são múltiplos dela (padrão: max-dim/20)")
    ap.add_argument("--gap", type=int, default=0, help="px de fundo em volta de cada foto")
    ap.add_argument("--center", help="lat,lng do centro do quadro (padrão: automático)")
    ap.add_argument("--span-km", type=float, help="lado do quadro em km (padrão: automático)")
    ap.add_argument("--cover", type=float, default=0.9, help="fração do acervo da região que o quadro automático abraça")
    ap.add_argument("--no-videos", action="store_true", help="só fotos (sem as miniaturas dos vídeos)")
    ap.add_argument("--no-water", action="store_true", help="sem águas e cristas por baixo")
    ap.add_argument("--routes-alpha", type=float, default=0.22, help="força das rotas no fundo (0 = sem)")
    ap.add_argument("--water-alpha", type=float, default=0.8, help="força das águas no fundo")
    ap.add_argument("--seed", default="amora", help="semente dos sorteios (amostra, pontos na rota, ordem)")
    ap.add_argument("--cache", type=Path, default=ROOT / "ignore" / "mosaic-cache")
    ap.add_argument("--refresh", action="store_true", help="baixa catálogo e rotas de novo")
    ap.add_argument("--out", type=Path, help="arquivo de saída (.png ou .jpg; padrão ignore/mosaico-<size>.jpg)")
    ap.add_argument("--preview", type=int, default=2000, help="lado da prévia JPEG (0 = sem)")
    ap.add_argument("--workers", type=int, default=32)
    ap.add_argument("--layer", type=Path, metavar="DIR",
                    help="em vez da imagem, assa os arquivos da camada \"Mosaico de fotos\" do mapa (índice + folhas) em DIR")
    ap.add_argument("--layer-url", default=LAYER_URL,
                    help="onde a camada está publicada — de onde sai o índice anterior quando DIR está vazio ('' = não buscar)")
    args = ap.parse_args()

    max_dim = args.max_dim or max(4, round(args.size / 50))
    unit = args.unit or max(1, max_dim // 20)
    grid = args.size // unit
    size = grid * unit
    base = args.base.rstrip("/")
    args.cache.mkdir(parents=True, exist_ok=True)
    out = args.out or ROOT / "ignore" / f"mosaico-{size}.jpg"
    out.parent.mkdir(parents=True, exist_ok=True)

    log("lendo catálogo e rotas …")
    ttl = cached_text(f"{base}/data/images.ttl", args.cache / "images.ttl", args.refresh)
    rj = json.loads(cached_text(f"{base}/routes.json", args.cache / "routes.json", args.refresh))
    routes = {e["tourIri"]: e["latlngs"] for e in rj.get("routes", []) if e.get("latlngs") and e.get("tourIri")}
    everyone = load_media(ttl, not args.no_videos)
    log(f"  {len(everyone)} mídias, {len(routes)} rotas")

    if args.layer:
        # A camada do mapa leva o acervo inteiro e não tem quadro: quem encaixa
        # é o navegador.
        media, missing = download_thumbs(everyone, base, args.cache / "thumbs", args.workers)
        if missing:
            log(f"  {len(missing)} sem miniatura no servidor (ficam de fora)")
        prev, where = previous_layer_index(args.layer, args.layer_url)
        if prev:
            log(f"  índice anterior: {where} ({len(prev.get('media', []))} mídias)")
        bake_layer(media, args.layer, prev, args.workers)
        print(args.layer / "index.json")
        return

    if args.center:
        lat, lng = (float(v) for v in args.center.split(","))
        span = args.span_km or 60.0
    else:
        lat, lng, span = auto_frame(everyone, routes, 120, args.cover)
        span = args.span_km or span
    frame = Frame(lat, lng, span, size)
    log(f"quadro: centro {lat:.4f},{lng:.4f} · {span:.1f} km de lado · "
        f"{frame.m_per_px:.1f} m/px · foto de {max_dim} px ≈ {max_dim * frame.m_per_px:.0f} m")

    media = everyone
    if args.count and args.count < len(everyone):
        media = sorted(random.Random(args.seed).sample(everyone, args.count), key=lambda m: m["hash"])
        log(f"amostra: {len(media)} sorteadas")
    media, missing = download_thumbs(media, base, args.cache / "thumbs", args.workers)
    if missing:
        log(f"  {len(missing)} sem miniatura no servidor (ficam de fora)")
    n = len(media)
    media = measure(media, max_dim, unit)
    if len(media) < n:
        log(f"  {n - len(media)} miniaturas ilegíveis (ficam de fora)")

    # O acervo inteiro decide onde há foto com coordenada por passeio (passo 3
    # do atrator), mesmo quando só uma amostra entra no quadro.
    attractors(everyone, routes, frame, args.seed, 0.6 * max_dim)
    left_out = layout(media, grid, unit, args.seed)
    if left_out:
        log(f"  {len(left_out)} não couberam no quadro (diminua --count ou --max-dim)")
        gone = {m["hash"] for m in left_out}
        media = [m for m in media if m["hash"] not in gone]
    how = {k: sum(1 for m in media if m["how"] == k) for k in ("geo", "route", "tour", "any")}
    moved = np.array([math.hypot((m["cell"][0] + m["wu"] / 2) * unit - m["xy"][0],
                                 (m["cell"][1] + m["hu"] / 2) * unit - m["xy"][1]) for m in media]) * frame.m_per_px
    area = sum(m["wu"] * m["hu"] for m in media) / grid ** 2
    log(f"atratores: {how['geo']} pela coordenada · {how['route']} na rota do passeio · "
        f"{how['tour']} perto de foto do mesmo passeio · {how['any']} numa rota qualquer")
    log(f"deslocamento até a vaga: mediana {np.median(moved):.0f} m · p90 {np.percentile(moved, 90):.0f} m · "
        f"máx {moved.max():.0f} m · {area:.0%} do quadro coberto")

    log(f"pintando {size}×{size} …")
    canvas = Image.new("RGB", (size, size), BG)
    drew_osm = draw_underlay(canvas, frame, routes, not args.no_water, args.routes_alpha, args.water_alpha)
    gap = args.gap

    def prep(m):
        return make_tile(m["file"], max(1, m["wu"] * unit - 2 * gap), max(1, m["hu"] * unit - 2 * gap))

    with ThreadPoolExecutor(4) as pool:
        for m, im in zip(media, pool.map(prep, media)):
            canvas.paste(im, (m["cell"][0] * unit + gap, m["cell"][1] * unit + gap))
    credit = [f"{len(media)} fotos e vídeos do acervo do Pedal Hidrográfico · CC BY-SA 4.0 · amora.pedalhidrografi.co"]
    if drew_osm:
        credit.append(f"águas e cristas: {OSM_IMAGE_CREDIT}")
    draw_credit(canvas, credit, size)

    log(f"gravando {out} …")
    if out.suffix.lower() in (".jpg", ".jpeg"):
        canvas.save(out, quality=90, optimize=True)
    else:
        canvas.save(out, compress_level=6)
    log(f"  {out.stat().st_size / 1e6:.1f} MB")
    if args.preview and args.preview < size:
        prev = out.with_name(out.stem + "-previa.jpg")
        canvas.resize((args.preview, args.preview), Image.LANCZOS).save(prev, quality=88)
        log(f"prévia: {prev} ({prev.stat().st_size / 1e6:.1f} MB)")
    # Pra quem quiser ligar cada foto à mídia (um visualizador, um mapa de clique):
    # [hash, x, y, largura, altura, como achou o lugar], em px.
    (out.with_suffix(".json")).write_text(json.dumps({
        "size": size,
        "bbox": [frame.west, frame.south, frame.east, frame.north],
        "media": [[m["hash"], m["cell"][0] * unit, m["cell"][1] * unit, m["wu"] * unit, m["hu"] * unit, m["how"]]
                  for m in media],
    }, separators=(",", ":")))
    print(out)


if __name__ == "__main__":
    main()
