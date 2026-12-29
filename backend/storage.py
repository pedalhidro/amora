"""
Storage abstraction para o backend Pedal Hidrográfico.

Roteia ESTADO MUTÁVEL (catálogos TTL + variantes de imagem) por trás de
uma interface comum:

  StateStore.read_text(key)              → str | None
  StateStore.write_text(key, txt, ct=…)  → None
  StateStore.write_bytes(key, b, ct=…)   → None
  StateStore.delete(key)                 → None
  StateStore.delete_prefix(prefix)       → None
  StateStore.list_keys(prefix)           → list[str]
  StateStore.exists(key)                 → bool
  StateStore.public_url(key)             → str | None
      (None = sirva via Flask; URL = HTTP redirect)

Dois backends:
  LocalStateStore(root_dir)   — dev / local: lê e grava no filesystem
  GCSStateStore(bucket_name, state_bucket)  — Cloud Run: mídia num bucket
                                público, estado num privado (ver a classe)

Keys são relativos ao estado (p.ex. "data/images.ttl",
"photos/abc123.../large.jpg"). NUNCA começam com "/".

Estado mutável (ambos backends):
  data/{images,identities,lists,tours}.ttl   catálogos RDF
  routes.json, saved_routes.json             rotas (passeios / editor)
  photos/<phash>/<variant>.<ext>             variantes por foto
  clips/<vhash>.<sufixo>                     variantes por vídeo
  tour_assets/<slug>/announcement.*          arte de anúncio dos passeios
  route_og/<id>.png                          card OG das rotas salvas

Estático (container; data/shapes.ttl e ontology.ttl são bucket-first com o
container de fallback): index.html, app.js, style.css, lib/*, …
"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path


def blob_cache_control(key: str) -> str | None:
    """Cache-Control dos blobs de mídia — os objetos do bucket (servidos direto
    dele via 302) e, em modo local, a resposta do Flask. None = default do
    store (1 h no GCS) — catálogos, artes de passeio e cards OG são mutáveis.

    Foto é endereçada pelo pHash da própria imagem: o conteúdo de uma chave não
    muda → 1 ano, immutable (antes: 1 h, e cada boot revalidava centenas de
    miniaturas). Clipe é endereçado pelo vHash da FONTE e o recorte é escolhido
    no envio — excluir e reenviar o mesmo vídeo com outro recorte reescreve as
    mesmas chaves — então 1 dia. Os marcadores de pré-envio
    (clips/_staging/<vhash>) ficam no default. O `original.*` também: guarda o
    EXIF (GPS, aparelho), só é baixado sob demanda e, com 1 ano, uma exclusão
    (pedido de privacidade) seguiria servível pelo cache de borda do GCS."""
    if key.startswith("photos/"):
        if "/original." in key:
            return None
        return "public, max-age=31536000, immutable"
    if key.startswith("clips/") and not key.startswith("clips/_staging/"):
        return "public, max-age=86400"
    return None


# O que é servido DIRETO do bucket (302 pra URL pública). Todo o resto —
# catálogos, rotas salvas, fila do Garmin, fundos de card — é estado: passa
# sempre pelo Flask e não precisa ser legível por ninguém de fora.
PUBLIC_PREFIXES = ("photos/", "clips/", "tour_assets/")


class StateStore:
    def read_text(self, key: str) -> str | None:
        raise NotImplementedError

    def read_bytes(self, key: str) -> bytes | None:
        raise NotImplementedError

    def write_text(self, key: str, text: str, content_type: str = "text/turtle") -> None:
        raise NotImplementedError

    def write_bytes(self, key: str, data: bytes, content_type: str | None = None) -> None:
        raise NotImplementedError

    def delete(self, key: str) -> None:
        raise NotImplementedError

    def delete_prefix(self, prefix: str) -> None:
        raise NotImplementedError

    def exists(self, key: str) -> bool:
        raise NotImplementedError

    def public_url(self, key: str) -> str | None:
        return None

    def list_keys(self, prefix: str) -> list[str]:
        raise NotImplementedError


class LocalStateStore(StateStore):
    """Filesystem-backed store — dev / serve local."""

    def __init__(self, root_dir: str | Path):
        self.root = Path(root_dir).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def _p(self, key: str) -> Path:
        # Bloqueia escape do root via "../" — defesa em profundidade.
        # `is_relative_to` compara componentes de path (não prefixo de string),
        # então um dir irmão tipo `<root>_evil` não passa — diferente de um
        # `startswith(str(self.root))` ingênuo.
        p = (self.root / key).resolve()
        if not p.is_relative_to(self.root):
            raise ValueError(f"key escapa do root: {key}")
        return p

    def _atomic_write(self, p: Path, write_fn) -> None:
        # Grava num temp no mesmo diretório e faz os.replace (rename atômico
        # no mesmo filesystem). Evita que um leitor concorrente — ou um crash
        # no meio da escrita — veja um catálogo TTL truncado/meia-boca.
        p.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(p.parent), prefix=".tmp-", suffix=p.suffix)
        try:
            with os.fdopen(fd, "wb") as f:
                write_fn(f)
            os.replace(tmp, p)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _nonempty_file(self, key):
        p = self._p(key)
        return p if p.is_file() and p.stat().st_size > 0 else None

    def read_text(self, key):
        p = self._nonempty_file(key)
        return p.read_text(encoding="utf-8") if p else None

    def read_bytes(self, key):
        p = self._nonempty_file(key)
        return p.read_bytes() if p else None

    def write_text(self, key, text, content_type="text/turtle"):
        self.write_bytes(key, text.encode("utf-8"))

    def write_bytes(self, key, data, content_type=None):
        self._atomic_write(self._p(key), lambda f: f.write(data))

    def delete(self, key):
        p = self._p(key)
        if p.is_file():
            p.unlink()

    def delete_prefix(self, prefix):
        p = self._p(prefix)
        if p.is_dir():
            for f in p.rglob("*"):
                if f.is_file():
                    try:
                        f.unlink()
                    except OSError:
                        pass
            # Remove diretórios vazios depois (deepest first)
            for d in sorted(p.rglob("*"), key=lambda x: -len(str(x))):
                if d.is_dir():
                    try:
                        d.rmdir()
                    except OSError:
                        pass
            try:
                p.rmdir()
            except OSError:
                pass

    def exists(self, key):
        return self._p(key).exists()

    def list_keys(self, prefix):
        p = self._p(prefix)
        if not p.is_dir():
            return []
        out = []
        for f in p.rglob("*"):
            if f.is_file():
                rel = f.relative_to(self.root)
                out.append(str(rel).replace("\\", "/"))
        return out


class GCSStateStore(StateStore):
    """Google Cloud Storage-backed store — Cloud Run.

    Com `state_bucket` (GCS_STATE_BUCKET) o estado mora num bucket PRIVADO e só
    a mídia (PUBLIC_PREFIXES) fica no público. Com tudo num bucket só, qualquer
    pessoa baixava as versões antigas dos catálogos — com a coordenada de foto
    já apagada — e a fila de aparelhos do Garmin.

    Migração sem parada: enquanto uma chave de estado não existe no privado, a
    leitura cai pra cópia do público; a primeira gravação já vai pro privado.
    Sem isso, ligar a variável com o bucket privado vazio faria o servidor ver
    um catálogo vazio — e gravar por cima. Ver scripts/harden-cloudrun.sh."""

    def __init__(self, bucket_name: str, state_bucket: str | None = None):
        # Import lazy: a lib gcs é pesada e só faz sentido no modo cloud.
        from google.cloud import storage  # type: ignore

        self._client = storage.Client()
        self._bucket = self._client.bucket(bucket_name)
        self.bucket_name = bucket_name
        self._state = (self._client.bucket(state_bucket)
                       if state_bucket and state_bucket != bucket_name else None)

    def _home(self, key):
        """O bucket onde a chave é GRAVADA."""
        if self._state is None or key.startswith(PUBLIC_PREFIXES):
            return self._bucket
        return self._state

    def _all(self, key):
        """Os buckets onde a chave pode existir, na ordem de leitura."""
        home = self._home(key)
        return [home] if home is self._bucket else [home, self._bucket]

    def _get(self, key):
        for bucket in self._all(key):
            blob = bucket.get_blob(key)
            if blob is not None:
                return blob
        return None

    # MIME guessing — só pros conteúdos que servimos por static (raro,
    # quase tudo vira redirect para o GCS público).
    @staticmethod
    def _ct_for(key: str) -> str:
        if key.endswith(".ttl"):
            return "text/turtle; charset=utf-8"
        if key.endswith(".json"):
            return "application/json"
        if key.endswith(".jpg") or key.endswith(".jpeg"):
            return "image/jpeg"
        if key.endswith(".png"):
            return "image/png"
        if key.endswith(".heic") or key.endswith(".heif"):
            return "image/heic"
        return "application/octet-stream"

    def read_text(self, key):
        # IMPORTANTE: usar get_blob() (que faz HEAD + popula a generation)
        # ao invés de bucket.blob() + download_as_text(). Sem isso, a SDK
        # do google-cloud-storage pode devolver um snapshot stale do conteúdo
        # — observado empiricamente em produção (Cloud Run): mesmo bucket,
        # mesma chave, gcloud storage cat retornava 205KB, mas
        # blob.download_as_text() retornava 232KB de uma versão anterior.
        # `get_blob` ancora a generation antes do download e elimina o bug.
        blob = self._get(key)
        if blob is None:
            return None
        return blob.download_as_text()

    def read_bytes(self, key):
        # Mesma gotcha do read_text: get_blob() ancora a generation.
        blob = self._get(key)
        if blob is None:
            return None
        return blob.download_as_bytes()

    def write_text(self, key, text, content_type="text/turtle; charset=utf-8"):
        blob = self._home(key).blob(key)
        blob.upload_from_string(text, content_type=content_type)

    def write_bytes(self, key, data, content_type=None):
        blob = self._home(key).blob(key)
        # Metadado do objeto: vale pra quem baixa direto do bucket (o 302 de
        # /photos e /clips). Objetos gravados antes disto seguem no default de
        # 1 h até um `gcloud storage objects update --cache-control=…`.
        cache_control = blob_cache_control(key)
        if cache_control:
            blob.cache_control = cache_control
        blob.upload_from_string(
            data, content_type=content_type or self._ct_for(key)
        )

    def delete(self, key):
        # Nos dois: senão a cópia que ficou no público voltaria pela leitura.
        for bucket in self._all(key):
            blob = bucket.blob(key)
            if blob.exists():
                blob.delete()

    def delete_prefix(self, prefix):
        for bucket in self._all(prefix):
            for blob in self._client.list_blobs(bucket.name, prefix=prefix):
                try:
                    blob.delete()
                except Exception as e:  # noqa: BLE001
                    # Não propaga (best-effort, igual ao LocalStateStore), mas
                    # loga — silêncio total deixava blobs órfãos públicos no
                    # bucket com o handler reportando sucesso.
                    print(f"[gcs] falha apagando {blob.name}: {e}")

    def exists(self, key):
        return any(b.blob(key).exists() for b in self._all(key))

    def public_url(self, key):
        # Bucket é uniform-access + publicly readable; servir via redirect
        # é muito mais eficiente que streamar via Flask.
        if self._home(key) is not self._bucket:
            return None                       # estado: só pelo Flask
        return f"https://storage.googleapis.com/{self.bucket_name}/{key}"

    def list_keys(self, prefix):
        return sorted({b.name for bucket in self._all(prefix)
                       for b in self._client.list_blobs(bucket.name, prefix=prefix)})


def make_store_from_env(default_local_root: str | Path) -> StateStore:
    """Constrói o store apropriado a partir de variáveis de ambiente.

    STORAGE_BACKEND=gcs  →  GCSStateStore(GCS_BUCKET, GCS_STATE_BUCKET)
    STORAGE_BACKEND=local (default)  →  LocalStateStore(default_local_root)
    """
    backend = (os.environ.get("STORAGE_BACKEND") or "local").lower()
    if backend == "gcs":
        bucket = os.environ.get("GCS_BUCKET")
        if not bucket:
            raise RuntimeError("STORAGE_BACKEND=gcs requer GCS_BUCKET")
        return GCSStateStore(bucket, os.environ.get("GCS_STATE_BUCKET") or None)
    if backend == "local":
        return LocalStateStore(default_local_root)
    raise RuntimeError(f"STORAGE_BACKEND inválido: {backend}")
