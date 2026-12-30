#!/usr/bin/env python3
"""Traz pro amora as rotas dos passeios que ainda moram no RideWithGPS.

    migrar-rwgps.py                      # simulação: busca, monta e confere tudo
    migrar-rwgps.py --gravar             # grava (servidor de produção)
    migrar-rwgps.py --gravar --servidor http://127.0.0.1:8080
    migrar-rwgps.py --so 48691963        # só estas rotas (ids do RideWithGPS)

Pra cada rota do RideWithGPS usada em algum passeio:
  1. `POST /save-route` — uma rota salva com o traçado INTEIRO (≤ 2,5 m
     de diferença) e os pontos de interesse na posição deles, com o endereço de
     origem em `source` (é ele que faz rodar de novo não duplicar nada);
  2. `POST /upload-tour` `mode=patch` — o `ph:linkRoute` de cada passeio passa
     a apontar pra /route/<slug>. Nada mais do passeio muda.

O script NUNCA escreve arquivo do catálogo: o backend é o único escritor. Antes
de gravar, guarda em --copia o tours.ttl, o routes.json e as rotas salvas.
Nada é apagado no RideWithGPS. Só lê rota pública (sem credencial).
"""
from __future__ import annotations

import argparse
import collections
import concurrent.futures as cf
import datetime
import json
import math
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent.parent / "backend"))
import rwgps  # noqa: E402

PAS = "https://id.pedalhidrografi.co/passeio/"
SITE = "https://amora.pedalhidrografi.co"
UA = {"User-Agent": "Mozilla/5.0 (amora migrar-rwgps)"}
WAYPOINTS = 60            # pontos de arrastar no editor, fora os de interesse
TOL_M = 0.5               # simplificação do traçado (Douglas–Peucker)
MAX_OFF_M = 2.5           # o que a conferência aceita, já com o arredondamento a 1e-5°
# Tipo do ponto no RideWithGPS → símbolo do editor (GARMIN_SYMS do app.js). O que
# falta aqui vira bandeira azul, como no rwgpsToGarminSym.
SYM = {
    "water": "Drinking Water", "food": "Restaurant", "restroom": "Restroom",
    "picnic": "Picnic Area", "rest_stop": "Picnic Area", "summit": "Summit",
    "overlook": "Information", "viewpoint": "Information", "geocache": "Information",
    "monument": "Pin, Red", "first_aid": "Pin, Red", "transit": "Tunnel",
    "caution": "Crossing", "park": "Flag, Green", "segment_start": "Flag, Green",
    "segment_end": "Flag, Red",
}


def http(url, data=None, headers=None, tries=4):
    for k in range(tries):
        try:
            req = urllib.request.Request(url, data=data, headers={**UA, **(headers or {})})
            with urllib.request.urlopen(req, timeout=90) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            if e.code in (429, 502, 503) and k < tries - 1:
                time.sleep(5 * (k + 1))
                continue
            return e.code, e.read()
        except OSError:
            # Um POST sem resposta pode ter gravado: rodar o script de novo resolve
            # (o `source` diz o que já está lá). Só GET é repetido aqui.
            if data is not None or k == tries - 1:
                raise
            time.sleep(3 * (k + 1))


# ── Traçado ──────────────────────────────────────────────────────────────
def enc(pts):
    """[[lat, lng], …] → polyline5 (o inverso de rwgps.decode_polyline5)."""
    out, prev = [], (0, 0)
    for la, lo in pts:
        cur = (round(la * 1e5), round(lo * 1e5))
        for a, b in zip(cur, prev):
            d = a - b
            d = ~(d << 1) if d < 0 else d << 1
            while d >= 0x20:
                out.append(chr((0x20 | (d & 0x1F)) + 63))
                d >>= 5
            out.append(chr(d + 63))
        prev = cur
    return "".join(out)


def planar(pts):
    k = 111320.0
    c = math.cos(math.radians(pts[0][0]))
    return [((lo - pts[0][1]) * k * c, (la - pts[0][0]) * k) for la, lo in pts]


def seg_dist(p, a, b):
    dx, dy = b[0] - a[0], b[1] - a[1]
    n = dx * dx + dy * dy
    t = 0 if n == 0 else max(0, min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / n))
    return math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy)


def important(xy, keep, tol=0.0, limit=None):
    """Douglas–Peucker a partir dos índices `keep`: entra sempre o que mais desvia,
    até `limit` pontos ou até ninguém desviar mais que `tol`."""
    import heapq
    keep, heap = set(keep), []

    def push(a, b):
        best = max(((seg_dist(xy[i], xy[a], xy[b]), i) for i in range(a + 1, b)), default=None)
        if best and best[0] > tol:
            heapq.heappush(heap, (-best[0], best[1], a, b))
    ks = sorted(keep)
    for a, b in zip(ks, ks[1:]):
        push(a, b)
    while heap and (limit is None or len(keep) < limit):
        _d, i, a, b = heapq.heappop(heap)
        keep.add(i)
        push(a, i)
        push(i, b)
    return sorted(keep)


