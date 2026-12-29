#!/usr/bin/env python3
"""O que não pode voltar a vazar (auditoria de 12/2026).

    python3 test/test_security.py        # precisa do backend/requirements.txt

Sobe o backend em cima de uma pasta temporária; nada toca a rede.
"""
import io
import os
import struct
import sys
import tempfile
import types
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "backend"))


# ── Um GCS de mentira: buckets são dicionários ────────────────────────────
class Blob:
    def __init__(self, bucket, name):
        self.bucket, self.name, self.cache_control = bucket, name, None

    def exists(self):
        return self.name in self.bucket.objects

    def upload_from_string(self, data, content_type=None):
        self.bucket.objects[self.name] = data if isinstance(data, bytes) else data.encode()

    def download_as_bytes(self):
        return self.bucket.objects[self.name]

    def download_as_text(self):
        return self.download_as_bytes().decode()

    def delete(self):
        del self.bucket.objects[self.name]


class Bucket:
    def __init__(self, name):
        self.name, self.objects = name, {}

    def blob(self, name):
        return Blob(self, name)

    def get_blob(self, name):
        return self.blob(name) if name in self.objects else None


class Client:
    buckets = {}

    def bucket(self, name):
        return self.buckets.setdefault(name, Bucket(name))

    def list_blobs(self, name, prefix=""):
        b = self.bucket(name)
        return [b.blob(k) for k in sorted(b.objects) if k.startswith(prefix)]


def test_store():
    fake = types.ModuleType("google.cloud.storage")
    fake.Client = Client
    cloud = types.ModuleType("google.cloud")
    cloud.storage = fake
    saved = {k: sys.modules.get(k) for k in ("google.cloud", "google.cloud.storage")}
    sys.modules.update({"google.cloud": cloud, "google.cloud.storage": fake})
    try:
        import storage
        pub, priv = Client().bucket("pub"), Client().bucket("priv")
        # Um bucket só (como antes da separação): tudo nele, tudo como era.
        one = storage.GCSStateStore("pub")
        one.write_text("data/images.ttl", "antigo")
        one.write_bytes("photos/a/thumb.jpg", b"foto")
        one.write_bytes("route_og/x.png", b"card")
        assert set(pub.objects) == {"data/images.ttl", "photos/a/thumb.jpg", "route_og/x.png"}

        two = storage.GCSStateStore("pub", "priv")
        # Privado vazio: o catálogo NÃO parece vazio — vale a cópia do público.
        assert two.read_text("data/images.ttl") == "antigo" and two.exists("data/images.ttl")
        two.write_text("data/images.ttl", "novo")
        assert two.read_text("data/images.ttl") == "novo"
        assert pub.objects["data/images.ttl"] == b"antigo" and priv.objects["data/images.ttl"] == b"novo"
        # Mídia segue no público, com URL; estado não tem URL nenhuma.
        two.write_bytes("clips/b.360p.mp4", b"clipe")
        assert "clips/b.360p.mp4" in pub.objects and "clips/b.360p.mp4" not in priv.objects
        assert two.public_url("photos/a/thumb.jpg").endswith("/pub/photos/a/thumb.jpg")
        for key in ("data/images.ttl", "saved_routes.json", "garmin_queue.json", "route_bg/x.jpg"):
            assert two.public_url(key) is None, key
        # Apagar apaga dos dois: a cópia velha não volta pela leitura.
        two.write_bytes("route_og/x.png", b"card novo")
        assert two.list_keys("route_og/") == ["route_og/x.png"]
        two.delete("route_og/x.png")
        assert two.read_bytes("route_og/x.png") is None
        two.delete_prefix("photos/a/")
        assert two.list_keys("photos/a/") == []
        # A mesma coisa nos dois nomes é "um bucket só".
        assert storage.GCSStateStore("pub", "pub").public_url("data/images.ttl")
    finally:
        for k, v in saved.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v


