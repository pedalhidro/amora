"""Testes do backend/livetrack.py — Garmin LiveTrack em "Pessoas ao vivo".

    python3 test/test_livetrack.py

Sem rede: páginas sintéticas com a forma que o Garmin servia em 12/2026. A
integração com /live-locations e /garmin/live roda se o Flask estiver instalado.
"""
import json
import os
import shutil
import sys
import tempfile
import time
import urllib.error
from datetime import datetime, timezone
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "backend"))

import livetrack as L  # noqa: E402

S1 = "/session/00000000-1111-2222-3333-444444444444/token/" + "AB" * 16
S2 = "/session/99999999-1111-2222-3333-444444444444/token/" + "CD" * 16
IDLE = "<html><body>perfil sem pedal</body></html>"


def profile(session):
    return ('<html><script>self.__next_f.push([1,"31:E{}\\n"])</script>'
            f'<meta id="__next-page-redirect" http-equiv="refresh" content="1;url={session}"/></html>')


def session(points, cut=None):
    """points = [(epoch, lat, lng)]; `cut` parte o payload em dois push()."""
    tp = [{"dateTime": datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"),
           "position": {"lat": a, "lon": o}, "heartRateBeatsPerMin": 99} for t, a, o in points]
    tp.insert(0, {"dateTime": "2026-01-01T00:00:00.000Z", "position": None})     # sem GPS
    text = '9:["$",{"userDisplayName":"Nome Completo \\"Aspas\\"","data":{"pages":[' \
        + json.dumps({"trackPoints": tp}, separators=(",", ":")) + "]}}]\n"
    parts = [text] if cut is None else [text[:cut], text[cut:]]
    return "<html>" + "".join(
        f"<script>self.__next_f.push([1,{json.dumps(p)}])</script>" for p in parts) + "</html>"


def test_config():
    assert L.parse_config(None) == [] and L.parse_config(" ; ") == []
    assert L.parse_config("Zé da Bici=ze.bici; https://live.garmin.com/ana/ ;ANA") == \
        [("Zé da Bici", "ze.bici"), ("ana", "ana")]
    assert L.parse_config("x=../../etc;y=a/b;z=a?b;w=https://evil.example/a") == []
    a = L.person_id("ana")
    assert a == L.person_id("ANA") != L.person_id("ze.bici")
    assert len(a) == 32 and int(a, 16) >= 0


def test_parse():
    assert L.active_session(IDLE) is None
    assert L.active_session(profile(S1)) == S1
    assert L.active_session(profile("https://evil.example" + S1)) is None
    pts = [(1000.0 + 10 * i, -23.5 + i / 1e4, -46.6) for i in range(50)]
    html = session(pts)
    assert L.track_points(html) == pts
    for cut in (10, 60, 200, 777):                       # payload partido em qualquer lugar
        assert L.track_points(session(pts, cut)) == pts
    assert L.track_points(session([])) == []
    try:
        L.track_points(IDLE)
        raise AssertionError("página sem trackPoints tinha que falhar")
    except ValueError:
        pass
    t = L.thin(pts)
    assert t[0] == pts[0] and t[-1] == pts[-1] and len(t) == 26
    assert L.thin([]) == []


class World:
    def __init__(self):
        self.now, self.pages, self.calls, self.got = 1e6, {}, [], []
        self.poller = L.Poller([("Ana", "ana")], lambda *a: self.got.append(a),
                               fetch=self.fetch, clock=lambda: self.now)

    def fetch(self, path):
        self.calls.append(path)
        r = self.pages[path]
        if isinstance(r, Exception):
            raise r
        return r

    def step(self, dt=0):
        self.now += dt
        self.calls.clear()
        self.got.clear()
        self.poller.refresh(wait=5)
        return list(self.calls)