def build_state(route, name):
    """Rota do RideWithGPS → estado de rota salva ({v, rm, n, wp, sg, sm, pois}).

    O traçado mora no `sg`, com poucos wp pra arrastar no editor. Os pontos de
    interesse vão em `pois`, AO LADO da rota: um wp fora da linha viraria, no
    editor, um desvio em reta até ele (um passeio de 17 km abria com 71)."""
    pts = [[p["y"], p["x"]] for p in route["track_points"]
           if isinstance(p.get("x"), (int, float)) and isinstance(p.get("y"), (int, float))]
    if len(pts) < 2:
        raise RuntimeError("rota sem traçado")
    xy = planar(pts)
    slim = important(xy, {0, len(pts) - 1}, tol=TOL_M)
    pts, xy = [pts[i] for i in slim], [xy[i] for i in slim]
    last = len(pts) - 1
    stops = [(i, [round(pts[i][0], 5), round(pts[i][1], 5)])
             for i in important(xy, {0, last}, tol=TOL_M, limit=WAYPOINTS)]
    sg = [enc(pts[a:b + 1]) for (a, _w), (b, _v) in zip(stops, stops[1:])]
    pois = [[round(p["lat"], 5), round(p["lng"], 5), str(p.get("name") or "").strip(),
             SYM.get(p.get("poi_type_name"), "Flag, Blue")]
            for p in route.get("points_of_interest") or []
            if isinstance(p.get("lat"), (int, float)) and isinstance(p.get("lng"), (int, float))]
    return {"v": 2, "rm": "energy_road", "n": name, "wp": [w for _i, w in stops],
            "sg": sg, "sm": "-" * len(sg), **({"pois": pois} if pois else {})}


def length(pts):
    return sum(rwgps.haversine_meters(*a, *b) for a, b in zip(pts, pts[1:]))


def check(route, state):
    """(desvio máximo em m, comprimento novo ÷ antigo) do que o amora vai ler."""
    old = [[p["y"], p["x"]] for p in route["track_points"] if "x" in p and "y" in p]
    new = rwgps.amora_route_geometry(state)["latlngs"]
    both = planar(old + new)
    a, b = both[:len(old)], both[len(old):]
    # Percorridos na mesma ordem: cada ponto antigo casa com o PRIMEIRO trecho novo,
    # do último casado em diante, que passe a menos de MAX_OFF_M (o primeiro
    # possível nunca atrapalha os seguintes). Ida e volta pela mesma rua conta.
    worst, j = 0.0, 0
    for p in a:
        while j < len(b) - 1 and seg_dist(p, b[j], b[j + 1]) > MAX_OFF_M:
            j += 1
        if j == len(b) - 1:
            return math.inf, length(new) / max(1.0, length(old))
        worst = max(worst, seg_dist(p, b[j], b[j + 1]))
    return worst, length(new) / max(1.0, length(old))


# ── Servidor ─────────────────────────────────────────────────────────────
def plan(server):
    st, body = http(f"{server}/routes.json")
    if st != 200:
        sys.exit(f"routes.json: HTTP {st}")
    by_id = collections.defaultdict(list)
    for r in json.loads(body)["routes"]:
        if (r.get("provider") or "rwgps") == "rwgps":
            by_id[str(r["id"])].append(r)
    for rides in by_id.values():
        rides.sort(key=lambda r: r["dateMs"])
    return dict(sorted(by_id.items(), key=lambda kv: kv[1][0]["dateMs"]))


def ride_name(r):
    n = r.get("number")
    return (f"{n['source']} {n['value']}: " if n else "") + r["name"].strip()


def fetch(rid, cache):
    f = cache / f"{rid}.json"
    if f.exists():
        body = f.read_bytes()
    else:
        st, body = http(f"https://ridewithgps.com/routes/{rid}.json", headers={"Accept": "application/json"})
        if st != 200:
            raise RuntimeError(f"RideWithGPS: HTTP {st}")
        json.loads(body)
        f.write_bytes(body)
    d = json.loads(body)
    return d.get("route") or d


def post_route(server, rid, route, rides, state, name):
    source = {"url": f"https://ridewithgps.com/routes/{rid}", "date": rides[0]["date"]}
    stats = {"ascentM": route.get("elevation_gain"), "descentM": route.get("elevation_loss")}
    for alt in (name, f"{name} ({rides[0]['date']})"):
        st, body = http(f"{server}/save-route", json.dumps({
            "name": alt, "state": {**state, "n": alt}, "stats": stats, "source": source,
        }).encode(), {"Content-Type": "application/json"})
        if st != 409:
            break
    if st != 200:
        raise RuntimeError(f"/save-route: HTTP {st} {body[:200]!r}")
    return json.loads(body)["slug"]