def psd():
    """Um PSD válido e inofensivo (8×8)."""
    head = b"8BPS" + struct.pack(">H6xHIIHH", 1, 3, 8, 8, 8, 3)
    return head + struct.pack(">I", 0) * 3 + struct.pack(">H", 0) + bytes(8 * 8 * 3)


def test_images(m):
    from PIL import Image, UnidentifiedImageError
    for fmt in ("JPEG", "PNG", "WEBP"):
        buf = io.BytesIO()
        Image.new("RGB", (900, 1200), (200, 60, 20)).save(buf, fmt)
        art = m._render_art_variants(buf.getvalue())
        assert art["web"][1:] == (900, 1200) and min(art["thumb"][1:]) == 256, (fmt, art["thumb"][1:])
    # MPO: o JPEG de dois quadros do iPhone. Conta como foto parada.
    two = io.BytesIO()
    Image.new("RGB", (900, 1200), "red").save(
        two, "MPO", save_all=True, append_images=[Image.new("RGB", (900, 1200), "blue")])
    assert m._open_image(two.getvalue()).format == "MPO"
    assert m._render_art_variants(two.getvalue())["web"][1:] == (900, 1200)
    try:
        m._open_image(psd())
    except UnidentifiedImageError:
        pass
    else:
        raise AssertionError("abriu um PSD")
    big = io.BytesIO()
    Image.new("1", (10000, 9000)).save(big, "PNG")
    try:
        m._open_image(big.getvalue())
    except ValueError:
        pass
    else:
        raise AssertionError("aceitou 90 megapixels")


def test_live(c):
    token = "0f8fad5b-d9cb-469f-a165-70867728950e"
    me = {"id": token, "name": "Ana", "lat": -23.55, "lng": -46.63}
    pid = c.post("/live-location", json=me).get_json()["pid"]
    for url in ("/live-locations", "/live-locations?since=0"):
        r = c.get(url)
        assert token not in r.get_data(as_text=True), url
        assert [p["id"] for p in r.get_json()["positions"]] == [pid], url
    # Com o id público não se mexe em ninguém: vira, no máximo, outra pessoa.
    assert c.post("/live-location/stop", json={"id": pid}).status_code == 200
    assert len(c.get("/live-locations").get_json()["positions"]) == 1
    c.post("/live-location", json={**me, "id": pid, "name": "Intrusa", "lat": 0})
    names = {p["id"]: p["name"] for p in c.get("/live-locations").get_json()["positions"]}
    assert names[pid] == "Ana" and len(names) == 2
    assert c.post("/live-location", json=me).get_json()["pid"] == pid     # estável
    c.post("/live-location/stop", json={"id": token})
    assert pid not in {p["id"] for p in c.get("/live-locations").get_json()["positions"]}


def test_headers(c):
    page = c.get("/changelog.html").headers
    assert page["X-Content-Type-Options"] == "nosniff" and "max-age" in page["Strict-Transport-Security"]
    assert page["X-Frame-Options"] == "SAMEORIGIN" and "frame-ancestors 'self'" in page["Content-Security-Policy"]
    js = c.get("/app.js")
    assert js.headers["X-Content-Type-Options"] == "nosniff" and "javascript" in js.mimetype
    assert "Content-Security-Policy" not in js.headers


def main():
    test_store()
    print("ok  estado em bucket privado")
    os.environ.update(PHIDRO_NO_WARMUP="1", STORAGE_BACKEND="local")
    with tempfile.TemporaryDirectory() as tmp:
        # Estado numa pasta à parte; as páginas, do repo.
        import main as m
        import storage
        m.STORE = storage.LocalStateStore(tmp)
        c = m.app.test_client()
        test_images(m)
        print("ok  só formatos de foto, com teto de tamanho")
        test_live(c)
        print("ok  o token de quem transmite não sai do servidor")
        test_headers(c)
        print("ok  cabeçalhos de segurança")


if __name__ == "__main__":
    main()