def test_poller():
    w = World()
    w.pages["/ana"] = IDLE
    assert w.step() == ["/ana"] and w.got == []
    assert w.step(L.IDLE_EVERY_S - 1) == []              # não bate no Garmin antes da hora
    t0 = w.now
    w.pages["/ana"] = profile(S1)
    w.pages[S1] = session([(t0 - 40, 1.0, 2.0), (t0 - 5, 1.1, 2.0)])
    assert w.step(1) == ["/ana", S1]
    assert w.got == [(L.person_id("ana"), "Ana", [(t0 - 40, 1.0, 2.0), (t0 - 5, 1.1, 2.0)])]
    # Em pedal: só a página da sessão, e só o que é novo.
    w.pages[S1] = session([(t0 - 40, 1.0, 2.0), (t0 - 5, 1.1, 2.0), (t0 + 25, 1.2, 2.0)])
    assert w.step(L.LIVE_EVERY_S) == [S1]
    assert [p[0] for p in w.got[0][2]] == [t0 + 25]
    assert w.step(L.LIVE_EVERY_S) == [S1] and w.got == []   # nada novo, nada guardado
    # Outro pedal: sem ponto novo na sessão velha, volta a olhar o perfil.
    w.pages["/ana"] = profile(S2)
    assert w.step(L.FRESH_S) == [S1]
    w.pages[S2] = session([(w.now + 100, 3.0, 4.0)])
    assert w.step(L.IDLE_EVERY_S) == ["/ana", S2] and w.got[0][2][0][1:] == (3.0, 4.0)


def test_failures():
    w = World()
    w.pages["/ana"] = OSError("sem rede")
    assert w.step() == ["/ana"]
    assert w.step(59) == [] and w.step(1) == ["/ana"]    # 60 s, depois 120 s…
    assert w.step(119) == [] and w.step(1) == ["/ana"]
    for code in (403, 429):                              # recusou: espera uma hora
        w.pages["/ana"] = urllib.error.HTTPError("u", code, "não", {}, None)
        assert w.step(L.REFUSED_S) == ["/ana"]
        assert w.step(L.REFUSED_S - 1) == []
        w.now += 1
    w.pages["/ana"] = profile(S1)
    w.pages[S1] = IDLE                                   # o HTML mudou de forma
    assert w.step(L.REFUSED_S) == ["/ana", S1] and w.got == []

    off = L.Poller([], None, fetch=None)                 # sem configuração: nenhuma requisição
    off.refresh()

    slow = World()
    slow.fetch_real, slow.poller._fetch = slow.fetch, lambda p: (time.sleep(.6), IDLE)[1]
    a = time.monotonic()
    slow.poller.refresh(wait=.1)
    slow.poller.refresh(wait=5)                          # já há uma em voo: não espera
    assert time.monotonic() - a < .5


def test_backend():
    try:
        import flask  # noqa: F401
    except ImportError:
        print("  (flask ausente: integração pulada)")
        return
    tmp = Path(tempfile.mkdtemp(prefix="amora-livetrack-"))
    try:
        shutil.copytree(REPO / "web" / "data", tmp / "data")
        os.environ.update(PHIDRO_WEB=str(tmp), PHIDRO_NO_WARMUP="1", STORAGE_BACKEND="local")
        os.environ.pop("AMORA_LIVETRACK", None)
        import main as m
        c = m.app.test_client()
        assert c.get("/live-locations?since=0").get_json()["positions"] == []

        now = time.time()
        pts = [(now - 4 * 3600, 9.0, 9.0)] + \
            [(round(now) - 600 + 10 * i, -23.5 + i / 1e3, -46.6) for i in range(60)]
        pages = {"/ana": profile(S1), S1: session(pts)}
        m._livetrack = L.Poller([("Ana", "ana")], m._livetrack_store, fetch=pages.__getitem__)
        r = c.get("/live-locations?since=0")
        [p] = r.get_json()["positions"]
        assert p["name"] == "Ana" and p["id"] == L.person_id("ana")
        assert abs(p["lat"] - pts[-1][1]) < 1e-6 and 0 <= p["age"] < 30
        assert all(q[0] != 9.0 for q in p["trail"])      # fora da janela de 3 h
        body = r.get_data(as_text=True) + c.get("/live-locations").get_data(as_text=True)
        for secret in ("Nome Completo", "AB" * 16, "00000000-1111", "heartRate", '"ana"'):
            assert secret not in body, secret
        assert c.post("/garmin/live").get_json()["p"][0][0] == "Ana"
        # O POST de quem transmite pelo amora continua igual, lado a lado.
        assert c.post("/live-location", json={"id": "aa-1", "name": "Bia", "lat": 1, "lng": 2,
                      "points": [{"lat": 1, "lng": 2.1, "age": 60}]}).get_json() == {"ok": True}
        got = {q["name"]: q for q in c.get("/live-locations?since=0").get_json()["positions"]}
        assert set(got) == {"Ana", "Bia"} and len(got["Bia"]["trail"]) == 2
        assert c.post("/live-location", json={"id": "aa-1", "lat": 99, "lng": 0}).status_code == 400
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