def patch_tour(server, tour_iri, slug):
    ttl = (f"@prefix ph: <https://id.pedalhidrografi.co/terms#> .\n@prefix schema: <https://schema.org/> .\n"
           f"<{tour_iri}> a ph:Tour ; ph:linkRoute <{tour_iri}_route> .\n"
           f"<{tour_iri}_route> a ph:RouteReference ; schema:provider ph:amora ; schema:url <{SITE}/route/{slug}> .\n")
    st, body = http(f"{server}/upload-tour", urllib.parse.urlencode({"mode": "patch", "ttl": ttl}).encode(),
                    {"Content-Type": "application/x-www-form-urlencoded"})
    if st != 200:
        raise RuntimeError(f"/upload-tour: HTTP {st} {body[:300]!r}")
    route = json.loads(body).get("route") or {}
    if route.get("status") not in ("ok", "unchanged") or route.get("provider", "amora") != "amora":
        raise RuntimeError(f"/upload-tour: rota {route}")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--gravar", action="store_true", help="grava no servidor (sem isto, só confere)")
    ap.add_argument("--servidor", default=SITE)
    ap.add_argument("--so", nargs="*", help="só estes ids do RideWithGPS")
    ap.add_argument("--copia", type=pathlib.Path, default=pathlib.Path("migrar-rwgps"),
                    help="pasta das rotas baixadas e da cópia de antes")
    a = ap.parse_args()
    server = a.servidor.rstrip("/")
    cache = a.copia / "rotas"
    cache.mkdir(parents=True, exist_ok=True)
    todo = {k: v for k, v in plan(server).items() if not a.so or k in a.so}
    print(f"{len(todo)} rotas do RideWithGPS em {sum(map(len, todo.values()))} passeios")

    ready, bad = {}, []

    def prepare(rid):
        try:
            route, name = fetch(rid, cache), ride_name(todo[rid][0])
            state = build_state(route, name)
            off, ratio = check(route, state)
            if off > MAX_OFF_M or not 0.98 < ratio < 1.02:
                raise RuntimeError(f"traçado não confere: desvio {off:.1f} m, comprimento × {ratio:.3f}")
            return rid, (route, name, state, off, ratio), None
        except Exception as e:  # noqa: BLE001
            return rid, None, e
    with cf.ThreadPoolExecutor(4) as ex:
        for rid, got, err in ex.map(prepare, todo):
            if err:
                bad.append((rid, err))
            else:
                ready[rid] = got
    if ready:
        print(f"conferidas {len(ready)}: desvio máximo {max(r[3] for r in ready.values()):.1f} m, comprimento × "
              f"{min(r[4] for r in ready.values()):.4f}–{max(r[4] for r in ready.values()):.4f}, "
              f"{sum(len(r[0].get('points_of_interest') or []) for r in ready.values())} pontos de interesse "
              f"(hoje: {sum(len(todo[k][0].get('pois') or []) for k in ready)}), "
              f"{sum(len(json.dumps(r[2])) for r in ready.values()) // 1024} kB")
    for rid, e in bad:
        print(f"  ✗ {rid} {ride_name(todo[rid][0])}: {e}")
    if not a.gravar:
        print("Simulação: nada foi gravado (use --gravar).")
        return 1 if bad else 0

    # A cópia de antes, com hora no nome: rodar de novo não passa por cima dela.
    before = a.copia / datetime.datetime.now().strftime("antes-%Y%m%d-%H%M%S")
    before.mkdir()
    st, body = http(f"{server}/saved-routes?detail=1")
    if st != 200:
        sys.exit(f"saved-routes: HTTP {st}")
    saved = json.loads(body)["routes"]
    (before / "saved-routes.json").write_bytes(body)
    for path in ("routes.json", "data/tours.ttl"):
        st, body = http(f"{server}/{path}")
        if st != 200:
            sys.exit(f"{path}: HTTP {st}")
        (before / pathlib.Path(path).name).write_bytes(body)
    print(f"cópia de antes em {before}")

    have = {(r.get("source") or {}).get("url"): r["slug"] for r in saved if r.get("source")}
    done = 0
    for rid, (route, name, state, _off, _ratio) in ready.items():
        try:
            slug = have.get(f"https://ridewithgps.com/routes/{rid}") or post_route(
                server, rid, route, todo[rid], state, name)
            for ride in todo[rid]:
                patch_tour(server, ride["tourIri"], slug)
                done += 1
            print(f"  ✓ {rid} → {slug} ({len(todo[rid])})", flush=True)
        except Exception as e:  # noqa: BLE001
            bad.append((rid, e))
            print(f"  ✗ {rid} {name}: {e}", flush=True)
            if len(bad) >= 5:
                print("Cinco falhas: parei. Rodar de novo continua de onde ficou.")
                break
    print(f"{done} passeios migrados, {len(bad)} rotas com problema")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
