# Pedal Hidrográfico

Static-PWA web map for an urban cycling collective in São Paulo, plus a
self-hosted backend, Python automation scripts, and an RDF ontology.
Local-first and self-hostable, deliberately built to avoid hard cloud
lock-in — the same backend runs standalone on a laptop or self-hosted server
via `STORAGE_BACKEND=local`, with Cloud Run/GCS (`STORAGE_BACKEND=gcs`) as
one optional hosted deploy target, not a dependency.

## Repo layout

- `web/` — the app. A static PWA: `index.html`, one big `app.js` (single
  file, no build step), `style.css`, `sw.js` (service worker),
  `manifest.json`, icons, `robots.txt`, `sitemap.xml`, `llms.txt` (guia do
  site p/ agentes LLM — aponta pros dumps TTL), `lib/` (vendored deps: `utils.js`,
  `n3.min.js`, `energy-worker.js` + `graph-engine.js` (both vendored verbatim
  from the sibling `sampasimu` repo, the canonical v2 energy engine —
  re-sync by copying both files and re-applying the `AMORA PATCH` reqId
  echo, see the header comment in `energy-worker.js`; `graph-engine.js`
  backs the worker's graph-mode routing, fed by `scripts/build-viario.py`'s
  road network, though amora's own "Menor energia pelo viário" mode
  routes in app.js instead: primary source is the PRE-BAKED binary graph
  `sampa-viario-graph.bin` from `build-viario.py --graph` (per-node elevations
  already sampled at bake time — no DEM/network download per route; decode +
  Dijkstra run in `lib/viario-graph-worker.js` (the buffer is TRANSFERRED to
  it; it prices edges with `GraphEngine.stepCost`, so a `graph-engine.js`
  re-sync from simujaules must keep `stepCost(dist, dh, cost)`), and
  `bakedViarioRoute` in app.js posts to it; `VIARIO_GRAPH_BBOX` in app.js
  must equal `build-viario.py`'s `GRAPH_BBOX` — a segment outside it never
  downloads the graph), falling back to the inline
  `viarioGraphRoute` over the South-America FlatGeobuf (range-request
  bbox reads via the vendored `flatgeobuf-geojson.min.js` —
  `streamFgbFeatures`), then that same FGB's lines rasterized into a
  ~30 m grid mask (`rasterizeRoads`). **There is no Overpass anywhere
  any more** — see "OSM layers come from FlatGeobuf" below),
  `poster.js` (🎨 Arte de anúncio — editor de pôster, import() do app.js; ver
  "Arte de anúncio" em Conventions),
  `ctopo-field.js` (decodifica e pinta os tiles de campo do relevo da Câmera
  Topográfica — espelho do `render.py` do cameratopo; ver "Câmera Topográfica"
  em Conventions),
  `media-pipeline.js` (módulo ES com o pipeline de mídia do `upload_images.html`,
  consumido por `subir.html` — ver acima),
  `flatgeobuf-geojson.min.js` (FGB reader, flatgeobuf 4.4.0),
  `geotiff/` (geotiff.js 3.0.5 dist-browser, MIT — the COG/DEM reader, loaded
  lazily by `ensureGeoTIFF`; was jsdelivr, and a CDN failure took out all
  relief; not precached — the SW caches it on first use),
  `tom-select.complete.min.js`,
  `tom-select.min.css`, `qrcode.js`, `leaflet/` (js+css+images),
  `leaflet-rotate/` (map rotation, GPL-3.0, vendored VERBATIM as the readable
  `-src` build — see "The map rotates" under Conventions),
  `locatecontrol/` — Leaflet & friends were vendored off unpkg/jsdelivr;
  only app.js's lazy loads of heic2any, jszip, sql.js and proj4 still hit
  jsdelivr (exifr and geotiff.js are vendored); `upload_images.html`/`upload_tour.html` load N3 from the
  vendored `lib/n3.min.js` too — `upload_images.html`'s only remaining CDN
  import is heic2any, prefetched WITHOUT blocking the boot and memoized by
  promise). Leaflet-based map. Also hosts `upload_images.html` (per-photo upload
  form), `upload_tour.html` (per-tour upsert form),
  `backfill_tours.html` (mass-backfill applet for missing tour fields),
  `subir.html` (**envio simplificado**, servido em `/subir` e no modal do
  item **Novo › Enviar fotos e vídeos** da barra (e no botão "Enviar fotos" da
  Galeria) — só autora opcional + imagens (fotos,
  vídeos, artes — **no iOS/iPadOS em DOIS botões**, "Escolher fotos" e
  "Escolher vídeos" (`#files-video`): o seletor de fotos do WebKit
  transcodifica cada vídeo escolhido antes de soltar os arquivos, sem
  progresso e com o seletor aberto, e a página não tem como pedir o original;
  separados, as fotos não esperam os vídeos, e o aviso ao lado ensina Opções ›
  Formato › Atual, que pula a conversão), que sobem ao serem
  escolhidas; tudo o mais é o default do
  `upload_images.html`: mesmos `POST /upload-image` / `/upload-video` (vídeo
  inteiro, sem recorte nem pré-envio), mesma dedup por pHash/vHash; cada
  imagem enviada ganha ✎ editar (abre `upload_images.html?edit=` num overlay
  DENTRO da página — o lote segue; o /subir repassa as mensagens do editor) / 🗑
  excluir. **Streaming:** cada item sobe assim que é lido (no toque, um decode
  full-res por vez — large, thumb e a miniatura da colagem saem do MESMO
  decode do pHash); falha (4G, troca de app, tela apagada) ganha ↻ e re-tenta
  sozinha quando a página volta visível/online; POSTs com timeout. **Duas fases (v442):** a fase 1 de cada item manda só o
  que o faz APARECER (foto: TTL + large + thumb pro `/upload-image`, sem o
  original; vídeo: TTL sem 720p + áudio + 360p + thumb) e a célula fica "◐
  enviada em parte"; a fase 2 só anda com a fase 1 ociosa (`pumpFull`, 2 por
  vez) e manda o `original` / o `video720` pra `POST /complete-media/<hash>`
  (foto: grava o blob, catálogo intacto, recusa `ph:anonymized`/`compressed` e
  não regrava original que já existe; vídeo: grava o blob e acrescenta SÓ
  `ph:video720p` + `"720p"` — uma edição feita entre as fases sobrevive). A
  página fica `busy` pro app até a fase 2 acabar; recarregar perde os arquivos
  e a foto fica em parte até ser escolhida de novo (mesmo pHash completa). Na
  fila do aparelho (shell nativo) o envio segue inteiro, num job só. **Um álbum
  por passeio + autora** (`lst:<slug>`, `schema:Collection` inline, slug
  derivado do nome "passeio · autora · data" como o `slugifyList` do form
  completo; a data é a DO PASSEIO), mintado quando o 1º item daquele passeio é
  aceito — lote misto = vários álbuns, e o Compartilhar alterna entre eles;
  toda mídia integra o seu via `schema:isPartOf`. A sessão vive no
  `sessionStorage` (`phidro:subirSessao`, 12 h); `phidro-upload-modal-closed`
  com a página ociosa começa outra. Dedup secundária além do pHash: mesma data
  ao segundo + mesmo lugar (~1,5 m) + Hamming ≤ 16 (`SAME_SHOT_*` — o pHash
  muda com o motor do navegador: o mesmo original deu 14 bits entre iPhone e
  Chrome). Depois do
  lote a página mostra o link de **todas as fotos do passeio**
  (`/imagens/passeio/<slug>` — `shareTarget`; sem passeio, o do álbum; o álbum
  do envio fica numa linha menor) e uma **colagem 9:16 ≤ 500 kB**
  (`drawCollage` em `lib/collage.js`, a MESMA do `upload_images.html`: as fotos
  cobrem os 1080×1920 inteiros em fileiras justificadas pela proporção de cada
  uma, e uma etiqueta dentro da área segura do story do Instagram,
  y ∈ [270, 1570], traz o passeio e o **QR** do mesmo link; `collageCells`
  escolhe entre uma grade só e as fotos divididas acima e abaixo da etiqueta,
  pra nenhuma sumir atrás dela — `test/collage.test.mjs`; 🎲 sorteio de 6) com share sheet (`navigator.share` com arquivo —
  no iPhone é o caminho pras Fotos), download e copiar link. O "📍 Ver no
  mapa" da galeria STANDALONE navega pra `/#midia=<hash>`
  (`tryOpenMediaFromHash` → `galleryShowMedia`, que ESPERA os catálogos de
  foto e clipe, avisa se a mídia não tem GPS e abre o popup no `moveend` do
  flyTo) — embutida, segue por postMessage; a galeria só habilita o botão
  quando `rec.geo` (`lib/media-query.js` marca quem tem `schema:locationCreated`). O pipeline vem de `lib/media-pipeline.js` — **FONTE ÚNICA do
  pipeline de mídia dos DOIS forms** (pHash/vHash, variantes, EXIF, moov,
  motores de transcodificação): o `upload_images.html` e o /subir importam de
  lá (até a v424 o form completo tinha uma cópia inline de ~1.000 linhas e a
  dedup dependia de as duas não divergirem). O FIM do módulo são variantes
  enxutas só do /subir (`scaledJpeg`, `compressToTargetLean`,
  `copyExifSegmentFromHead`, `probeVideoDuration`, `processClipFile`). Os dois
  importam como `./lib/media-pipeline.js?api=N`: o .js fica até 4 h no
  cache HTTP da Cloudflare e HTML novo + módulo velho = erro de link, página
  morta — suba o N do form que passar a importar um nome novo),
  `georef.html` (**posicionar em lote** a mídia sem coordenada de um passeio
  sobre a rota dele — ver "Coordenada que não veio do arquivo" em Conventions),
  `censo.html` (aggregated tour metrics + roster, opened as a modal
  iframe from the main app), `upload_videos.html` (permanent redirect
  stub → `upload_images.html`), and the `data/`, `photos/`, `clips/`,
  and `tour_assets/<tour_id>/` directories the app reads from at runtime.
- `backend/` — the self-hosted backend. One Flask service (`main.py`)
  that serves `web/` as static files **and** validates+stores incoming
  photos. No SQLite; state is split across three RDF catalogs:
  `web/data/images.ttl` (media — `ph:StillImage`/`ph:MotionImage` triples;
  was `uploads.ttl` pre-split), `web/data/identities.ttl` (people —
  `schema:Person`, the single source of truth), and `web/data/tours.ttl`
  (tours + associations + route refs), plus
  `web/photos/<phash>/{original,large,thumb}.*` (image variants).
  `web/data/data_graphs.ttl` is a VoID manifest the frontend still follows,
  but the backend no longer mutates it — the dump list is fixed
  (`CATALOG_DUMPS = tours.ttl + images.ttl + identities.ttl`) and
  `/data/data_graphs.ttl` is served from a static shim (`DATA_GRAPHS_SHIM`).
  (a one-shot migration — removed, see git history — carved
  `uploads.ttl`→`images.ttl`+`identities.ttl` and re-typed the media classes;
  `uploads.ttl` is now obsolete — and `GET /data/uploads.ttl` is a hard 404:
  a stale July-2026 copy left in the bucket still carried media deleted
  later, GPS included, and was publicly served until v425.)
  `mdhtml.py` (Markdown → HTML do subconjunto que o backend escreve — é o
  que põe o conteúdo de cada página no HTML pra quem não roda JS; ver
  "Conteúdo sem JavaScript"; está no `COPY` do Dockerfile por nome),
  `phidro.plist` (launchd), `requirements.txt`, `README.md`. Runs locally
  (macOS/Linux) or on Cloud Run. (Was `backend/pi/` — the Raspberry Pi
  deploy was retired; the systemd unit + `pi-deploy.sh` were removed.)
- The active SHACL `shapes.ttl` and `ontology.ttl` live alongside the data
  in `web/data/`; the backend lazily loads them (bucket-first, container
  copy as fallback) on first validation — a warm-up thread at boot
  (`_warm_caches`, opt-out `PHIDRO_NO_WARMUP=1`) does it in parallel with the
  first request so nobody pays imports + catalog parse on the first upload —
  see `_load_validator` in `backend/main.py`. The former top-level `ontology/`
  dir (v1.1 `pedalhidrografico.ttl` +
  JSON-LD context) was removed — git history is the only reference.
- `scripts/` — `build-routes.py` (**full rebuild** of `routes.json` from
  `web/data/tours.ttl` + RideWithGPS — NOT the normal path: the backend keeps
  `routes.json` incrementally on every Tour CRUD; this is for bake/recovery
  only, then push via `deploy-cloudrun.sh --state`), `migrar-rwgps.py` (rotas do
  RideWithGPS → rotas salvas do amora, pela API), `build-clips.py`
  (re-encodes raw videos in `web/clips/raw/` to 360p/720p mp4 + `.m4a` audio +
  thumbnail and writes the triples directly into `web/data/uploads.ttl` as
  `ph:Video` — local **batch** tool; the one remaining local catalog-writer,
  push via `deploy-cloudrun.sh --state-only`), `deploy-cloudrun.sh` (Cloud Run
  deploy + `--state` flag to sync
  mutable state; also enables bucket Object Versioning + a lifecycle rule
  idempotently — see Conventions), `pull-cloudrun.sh` (pull mutable state from
  the GCS bucket back to local), `state-history.sh` (list/diff/restore prior
  GCS object generations of a state file — the recovery UX on top of Object
  Versioning), `sync-guard.sh` (anti-clobber guard sourced by
  deploy/pull-cloudrun — see Conventions), `dev-cloudrun.sh` (run the Cloud
  Run image locally; by DEFAULT in `--hosted-data` mode — `STORAGE_BACKEND=gcs`
  against the PRODUCTION `phidro-state` bucket via the machine's gcloud ADC,
  with `PUBLIC_BASE_URL` pinned to production so tour edits don't bake
  localhost URLs (the PH/96 gotcha) and a best-effort `POST /reload` to
  production on exit (its in-memory caches don't see out-of-band bucket
  writes); `--local-data` keeps state in the repo files, the old behavior —
  the `deploy-amora.sh` / `pull-amora.sh` /
  `push-clips.sh` / `gcloud-ssh-rsync.sh` / `pi-deploy.sh` family for the
  old GCE VM and Raspberry Pi deploys was removed; amora is Cloud Run now),
  `build-viario.py` (data-prep, not runtime: builds the road-network
  **FlatGeobuf** `south-america-viario.fgb` from Geofabrik's
  `south-america-latest.osm.pbf` (~4 GB, cached in `ignore/`) via
  `osmium tags-filter w/highway` + `ogr2ogr -f FlatGeobuf` with a
  script-written minimal osmconf that promotes `VIARIO_COLUMNS` to
  real columns (raw OSM values — the client normalizes): `bridge`/`tunnel`/
  `layer` for routing, and `highway`/`bicycle`/`cycleway*` for Simujaules' "leave
  out main roads without cycling infrastructure" (its `lib/road-filter.js` uses
  the values of `CYCLEWAY_LANE_VALUES`: change both or neither); `--water` emits two
  more FGBs (`south-america-water-areas.fgb` polygons +
  `south-america-water-rivers.fgb` river lines; FGB is single-layer);
  **`--layers`** emits the two MAP-LAYER FGBs that replaced Overpass —
  `south-america-hidro.fgb` (`waterway=*` + `natural=ridge` lines, with
  `tunnel`/`name`) for "Morros e Águas" and `south-america-cicloinfra.fgb`
  for "Cicloinfra OSM" (the collective's own cycle network —
  `cycle_network=BR:PedalHidrografico` relations, drawn over "Morros e Águas"
  — was DROPPED in v421: amora no longer builds, publishes or draws it);
  **`--sea`** emits `world-sea.fgb`, the ocean as POLYGONS for the whole world
  (~1.3 GB, ~53k features) — NOT from the Geofabrik extract but from
  osmdata.openstreetmap.de's "water polygons" (osmcoastline's closed,
  tile-split product of OSM's `natural=coastline`; the tiles OVERLAP by
  0.001°, so a rasteriser must fill each feature as its own body), just
  converted with one `ogr2ogr`; it needs neither the pbf nor osmium, so
  `--no-viario --sea` runs alone. Its consumer is Simujaules' water mask
  (`WATER_SEA_FGB_URL`): the two `--water` FGBs carry no sea, and FABDEM
  stores the sea as valid 0 m terrain;
  **`--no-viario`** skips the expensive 4.5 GB viário build and is what the
  weekly CI job runs. **The browser reads the `.fgb` from R2**, not GCS:
  `https://fabdem.pedalhidrografi.co/viario/<name>.fgb` (the cameratopo
  FABDEM R2 bucket `fabdem`; CORS open for GET/HEAD, Range works). R2 has no
  download fees — via `telhas.pedalhidrografi.co` (Cloudflare → GCS, files over
  its 512 MB cache limit) every byte the reader range-requested was paid GCS
  egress (22 Sep 2026: ~10 GiB in 40 min testing the viário layer). CI publishes
  to BOTH (`build-fgb.yml`: GCS, then an R2 mirror via the `R2_*` repo secrets
  — missing secrets = warning, R2 goes stale); the backend (`_OG_HIDRO_FGB`)
  keeps reading GCS (same region, free). The small `sampa-viario-graph.bin`
  stays on telhas (Cloudflare caches it). Two gotchas baked into the script: GDAL **sanitizes
  `cycleway:left` → `cycleway_left`** (that's the name in `-select`, in
  `-where`, and in `props.*` on the client), and `osmium tags-filter` is a
  UNION with no value regex — so cicloinfra pre-filters a cheap superset and
  the exact predicate lives in ogr2ogr's `-where`. All of it —
  feeding the browser's "Menor energia pelo viário" fallback routing and
  terrain-mode water/corridors/portals via **HTTP range requests** against
  FGB's packed Hilbert R-tree (only the bbox's bytes are fetched — that's
  what made continent-wide coverage viable vs the old full-download ~125 MB
  SP-only gpkg); `--graph`/`--graph-only` additionally bakes
  `sampa-viario-graph.bin`, the binary CSR graph with per-node elevations
  (SP DEM ~5 m where covered, FABDEM elsewhere, via /vsicurl) and
  bridge/tunnel decks flattened — the PRIMARY road-routing source the app
  downloads (~33 MB gzipped), still clipped to the SP `GRAPH_BBOX` (DEM
  coverage rules; read from the FGB via the GDAL Python bindings).
  **Elevations get the σ map treatment** (`--graph-sigma`, default 30 m =
  app.js's `demSmoothSigmaM`) over the FUSED mosaic before per-node
  sampling — the baked graph used to be the one routing consumer reading RAW
  relief, and the sub-cell noise inflated h₊ (a flat 5.5 km stretch priced
  110 kJ raw vs 79 kJ treated, against a 66 kJ route-level estimate). The
  fuse also drops SP-DEM cells disagreeing with FABDEM by >100 m
  (`SRC_DISAGREE_MAX_M`): that DEM records ~95k holes as *0 m*, and the old
  bake sampled them straight (production had nodes at 0.2 m inside São
  Paulo). `--graph-src` accepts a `/vsicurl/https://…`, so a re-bake needs
  no 4.5 GB FGB download — the index serves just the bbox. Upload:
  `gcloud storage cp --cache-control="public,max-age=86400" ignore/*.fgb
  gs://telhas/viario/` — **never `-Z` on the .fgb**: `Content-Encoding:
  gzip` breaks GCS range requests, which the client depends on; the graph
  bin keeps `-Z` (`gcloud storage cp -Z ignore/sampa-viario-graph.bin
  gs://telhas/viario/`, downloaded whole). Producer for the consumer
  described under `lib/graph-engine.js` above),
  `migrate-fabdem-r2.py` (migração one-shot do `fabdem/` de `gs://telhas`
  pro R2 da Cloudflare SEM egress do GCS: re-baixa o upstream FABDEM V1-2
  de Bristol em zips 10°×10° via aria2 segmentado (Bristol throttla
  ~0,5 MB/s POR CONEXÃO; 16× escala quase linear) e re-aplica a conversão
  que gerou o espelho — o `fabdem/` do GCS NÃO é o upstream verbatim, é
  **COG** (LZW, blocos 512, overviews 1800/900/450, dos quais o zoom baixo
  do cameratopo depende) — e sobe via rclone pro bucket `fabdem`. Contrato =
  `ignore/fabdem-migration/manifest.tsv` (listagem do espelho); retomável
  (pula o que já está no R2), blocos da América do Sul primeiro, guard de
  disco (a máquina tinha ~14 GB livres — processa 1 zip por vez). `--verify`
  fecha a paridade por NOME (tamanhos divergem por construção); tiles sem
  upstream vão pra `missing-upstream.txt` (cobertos pelo `--egress-fallback`,
  o plano B pago ~US$0,12/GB). Consumidores a repontar depois (Fase 3):
  `web/app.js` `FABDEM_BASE_URL`, `scripts/build-viario.py` `FABDEM_BASE`,
  `cameratopo/render.py`, `quilojaules/app.js`),
  `build-enchente.py` (data-prep: assa `web/geo/enchente-1929.geojson`, a
  camada "Enchente de 1929 (cota 724 m)" — banheira sobre o relevo ATUAL
  (mosaico DEM de SP + FABDEM, mesma fusão/guarda de buracos do
  `build-viario.py`), só as componentes conexas às sementes nas calhas do
  Tietê/Pinheiros/Tamanduateí, cortada a jusante de Barueri (`--west`);
  `pip install rasterio numpy scipy shapely`, ~15 s; re-rodar e commitar o
  GeoJSON — ele vai no container, não no bucket),
  `audit-captura.py` (**o motor da auditoria de captura** — cruza
  `tours.ttl` + `images.ttl` + o acervo do Drive e diz, por passeio, o que
  falta nos três funis; `--sync` grava os passes de coleta via
  `POST /upload-tour mode=patch`, `--slug-map` emite
  `scripts/whatsapp-slug-map.json` pra revisão humana. Lê o Drive em modo
  SOMENTE-LEITURA e só metadados — os arquivos são stubs do Google Drive e
  abrir um força download; ler os 8 mil puxaria ~13 GiB. A varredura
  (`ler_acervo`, compartilhada com as duas ingestões) conta a mídia das
  subpastas `midia*/` E a mídia solta na raiz da pasta do passeio quando o
  arquivo tem NOME de mídia — do WhatsApp ou de câmera (`_midia_solta`); o
  resto da raiz é arte do chamado. Pasta↔passeio casa por DATA (±1 dia).
  Ver `docs/CAPTURA.md`),
  `import-activities-censo.py` (importa `ph:linkActivity` da planilha do censo,
  casando por URL da rota → data exata → data ±1; NUNCA por número de edição,
  que colide),
  `backfill-activities.py` (deriva saída/chegada/movimento/energia medida a
  partir da gravação GPS — **atenção: a gravação inclui o trajeto de casa até
  o ponto de encontro; a janela do passeio é um SUBCONJUNTO dela.** No PH/81 a
  gravação inteira dá 927 kJ contra os 328 kJ reais do pedal),
  `ingest-drive.py` (fase 1 da ingestão do acervo: só os originais com
  EXIF/GPS — os 2 achados críticos da revisão de 07/2026 foram corrigidos em
  09/2026: GPS 0/0 é rejeitado (`gps_valido`) e large/thumb saem convertidos
  pra sRGB (`para_srgb`, sem copiar o ICC de volta); dedup só contra fotos;
  rede com certifi + UA próprio), `ingest-whatsapp.py` (**fase 2**: os
  ~6.400 JPEGs + ~1.300 MP4s do WhatsApp, sem EXIF — entram como
  `ph:StillImage` SEM `ph:GeoreferencedImage` (nunca viram marcador),
  `dcterms:date` = o DIA do passeio como `xsd:date` — só o dia, sem hora
  inventada (ver "Data de mídia tem três estados" em Conventions),
  `schema:datePublished` = carimbo de compartilhamento do nome do arquivo,
  `schema:creditText` = slug cru de quem compartilhou (join via
  `schema:alternateName`, como o `ph:sweepContributor`), e
  `pav:providedBy` + `prov:wasAttributedTo` só quando o
  `whatsapp-slug-map.json` resolve a pessoa; vídeos (`--videos`) via ffmpeg —
  vhash de 8 quadros como o form, audio.webm + 360p.webm + thumb, sem 720p;
  rode a fase 1 ANTES: a cópia do zap deduplica contra o original por Hamming
  e a versão com GPS vence). **Os dois pré-baixam os stubs do Drive em
  paralelo** (`prewarm`, 32 threads): lidos um a um materializam a ~250 KB/s
  (latência por arquivo), em paralelo ~5× mais; `ingest-whatsapp` pré-baixa
  em lotes de 256),
  `media_ledger.py` (**o livro-razão da sincronização** — pra cada arquivo de
  origem, o que foi feito dele: `status` responde "o amora reflete o acervo?"
  por pasta, `semear` monta as lápides do que foi apagado antes de o livro
  existir, `retidos`/`liberar`/`excluir` resolvem o que ficou retido; as duas
  ingestões gravam nele. Ver "Livro-razão" em Conventions),
  `sync-photos.py` (**Fotos da Apple → amora**, só leitura na biblioteca:
  `candidatas` lista por passeio as fotos na JANELA dele (de 1 h antes da
  saída ou do horário anunciado até 3 h depois da chegada) com câmera no EXIF, agrupadas pela distância à rota (`routes.json`);
  `revisar --passeio X` sobe uma folha de contato SÓ em 127.0.0.1 (clique =
  sobe / não sobe; decisões em `.sync-state/photos-review.jsonl`); `enviar`
  baixa do iCloud uma a uma e sobe o aprovado pelo mesmo caminho de dedup /
  substituição / lápide das ingestões do Drive, com chave `photos:<uuid>` no
  livro. Três coisas aprovam uma foto, nesta ordem: a revisão; um álbum listado em
  `.sync-state/photos-albums.json` (o "Amora" é o do dia a dia); e a **regra
  do horário** (`janela_da_regra`, decisão do coletivo de 11/2026): foto com
  câmera no EXIF feita entre 1 h antes do horário ANUNCIADO (`dcterms:date`;
  se ele só tem o dia, a saída) e 3 h depois do FIM (`ph:arrivedAt`, senão o
  começo + `ph:totalDuration`) sobe sem revisão — passeio sem horário ou sem
  fim conhecido fica de fora (nada de duração inventada). Álbum e horário
  NUNCA aprovam a foto com GPS LONGE da rota (pode ser de casa; pede um "sim"
  explícito na folha), o horário também não aprova GPS em passeio sem rota, e
  a de álbum que não cai na janela de passeio nenhum pede um "sim"
  (`revisar --sem-passeio`). Autoria pela
  CÂMERA (`.sync-state/photos-cameras.json`; sem câmera no EXIF = sem
  autoria), quem subiu = a dona da biblioteca; foto editada no Fotos sobe na
  versão EDITADA. A comparação com o amora na listagem usa o pHash da PRÉVIA
  local (os originais moram no iCloud); o hash que vale é o do arquivo
  baixado. Gotchas: precisa de osxphotos ≥ 0.78; o download é pelo app Fotos
  (AppleScript — `use_photos_export`), que tem que estar ABERTO NORMALMENTE
  (lançado sem janela por um script ele trava e todo AppleEvent dá timeout);
  PhotoKit não funciona a partir do VS Code (o app não declara uso do Fotos e
  o macOS nega sem perguntar). Vídeos sobem pelo caminho de vídeo do
  `ingest-whatsapp.py` (vhash, 360p, hora e GPS do arquivo)),
  `georef-tracks.py` (**posicionar pela HORA**: mídia com hora de verdade
  (`xsd:dateTime`) e SEM coordenada ganha a posição da gravação GPS do passeio
  naquele instante, marcada `ph:coordinateSource ph:interpolatedFromTrack`;
  dry-run por padrão, `--apply` grava via `/update-image|video` (patch),
  `--desfazer --passeio X` tira só as interpoladas, `--ajuste SEG` corrige
  relógio de câmera, `--hora` é o caminho inverso (hora ESTIMADA pra mídia
  posicionada à mão — ver Conventions). A gravação é um trip do RideWithGPS da conta de quem
  mantém o acervo (os Strava do catálogo são quase todos de outras pessoas —
  inacessíveis), escolhido por cobrir ≥ 60 % da janela saída…chegada E por
  seguir a rota planejada (mediana rastro→rota ≤ 200 m — a escolha é pelo
  horário, e em 4 de 75 passeios a gravação era de outra coisa), CORTADO
  nessa janela (± 10 min — fora dela é o caminho de casa de uma pessoa só) e
  guardado só em `ignore/tracks/`: nada do rastro é publicado. Só preenche o
  que está vazio; buraco > 3 min na gravação não é atravessado; passeio sem
  `ph:departedAt`/`ph:arrivedAt` fica de fora. Gotcha: a listagem
  `/users/<id>/trips.json` hoje devolve a conta inteira numa LISTA (o
  `listar_trips` do `backfill-activities.py` ainda espera `{results}` e
  quebra), e `departed_at` vem ora ISO, ora número),
  `check-nojs.py` (confere que o conteúdo de cada tipo de página chega no
  HTML sem JavaScript — ver "Conteúdo sem JavaScript"),
  `build-mosaic.py` (experimento de arte: mosaico das mídias da galeria sobre
  São Paulo — cada foto, pequena e na proporção dela, vai pra vaga livre mais
  perto do ATRATOR: a coordenada própria, senão um ponto sorteado na rota do
  passeio, senão perto de foto do mesmo passeio, senão numa rota qualquer; por
  baixo, a "Morros e Águas" do FGB, com o crédito do OSM escrito. Só leitura
  no servidor; miniaturas em `ignore/mosaic-cache/`, saída em `ignore/`.
  Padrão = ensaio de 5000 px com 1.500 sorteadas de até 100 px; `--count 0`
  = o acervo inteiro. A camada "Mosaico de fotos" do mapa NÃO usa este script
  — ela faz tudo no navegador; ver "Mosaico de fotos" em Key flows),
  `mock_location.sh` (empurra posições de
  teste da localização ao vivo pro backend — random walk, 1 ponto/3 s; bate no
  remoto amora por padrão, `--local` p/ 127.0.0.1:8080; curl não precisa de
  CORS), `exiftool_ph.config`. The one-shot migrations (`migrate-*.py`:
  bnodes→IRIs, catalog split, IRI host/slug moves, date offsets, …) and the
  legacy `build-photos.py` / `build-routes.mjs` / `gen-synthetic-rdf.py`
  were removed in 10/2026 once production showed none of the old patterns —
  git history has them if a restore ever reintroduces old data.
- `design/` + `test/` + `package.json` — a fonte dos tokens de design e dos ícones
  e as regras deles (`npm test`, zero dependências). Saem do container. Ver
  "Design tokens" em Conventions e `docs/DESIGN-VISUAL.md`.
- `docs/` — design-reference notes not loaded at runtime. `DESIGN.md`
  (RDF substrate / ontology design rationale), `ICON_DESIGN.md` (PWA
  icon decisions) and `CAPTURA.md` (**captura de dados**: os três funis
  — chamado / censo / mídia —, o passe de coleta `ph:MediaSweep`, o ritual
  semanal e o plano da fase 2 da ingestão do acervo). Excluded from the
  Cloud Run container.
- `capacitor/` — native iOS/Android shell (Capacitor) that wraps the SAME
  web app. `capacitor.config.json` points `server.url` at
  `https://amora.pedalhidrografi.co` (loads the published site —
  `location.origin` stays amora, so no CORS), with the
  `@capacitor-community/background-geolocation` plugin. The one thing it buys
  over the PWA: **Localização ao vivo keeps transmitting with the screen off /
  app backgrounded** (the background bridge lives in `web/app.js` —
  `window.phidroLivePush`). The second thing (Android today, iOS planned):
  the local plugin `capacitor/plugins/amora-upload/` — native gallery picker
  (the system DOCUMENT picker — the Photo Picker zeroes GPS; measured) + a background upload queue (WorkManager) that
  `/subir` uses when `AmoraUpload.info()` answers; contract and as-built notes
  in `docs/PLAN-native-upload.md`. Gotchas there: the bridge exists only in
  the MAIN frame (`/subir` in the app's iframe uses `parent.Capacitor`), picked
  files are read whole from `/_capacitor_file_…` (Capacitor's Range is broken;
  `sw.js` must not `respondWith` that path), and `web/` reaches every shell
  at once while native builds lag — keep the `apiVersion` gate.
  `run-ios.sh` / `run-android.sh` build+deploy to a
  physical device via `npx cap run` without opening Xcode/Android Studio;
  `npm run icons` regenerates app icon + splash from `assets/` via
  `@capacitor/assets`. `README.md`; `www/` is TRACKED (it's the `webDir`, and
  its `index.html` is the `server.errorPath` page — "Sem conexão com o Amora"
  with Tentar de novo); only `android/`, `ios/`, `node_modules/` and
  `package-lock.json` are gitignored. `run-ios.sh` re-applies the Info.plist
  keys (camera/Photos usage strings, WKAppBoundDomains, status bar…) on every
  run — use `--prepare` before building from Xcode; `WKAppBoundDomains` and
  `ios.limitsNavigationsToAppBoundDomains` must never be set one without the
  other. Gotchas: on iOS Capacitor loads errorPath on ANY failed or cancelled
  main-frame navigation (a same-origin URL that redirects to another host
  lands on the offline page), and a same-origin `<a download>` becomes a
  frame navigation in the shell (it killed live sharing) — popups use
  `dlLinkAttrs()`, exports use `saveFile()`. Edits to `web/` alone need NO
  native rebuild — the app loads the remote site (so iterate by deploying
  `web/`, not rebuilding); `capacitor/` changes do.
- `garmin/` — three Connect IQ (Monkey C) apps for the Edge 1040 and
  Forerunner 955, out of the container: `quilojaules/` (data field — the
  amora energy model live; `KjModel.mc` is mirrored line by line by
  `tools/kj_parity.mjs`, which checks it against the REAL `simulateRide`
  extracted from `web/app.js` — change both together, and keep its settings
  defaults equal to app.js's `DEFAULT_PARAMS`), `pessoas/` (data field —
  nearest live person; sharing is OFF by default and only runs with the
  activity timer on) and `amora/` (device app + glance — lists tours/routes,
  downloads the course as FIT, hands it to native navigation; pairing by a
  6-char code generated on the device). Backend side is `backend/garmin.py`
  (`/garmin/list`, `/garmin/item/<t|r>/<slug>`, `/garmin/course/<t|r>/<slug>.fit`,
  `POST /garmin/send`, `POST /garmin/live`; registered at the END of
  `main.py`, reads main's helpers by attribute) + `backend/fit_course.py`
  (dependency-free FIT course encoder) — both are in the Dockerfile's `COPY`
  by name; `garmin_queue.json` (the "enviadas por você" queue) is store
  state like `saved_routes.json`. The SW passes `/garmin/` straight to the
  network. `garmin/build.sh` builds all three for both devices (`-l 3`; needs
  `CIQ_SDK` + the device folders in `~/.Garmin/ConnectIQ/Devices/`). **Only
  Quilojaules has run, and only in the simulator**; nothing has run on a
  device yet — what is tested is in `garmin/README.md`.

## IRIs são dereferenciáveis (Linked Data) — esquema atual

**Todos os IRIs de instância + o vocabulário migraram pra
`https://id.pedalhidrografi.co/` e DEREFERENCIAM** (padrão httpRange-14). A
Cloudflare faz um 303 path-preserving de `id.pedalhidrografi.co/<path>` →
`amora.pedalhidrografi.co/<path>`, onde handlers Flask respondem por content
negotiation: `Accept: text/turtle` (ou `?format=ttl`) → as triples do recurso;
senão a página/documento humano. Esquema (prefixos usados nos TTLs e no código):

| Coisa | Prefixo | IRI | Resolver (amora) |
|---|---|---|---|
| Vocabulário | `ph:` | `…/terms#<Termo>` | `GET /terms` (turtle=ontology.ttl \| HTML doc) |
| Pessoa | `pes:` | `…/pessoas/<slug8>` | `GET /pessoas/<slug>` (turtle \| pessoas.html) |
| Passeio | `pas:` | `…/passeio/<slug8>` | `GET /passeio/<slug>` (turtle \| index SSR'ado servido NO path) — aceita também o **slug legível** (`schema:identifier`, mintado do título no save e IMUTÁVEL; slug8 com legível disponível 303a pra ele; `?tour=` e id numérico legado 303am pra cá). É a URL canônica dos links (compartilhar/sitemap/feed/memória); routes.json espelha em `entry.slug` |
| Edição de série | (IRI full) | `…/passeio/<ES>/<seq>` (ex.: `…/passeio/BP/4`) | `GET /passeio/<es>/<seq>` (turtle \| 303 pro passeio) |
| Série | `ser:` | `…/serie/<ES>` (PH/BT/BP/S/SESC) | `GET /serie/<es>` (turtle=série+edições \| HTML gerada, edições mais recentes primeiro, linkando pro passeio) |
| Mídia | `med:` | `…/midia/<hash16>` (opaco — foto OU vídeo) | `GET /midia/<hash>` (turtle \| a galeria servida NO path, com a ficha da mídia no HTML) |
| Lista/álbum | `lst:` | `…/listas/<slug>` | `GET /listas/<slug>` (turtle \| 303 `/imagens/lista/<slug>`, o álbum na galeria) |
| Envio (ph:Upload) | `env:` | `…/envio/<ts>` | (sem resolver; provenance interna) |

Invariantes: o hash é a IDENTIDADE da mídia e o localname do IRI é ele SOZINHO
(`med:<hash16>`, opaco — sem discriminador image_/video_; uniforme com pessoas/
passeios). O TIPO (foto/vídeo) vem SEMPRE da CLASSE `ph:StillImage`/
`ph:MotionImage`, nunca do IRI; os blobs `photos/<phash>/…` e a dedup dependem do
hash. Como phash e vhash compartilham o espaço de 16 hex, o backend tem uma
GUARDA cross-type no upload: rejeita um phash que já existe como vídeo (e
vice-versa), senão os dois virariam o mesmo IRI. Links de compartilhamento
antigos (`?p=`/`?pick=image_<hash>`) e `/midia/image_<hash>` seguem funcionando
(o prefixo é tirado na leitura). Nós derivados mantêm o sufixo
`_` (`pas:<slug>_route`, `med:image_<ph>_geo|_hash`) — o purge do backend é
aritmética de prefixo `str(root)+"_"`, agnóstica ao formato do IRI. Slug =
Crockford base32 (`0123456789abcdefghjkmnpqrstvwxyz`, 8 chars) pra pessoas e
passeios; validador de tour REJEITA `_` (colidiria com o nó derivado). Séries e
edições são chaves naturais (edição = `…/passeio/<ES>/<seq>`, realizada por
EXATAMENTE um passeio — colisão de numeração vira edição distinta, ex.: `BP/3-5`;
SHACL `ph:SeriesEditionShape` impõe isso).

**`phd:` = `https://pedalhidrografi.co/data/` (host ANTIGO) ainda aparece:** só em
`ph:capturedDuring`→`pas:` (migrado), nos IRIs derivados como convenção, e em
menções históricas nos comentários deste arquivo — onde o texto abaixo diz
`phd:image_`/`phd:video_`/`phd:tour_`/`phd:assoc_`, leia `med:<hash>` (foto E
vídeo)/`pas:<slug>`/`<…/passeio/<ES>/<seq>>`. `phd:org_` (organizadores) NÃO
migrou (fora de escopo). A migração foi feita por scripts idempotentes (já
removidos — ver git history), com `web/data/tour-iri-map.json` (id-numérico
antigo ↔ slug) baked no container.

**Continuidade de deep link + gotcha da Cloudflare.** Links antigos
`?tour=<id-numérico>` são preservados: o worker da Cloudflare que fronteia amora
reescreve `/` → `/index.html` ANTES de chegar na origem, então `index()` está
registrado em `@app.get("/")` E `@app.get("/index.html")` — senão o SSR por
passeio e o 303 de alias (`?tour=<numid>` → `?tour=<slug>`, via
`_tour_iri_map`/`_legacy_tour_iri`) não rodariam via amora. `app.js` também
resolve o alias no cliente (busca `/data/tour-iri-map.json` sob demanda) como
defesa. Guid do feed emite o IRI legado `phd:tour_<numid>` pra passeios migrados
(RSS estável). Resolvers path-based não sofrem com o strip de query (só `?query=`
era afetado; paths sempre chegam). **Só `amora.pedalhidrografi.co/?query=` era
afetado — os IRIs `id.…/<path>` sempre preservam.**

**Markdown pra agentes (3ª representação) + descoberta.** Toda página HTML
negocia também Markdown: `Accept: text/markdown` (ou `?format=md`) devolve a
mesma URL em Markdown limpo. `_negotiated_format()` é o ÚNICO negociador
(`ttl`|`md`|`html`; `_wants_turtle`/`_wants_markdown` são atalhos) e
`_markdown_response()` monta a resposta (`text/markdown`, `x-markdown-tokens`
estimado a ~4 chars/token, `Content-Signal` — env `CONTENT_SIGNAL`, default
igual ao do "Markdown for Agents" da Cloudflare, vazio desliga — e
`Vary: Accept`). Renderers: home = `llms.txt` + passeios recentes
(`_render_home_markdown`); passeio (`_render_tour_markdown`, fatos via
`_tour_facts`, compartilhados com o SSR HTML); Memória
(`_build_memoria_markdown`, cache por digest como o HTML); série
(`_series_rows` alimenta HTML e MD), pessoa, mídia, lista (os três leem o
`_load_catalog()` cacheado), `/terms` (`_terms_model` alimenta HTML e MD);
qualquer outro `.html` estático vira um resumo — título + descrição +
ponteiros pros dados (`_html_shell_markdown`). HTML segue o default: `*/*` e
`text/html` caem nele; só um Accept que PREFERE markdown/turtle sai dele.
**`Vary: Accept` só vai em resposta GERADA** (`_negotiated()`), nunca nos
estáticos que o SW pré-cacheia (index/pessoas/imagens.html): o Cache API
compara o Accept do request guardado (addAll por string, sem Accept) com o de
navegação, e o shell offline pararia de casar. Descoberta (RFC 8288/9727): o
`after_request _discovery_links` põe um `Link` em toda resposta 200
HTML/Markdown — `api-catalog` → `/.well-known/api-catalog` (linkset JSON
gerado, `api_catalog()`), `service-desc` → `web/openapi.json` (**mantido à
mão** — atualizar quando um endpoint de leitura mudar), `service-doc` →
`llms.txt`, `describedby` → o manifesto VoID, `alternate` → o feed. Gotcha
Cloudflare: se uma cache rule cachear o HTML de `/` ignorando o Accept, um
agente pode receber o HTML cacheado — ou bypassar o cache pra
`Accept: text/markdown`, ou ligar o "Markdown for Agents" da zona (coexiste:
a CF só converte HTML e passa o `text/markdown` da origem intacto).

**Conteúdo sem JavaScript (v443) — o HTML de toda URL pública carrega o
conteúdo dela.** Crawlers de busca, bots de preview e os leitores de página dos
LLMs pedem `text/html` (não Markdown) e não rodam JS: recebiam o esqueleto do
app ("Carregando…") e reclamavam que o acervo estava "atrás de JavaScript".
Agora **cada página tem UM renderer de conteúdo, em Markdown** (os
`_render_*_markdown` de `main.py`), que sai de dois jeitos: cru em
`Accept: text/markdown`, e convertido por `backend/mdhtml.py` num
`<article class="ssr-content">` injetado no shell (`_ssr_article` /
`_ssr_inject`, no lugar do marcador `<!-- SSR:CONTENT -->`). O que o agente lê
em Markdown é o que o crawler lê em HTML — página nova = escrever o Markdown
e chamar esses dois; não escrever HTML de conteúdo à mão. Cobertura: `/`
(apresentação + passeios recentes, séries, álbuns, rotas salvas —
`_home_sections_md`), `/passeio/<slug>` (narrativa, ficha, faixa de fotos),
`/midia/<hash>` (agora **200**, a galeria servida no path — era 303; imagem,
ficha, JSON-LD ImageObject/VideoObject), `/imagens/lista/<slug>[/<n>]`
(o álbum, na ordem de `_album_sequence`, JSON-LD ImageGallery),
`/imagens/passeio/<slug>` (as mídias do passeio), `/imagens.html`
(índice: álbuns + mídias por passeio; `?pick=<hash>` = a ficha da mídia),
`/pessoas.html` e `/pessoas/<slug>` (JSON-LD ProfilePage), `/censo.html`
(tabela de métricas por passeio), `/route/<slug>` (ficha da rota; perdeu o
`<meta refresh>` — só o script redireciona, então quem não roda JS fica e lê).
`/memoria`, `/serie/<es>` e `/terms` já eram HTML gerado. **`/camadas`** (o que o
painel de camadas oferece, com os mapas históricos e os endereços das telhas —
`_LAYERS_MD`, texto à mão que ESPELHA `LAYER_GROUPS`/`OVERLAY_LAYERS` do app.js:
mudou lá, mude aqui) e **`/rotas`** (índice de todas as rotas salvas, as mesmas
linhas da home) são páginas próprias, fora do shell (`_doc_page`); `/layers` e
`/routes` fazem 301 pra elas. As duas estão no sitemap; as `/route/<slug>` NÃO —
o `location.replace` delas é um redirect pra home pra quem renderiza JS. Regras:
- **Segurança:** o catálogo é escrito sem auth e os renderers interpolam o
  texto dele cru. `mdhtml` escapa TUDO e só deixa virar link/imagem URL
  relativa ou `http(s)`/`mailto` (`safe_url`); rótulo de link ou célula de
  tabela com texto do catálogo passa por `_md_label`. HTML de conteúdo escrito
  fora do `mdhtml` (Memória, feed) checa `mdhtml.safe_url` antes de um `href`.
  **No cliente o espelho é `safeUrl`** (`lib/utils.js`; o `memoria.html`, script
  clássico, tem a sua cópia): nas páginas vivas SEM CSP — pessoas, galeria,
  Memória — toda URL ou IRI do catálogo que vá num `href`/`src` passa por ela
  (links de pessoa, IRI de autora/passeio, rota, Instagram, arte). `escapeHtml`
  não resolve: `javascript:alert(1)` é uma URL válida e virava link clicável.
  Os três (`safe_url`, `safeUrl`, a cópia) decidem pelos MESMOS casos, em
  `test/safe-url-cases.json` — mude-os juntos. O `index.html` tem CSP, que já
  barra `javascript:`.
- **Páginas quentes nunca esperam o catálogo.** Refazer o snapshot
  (`_load_catalog()`) depois de uma gravação leva ~2,6 s (medido em 11/2026,
  167 mil triples). Home, passeio, galeria-índice, pessoas e censo leem só
  `_tours_graph()` e `_media_index()` — um resumo autocontido da mídia (totais,
  por passeio com a faixa de miniaturas pronta, álbuns, por pessoa) servido
  DESATUALIZADO enquanto uma thread o refaz. Não chamar `_load_catalog()`
  nesses caminhos. As páginas agregadas ainda passam por `_memo` (TTL 2 min).
- **`Vary: Accept` segue proibido nos shells que o SW pré-cacheia** — `/`,
  `/imagens.html`, `/pessoas.html`, `/censo.html` agora são respostas GERADAS,
  mas saem por `_conditional` (ETag, sem Vary); só as servidas em paths
  (`/passeio/…`, `/midia/…`, `/pessoas/<slug>`…) usam `_negotiated`.
- **O precache do SW guarda a resposta da home** (com o bloco dela). Por isso
  no `index.html` o bloco tem sempre `id="tour-article"` — o que o app.js,
  inclusive um velho no cache HTTP, já tira do fluxo antes do `L.map` — e um
  `data-ssr`: `"tour"` pode virar folha (`showSsrTourArticle`), `"home"` é
  removido no boot (senão a home apareceria como "o passeio" num
  `/passeio/<slug>` sem rota servido pelo shell). No HTML o bloco vem no TOPO
  do `<body>` (quem lê em ordem chega no conteúdo antes do chrome do app); na
  tela continua na 3ª linha do grid.
- **Páginas de iframe (`imagens`/`pessoas`/`censo.html`):** um script inline
  no `<head>` põe `.js` no `<html>` e `.js #ssr-content { display: none }` — com
  JS o bloco nunca aparece (nada muda na tela, nem no shell Capacitor, que não
  tem SW e recebe o HTML do servidor a cada abertura); a página o remove ao
  montar a versão viva e, se a carga falhar, tira o `.js` (fica o conteúdo do
  servidor). O "Carregando…" inicial dessas páginas e do `#routes-status` é
  conteúdo gerado por CSS (`:empty::before`), não texto do HTML.
- **`noindex` não mudou:** galeria, pessoas e censo seguem `noindex` (decisão
  anterior) e fora do sitemap, que ganhou só `/serie/<es>` e `/terms`; o
  `robots.txt` segue com `Disallow: /photos/`. O conteúdo no HTML é pra quem
  LÊ a página (LLMs, previews), não muda o que os buscadores indexam.
- Conferir: `python3 scripts/check-nojs.py [base-url]` (produção por padrão)
  pede uma URL de cada tipo como um crawler, tira `<script>/<style>` e exige
  que o texto que sobra seja o conteúdo — o título da representação Markdown,
  nenhum "Carregando…". `python3 test/test_mdhtml.py` testa o conversor
  (inclusive com texto hostil).

## Architecture

The app is fully static and works offline (service worker). It reads
pre-baked `routes.json` and resolves Turtle dumps via the manifest at
`web/data/data_graphs.ttl` (which currently lists `tours.ttl` and
`uploads.ttl`). When served by the backend (local or Cloud Run), uploads hit
`POST /upload-image` or `POST /upload-video` same-origin; on a static-only
host (CDN) the form is offline-friendly but uploads have nowhere to go.

**Photos and videos are described in RDF/Turtle** in the
`web/data/images.ttl` catalog. Both are subclasses of an **abstract base
`ph:Image`** ("mídia visual"), which carries the shared shape (date,
`schema:locationCreated`→`schema:GeoCoordinates`, `ph:capturedDuring`,
author, license, provider, `schema:isPartOf`) via `ph:VisualMediaShape`
(`sh:targetClass ph:Image`, applied to both subclasses through the
validator's `inference="rdfs"`). SHACL shapes live in `web/data/shapes.ttl`:

- `ph:StillImage` (foto; `rdfs:subClassOf ph:Image, schema:ImageObject`) —
  `phd:image_<phash16>` IRI; `phash` is a 64-bit perceptual hash (DCT-based,
  computed in the browser); near-duplicate uploads share an IRI and
  naturally cluster. `StillImageShape` adds the still-only constraints:
  bearing (`exif:gpsImgDirection`), focal (`exif:focalLengthIn35mmFilm`),
  `nfo:hasHash`, `ph:anonymized`, `ph:compressed`.
- `ph:MotionImage` (vídeo; `rdfs:subClassOf ph:Image, schema:VideoObject`) —
  `phd:video_<vhash16>` IRI; `vhash` is computed by sampling N=8
  evenly-spaced frames, taking each frame's pHash, and majority-voting per
  bit into a single 16-hex fingerprint. Doesn't inherit bearing/focal
  (which don't apply to video). `MotionImageShape` adds `schema:duration`,
  `ph:availableResolution` (`sh:in` of `audio/360p/480p/720p/1080p`),
  `ph:audio`, optional `ph:video360p` / `ph:video720p`, and
  `schema:thumbnail`. (Was `ph:Video`, renamed in the class-hierarchy
  refactor; the `phd:video_` IRI prefix is unchanged.)

**Nested nodes are minted IRIs, not blank nodes.** The `schema:GeoCoordinates`
(`schema:locationCreated`), `nfo:FileHash` (`nfo:hasHash`), and
`ph:RouteReference` (`ph:linkRoute`) sub-objects use deterministic IRIs derived
from the parent — `<parent>_geo`, `_hash`, `_route` (e.g.
`phd:image_<phash>_geo`, `phd:tour_1_route`). (`ph:energyEstimate` /
`ph:measuredEnergy` used to mint `_energy` / `_measured` `qudt:QuantityValue`
nodes too, but were **flattened to plain `xsd:decimal` kJ literals on the tour**
— the unit is implicit (kJ) and `ph:intensityClassification` was dropped, since
intensity is derivable from the kJ value by fixed bands and is computed in
readers.) The trailing `_` keeps siblings
distinct (`phd:tour_1` never prefix-matches `phd:tour_10`). This is what makes
deletion/merge trivial: purging a subject = removing `(subject, *, *)` plus the
`<subject>_*` derived IRIs (`_derived_subjects` / `_purge_subject` in
`backend/main.py`), with no blank-node-reachability walk. Both the TTL emitters
(`upload_images.html`, `upload_tour.html`, `backfill_tours.html`,
`scripts/build-clips.py`) and the validator's re-upload `exclude` set rely on
this prefix convention. (A one-shot migration, now removed, converted the
historical bnode data — git history holds both.)

Key flows:

- **OSM layers come from FlatGeobuf — there is NO Overpass.** "Morros e
  Águas" and "Cicloinfra OSM" used to live-query the Overpass API on every
  pan/zoom. They now range-request `south-america-hidro.fgb` /
  `south-america-cicloinfra.fgb` from the same host as the viário (R2), through
  one shared driver (`makeOsmFgbLayer` in `web/app.js`) whose only per-layer
  parts are `styleFor(props, detail)` / `tipFor(props)`. Notes:
  - **The layer id stays `osm-overpass`** even though Overpass is gone — it
    is the localStorage key for that layer's visibility/opacity, and
    renaming it would orphan every user's saved preference (same reasoning
    as the historical `useViarioGpkg` key).
  - **Gating is by bbox AREA, not zoom.** The old `zoom >= 13` rule existed
    to spare a shared public server; that reason died with Overpass. What
    still costs is bytes fetched + Leaflet render, and both scale with
    viewport area (which depends on screen size, not zoom level). So:
    `> OSM_FGB_MAX_BBOX_KM2` (8000) → don't query; `> OSM_FGB_FULL_BBOX_KM2`
    (1200) → `DETAIL_MAIN`, where `styleFor` returns **null** for the
    long tail (ditch/drain/stream, painted bike lanes) so only rivers,
    canals, ridges and segregated cycleways draw. `OSM_FGB_MAX_FEATURES`
    is the last-resort cap.
  - These layers call `streamFgbFeatures(url, bb, **false**)` — the third
    arg bypasses the shared 10-slot LRU, which they would otherwise fill
    with whole viewports of features (they re-query on every pan and
    re-render from scratch anyway; the *bytes* stay in the SW block cache
    below).
  - **"Viário OSM"** (`osm-viario`) is a third layer on the same driver:
    every `highway=*` from `south-america-viario.fgb`, white, by default **3 m
    of real width with NO px floor** (the collective's call — at zoom 12 it's a
    ~0.09 px veil only visible where streets are dense). Width and px floor are
    user settings (`settings.viario`, the row's ⋯ › Configurar, `#viario-modal`;
    `viarioLayer.restyle()` redraws without reloading). Only at zooms 10–11 is
    there a fixed floor (`VIARIO_FAR_MIN_PX`, 0.2 px), or the canvas draws
    nothing there. It's a `packed: true`
    source: `streamFgbPackedLines` projects each vertex straight into a
    `Float64Array` while the FGB streams (no GeoJSON/LatLng objects kept) and
    `PackedLinesLayer` draws them on its own `<canvas>` in one stroke
    (`pointer-events: none`; CSS-scaled during zoom animation, redrawn on
    `moveend`). L.polyline was ~400 MB of heap for a zoom-12 view (164k
    ways); packed is ~55 MB and redraws in ~40 ms. Density (Sé): ~300 ways
    and ~80 kB per km², ~50× the hidro — zoom 12 on a laptop = 37 MB, full
    HD = 62 MB; zoom 10 (the floor: `minZoom` instead of an area cap) = 87 MB
    on a phone, 143 MB on a laptop, 175 MB full HD — hence its own limits
    (`maxFeatures` 1.2 M; on touch 700 k). Above `fullKm2` (3200; touch 800 —
    zooms 10–11) there is no `DETAIL_MAIN`: everything comes, unpadded, with
    vertices thinned to half a px (`coarsePx`), and zooming in more than one
    level reloads. The driver hands `load(bb, {maxParts, isStale, tol})` so a
    superseded pan or the cap stops the DOWNLOAD, not just the result.
  - The driver's `show()` defers the first `refresh` to a microtask:
    `restoreLayerState()` runs mid-module, before `_flatgeobufPromise` /
    `VIARIO_FGB_URL` are initialized (TDZ — a persisted-on "Morros e Águas"
    used to boot with only the collective's network).
  - Rebuilt **weekly** by `.github/workflows/build-fgb.yml` (free: the repo
    is public). It reuses deploy.yml's keyless WIF and is inert until those
    repo vars exist. It runs `--no-viario --water --layers --sea`, so the 4.5 GB
    viário FGB and the baked graph are NOT in the weekly path —
    `workflow_dispatch` has a `viario` input for the FGB (it first copies the
    published one to `gs://telhas/viario/anterior/`, dated).
  - **The rest of the world** (Simujaules, and amora since v476 — the Viário OSM
    layer, "pelo viário" routing and the terrain mode's water and bridges):
    `scripts/build-mundo.py`, run monthly by `.github/workflows/build-mundo.yml`,
    one continent per job: `world-viario-<parte>.fgb`, `world-water-areas-…`,
    `world-water-rivers-…` (13 parts) and, by hand only, `world-population.fgb`
    (Kontur, CC BY 4.0). Published on R2 only (`scripts/publicar-r2.sh`, which
    refuses a file under half the published size). The `PARTES` boxes are also the
    table of Simujaules' `lib/cloud-files.js`, of which
    `web/lib/cloud-files.js` is a byte-for-byte COPY (re-sync by copying): change all
    together. In app.js the source is a KIND (`VIARIO_FGB`, `WATER_*_FGB`), not a URL:
    `forEachFgbFeature` opens every file that covers the bbox, one after the other, and
    skips the ways repeated in two parts (`featureKey`).
  - **The SW keeps a block cache of FGB range requests** (`FGB_CACHE =
    'phidro-fgb-blocks-v1'` in `web/sw.js`). Nothing else stores them: the
    Cache API refuses 206, Cloudflare BYPASSes (file too big for its cache —
    also true on the R2 host). **Files > 500 MB are published with
    `Cache-Control: private`** (CI, both GCS and R2): with `public`, Cloudflare
    TRIES to cache on every cold key — fetches the WHOLE file from the origin,
    ignoring Range, and answers 200 with 1.7–4.5 GB (on GCS that was paid egress
    of the full file, each time). `private` makes it pass the Range → 206 always,
    and Chrome's HTTP cache served ~0 ranges after a browser restart
    (measured). Each `Range` request is split into aligned 64 KB blocks
    stored as plain 200s under `<url>?__fgb=<etag>&b=<n>`; only missing
    blocks hit the network, as contiguous runs, deduped across parallel
    requests (`fgbInflight`). The file's ETag is IN THE KEY (generations
    never mix), revalidated every 24 h with a 1-byte range (changed → old
    blocks purged; with a stale meta a read waits at most 2.5 s for that
    revalidation, then serves the disk blocks — weak 4G used to hang the
    first read ~60 s; a failed revalidation retries after 5 min); offline it
    keeps serving the known version. FIFO budget
    of 4096 blocks (256 MB). The cache name is NOT versioned and is exempt
    from the activate cleanup — don't fold it into `VERSION`, or every deploy
    drops tens of MB of viário. Any failure falls back to plain network.
    **The SW is off on `localhost`/`127.0.0.1`** (app.js unregisters it and
    wipes caches for dev), so test the cache at `http://amora.localhost:8080`
    — Chrome treats `*.localhost` as secure and the dev check doesn't match
    it.
  - **"Morros e Águas" and "Cicloinfra OSM" cover South America only** (their
    files are built only for it); outside it those two layers are empty.
- **OpenInfraMap layers** (`oim-power`/`oim-water`/`oim-telecoms`/
  `oim-petroleum`): the OIM has NO raster tiles any more — only MVT at
  `openinframap.org/map/<tema>/{z}/{x}/{y}.pbf` (CORS open, max z17, 512 px
  tiles: the OIM tile z is Leaflet zoom z+1, hence `tileSize: 512` and the
  `coords.z - 1`). `OimLayer` (L.GridLayer) decodes them with the in-file
  `decodeMvt` (no dependency) and paints a canvas per tile with OIM's own
  palettes (`OIM_THEMES`, rule `z` = OIM zoom); overzoom past z17 redraws the
  parent tile scaled. Click-to-inspect re-hit-tests the decoded tile from the
  shared LRU (`oimHitTest` → `oimPopupHtml`) and ignores clicks on
  `.leaflet-interactive`/markers/popups and while `drawingMode`. The SW caches
  the host (RUNTIME_HOSTS) — it's a volunteer project, keep it polite.
- **Metrô e trens** (`metro-trens`): lines + stations read AT RUNTIME from
  `busao.bicisampa.info/data/{rail.geojson,rail-lines.json}` (repo
  `danlessa/bicibusaosampa`, regenerated weekly from OSM there; CORS open) —
  no copy in amora, so a schema change over there breaks this layer
  (`loadRail` reads `kind: track|station`, `ref`/`refs`, and per line
  `ref/name/operator/color/mode` + `bikeRules.summary`). Its live status
  (`/api/rail-status`) has NO CORS, so the popup shows only the written bike
  rule and links to busão. Stations only at zoom ≥ 12; colours from the data
  pass a hex-only filter (`railColor`) before going into a style attribute.
- **Ônibus com bicicleta** (`onibus-bici`): read AT RUNTIME from busão too —
  `data/bike-buses.json` + `emtu-seletivo.json` (`lines[].code`,
  `rules.summary`) and `data/bus-routes.geojson` + `emtu-routes.geojson`
  (LineString per direction: `code`, `name`, `headsign`). Only codes listed in
  the JSON are drawn. EMTU failing still leaves SPTrans. Busão's `lane` offset
  is not used, so lines sharing a street overlap.
- **Rotas salvas no Amora** (`saved-routes`): `GET /saved-routes?detail=1`
  (the Carregar modal's listing with `preview` resampled to ≤800 points, not
  80). `refreshSavedRoutesLayer` runs after save/delete.
- **Bicicletários / Paraciclos** (`bicicletarios`, `paraciclos`): read AT
  RUNTIME from busão too (`data/bike-parking.geojson`, OSM + GeoSampa via its
  `scripts/parking.mjs`; CORS open) — props `kind`/`access`/`name`/
  `operator`/`capacity`/`covered`/`hours`/`biometric`/`osm`. Open/closed,
  access labels and SP holidays come from busão's OWN modules, vendored
  VERBATIM in `web/lib/busao/` (`parking.js`, `schedule.js`, `time.js`,
  GPL-3.0, in `SHELL_ASSETS`): re-sync by copying the three from its
  `public/js/`, never edit them. Icons copy busão's (house = bicicletário,
  circle = paraciclo, colour = access now, bar = closed), recoloured each
  minute while on. Markers live in two NON-rotating panes (`bikeParkingBici`
  591 / `bikeParkingPara` 590, just under the photos) — so these rows are
  content layers, outside `DEFAULT_LAYER_ORDER`; only in-view markers are
  added, bicicletários from zoom 12 and paraciclos from 14, like busão.
- **Mosaico de fotos** (`mosaic`, desligada por padrão): uma amostra das
  mídias da galeria desenhada pequena sobre o mapa, cada uma perto do ATRATOR
  dela (coordenada própria → ponto sorteado na rota do passeio → perto de
  mídia do mesmo passeio com coordenada → ponto de uma rota qualquer).
  Experimento de arte: a posição é aproximada de propósito. **É tudo no
  navegador — sem backend, sem arquivo assado, sem passo de publicação**
  (decisão de 12/2026; uma versão com folhas de miniaturas assadas por script
  foi descartada):
  - `lib/mosaic-worker.js` (worker clássico, `importScripts` do `n3.min.js`)
    baixa e parseia `data/images.ttl` — o dump COMPLETO, não o `images-geo.ttl`
    (a maioria das mídias não tem coordenada) — e devolve hash, tipo,
    coordenada, passeio e miniatura de vídeo. As rotas vêm do `routes.json` que
    o app já tem (`routesReady`).
  - `lib/mosaic-layout.js` (puro, testado em `test/mosaic-layout.test.mjs`)
    sorteia a amostra e os atratores pelo hash (a mesma em toda visita;
    aumentar a amostra só acrescenta) e tem o encaixador incremental
    `createPacker` — espiral curta e depois busca por pedaços de 64×64 células
    que MARCA os pedaços onde um bloco daquele tamanho não cabe mais (sem isso
    o acervo inteiro a 100 px levava 80 s; com isso, 3 s).
  - `lib/mosaic.js` busca a `thumb.jpg` de cada mídia da amostra (é ali que se
    descobre a proporção — o catálogo não a tem), encolhe numa casa de 32 px
    de um atlas em memória e encaixa. As miniaturas chegam fora de ordem, mas
    o encaixe segue a ordem do sorteio (`commit`, em fatias de 8 ms), então o
    desenho final é determinístico. De longe desenha do atlas; de perto troca
    pela `thumb.jpg` das mais próximas do centro (teto por contagem e por
    bytes, menor no toque). Camada desligada cancela o que está em voo e solta
    tudo 30 s depois.
  - **Custo de rede:** ~13 kB por mídia. `settings.mosaic.sample` (padrão
    2.500 ≈ 30 MB; 0 = todas, > 130 MB e 10 mil requisições) e
    `settings.mosaic.maxDim` (lado maior em px no zoom 14, 5–100, padrão 20 —
    muda o tamanho da CÉLULA da grade, o lado maior tem sempre 12 células)
    ficam no Configurar da camada (`#mosaic-modal`); mudar um deles refaz só o encaixe (o
    atlas é reaproveitado). As miniaturas passam pelo cache de mídia do SW
    (FIFO de 3000 — um mosaico grande o renova inteiro).
  - **Mapa girado:** por padrão as fotos ficam DE PÉ (contra-giradas no
    desenho, redesenho a cada passo do giro; vizinhas se sobrepõem nos cantos
    e o toque vale pra de cima); `settings.mosaic.rotateWithMap` faz girarem
    junto. Desenho e `hitTest` mudam JUNTOS (os dois percorrem `order`).
  - `L.Layer` não tem `initialize`: camada própria (`L.Layer.extend`) precisa do seu,
    com `L.setOptions`, senão o `pane` se perde e ela cai no overlayPane, por cima da
    ordem das camadas (foi o caso do mosaico até a v499). Coberto por um mapa de fundo
    opaco (`mosaicBuriedAt`), o toque não abre a foto.
  - O canvas não recebe eventos: o toque é um `click` na CAPTURA do contêiner
    do mapa (`mosaicCtl.hitTest`) que abre a mídia na Galeria depois de
    `MOSAIC_OPEN_DELAY_MS` (um 2º clique cancela — o zoom de duplo clique
    segue valendo); ignora o editor de traçado, a Arte de anúncio, fim de
    arraste e marcadores/popups.
- **Onde comer** (`onde-comer`): places to eat read AT RUNTIME from the wiki
  page `pedalhidrografi.co/wiki/Onde_comer` through Kartographer's API
  (`prop=mapdata`, `origin=*`) — the wiki page is the single source, no copy
  in amora. Each place there is a `{{Lugar para comer}}`; `Módulo:Onde comer`
  (Lua) builds the features, and the property names are a CONTRACT with
  `comerPlaces`/`comerPopupHtml`. Deep link `/#comer=<id>`. The wiki-side
  sources (module, templates, the `MediaWiki:Common.js` that puts Topografia
  colorida on every Kartographer map and replaces its broken pins) are
  versioned in `docs/wiki/onde-comer/` — read its README before touching
  either side.
- **Display.** `web/app.js` fetches `./data/data_graphs.ttl`, follows each
  `void:dataDump` IRI to load the constituent graphs (currently `tours.ttl`
  and `uploads.ttl`), parses them with the bundled N3.js
  (`web/lib/n3.min.js`), and renders one Leaflet marker per `ph:Image`
  AND `ph:Video` (videos use the same `photoDivIcon` markup as photos with
  a red-orange border modifier `.photo-dot-video`; both participate in the
  same density-based clustering via `relaxPhotoMarkers`). GPS from
  `schema:locationCreated`, popup from triples. The **layer panel** is
  grouped: `LAYER_GROUPS` (next to `OVERLAY_LAYERS`) lists the seven
  collapsible `<details>` sections, and a layer that is in no group does not
  appear (a boot-time `console.error` catches it). Groups are presentation
  only — stacking is still `layerOrder`; "↕ Ordenar camadas" swaps the groups
  for the flat stack, moving the SAME row nodes: ▲/▼ arrows, or hold and drag
  (v500, `setupLayerDrag`: touch events, transforms only while dragging, the
  order is saved on drop; the `.layer-grip` handle skips the hold). Since
  v451 the panel opens CLOSED for whoever has no saved choice, starts with
  four **scenes** (see "Interface v451" in Conventions), shows the opacity
  slider only on the row being adjusted, and each row's extra actions
  (rotas / compartilhar / animação / enviar / configurar / apagar) live in a
  "⋯" menu (`.layer-more` → `openActionMenu`); per-layer visibility + opacity
  and each group's open state (`phidro:layerGroups`) persist across sessions.
  **Destacar no mapa** (a button of the ride sheet) draws a ~1.5×-thicker
  copy and materializes the **Rota destacada** layer (hidden until a
  highlight exists; its 🗑 clears it —
  `addRouteHighlight` / `clearRouteHighlight` / `setRouteHighlightRow`). In the
  trace editor **Carregar rota** (`#trace-load` while the trace is empty, else in
  the bar's ⋯) opens the load-route modal. The **Ajustes** modal (Mais › Ajustes; never
  call it "Configurações" in UI text) lets the user switch the photo source
  between the server (same-origin; persisted value `'server'`, legacy `'pi'`
  is migrated on load) and a local kit (ZIP file picker — stored in memory,
  image URLs become blob URLs). Import/export buttons live there, under
  "Avançado".
- **Upload (unified — images AND videos in one page).**
  `web/upload_images.html` accepts `image/*,video/*` via a single picker;
  each card detects media type from the file MIME and renders the
  appropriate body. Image cards: EXIF auto-fill, anonymize/compress
  toggles, three variants (`original`/`large`/`thumb`) POSTed to
  `/upload-image`. Video cards: trim sliders + steppers, GPS extraction
  from moov ISO 6709 atom, recording-date extraction from
  `com.apple.quicktime.creationdate` (ISO 8601 with TZ regex; falls back
  to mvhd binary uint32 seconds-since-1904), browser-side transcoding to
  webm/(vp9 or vp8)+opus 360p+720p with the **audio embedded in the video
  webm** (so the ghost-video player has sound on iOS Safari, which mutes
  `MediaElementAudioSourceNode` in some configs); a separate `audio.webm`
  (opus) is *also* emitted so the audio loop can play without downloading
  the full video. Thumbnail from frame ~5% in,
  per-card "Apenas áudio" toggle for audio-only clips, POSTed to
  `/upload-video`. Both flows share tour auto-detection (±2h/+12h window)
  and the Tom Select people picker with create-on-the-fly. pHash/vHash
  dedup prevents accidental re-uploads in the same batch AND against
  what's already on the server (catalog includes both hash sets at boot).
  `upload_videos.html` is a permanent redirect stub to
  `upload_images.html` for bookmarked URLs.
  **O vídeo é preparado em segundo plano e pré-enviado** (v400): o recorte
  é identificado por `clipParams(card).key` (início|fim|áudio-só|hd);
  `ensureProcessed` memoiza o processamento por key em `card.proc` (um
  `AbortController` cancela o de key diferente em voo) e a preparação
  ESPECULATIVA (`scheduleSpeculativeTranscode`, debounced) dispara na
  ativação do card e a cada `change` do recorte/checkboxes; ao terminar,
  `stageClip` sobe os blobs pra `POST /stage-video/<vhash>` e o Enviar manda
  só o TTL (`staged=1`) — 409 `staging-missing` faz o cliente reenviar com os
  blobs. `processClip` escolhe o motor: **WebCodecs** via a `mediabunny`
  vendorada (`lib/mediabunny.min.mjs`, MPL-2.0, import dinâmico; só quando o
  browser ENCODA VP9/VP8 + opus, ou H.264 no WebKit — ver "Vídeo no iPhone") →
  `transcodeClip`
  (MediaRecorder, passe único, tempo real) → sequencial. A miniatura sai do
  próprio passe (CanvasSink / canvas no primeiro quadro ≥ 5 % do recorte).
  **720p é opcional por card** (checkbox HD, default = não-touch, persistido
  em `phidro:uploadHd`); o TTL só emite `ph:video720p`/`"720p"` quando o blob
  existe — `app.js` já cai pro 360p. `?slow=1` força o MediaRecorder (debug).
  Testado headless (Chrome, `scratchpad/e2e.mjs`-style): clipe de 8 s
  preparado+pré-enviado em ~1,5 s, Enviar em 0,3 s.
  **Vídeo no iPhone, caminho rápido (v492).** Com `VideoEncoder` (iOS 16.4+)
  `fastTranscodeCodec` devolve `'avc'` e o `transcodeClipFast` gera MP4: vídeo
  no encoder H.264 do aparelho e áudio **copiado** (os pacotes AAC da câmera) —
  o `AudioEncoder` só existe no Safari 26, então nunca o exija aqui. O
  `shiftTolerance` da cópia é load-bearing: o AAC do iPhone começa antes do
  zero (priming). O 360p sai do 720p recém-feito, não do original (o 4K HEVC é
  decodificado uma vez só). Vídeo sem trilha (time-lapse) ganha áudio mudo
  (`silentAac`), porque `ph:audio` é obrigatório. Não toca mídia, logo não
  pede toque. O Chromium com H.264 exercita o caminho inteiro com `?mp4=1`.
  **Reserva (v416), quando ele falha ou não existe.** O MediaRecorder grava WebM quando pode, senão
  MP4 (H.264+AAC — o Safari antes do iOS 18.4 não tem writer WebM):
  `recorderFormats()`; cada arquivo E a referência dele no TTL são nomeados
  pelo contêiner REAL do blob (`clipFileName`: `.audio.webm|.m4a`,
  `.360p|.720p.webm|.mp4` — o /subir usa o mesmo). O backend
  (`_CLIP_VARIANTS`) tira o sufixo do NOME do arquivo enviado e o
  content-type dos BYTES (EBML × `ftyp`); `_clip_keys` cobre as 7 chaves
  possíveis. No WebKit sem WebCodecs completo não há preparo em segundo
  plano: a conversão parte do toque em Enviar/Enviar todas, que chama
  `blessMediaForGesture` SÍNCRONO (libera os `<video>` e um AudioContext pras
  conversões do lote inteiro — tocar com som exige gesto). No toque, preparo
  e pré-envio só depois de mexer no recorte/opções (ou já, pra clipe ≤ 20 s);
  com `saveData`, nada é pré-enviado. Orçamento por requisição
  `REQUEST_BODY_BUDGET` = 31 MiB (o Cloud Run em HTTP/1 recusa corpo > 32 MiB
  antes do Flask): `/stage-video` aceita QUALQUER subconjunto dos arquivos,
  então um clipe grande sobe em partes; um arquivo sozinho > 32 MiB pede
  recorte. Fechar a folha NÃO apaga os cards (ver o contrato
  `phidro-form-state` em Conventions). Hooks: `?mp4=1` (finge sem WebM),
  `?maxreq=<MiB>`. `.card { min-width: 0 }` é load-bearing no toque (os
  inputs de 16 px empurravam o card pra fora da faixa).
- **Validation.** `pyshacl` loads `web/data/shapes.ttl` +
  `web/data/ontology.ttl` once per process. The validator merges the
  incoming TTL with the ontology before checking — `pyshacl`'s `ont_graph`
  parameter does NOT expose ontology-declared instances (like
  `ph:rwgps a schema:Organization`) to `sh:class` checks, so manual
  merging is mandatory. See `docs/DESIGN.md` §2 for the
  full gotcha. `validate_image_ttl` and `validate_video_ttl` are siblings
  that each pin to their target class + IRI prefix. **The validation
  universe is scoped** (`_validation_universe`): fragment + ontology + only
  the `rdf:type` triples of the nodes the fragment references (what the
  shapes' `sh:class` checks need) — plus, for tours, the incoming
  `ph:inSeriesEdition` edges from OTHER tours (the SeriesEditionShape's
  "exactly one tour per edition" inverse-path count). Merging the whole
  catalog (~14k triples) cost ~1.3–1.6 s of rdfs closure + SHACL per save
  under `_validate_lock` — i.e. it serialized every upload; the scoped
  universe takes ~30 ms with byte-identical verdicts (violations AND
  warnings, parity-checked over every tour/video and 60 photos). If a shape
  ever needs OTHER catalog context (a new inverse path, a `sh:sparql`),
  extend `_validation_universe` — don't go back to merging the catalog.
- **Clips / Animação.** The "Animação" topbar button toggles both the
  marker spotlight pulse AND a ghost-video overlay (translucent `<video>`
  over the map). Clips come from the SAME parse as the photos
  (`buildModelFromQuads` → `lastModelClips` → `setClipsFromModel()` on every
  load, so `images-geo.ttl` is fetched once per boot; `loadClipsCatalog()` is
  effectively `loadPhotos`, and after `clipsCatalog = null` it forces a
  reload; the advanced-SPARQL N3 store is built on first use,
  `ensureMediaStore`) — files live under `./clips/`. Plays through
  clips in random order with a 5-state marker handoff (green intro →
  pulsing white → orange outro). Clips with `audioOnly: true` (no
  `ph:video360p`/`ph:video720p`) are skipped by the ghost-video player but
  still participate in the audio loop. An independent "Loop de áudio"
  plays the same clips' audio-only tracks with a longer crossfade for
  ambient use. Their settings are in the layer row's ⋯ › Configurar (`#clips-pane`,
  `#audio-pane`).
  **Audio on the iPhone:** WebKit locks `HTMLMediaElement.volume`, so the
  ghost video and both loop `<audio>` go through ONE AudioContext
  (MediaElementSource → GainNode) — that's what makes fades and the loop
  volume work. Those elements need `crossOrigin='anonymous'` (else the graph
  outputs silence); unlock on click/touchend/keydown (touchstart doesn't
  count in WebKit); `navigator.audioSession.type` is `'ambient'` while
  Animação or the loop is on (doesn't pause the user's music), `'auto'`
  otherwise. The ghost (and the spotlight) pause while a map-covering modal
  is open (`mapCoveredByModal()`, watching the `hidden` attribute of
  `MEDIA_MODAL_IDS`) or other media on the page plays.
- **Deletion.** `POST /delete-image/<phash>` and
  `POST /delete-video/<vhash>` purge the IRI's triples (plus its `<iri>_*`
  derived IRIs) from `uploads.ttl` AND delete the underlying blobs from the
  store. The frontend popups have a red-orange Excluir button gated by a
  `confirm()` dialog.
- **Localização ao vivo.** A camada "Pessoas ao vivo" (painel de camadas;
  ligada por default só p/ VER — nunca arranca transmitindo, por privacidade)
  faz polling de `GET /live-locations` e desenha cada pessoa: marcador
  `divIcon` com anel colorido + inicial + (opcional) seta de rumo, esmaecendo
  via `.is-stale` quando o fix envelhece. O rastro é uma linha ligando os
  fixes + pontos cujo tamanho reflete a `accuracy` de cada um (o slider da
  camada controla a opacidade dos pontos, `_liveBandOpacity`). Clicar numa
  pessoa abre um popup p/ ajustar cor/opacidade/esconder o histórico dela
  (persistido em `phidro:livePersonOverrides`). O ícone 📍 da linha abre um
  modal (apelido + retenção hh/mm do rastro, default 3 h) e liga/desliga a
  transmissão da própria posição (token = `crypto.randomUUID()` por
  dispositivo, POST `/live-location`; no browser via `watchPosition`, no shell
  nativo via background-geolocation com a tela apagada). Ver e transmitir são
  flags independentes (`_liveViewing` / `_liveSharing`), reconciliados por
  `applyLiveLocation` a cada mudança de Ajustes / `visibilitychange` /
  `pageshow`. **Poll incremental (v416):** `GET /live-locations?since=<now da
  resposta anterior>` (`since=0` = primeira carga; a resposta traz `t0` e os
  rastros emagrecidos) — sem `since`, o formato antigo, mantido de propósito
  pro app.js em cache e pro shell. Pontos do rastro `[lat, lng, ts, acc, rt]`:
  o cursor compara `rt` (quando o servidor RECEBEU), não `ts` — fixes da fila
  offline chegam com data retroativa. `POST /live-location` aceita `age` e
  `points` (a fila sem sinal vai junto quando a rede volta); `_live_now()` só
  sob `_live_positions_lock`. O poll desacelera quando ninguém transmite e
  pausa com a aba em segundo plano; um chip "sem conexão" aparece no mapa e as
  pessoas esmaecem pela idade REAL do fix. Transmitindo: "Manter a tela acesa"
  (wake lock — o WebKit só o concede DENTRO de um toque na 1ª vez da página:
  `acquireLiveWakeLock()` fica SÍNCRONO na cadeia `confirmShareName →
  applyLiveLocation → startLiveShare`), aviso se passou > 1 min sem enviar,
  "Retomar" depois de um reload, e o shell guarda o id do watcher nativo
  (`phidro:liveNativeWatcherId`). "Mostrar minha localização" subclassa
  `L.Control.Locate.LocateControl` (o `L.Control.Locate` é só o namespace) e
  SEMPRE sobrescreve `onLocationError` / `onLocationOutsideMapBounds` — os
  defaults da lib chamam `alert()`, que no iPhone travava o app num túnel.
- **Garmin LiveTrack → Pessoas ao vivo (v491).** `backend/livetrack.py` lê a
  página pública `live.garmin.com/<perfil>` de quem está em `AMORA_LIVETRACK`
  (`"Apelido=perfil;…"`; vazio = desligado) e grava em `_live_positions` por
  `_live_store`, o mesmo caminho do POST. É HTML do Garmin, sem API: pode parar
  de funcionar sem aviso (o log diz `[livetrack] leitura falhou`). Regras: a
  lista é do servidor, nunca um campo aberto no site (sem login, qualquer um
  poria outra pessoa no mapa); não imitar a API JSON da página, que recusa
  terceiros; 401/403/429 = uma hora sem tentar; só busca dentro de um pedido de
  leitura (`refresh()`, 30 s em pedal, 120 s sem); nome completo, batimentos e
  link da sessão nunca saem do módulo nem vão pro log.
  `python3 test/test_livetrack.py` (sem rede).
- **Tour CRUD & Censo.** `POST /upload-tour` accepts a TTL fragment
  describing exactly one `phd:tour_<id> a ph:Tour` (plus any new
  `phd:pessoa*` / `phd:assoc_*` declarations it references) and upserts
  it into `web/data/tours.ttl`. Two modes via the `mode` form field:
  `replace` (default — the TTL is the tour's complete new state,
  purge-and-replace; right for creation) and `patch` (predicate-level
  merge-patch — only predicates asserted in the TTL, plus those listed
  in the comma-separated `remove` form field as CURIEs/IRIs, replace
  the existing ones; everything else survives, so clients don't have
  to round-trip predicates they don't know about). Patch is synthesized
  server-side into the equivalent full document inside the state lock
  (`synthesize_tour_patch`), so SHACL validates the FINAL state and the
  rest of the pipeline (announcement injection, route sync) is shared.
  Both forms use patch for edits; creation stays on replace. An optional
  `announcement` file field is saved under
  `tour_assets/<tour_id>/announcement.<ext>` and wired in as
  `schema:image <URL>` before the triples are persisted (under `patch`,
  a new file also replaces the current `schema:image`). Next to the original
  live two light variants, `announcement.web.jpg` (long side ≤ 1350 px, the
  modal hero / Memória) and `announcement.thumb.jpg` (short side 256 px, tiles
  and person cards) — made in `/upload-tour` or lazily on the first GET, and
  only for art the catalog references. Clients derive the variant URL from
  the original's; every new consumer of the art uses web/thumb, never the
  original (the top organizer's person card went from ~46 MB to ~1.5 MB). To
  regenerate, re-upload the art — never delete variants from the bucket: the
  302 to them is cached for 7 days, so anyone holding it would get a broken
  image.
  `POST /delete-tour/<tour_id>` removes the tour's triples + its `<iri>_*`
  derived IRIs and purges `tour_assets/<tour_id>/`; it deliberately does NOT
  delete referenced `phd:pessoa*` or series — git history preserves
  those and they may be referenced by other tours.
  On every `/upload-tour` and `/delete-tour`, the backend also **syncs
  `routes.json` incrementally**: if the tour (read from the PERSISTED
  `tours.ttl`, not the posted fragment — the entry's series numbering
  resolves `phd:assoc_*` subjects that live outside the fragment) has a
  `ph:linkRoute` pointing at a RideWithGPS route **ou numa rota salva do
  próprio amora** (`…/route/<slug>`, provider `ph:amora` — o segundo provedor
  suportado), it fetches the geometry and upserts that tour's entry (keyed by
  `tourIri`, with a `provider` field: `"rwgps"`/`"amora"`, ausente = rwgps
  legado); if the link is absent (new/edited tour with no route) or the tour
  is deleted, it removes the entry. The RWGPS
  fetch runs **outside** the global state lock (only the JSON read-modify-
  write is serialized) and is best-effort — a fetch failure never fails the
  tour save (the entry is kept with `latlngs:null` + `error`, same convention
  as `build-routes.py`). Rotas amora não têm fetch de rede: a geometria é
  decodificada do `saved_routes.json` (wp + polyline5 `sg`, `''` = trecho
  reto; POIs dos wp com `isPoi`; o `sm`, modo por trecho, é só do editor) — e como esse traçado é MUTÁVEL (re-salvar no editor muda), o
  curto-circuito de cache de geometria não vale pra elas e o `/save-route`
  re-sincroniza (best-effort, local) os tours que referenciam o slug
  (`_resync_amora_route_tours`). The shared fetch/parse/entry-building logic
  lives in `backend/rwgps.py`, imported by both the backend and
  `scripts/build-routes.py` (single source of truth). The backend reads
  `RWGPS_API_KEY` / `RWGPS_AUTH_TOKEN` from its environment (best-effort
  `.env` load) — required for private/unlisted routes; public routes work
  without. `routes.json` is **mutable state served bucket-first** (like
  `uploads.ttl`) via `GET /routes.json`, with the baked file as seed/fallback.
  `web/upload_tour.html` is the per-tour form (series, sequence, energy
  estimate, intensity, attendee/newcomer counts, announcement art; edit
  mode via `?id=` submits `mode=patch` + a `remove` list of the form-
  managed predicates left empty); `web/backfill_tours.html` is the
  mass-backfill applet (one card per tour, only the seven backfill
  fields — description, departed/arrived, moving duration, energies,
  announcement image — sends a per-tour patch of just the changed
  fields); `web/censo.html` shows aggregated metrics + a sortable tour
  roster with "Editar" links pointing at `upload_tour.html?id=<tour_id>`.
  The main app exposes Censo through a modal iframe — opened by the
  "Censo →" sidebar link in the Routes panel — and the iframe is
  re-pointed to `./censo.html` on every open so navigating into the edit
  form internally doesn't strand the user there on re-open.
- **`/data/images-geo.ttl` é a fatia que o MAPA carrega.** `app.js` só usa
  mídia com coordenada, mas baixava e parseava o `images.ttl` inteiro DUAS
  vezes por boot (manifesto + `loadClipsFromUploadsTtl`) e descartava o
  resto — com a fase 2 da ingestão (~7.500 fotos sem GPS) o dump cresce ~10×.
  `_images_geo_text()` deriva do snapshot: mídia com `schema:locationCreated`
  ou `ph:GeoreferencedImage` + nós `<iri>_*` + closure de bnodes + os `env:`
  `ph:Upload` que a geraram; cache por digest do texto do `images.ttl`
  (padrão do `_tours_graph`), servida por `get_data_ttl` com o mesmo
  ETag/gzip. **É derivada — nunca vai pro bucket nem entra em
  `CATALOG_DUMPS`** (duplicaria as triples no universo SHACL). O manifesto
  VoID segue listando o `images.ttl` completo (galeria, censo, pessoas,
  memória e agentes precisam do resto); `loadAllGraphs` troca a URL no
  cliente, e o SW trata `images-geo.ttl` como network-first. Um kit local
  exportado carrega a fatia geo (o que o mapa mostra).
- **A fatia do mapa não espera o catálogo ser parseado (`backend/ttl_slice.py`,
  12/2026).** O `images-geo.ttl` é CORTADO DO TEXTO do `images.ttl` (os blocos que
  o rdflib escreve, um por sujeito), ~0,2 s, sem rdflib; é também a 1ª coisa do
  `_warm_caches`. Saía do grafo, e num servidor recém-ligado (min-instances 0) o
  mapa ficava ~14 s sem fotos, com todo o resto pronto em 1 s. Texto fora da forma
  do rdflib (editado à mão, nó em branco com rótulo) → `NotPlain` → o caminho do
  snapshot, lento e certo. Mudou a regra do que entra na fatia? São três lugares:
  `slice_media_text`, `_images_geo_from_blocks` e `_images_geo_from_snapshot`;
  `python3 test/test_ttl_slice.py [images.ttl]` compara o texto com o grafo. Nada
  no caminho do boot do mapa pode passar por `_load_catalog()`.
- **Backend endpoint summary.** Static: `GET /` (deep links `?tour=<id>`
  — slug8, slug legível ou id numérico legado — 303am pra URL canônica
  `/passeio/<slug legível ou slug8>`; id desconhecido degrada pro index
  estático). O SSR por passeio mora em `GET /passeio/<slug>`: troca
  title/description/canonical/OG, injeta JSON-LD NewsArticle + um
  `<article>` renderizado de `tours.ttl` pra crawlers/no-JS, servido NO
  path com `<base href="/">` injetado (o app abre o modal pelo path e
  remove o nó; render best-effort degrada pro 303 `/?tour=`). `GET /<path:p>`,
  `GET /data/<filename>`, `GET /photos/<path:p>`, `GET /clips/<path:p>`,
  `GET /tour_assets/<path:p>` (in `gcs` mode the last three 302-redirect
  to the bucket's public URL), `GET /feed.xml` (RSS 2.0 dos passeios,
  renderizado de `tours.ttl` e cacheado por hash do catálogo — atualiza
  sozinho a cada tour CRUD; link do item = IG, senão a página do passeio),
  `GET /memoria` (a Memória Hidrográfica SSR'ada — URL canônica desde a v404;
  `/memoria.html` faz 301 pra cá preservando a query, as âncoras `#<slug8>`
  seguem funcionando), `GET /sitemap.xml` (dinâmico, sobrepõe o
  estático: home + `/passeio/<slug legível ou slug8>` por passeio — o app
  abre no modal da rota — com bloco Google News pros passeios das últimas
  48 h; cache por hash + TTL de 1 h). Ops: `GET /health`, `POST /reload`
  (force re-read of the on-disk TTL catalog after an out-of-band edit).
  Mutations: `POST /upload-image`, `POST /upload-video` (`staged=1` = só o
  TTL, blobs já pré-enviados), `POST /stage-video/<vhash>` (pré-envio dos
  blobs de um vídeo AINDA não catalogado — qualquer subconjunto dos arquivos
  por POST, pra caber no limite de 32 MiB por requisição: grava nas chaves
  finais `clips/<vhash>.*` em paralelo + marcador `clips/_staging/<vhash>`
  com o instante; 409 se o vhash já está no catálogo; `/upload-video` sem
  pré-envio recusa com 400 um TTL que cita arquivo que não veio), `POST
  /stage-video/<vhash>/discard` (apaga um pré-envio não confirmado — só com
  marcador e sem entrada no catálogo; o form chama via `sendBeacon` ao
  remover o card / `pagehide`). Pré-envios abandonados são varridos por
  `_sweep_staging` (boot via `_warm_caches` + 1×/h disparado por
  `/stage-video`): marcador mais velho que `STAGING_MAX_AGE_S` (6 h) cujo
  vhash não está no catálogo → blobs + marcador somem; se está, só o
  marcador. O `/upload-video` que fecha um pré-envio apaga o marcador E as
  variantes pré-enviadas que o TTL final não referencia (HD desligado depois
  do pré-envio). Não há auth: o pré-envio expõe os blobs na URL pública do
  bucket por até 6 h mesmo sem upload — aceito (quem abre o form vai subir).
  `POST /upload-tour` (`mode=replace|patch` + `remove` — see Tour CRUD),
  `POST /complete-media/<hash>` (2ª fase do /subir: original da foto ou 720p
  do vídeo de uma mídia já catalogada),
  `POST /delete-image/<phash>`, `POST /delete-video/<vhash>`,
  `POST /delete-tour/<tour_id>`. Rotas salvas (biblioteca do editor de
  traçado, `web/saved_routes.json`): `GET /saved-routes` (lista resumida,
  mais novas primeiro; `?detail=1` = traçado da camada do mapa), `GET /saved-route/<id|slug>` (estado completo, formato
  de compartilhamento, + `id`/`slug` da rota), `POST /save-route` (upsert;
  body `{name, state, id?}`; o NOME é obrigatório e ÚNICO — vira o slug do
  link; colisão com outra rota → 409; responde logo depois do JSON write +
  resync dos tours — o card OG renderiza em THREAD), `POST /delete-route/<id>`. Cada rota
  salva tem um **link compartilhável POR NOME** `/route/<slug>` —
  `GET /route/<slug>` serve uma página pequena com o conteúdo da rota no
  corpo (ver "Conteúdo sem JavaScript") e as OG tags
  (og:image = `/route/<slug>/og.png` — o card de WhatsApp/redes: traçado
  renderizado com Pillow sobre **as camadas que a pessoa tinha ligadas ao
  salvar** (v467: `composeRoutePreview` no app.js usa o mapa como palco fora da
  tela e o `composeMap` do `lib/poster.js`; o `/save-route` recebe
  `preview:{image JPEG 1200×630, corners}`, valida e re-encoda
  (`_parse_route_preview` — não há auth), guarda em `route_bg/<id>.jpg` e o card
  sai como JPEG). Ficam de fora marcadores, localização, pessoas ao vivo,
  rotas e mosaico; camada de FGB em área grande demais não é carregada
  (`PREVIEW_VIARIO_MAX_KM2`, `hold()`). Camada custom do usuário entra: o que
  está no mapa vira imagem pública. Sem prévia (rota antiga, salva pela Arte,
  falha, economia de dados) o fundo é a **Morros e Águas** (o MESMO FGB de
  hidrografia da camada, lido server-side por range request via o pacote
  `flatgeobuf` em storage.googleapis.com — a Cloudflare 403a UAs não-browser);
  re-salvar sem prévia mantém a anterior só se `wp`+`sg` não mudaram. Por cima:
  **nome da rota** no canto superior esquerdo (Fredoka; a margem de cima maior
  do enquadramento, `_ROUTE_OG_PAD_TOP` = `PREVIEW_PAD_TOP`, é dele)
  + **agulha apontando pro SUL, com "S"**, no inferior esquerdo (convenção do
  coletivo, a mesma da Arte, `_draw_south_needle`). **O fundo do navegador vem
  GIRADO** quando isso faz a rota sair ≥ 15 % maior (v470: `previewFrame`, rumo
  de −90° a 90°); `corners` = lat/lng dos cantos superior esquerdo, superior
  direito e inferior esquerdo, que dão a projeção (e a direção da agulha) no
  servidor — o formato antigo `bounds` (norte pra cima) ainda vale. O fundo
  desenhado no servidor é sempre norte pra cima
  + logo no canto superior direito + **badge de kJ/intensidade** (faixas do
  censo, fonte woff2 do repo convertida via fontTools) no inferior direito.
  O card é **pré-renderizado numa THREAD disparada pelo /save-route DEPOIS
  da resposta** (`_refresh_route_og_async` — FGB + Pillow levam ~2 s e o
  usuário esperava isso tudo pra ver o link/QR; save_route não usa
  @serialized de propósito, só o miolo read-modify-write trava) e
  persistido em `route_og/<id>.png` no store; o GET cai em memória → blob →
  render lazy (rede de segurança: no Cloud Run a CPU fora de request é
  throttled e a thread pode atrasar; `_og_render_lock` evita render duplo);
  delete-route apaga o blob; max-age 1 h)
  **A rota salva leva as camadas** (v471): o `/save-route` recebe
  `view:{layers:{id: opacidade}, settings:{viario, cameraTopo, mosaic}}`
  (`snapshotRouteView`; sem as custom — o endereço pode ser privado —, áudio,
  vídeo animado e rota destacada), o `/saved-route/<ref>` a devolve e SÓ o
  link `#rt=` a aplica (`applyRouteView`; o 📂 Carregar não). É temporário:
  com `routeViewOwn` ligado nada do painel nem desses ajustes vai pro
  localStorage; o chip "Camadas da rota" (uma cena) ou um reload devolvem o
  mapa da pessoa, e escolher uma cena encerra a vista da rota antes. Rota salva
  antes disso não tem `view` e abre como sempre. Camada com ajuste de aparência
  novo entra em `ROUTE_VIEW_SETTINGS`.
  Por fim, a página redireciona o humano na hora
  (só por script — sem meta-refresh) pra `/#rt=<slug>` (FRAGMENTO, como o `#st=`:
  nunca é comido pelo strip de query da Cloudflare nem pelo cache do SW —
  e o SW trata `/route/<slug>` como network-first pra rename não servir
  redirect velho); o cliente resolve (`tryLoadSavedRouteFromHash` → fetch de
  `/saved-route/<slug>`); depois de carregar tira o `#rt=` da URL e ADOTA
  id/nome (re-salvar atualiza a MESMA rota; cópia = salvar com outro nome).
  Slug inexistente segue no 303 antigo (o app abre com o toast de erro).
  O suporte antigo a `/?route=<id>` foi REMOVIDO. No modal Salvar, **☁ Salvar
  no servidor**, **Copiar link** e **QR** salvam no servidor (link/QR também
  compartilham; sem backend degradam pro `#st=`); colisão de nome com OUTRA
  rota → 409 com id/name da existente e o cliente pergunta se é pra
  atualizá-la (re-salva adotando o id). **⤓ Exportar GPX** é o download. O
  modal 📂 Carregar lista as rotas em GRADE de cards (miniatura SVG do
  traçado via `preview`/`distMeters`/`stats` que o `GET /saved-routes` agora
  devolve — a subida vem de `stats.ascentM`, gravada pelo editor no save
  porque o estado salvo não tem elevação); o 🔗 de cada card copia o link.
  O rascunho do traçado persiste em localStorage (`phidro:traceDraft:v1`,
  gravação debounced a cada mutação): Cancelar/Esc só fecham o editor e o
  próximo Traçar restaura; o descarte real é o **Descartar o traçado** do ⋯ da barra. Localização ao vivo (efêmera, EM MEMÓRIA —
  NÃO toca os catálogos): `POST /live-location` (upsert da posição + rastro de
  um token pseudônimo; body JSON `{id, name?, lat, lng, accuracy?, heading?,
  ttl?, age?, points?}` — `points` = a fila offline; rastro thinned por
  tempo/distância, teto 500 pts/pessoa e 500 pessoas), `GET /live-locations`
  (posições não-expiradas + rastro de cada uma; `?since=` = só o que mudou,
  ver Localização ao vivo; `Cache-Control: no-store`, sem ETag),
  `POST /live-location/stop` (apaga
  o próprio token na hora — NÃO chamado automaticamente; fica p/ um "apagar
  meu rastro" explícito). Estado em `_live_positions` (dict por token sob
  `_live_positions_lock`), retenção por token (`ttl` em s, default 3 h, teto
  24 h, podada em `_prune_live`). CORS é aberto SÓ nestes endpoints
  (`_LIVE_CORS_ORIGINS` = `capacitor://` / `ionic://` / `http(s)://localhost`,
  via `@app.after_request _live_cors`) pro shell nativo Capacitor — uploads/
  CRUD seguem same-origin. Estado por-processo: no Cloud Run **exige a
  instância fixa em 1** — `deploy-cloudrun.sh` pina `--max-instances=1`
  (default; o serviço rodou com max=5 até 09/2026, quando o catálogo também
  ficava exposto a lost update entre instâncias — o store não tem
  precondição de geração). min=0 continua o default por custo; o warm-up de
  boot amortece o cold start.

## Clips workflow

Source videos in `web/clips/raw/` (`.MOV`/`.mp4`/`.m4v`). Run:

```sh
python scripts/build-clips.py
```

Requires `ffmpeg` and `exiftool` in `$PATH` (Homebrew on macOS, `apt` on
Linux). For each source the script:

- Reads GPS via `exiftool` (clips with no GPS are skipped); reads both
  `CreateDate` (mvhd) and Apple `CreationDate` (iOS, with TZ) and prefers
  the Apple value — Apple's is the real recording time; mvhd is the save
  time and is often misleading. Pass `-api QuickTimeUTC=0` so the TZ is
  preserved.
- Transcodes a `<stem>.360p.mp4` (always) and `<stem>.720p.mp4`
  (best-effort, opt-in via `clipsGhost.useHd`) into `web/clips/`.
- Extracts the audio track to `web/clips/audio/<stem>.m4a` (AAC 96k).
- Extracts a thumbnail from the middle of the clip into
  `web/clips/<stem>.thumb.jpg` (~256px short side, JPEG quality 4).
- Reads `web/data/tours.ttl` and associates each clip with the closest
  tour within ±12 h via `ph:capturedDuring` (skipped if no tour matches).
- Writes the triples directly into `web/data/uploads.ttl` as a `ph:Video`
  with deterministic IRI `phd:video_<md5(stem)[:16]>`, with default
  author/provider `phd:pessoaDandan` and CC BY-SA 4.0 license. Idempotent
  upsert — re-running purges + rewrites the same IRI's triples cleanly.

The mtime check on the transcoded files makes re-runs cheap. Adding a new
clip = drop into `raw/` and re-run.

There is **no `clips.json`** — that intermediary was removed; `build-clips.py`
writes RDF directly. App.js reads `ph:Video` from `uploads.ttl` only.

## Conventions — please follow

- **Design tokens (`docs/DESIGN-VISUAL.md`).** Cor e z-index do app são tokens
  DTCG em `design/tokens/`; `npm run build:tokens` gera `web/lib/tokens.css`
  (linkado antes do `style.css`) e `web/lib/tokens.js` (`tokens.map.…` no
  `app.js`, pra canvas/SVG/Leaflet), que são commitados — o site segue sem
  build. Nada de literal de cor no `style.css`, `index.html` e `app.js`: `npm
  test` recusa. Exceção declarada entre os comentários `cores-de-dados: início`
  e `fim` (paletas do OpenInfraMap, cor calculada). Páginas embutidas e
  `lib/poster.js` ainda não migraram: leem os nomes curtos (`--bg`, `--text`…),
  aliases gerados no `tokens.css`. Ícones: Tabler por significado
  (`design/icons/vocabulary.json`, `npm run build:icons` → `web/lib/icons.js` +
  os `<svg>` escritos no `index.html`); no JS, `uiIcon('swap')`. Texto de botão
  com ícone se troca com `innerHTML`/`setTopbarLabel`, nunca `textContent`.
- **Crédito ao OpenStreetMap (v454; diretriz de atribuição da OSMF).** O
  controle de atribuição do Leaflet é o crédito do mapa — **nunca o esconda por
  CSS** (até a v451 um `display: none` tirava o crédito do mapa inteiro). Quem
  manda nele é `mapCredit` (app.js, "Créditos do mapa"): abre no boot e a cada
  fonte NOVA na visita, recolhe com 5 s à vista (o relógio para enquanto uma
  folha o cobre) ou no primeiro gesto no mapa — o que a diretriz permite — e,
  recolhido, some. Exceção: com as telhas de `tile.openstreetmap.org` no mapa
  fica "OpenStreetMap, ODbL" (a política de uso das telhas pede o crédito à
  vista; `OSM_TILE_CREDIT_STAYS = false` troca pela leitura só-da-diretriz).
  Regras:
  - **No mapa o crédito do OSM é "OpenStreetMap, ODbL", em texto**
    (`OSM_CREDIT`, com o "ODbL" num `<abbr>`): sem "©", sem link, em 10 px —
    decisão do coletivo (12/2026), e a única exceção ao piso de 13 px. A
    diretriz pede atribuição a "OpenStreetMap" e que fique claro que o dado
    está sob a Open Database License; o link pra página de copyright é um
    jeito, o nome da licença no próprio texto é o que se escolheu aqui (**não
    tire o "ODbL" sem devolver o link**). O link segue em três lugares
    (`OSM_CREDIT_LINK` e o `#help-credits`, abaixo). Não desça de 10 px (a
    diretriz pede crédito legível). Camada do próprio coletivo (o relevo
    colorido) não declara crédito no mapa; as fontes dela ficam no
    `#help-credits`. Em IMAGEM a diretriz é explícita (o endereço
    `openstreetmap.org/copyright` vai escrito), então card e arte seguem com
    ele — trocar por "ODbL" ali atende à ODbL 4.3 mas sai do porto seguro da
    OSMF; é decisão do coletivo, não acerto de código.
  - Camada com dado do OSM declara `attribution` começando por `OSM_CREDIT`,
    com as outras fontes juntadas por `CREDIT_SEP` (é por ele que `mapCredit`
    separa e tira as repetidas). O que não é `L.Layer` com `attribution` (as
    camadas de FGB, o editor de traçado, que roteia e busca sobre o OSM) entra
    e sai por `mapCredit.add(html)` / `.remove(html)`.
  - Nada de `ctl.setPosition()`: o `onAdd` do Leaflet refaz o contêiner e
    reconta as camadas que já estão no mapa (o crédito nunca mais zerava). O nó
    é movido entre os cantos (desktop: embaixo à esquerda; ≤ 760 px: em cima à
    direita, sob o botão de camadas).
  - Depois de recolhido, a licença tem que continuar achável: o pé do painel de
    camadas, a Ajuda e a linha da tela de início (o item em Mais saiu na v497) —
    qualquer elemento com `data-open-credits` abre a Ajuda em
    `#help-credits` (`openCredits`; o foco cai no título porque ele ganha
    `autofocus` por um instante — o controlador de a11y é quem foca). Fonte nova
    entra na lista do `#help-credits` no `index.html`.
  - **O card de rota NÃO leva nota de crédito nenhuma** (v468, pedido
    explícito: nem a do OSM, nem a de satélite ou outra camada, embora as
    fontes peçam crédito em imagem — não recolocar, nem tirar de outros lugares
    por conta própria). O card leva a marca `_ROUTE_OG_MARK` (tEXt no
    PNG, comentário no JPEG) e um blob guardado sem ela é tratado como velho e
    refeito no próximo GET (mudou o desenho do card → suba a marca). Na Arte de
    anúncio (`attributionText` em
    `lib/poster.js`, das partes de `mapCredit.parts()`; a parte do OSM é a que
    é igual a `ctx.osmCredit`) o crédito do OSM sai
    SEMPRE que há dado dele no mapa; a caixa do passo 3 só tira os das outras
    fontes. `mapCredit` dispara `creditchange` no mapa quando as partes mudam (a
    arte redesenha a linha).
  - Páginas embutidas com mapa próprio (`georef.html`, o seletor de posição do
    `upload_images.html`): `setPrefix(false)` + `attribution` com o link.
  - **Os arquivos publicados são banco de dados derivado (ODbL).**
    `build-viario.py` escreve `ignore/LICENSE.txt` (o `build-fgb.yml` sobe pra
    `viario/LICENSE.txt` no GCS e nos dois R2, sem derrubar o job se falhar) e,
    com GDAL ≥ 3.9, grava crédito + licença no cabeçalho de cada FGB
    (`_licence_lco`; o runner do CI traz o 3.8, onde isso é vazio). Os dois
    leitores (o flatgeobuf do navegador e o do backend) leem o arquivo com
    cabeçalho — conferido. `/camadas`, `llms.txt` e o README dizem a licença.
- **Água é `WATER_COLOR` (`#867627`), não azul.** Decisão do coletivo: rio
  do interior carregado de sedimento é amarelo/marrom/preto; azul lê como
  oceano. Toda camada de água nova (preenchimento, linha, ponto) usa
  `WATER_COLOR` / `WATER_COLOR_DARK` (contorno), declaradas antes da seção do
  OpenInfraMap em `web/app.js` — inclusive desviando da paleta de uma fonte
  externa (o OIM pinta água de azul/lilás). Exceção consciente: "Morros e
  Águas" (e o card OG que a espelha no backend) seguem o verde/ocre da folha
  de estilo JOSM homônima.
- **License: AGPL-3.0** (was GPL-2.0 until v411, 09/2026 — switched so the
  GPL-3.0 `leaflet-rotate` could be bundled; GPL-3.0 and AGPL-3.0 combine via
  §13 of each). Every vendored dep must stay AGPL-compatible (today: BSD,
  MIT, Apache-2.0, MPL-2.0, GPL-3.0 — see README's License section; note
  Apache-2.0 is NOT GPL-2.0-compatible, so don't "go back"). The Ajuda modal
  links the source (AGPL §13) — keep that link.
- **The map rotates** (`leaflet-rotate` 0.2.8, `web/lib/leaflet-rotate/`,
  loaded before app.js; map created with `rotate: true`). Rules:
  - **Panes:** the plugin splits `mapPane` into `rotatePane` (tiles/vectors)
    and `norotatePane` (markers/tooltips/popups), but a pane created WITHOUT
    a container lands in `mapPane` and does NOT rotate. So layer panes are
    `map.createPane(name, ROTATE_PANE)` and marker panes
    `map.createPane(name, NOROTATE_PANE)` (constants next to the `phlyr-*`
    loop). A marker pane left in `mapPane` also stacks ABOVE popups (the whole
    `norotatePane` sits at z 400).
  - **Custom canvases** live in the layer frame: under rotation the screen is
    a rhombus there, so `PackedLinesLayer` sizes its canvas to the box of the
    four `containerPointToLayerPoint` corners and redraws on `rotate`.
  - The plugin fires only `rotate` (every step). `setupMapRotation` adds a
    debounced **`rotateend`** (photo relaxation listens); the FGB driver
    refreshes on `moveend rotate` (rotating exposes new corners —
    `getBounds()` covers all four).
  - The plugin's own `rotateControl` and `shiftKeyRotate` are OFF on purpose:
    amora has its own north button (hidden at bearing 0, click animates back),
    its own Shift+wheel (the plugin reads only `deltaY`, which macOS zeroes
    with Shift), and a **15° pinch dead zone** (`ROTATE_DEADZONE_DEG`, via a
    per-instance `map.setBearing` wrapper active only during two-finger
    touches) — without it every pinch-zoom tilted the map. Bearing is not
    persisted across sessions (the tab session below restores it on a
    same-tab reload/discard). Don't edit the vendored file; adjust in
    `setupMapRotation`, which also carries two instance patches for the
    plugin's two-finger handler: (5) a still two-finger tap cleared
    `_zooming` but left `_rotating` and the document listeners behind, so the
    next pinch jumped to NaN / lat −90; (6) the core TouchZoom the plugin
    replaces stayed live in `map._handlers` (two moves per pinch) — disabled.

- **`index.html` carrega `<base href="/">`.** Abrir um passeio reescreve a
  barra pra `/passeio/<slug>` (`_setTourUrl`, replaceState) e, sem o base,
  toda URL relativa construída DEPOIS (`./data/tours.ttl` do resumo do
  modal, `./saved-routes`, `./upload_tour.html`…) resolvia um nível abaixo →
  404 silencioso (o resumo do passeio nunca carregava pra quem entrava pela
  home). O SSR de `/passeio/<slug>` já injetava esse base; agora o estático
  traz e a injeção é idempotente (`if "<base " not in html_text`). CSP tem
  `base-uri 'self'`; os `href="#"` do app são todos preventDefault'ados.
  Consequência: em JS, NUNCA `new URL(rel, location.href)` — ele ignora o
  base; use `document.baseURI` (o `fetchManifest` errava isso e as fotos
  sumiam do mapa e da tira em todo link `/passeio/<slug>`).
- **Sessão da aba (`phidro:session:v1`, sessionStorage).** Vista, rumo, rotas
  destacadas e localização ligada, gravados no `moveend`/`rotateend`
  (debounce), ao destacar/limpar e no `locateactivate`/`locatedeactivate` —
  o iPhone descarta abas em segundo plano e o reload voltava pro
  enquadramento inicial no meio do pedal. Restaurada no boot só SEM deep
  link (`_bootHasDeepLink`: `/passeio/`, `?tour=`, `#st=`, `#rt=`,
  `#midia=`); a localização volta com `locateControl.start()` sem recentrar.
- **Tela de início (`#welcome-modal`, v448–v451).** Pergunta a intenção, como
  o busão. **O 2º cartão segue o calendário** (v451, `welcomeRide` →
  `renderWelcomeRide`): com passeio VIGENTE ele é a intenção `tour` ("PH 122
  está rolando agora" / "é hoje, 20h"); fora da janela vira `ride` — abre a
  folha do PRÓXIMO passeio marcado ou, sem nenhum à frente, do último (isso é
  só o cartão: a intenção `tour` continua sem cair no próximo/último); sem
  rotas carregadas é `rides` (abre a lista). Embaixo, a conta do coletivo numa
  linha (`renderWelcomeTotals`, do evento `phidro:ride-stats`). Depois de uma
  escolha, um chip sobre o mapa (`#scene-chip`, `beginScene`/`endScene`) diz o
  que foi ligado e, tocado, DEVOLVE as camadas de antes (`snapshotLayers`; o
  retrato vai pra sessão da aba). As intenções: `trace` (editor num traçado NOVO, em `energy_road`), `tour`
  (liga "Pessoas ao vivo", destaca e enquadra o passeio vigente, e um 2º passo
  pergunta se a pessoa quer transmitir a posição, pelo modal de sempre),
  `parking` (Bicicletários + Paraciclos + Onde comer) e `none` (não mexe em
  nada). Base das três: Viário OSM + OpenStreetMap (`WELCOME_BASE_LAYERS`) —
  "Morros e Águas" saiu na v450 e, como o preset é exclusivo, elas a DESLIGAM.
  **Passeio vigente** (definição do coletivo, `currentTourRoute`): horário do
  passeio − 12 h < agora < horário + 12 h; mais de um na janela → o mais perto
  de agora; fora dela NÃO há passeio vigente (sem cair no próximo/último — a
  vista fica onde está e uma faixa avisa). Passeio só com o dia tem `dateMs` à
  meia-noite de SP, então a janela dele vai do meio-dia da véspera ao meio-dia
  do dia. As três primeiras aplicam `WELCOME_PRESETS` — **exclusivo**, como no
  busão: ficam ligadas SÓ as camadas da intenção + o relevo a 50 %, e todas
  as outras do painel saem (fotos, Rotas do Censo, históricos…; exceções em
  `WELCOME_PRESET_KEEP`: "Rota destacada", onde o passeio vigente é desenhado,
  e as chaves de reprodução "Vídeo animado"/"Loop de áudio"). O relevo
  (`applyWelcomeTopo`, v496) são as duas topografias ligadas, com a Câmera
  Topográfica no `smart`: ela só vai pro mapa quando a tela mostra algo fora de
  `RMSAMPA_EXTENT` (ver "Câmera Topográfica" abaixo). **"Levar o mapa até onde eu estou"
  nasce LIGADA** (v455, decisão do coletivo; `settings.welcome.gotoLocation`):
  o pedido de permissão do navegador só sai quando a pessoa escolhe uma
  intenção. Como o `saveSettings` grava o objeto inteiro, quem salvou qualquer
  ajuste até a v454 tem `gotoLocation: false` gravado sem ter escolhido — a
  marca `gotoLocationChosen` (posta por `setWelcomeSetting`) é que diz que a
  pessoa mexeu na chave; sem ela vale o padrão (`migrateWelcomeSettings`, no
  load e na importação de ajustes). Permissão negada (na hora ou depois da
  espera) desliga a chave e avisa em faixa (`welcomeGeoDenied`) — senão o
  aviso voltaria em toda visita. A extensão é um retângulo
  cheio, MEDIDO nos tiles (z12: 221 de 221) — não vem de metadado; re-medir se
  o rmsampa for re-renderizado. Tudo passa pelos checkboxes/sliders do painel
  (`setLayerOn`/`setLayerPct`), então PERSISTE: o "sem intenção" da próxima
  visita abre com o último preset. A vista é posta ANTES de ligar as camadas
  (as de FGB consultam a vista). Não abre com deep link (`_bootHasDeepLink`),
  no reload da mesma aba (`welcomed` na sessão) nem com `?welcome=0`
  (automação); reabre pelo logo da barra de cima (`#title-home`, um `<button>`
  dentro do `<h1>`) e por Ajustes; as duas chaves moram em `settings.welcome`
  (espelho em Ajustes › Ao abrir o amora). Avisos dela vão em faixa (`welcomeNotice`), não no toast
  comum — ligar o Viário dispara os toasts de carga dele, que cobririam o
  aviso.
- **Mapas de fundo (v498).** `BASE_LAYERS` (app.js): OpenStreetMap, OpenStreetMap
  claro (as mesmas telhas com o filtro de CSS `.osm-claro`, números do Bici
  Busão), Positron e Voyager (CARTO) e Satélite. Regras:
  - **Mapas de rua (`STREET_BASES`) são um por vez**: ligar um PELO TOQUE desliga
    os outros (`swapStreetBase`); o Satélite fica fora da troca, menos se cobrir
    por inteiro o que foi escolhido. O `'osm'` dos presets quer dizer "o mapa de
    rua da pessoa" (`streetBase()`): cena e tela de início não o trocam.
  - **CARTO pede chave** (`CARTO_API_KEY`: `.env` ou a variable do repo no GitHub →
    `deploy-cloudrun.sh` → `GET /config.json` → `cartoMaps`), pública e presa aos
    domínios no painel deles. Sem ela as duas linhas não aparecem, e uma camada já
    ligada mostra telhas do OSM no lugar.
  - **Termos da CARTO:** os créditos dela e do OSM ficam no mapa
    (`mapCredit.watchTiles(layer, credits)`) e na Arte de anúncio (`cartoCredit`,
    mesmo com a caixa desligada); o host NÃO entra no `TILE_HOSTS` do SW (máx. 30
    dias de cache); nada de repassar telhas pelo servidor; o card de rota, que não
    leva crédito, é composto com telhas do OSM (`cartoMaps.hold`).
  - Filtro de CSS num contêiner de telhas chega à exportação pelo `collectLeaves`
    do poster.js; onde falta `ctx.filter` (Safari), `filterRgb` refaz a conta.
- **Interface v451 (revisão de usabilidade de 12/2026; regras em
  `docs/DESIGN-VISUAL.md`, seção "A interface").** O que quem mexe na interface
  precisa saber:
  - **Barra por destino:** Passeios · Traçar · Galeria · Memória · **Novo**
    (`#novo-modal`: enviar fotos, formulário completo, cadastrar passeio, arte
    de anúncio) · **Mais** (`#subir-modal`: tela de início, Censo, localização,
    GPX, Ajustes, Ajuda). Os ids antigos ficaram (`subir-btn` é o "Mais") — são
    referenciados por código e testes.
  - **Lista de passeios, a busca (v487):** quem decide o que aparece é
    `refreshRideList`: na LISTA, período E busca; no MAPA, a busca só vale com a
    lista à vista (`routesSidebarOpen`). O que se acha está em `rideHaystack`.
    Filtro novo entra ali, nunca num `setRouteVisible` solto.
  - **O olho (`#eye-btn`, v501):** `body.immersive` deixa só o mapa, o olho e o
    crédito à vista (o crédito fica: ver "Crédito ao OpenStreetMap"). Esconde por
    `visibility`, sem fechar nada, e tudo o que é filho do `body` ou do `#map` já
    entra na regra: elemento flutuante novo não precisa de nada. O olho não pode
    mudar de lugar (fica antes do norte na coluna; `--immersive-top`). O toque no
    mapa é barrado no `map._fireDOMEvent`; quem ouvir `click` do DOM no contêiner
    do mapa, na captura, confere `body.immersive` (como o mosaico).
  - **Coluna de botões do mapa:** busca, zoom, localização, olho, norte. A
    barra de cima está sempre à vista (escondê-la saiu na v497).
  - **Largura das folhas no celular:** de ponta a ponta, por uma regra só
    (`.modal:not(.modal-window) > .modal-content`); a largura que cada
    `.xxx-content` declara é a da janela no desktop.
  - **Passeio em foco** (`setRideFocus` → `styleRoute`): com a folha aberta a
    rota dele sai grossa na cor de destaque e as outras caem pra `ROUTE_DIM`;
    sem foco, passeio de mais de 1 ano esmaece até `ROUTE_AGE_FLOOR` aos 3.
    No desktop a folha do passeio ANCORA à direita (`dockRideSheet`,
    `body.ride-docked`, `--dock-cover`) e o mapa segue vivo: ela não é um
    diálogo modal ali (o controlador de a11y a pula). A vaga é a mesma dos painéis
    vivos.
  - **Cenas** (`SCENE_LAYERS` = os presets da tela de início + `rides` e
    `relief`): os quatro botões no alto do painel de camadas chamam
    `applyScene`; tocar na cena ativa a desfaz. Camada nova num preset entra em
    `WELCOME_PRESETS`/`SCENE_LAYERS`, nunca num `setLayerOn` solto.
  - **kJ sempre com a faixa:** `bandChipHtml(kj)` (lista, folha do passeio,
    Traçar, cards de rota salva, cartão de rota salva). Limites em
    `intensityForKj`. Número de kJ sem chip é bug.
  - **Uma família de datas:** `fmtDateShort` / `fmtTimeShort` (`lib/dates.js`); nada de ISO na
    tela.
  - **Traçar, a barra (v485):** um cartão de três andares (`.trace-tools`,
    `.trace-readout`, `#trace-profile`), com o CSS todo em "Barra do Traçar". Na
    barra só entra o que se usa a cada ponto; ação nova vai no ⋯
    (`traceMoreItems`), com nome escrito, e desligada (não escondida) quando falta
    traçado. O `<select id="trace-routing-mode">` é transparente por cima do nome
    do modo: opção nova precisa de `data-short`, e quem mudar o `.value` dele por
    fora chama `syncPathMode()`. **Enquanto se traça, a lista de passeios e as
    fotos/vídeos saem do mapa** (`setListAsideForTrace`, `setMediaOffForTrace`;
    entram e saem em `enterDrawingMode`/`exitDrawingMode`): nada disso é
    preferência da pessoa — não persiste, e o checkbox da camada não muda. Caminho
    novo que mostre fotos A PEDIDO com o editor aberto chama
    `setMediaOffForTrace(false)`.
  - **Traçar, os números:** a barra tem `#trace-metrics` (três números: km, subida, kJ com
    chip — `renderTraceHero`; o resto abre em `#trace-info` no modo `detail`),
    `#trace-status` (linha de estado: os avisos `working` do `showToast` vão
    pra ela enquanto `body.drawing`) e `#trace-profile` (perfil de elevação em
    canvas, recolhível pelo `#trace-profile-btn` — `phidro:traceProfileCollapsed`, colorido pela inclinação com `tokens.map.profile.*`; arrastar nele
    move um marcador no mapa — `scrubProfile`; o mapa só acompanha o marcador
    no arraste, nunca no passar do mouse). `simulateRide` devolve
    `profile: {s, h}` pra isso. A legenda (`traceLegendHtml`) usa os ícones da
    barra e NÃO abre sozinha. Salvar: "Salvar e copiar link" é o primário; o
    cartão `#save-done` traz o card OG, link, QR e compartilhar. O nome
    sugerido vem de `suggestedRouteName()`; "Sugerir um nome pelos lugares"
    consulta o Photon (`reverseGeocodeLabel`) SÓ no toque — nunca mande as
    pontas de uma rota pra fora sem a pessoa pedir.
  - **Popup de foto/vídeo:** "Ver grande" + "Compartilhar" na frente, ficha
    humana, `<details class="photo-tech">` pro resto, e "Gerenciar"
    (`.media-manage` → `openActionMenu`: listas, editar, apagar). Apagar passa
    por `deleteMediaFlow`.
  - **Confirmar = `confirmSheet({title, text, confirmLabel, danger})`**
    (Promise<boolean>), nunca `confirm()`/`alert()`: o título diz o que
    acontece, o botão leva o verbo. Sobraram só os dois `window.confirm` de
    `confirmFormClose`/`confirmFormNavigate`, síncronos por contrato com os
    closers. Nas páginas fora do mapa o par é o `ask()` de `lib/ask.js` (os
    mesmos campos; `cancelLabel: null` = só um aviso): `confirm()` nelas, só nas
    perguntas síncronas de sair no meio (`subir`, `upload_tour`). Erro que a pessoa precisa ver é `showToast(msg, ms, 'problem')`.
  - **Avisos:** `showToast(msg, ms, kind)` com `done`/`working`/`problem`
    (`toastKind` adivinha pelo texto quando não vem). Falha de carga é
    `failToast('o que', err)` e falha de ação é `problemToast('apagar a
    foto', err)`: frase com o que fazer na tela, erro técnico no console —
    nunca `err.message` num aviso (só a consulta do Avançado mostra o erro cru). Camada de FGB que carregou inteira NÃO avisa (a contagem de
    "feições" saiu); só fala quando há o que fazer (aproximar, tentar de novo).
  - **Folhas fecham puxando** (`setupSheetDrag`): os 44 px de cima de
    `.modal-content`, `#sidebar` e `.layer-panel`, no celular. Os listeners
    ficam na CAPTURA — o painel de camadas é um controle do Leaflet, que
    segura o `touchstart` (`disableClickPropagation`). Fechar é clicar na
    bolinha da folha, então form ocupado ainda pergunta.
  - **Letra e toque:** três papéis (`--ui-font-display` Fredoka, `-text` Open
    Sans, `-data` IBM Plex Mono), escala `--ui-text-*` com piso de 13 px, alvo
    de toque `--ui-target-min` (44 px) em `pointer: coarse`, movimento
    `--ui-motion-*`. As três famílias estão no `SHELL_ASSETS`. Var de CSS
    escrita por JS entra em `RUNTIME_VARS` (`test/design.test.mjs`).
  - **Palavras:** passeio, rota, foto, camada, pessoa; "Ajustes", "enviar",
    "apagar". Sigla de dado (TTL, slug, pHash, bbox, feição) só dentro de
    "Avançado"/"Detalhes técnicos" — vale pras páginas embutidas
    (`upload_tour.html` começa pelo nome e guarda o identificador em
    `<details id="adv-id">`; um listener de `invalid` o abre, senão o envio
    morre calado com o campo escondido).
  - **Seletor de arquivo:** `localizeFilePicker(input, {label, empty})`
    (`lib/utils.js`) põe um botão em português na frente do `<input
    type=file>`, que fica NO LUGAR (quem usa `nextSibling`/id não muda) e
    aceita arquivo solto em cima. Usam: `upload_tour.html` (`?api=2`) e
    `upload_images.html` (`?api=3`).
  - **Colagem do lote** no `upload_images.html` (`showBatchDone` →
    `buildBatchCollage`, com o `drawCollage` de `lib/collage.js`, o do
    `/subir`; o QR leva às fotos do passeio, ou à galeria se o lote tem mais de
    um — `batchTarget`): aparece quando
    todos os cards subiram; um botão só, via `saveFile`.
- **Câmera Topográfica (`camera-topo`): a cor é aplicada no navegador (v457).**
  O servidor do cameratopo manda os CAMPOS de cada tile, sem cor —
  `GET cameratopo.pedalhidrografi.co/field/{z}/{x}/{y}.png?dem=fabdem&ss=512&v=13&fv=1`
  (PNG opaco de 256×512: em cima a elevação em Terrarium, embaixo a
  declividade em código logarítmico + máscara de cobertura) — e cada tile é um
  `<canvas>` pintado por `web/lib/ctopo-field.js` (paleta cmocean.phase ×
  realce da declividade). Mudar a faixa de elevação, a declividade, o γ ou os
  ciclos — e o automático, a cada arrasto — só REPINTA o que já foi baixado.
  Até a v456 a camada pedia o PNG já colorido (`dem=ee`) e cada troca de faixa
  baixava a grade inteira. Regras:
  - **`lib/ctopo-field.js` é um CONTRATO com o `render.py` do cameratopo**
    (repo `pedalhidro/cameratopo`): `decodeField` espelha `field_tile`,
    `makePaint`/`paintField` espelham `shade()` (âncoras da paleta, γ, os
    limites de cada parâmetro) e `roundRange` o arredondamento da página (5 m,
    1 %). Mudou lá → mude aqui, e `test/ctopo-field.test.mjs` junto (ele
    re-implementa os dois lados). Conferido em 12/2026 contra o PNG colorido
    do próprio servidor, em 7 tiles: diferença máxima de 2 níveis em 255.
    Módulo puro (sem DOM), import ESTÁTICO do app.js — está no `SHELL_ASSETS`,
    e o teste confere que todo import estático do app.js está lá.
  - **A URL do campo é a da página do cameratopo, parâmetro por parâmetro e na
    mesma ordem** (`dem`, `ss`, `v`, `fv`): assim a borda entrega o tile que
    alguém de lá já pediu. `CAMERATOPO_TILE_VERSION` = `TILE_VERSION` da página
    (`RENDER_VERSION` do `render.py`) e `FIELD_VERSION` = o de lá — conferir os
    dois ao mexer aqui. Fonte única: `fabdem` (o `/field/` não serve `ee`).
  - **O bloco mora ANTES do registro de camadas** e não lê `const`/`let`
    declarado abaixo dele: o `restoreLayerState()` do boot chama
    `show()`/`setOpacity()` no meio da avaliação do módulo, e com o estado lá
    embaixo (zona morta) a camada lembrada ligada voltava marcada no painel e
    sem tile nenhum — e `setLayerOn` (tela de início, cenas) não religa o que
    já está marcado. Camada nova com estado próprio: mesma regra (as de FGB
    resolvem com `queueMicrotask`).
  - **Automático = a área visível.** Campo em branco
    (`settings.cameraTopo.minElev`/`maxElev`/`maxSlope` = `null`):
    `GET /stats?bbox=o,s,l,n&dem=fabdem` (CORS aberto) devolve os percentis da
    vista (elevação p5 e p80, declividade p98) e os tiles são repintados — sem
    tolerância nem troca de camada, porque repintar não custa nada ao
    servidor. Sem resposta do `/stats` (sem rede, servidor mudo, área sem
    cobertura) a faixa sai dos próprios campos à vista (`estimateRange`, os
    mesmos percentis; só com a leva INTEIRA de tiles carregada — com meia
    dúzia a faixa sai torta) e é refeita a cada leva até o servidor responder.
    Ela difere um pouco da do servidor (os tiles cobrem mais que a tela). Ao
    ligar, os tiles baixam já e esperam a faixa pra ganhar cor (até
    `CTOPO_AUTO_WAIT_MS`).
  - **`CtopoFieldLayer`** (porte do `FieldLayer`/`LeanTileLayer` de lá): o
    canvas leva `complete` (o `_abortLoading` do Leaflet joga fora tile sem
    ele); tile que saiu da vista ainda carregando é cancelado, com o fetch
    abortado — e, se eram os últimos da leva, o `_update` fecha a leva
    (`load`), que o Leaflet só fecha quando um tile CHEGA; o `tileunload` zera
    o canvas (teto de memória de canvas do iOS); a repintura faz primeiro o
    que está à vista e o resto em fatias de 8 ms. Com `updateWhenIdle` o
    leaflet-rotate não liga a camada ao `rotate`: o `getEvents` dela escuta
    `rotateend`. Sem dobrar em tela retina, e `keepBuffer: 1` (cada tile
    guarda ~640 KB entre campos e canvas). Não portados: a camada de prévia em
    baixa resolução e a "porteira" da página de lá.
  - O service worker guarda os campos no cache de tiles (`/field/` na regra
    dos `TILE_HOSTS`): recarregar não baixa tile nenhum e, sem rede, o relevo
    já visto aparece, com a faixa tirada dos tiles.
  - **Quatro estados no checkbox (v495):** desligada → `smart` → `auto` →
    `fixed` → desligada (`cycleCameraTopo`; só o toque da pessoa anda,
    `e.isTrusted` — `setLayerOn` liga e desliga sem mexer no estado).
    `smart`: com o rmsampa ligado e a tela toda em `RMSAMPA_EXTENT`, a camada
    sai do mapa e não pede tile nem `/stats` (`cameraTopoCovered`,
    reavaliado no `moveend`). `settings.cameraTopo.mode` guarda o estado; `null`
    (antes da v495) = `fixed` se há valor fixado, senão `smart`. Os números
    valem só no `fixed`: leia por `cameraTopoSettings()`, nunca direto. Quem põe
    ou tira do mapa é só o `syncCameraTopo()`.
    **Ligada por padrão, no `smart` (v496, decisão do coletivo)**, no 1º acesso,
    nas cenas e na tela de início. Quem tinha "desligada" gravado passa ao padrão
    uma vez (`migrateCameraTopoDefault`), menos quem está sem o rmsampa ou a
    desligou pela caixinha (estado `fixed`).
  - Quem muda parâmetro chama `refreshCameraTopo()`. "Fixar os valores desta
    área" (modal) grava a MESMA medição nos campos.
- **"Traçar até aqui" (`routeToRowHtml`).** Popups de ponto clicável (pino da
  busca, bicicletários, paraciclos, fotos, vídeos, Onde comer, estações) levam
  uma fila `.route-to` com `data-lat/lng/name` e dois botões, tratados por
  delegação no documento (vale também pra cópia do popup de foto na folha):
  "da minha localização" (traçado novo `[Partida → ponto]`, via
  `prepareEditorReplace`; sai de "Reta" pra `ROUTE_TO_DEFAULT_MODE`) e "do fim
  do traçado" (vira o próximo waypoint do rascunho — reaberto se o editor
  estava fechado; o botão só aparece com rascunho, acertado no `popupopen` por
  `syncRouteToRows`). Popup de ponto NOVO: chame `routeToRowHtml` no HTML dele
  (`{fixed: true}` se o popup é montado uma vez só, como o das fotos). Por
  isso bicicletários e Onde comer ABREM o popup com o editor aberto (antes o
  editor engolia o clique) — e o toque no mapa que FECHA um popup no editor
  não cria waypoint (`_popupOpenAtPreclick` em `onMapClickInDrawing`).
- **Folhas no celular (bottom sheets).** O `makeCloseDot` entra como PRIMEIRO
  filho (`prepend`) e o `addMaximizeDot` logo depois; no toque a bolinha de
  fechar é sticky — modal novo: prepend a bolinha. Maximizar só persiste no
  desktop (> 760 px), nunca no celular. Folhas fechadas ficam `inert`
  (`syncSheetsInert`; o controlador de a11y só devolve o que ele mesmo tornou
  inert). O `#tour-article` do SSR é escondido ANTES do `L.map` e um
  ResizeObserver no `#map` mantém o tamanho do Leaflet — não devolver o
  artigo pro grid do body (era o mapa cinza de todo link de passeio). Pinça
  na interface: `gesturestart`/`gesturechange` cancelados no app e nas
  páginas EMBUTIDAS (só embutidas — standalone mantém o zoom) +
  `overscroll-behavior: contain`. Leitura de `localStorage` em nível de
  módulo passa por `storage.get` (com "Bloquear todos os cookies" o Safari
  lança no getter e o app não abria). Toque × hover: as regras de hover de
  bolinhas de foto, cone, tira e `.secondary-btn` ficam dentro de
  `@media (hover: hover)` — o iOS aplica :hover no toque e ele gruda. A
  bolinha de fechar NÃO sai de vista ao rolar: nas folhas é sticky (1º
  filho); no painel de Camadas só o `.layer-scroll` rola (cenas, linhas, ordenar
  e crédito; bolinha e título ficam), e a altura vem do canto do Leaflet, que é
  uma coluna flex — não volte ao `max-height` em %, que não descontava o botão de
  camadas; na sidebar de rotas é sticky com
  `top: -32px` (o sticky conta a partir da borda do CONTEÚDO do contêiner que
  rola — o padding de cima entra na conta, no Blink e no WebKit). Filas de
  ação no pé de folha que rola (compartilhar localização, ficha da foto) são
  sticky `bottom: 0` no toque, e ali o "mais ↓" some (cobriria os botões).
  "🔍 Ver grande" é um botão com rótulo em `.photo-actions` (era a bolinha
  verde sem texto). VoiceOver: marcadores de foto/vídeo ganham `aria-label`
  (`mediaA11yLabel` — tipo · passeio · data · autoria) no `'add'` (o Leaflet
  recria o ícone a cada add), as linhas da lista de rotas são role=button
  (Enter/Espaço) e o slider de datas tem `aria-valuetext`.
- **Contrato `phidro-form-state` (forms embutidos → app).** Cada form que roda
  numa folha manda, só embutido, a cada mudança e uma vez no load,
  `{type:'phidro-form-state', busy, dirty, label, keepsOnClose?}` (`busy` =
  envio/conversão/pré-envio/leitura em curso; `dirty` = algo não enviado;
  `label` = o que se perderia, pt-BR). Produtores: subir, upload_images,
  upload_tour, backfill_tours. Consumidor: app.js (`formPending` /
  `confirmFormClose` / `confirmFormNavigate` + `_modalClosers`): toque no
  overlay NUNCA fecha folha de formulário; fechar um form busy/dirty
  pergunta — exceto com `keepsOnClose` (o upload_images guarda os cards e o
  lote segue; reabrir mostra tudo); NAVEGAR o iframe sempre pergunta
  (descarta de verdade). O app nunca manda `phidro-upload-modal-closed` com
  o form ocupado; `{type:'phidro-upload-modal-closed', discard:true}` é o
  descarte explícito. Rascunho do form de passeio em
  `phidro:tourDraft:<slug|novo>`.
- **Downloads e exportações: `saveFile()` (`lib/utils.js`) é o ÚNICO
  caminho.** No toque ou no shell nativo, `navigator.share({files})` (é como
  um arquivo chega em Arquivos/WhatsApp/Garmin no iPhone); senão
  `<a download>`; devolve `'shared'|'downloaded'|'cancelled'` — toast só nos
  dois primeiros. Chame DENTRO do toque, sem `await` antes: o `share()` do
  WebKit consome a ativação transitória (~5 s); arquivo que fica pronto
  depois (o .zip de fotos) cairia no download — no toque, `needsShareTap`
  detecta isso e oferece uma faixa "💾 Salvar .zip" (`showActionToast`) cujo
  toque chama o `saveFile` dentro do gesto. Chips de download em popups usam
  `dlLinkAttrs()` (sem `download` no Capacitor). .zip grande no celular:
  `buildStoreZip` (STORE + CRC-32, ~1× o payload na memória), não JSZip
  (~3×). A fonte de fotos `'local'` (kit) nunca persiste.
- **Catálogo residente em memória (`_dumps`).** Cada dump fica em memória
  como TEXTO (o que `/data/<ttl>` serve) e como GRAFO rdflib VIVO, parseado
  uma vez e mutado in place pelos RMW — nada de `STORE.read_text` + parse +
  serialize de ~430 KB por gravação (era ~120–240 ms por foto, ×6 leituras
  num save de passeio, e em GCS cada leitura era HEAD+GET). Regras: mutação
  SEMPRE via `with _mutating("images.ttl") as g:` (grafo vivo sob
  `_state_lock`; commita ao sair — serializa, grava, atualiza o texto,
  invalida o snapshot; se o corpo ou a gravação levantar, descarta o grafo
  vivo e o próximo acesso re-parseia o último estado PERSISTIDO — memória e
  store nunca divergem); o grafo vivo (`_dump_graph`) só é tocado sob o lock,
  iteração inclusive (add/remove concorrente a uma iteração estoura o store
  de memória do rdflib); leitura fora do lock usa `_load_catalog()`, um
  SNAPSHOT imutável da união posto em dia preguiçosamente depois de cada
  commit. `_tours_graph()` (feed/SSR/route-sync) segue
  cacheado por digest do texto. Escritas fora de banda no bucket
  (`state-history.sh restore`, `deploy --state`, edição manual) continuam
  exigindo `POST /reload`, que agora zera texto E grafos.
- **Uma gravação não custa o tamanho do catálogo (`backend/catalog_inc.py`,
  12/2026).** Com 164 mil triples no `images.ttl`, cada foto enviada
  re-serializava o dump inteiro (~6 s), recopiava o snapshot (~2,6 s) e
  refazia a fatia `images-geo.ttl` (~5 s): ~15 s de CPU por foto no Cloud Run
  (1 vCPU, 1 instância), que saturado deixa as requisições na fila e devolve
  **429** ("aborted after waiting too long for an available instance") pra
  todo mundo — o resto do lote e quem só abria o mapa. Agora: o grafo vivo
  mora num `TrackedMemory` (anota os nós tocados por add/remove);
  `_serialize_dump` mantém um bloco Turtle por sujeito (`DumpBlocks`) e
  re-escreve só os tocados — o arquivo é **byte a byte** o de
  `graph.serialize(format="turtle")`; `_load_catalog()` reaproveita a base do
  snapshot anterior e relê só os sujeitos tocados (`refresh_snapshot`; a base
  é recopiada no boot, depois de um descarte/`/reload` e a cada
  `SNAPSHOT_LAYER_MAX` triples mudadas); a fatia geo é montada dos blocos
  (`_images_geo_from_blocks`); `_derived_subjects` sai de um índice de
  sujeitos. Medido numa cópia do catálogo de produção: 6,5 s → ~0,15 s por
  foto (a 1ª gravação de cada processo monta os blocos, ~4 s). Regras:
  - **Fora do que os blocos cobrem, volta a serialização completa** — nó em
    branco referenciado por mais de um lugar, lista RDF, instância de
    `rdfs:Class`, contagem de triples que não fecha (`NeedsFull`), exceção no
    código dos blocos, ou `catalog_inc.usable()` falso (auto-teste contra o
    rdflib instalado: o `_BlockWriter` usa métodos internos do
    `TurtleSerializer`). Fica nela até o grafo ser recarregado; o log diz
    `[catalogo] … serialização completa`. Se isso aparecer em produção, as
    gravações voltaram a custar segundos.
  - **Mutar o grafo vivo só pela API do `Graph`** (`add`/`remove`/`+=`/`set`/
    `update`): é o que passa pelo rastreio. Nada de mexer nos índices do store.
  - O snapshot é só leitura (o store recusa `add`) e cada um é um objeto novo —
    `_media_index` compara identidade.
  - O `catalog_inc.py` está no `COPY` do Dockerfile por nome. Mudou nele ou no
    miolo do catálogo em `main.py`: `python3 test/test_catalog_inc.py
    [pasta com os .ttl de produção]` (diferencial: blocos × rdflib e snapshot ×
    união, depois de levas de mutações sorteadas; com a pasta, roda nos
    catálogos de verdade e mostra os tempos).
- **Nunca deixar o owlrl trocar os conversores de datatype do rdflib.**
  `_load_validator` seta `owlrl.DeductiveClosure.improved_datatype_generic =
  True` + `use_RDFLib_lexical_conversions()`. Sem isso, cada closure rdfs do
  pyshacl instalava `use_Alt_lexical_conversions()` GLOBALMENTE e restaurava
  no fim — e um Turtle parseado por OUTRA thread nesse intervalo saía com o
  offset dos `xsd:dateTime` deslocado uma hora (`-03:00` → `-04:00`). Como
  cada gravação re-serializava o catálogo, o desvio acumulava: 435 das 460
  datas de mídia chegaram a offsets até `-23:00` (wall-clock certo, offset
  errado — conferido contra o EXIF dos originais). Reprodutível com um
  harness de threads; o acumulado foi reparado em 09/2026 (o script de
  migração saiu do repo — git history).
- **Uploads não seguram o lock global durante a transferência.**
  `/upload-image` E `/upload-video` (este era `@serialized` inteiro) recebem
  o corpo, validam (só o `pyshacl.validate` serializa, sob `_validate_lock`)
  e gravam blobs FORA do `_state_lock`; só o RMW do catálogo, com
  re-checagem TOCTOU da colisão cross-type, roda sob o lock. Não reintroduzir
  `@serialized` num handler que lê `request.files`.
- **Data de mídia tem três estados; a hora nunca é inventada.** `dcterms:date`
  de `ph:Image` é `xsd:dateTime` (instante real — EXIF/moov), `xsd:date` (só o
  DIA é conhecido — mídia do zap: o dia é o do passeio) ou ausente. Nos dois
  últimos a mídia vale pelo dia (o próprio, ou o do `ph:capturedDuring`) às
  **23:59 -03:00**: na ordem "mais novas primeiro" fica acima das fotos com
  hora do mesmo dia; "sem data" é só quem não tem data NEM passeio datado. A
  regra mora em `effectiveDate` (`lib/media-query.js`): os records levam
  `datetime` (instante efetivo, pra ordenar/filtrar/agrupar), `dateOnly` (não
  mostrar hora — `fmtRecWhen` na galeria, `fmtMediaWhen` no app.js) e
  `dateRaw` (o literal). Espelhos que mudam JUNTO: o SPARQL de
  `buildQueryFromFacets` (COALESCE com a data do passeio; grupos por SUBSTR,
  não YEAR/MONTH, que só valem pra dateTime), `_album_sequence` no backend e
  o `mediaEffectiveDate` do app.js (delega ao `effectiveDate`). Quem ESCREVE:
  a edição de mídia (`upload_images.html?edit=`) tem dia + hora opcional (só
  o dia → `xsd:date`), os cards de envio têm "ou só o dia" (vale com
  Data/hora vazio; `cardDateLiteral`), e `ingest-whatsapp.py` grava o dia do
  passeio como `xsd:date`. O `/subir` não tem campo de data: arquivo sem EXIF
  sobe sem data e sem passeio (corrige-se no ✎ editar). Nunca gravar a hora do passeio como se fosse a da foto.
- **Rotas do RideWithGPS trazidas pro amora (v495).** `scripts/migrar-rwgps.py`
  (simula por padrão; `--gravar` escreve pelo backend, `/save-route` +
  `/upload-tour` patch) transforma cada rota do RideWithGPS usada num passeio
  numa rota salva: traçado inteiro no `sg`, até 60 pontos de arrastar, e os
  pontos de interesse em `state.pois` (`[lat, lng, nome, símbolo]`), AO LADO da
  rota — um wp fora da linha vira desvio no editor. O editor só os mostra
  (`_sidePois`, por id de rota salva) e os devolve ao salvar; o `/save-route`
  guarda os que já tinha se o estado vier sem a chave (`pois: []` tira). O
  traçado do `routes.json` fica com os 400 pontos que mais definem a forma
  (`downsample_and_round`), não um a cada N. `source: {url, date}` na entrada guarda a origem: é o que
  torna rodar de novo inofensivo, data a rota pelo passeio na lista do Carregar e
  a deixa fora da camada "Rotas salvas no Amora" (já está na do Censo).
- **"Subir imagens para este passeio" fixa o passeio (v495).**
  `openUploadModal('subir', { tour })` abre `/subir?passeio=<slug8>` ou, com a
  página já no iframe, manda `phidro-upload-tour` (navegar descartaria o lote).
  No `subir.html`, `targetTour()` é lido na escolha e vence o `detectTour`; todo
  outro caminho abre com `tour: null`, que volta à data de cada arquivo.
- **Compartilhar do passeio = menu (v494).** `rideShareItems` (app.js): link,
  colagem, GPX (síncrono, dentro do toque), FIT (`/garmin/course/t/…`) e envio
  pro app do Garmin. A colagem (`openRideCollage`, `#ride-collage-modal`) usa o
  `drawCollage` do envio com até 12 fotos do acervo, tiradas de
  `lastModelRideMedia` — que tem também as mídias SEM lugar, que `photoMarkers`
  não tem. É foto à vista: passa por `poolBlocksPhotos`.
- **Fotos do passeio = `/imagens/passeio/<slug>` (v492).** A galeria com a
  faceta Passeio em UM passeio (`applyTourRoute` / `syncAlbumUrl`): é o link que
  circula depois de um envio, porque continua valendo pro que os outros
  mandarem. `tour_photos_page` serve o `imagens.html` com o preview (capa de 3
  fotos, a mais nova primeiro) e as mídias em Markdown/HTML; o slug8 (o que a
  página de envio usa — o passeio pode não ter legível) 303a pro legível, e o
  cliente aceita os dois porque o SW serve a página sem passar pelo servidor.
  O legível chega ao cliente em `model.tours[iri].slug`.
- **Álbum = `/imagens/lista/<slug>[/<n>]`.** O backend (`album_page`) serve o
  `imagens.html` nesse path com as tags de **preview de link** (og:/twitter:)
  do álbum ou da n-ésima mídia injetadas depois do `<title>` (o `<title>` fica
  — o cliente usa ele de base do título da aba); turtle/markdown →
  `list_page`; álbum desconhecido ou falha → o estático puro. A imagem do
  preview é `GET /imagens/og/<h1>[-<h2>[-<h3>]].jpg` (Pillow, 1200×630 JPEG
  ~100 KB — o WhatsApp recusa og:image grande): 1 hash = a mídia inteira
  sobre ela mesma desfocada (+ ▶ se vídeo); 2–3 = a capa do álbum em faixas.
  Endereçada pelo conteúdo (max-age 1 dia na borda), só aceita hashes do
  catálogo e fica só em memória (LRU de 64) — um GET não grava no bucket.
  `/listas/<slug>` faz 303 pra cá e `?list=<slug>` é reescrito no cliente. Por
  isso o `imagens.html` traz `<base href="/">` — e `new URL(rel,
  location.href)` NÃO respeita o base: use `document.baseURI`. Com a faceta
  Listas numa lista só (standalone), a barra mostra o álbum; com uma foto
  aberta, `/<n>` = posição dela na ordem CANÔNICA do álbum (`albumSequence`:
  a visão padrão, agrupada por passeio — independe do agrupamento de quem
  compartilha). **A ordem total é imposta em JS** (`canonicalRowOrder`: data
  desc pelo instante, sem data no fim, desempate pelo IRI) em toda consulta
  de facetas — o Comunica NÃO aplica a 2ª chave do `ORDER BY DESC(?d) ?m` de
  forma confiável (medido: mesma data / sem data saíam embaralhadas). O
  backend ESPELHA essa ordem em `_album_sequence` pro preview do `/<n>`
  mostrar a mesma foto que o link abre — mudou `canonicalRowOrder`,
  `groupRows` ou `groupOrderStr`, mude `_album_sequence` junto (paridade
  conferida em 09/2026 contra os 10 álbuns + um álbum com as 822 mídias).
  Abrir a foto faz `pushState` (voltar = fechar);
  deslizar/setas fazem `replaceState`; embutida no iframe do app não mexe em
  URL/histórico. O `n` desloca se o álbum ganhar/perder mídia antes dela — o
  link durável de UMA mídia segue sendo `/midia/<hash>`. O SW serve essas
  navegações do cache do `imagens.html`. Anterior/próxima (deslizar, ‹ ›, ←/→)
  seguem a ordem da grade NA TELA. No toque a grade abre a foto no
  `pointerup` e o click que vem depois cairia no lightbox (fechava a foto,
  ou clicava num link do painel): `_lbOpenedAt` engole esse click fantasma.
- **Lista grande nunca vira argumentos: `for…of` + `push(x)`, não `push(...lista)`
  (v488).** O Safari aceita 65.536 argumentos por chamada (o Chrome, ~125 mil) e o
  `images-geo.ttl` já tem 76 mil triples: estourar caía no `catch` do
  `loadAllGraphs` e o mapa ficava sem foto nenhuma, calado. O `npm test` recusa
  `quads.push(...)`. Pra imitar o teto do Safari no Chromium:
  `--js-flags=--stack-size=500`.
- **Tiles da galeria (`imagens.html`) usam o `thumb.jpg`**; o `large.jpg`
  (2400 px) só com tile grande (`wantLargeTiles`) e só nos poucos que PARARAM
  na tela (`LARGE_MAX_TILES`: 11 no toque, 48 no desktop — desde a v441 o
  desktop segue a mesma regra, ver "Galeria com milhares de mídias").
  Não voltar ao `srcset "… large.jpg 2x"`: DPR 2–3 (todo celular) escolhia o
  large em TODO tile, e o WebKit decodifica em tamanho cheio o que está
  visível (sem subamostrar abaixo de 5 MP, ~17 MB cada) — o álbum de 64 fotos
  do PH 113 passava de 1 GB e o Safari do iPhone matava a aba ("A problem
  repeatedly occurred"). Pelo mesmo motivo a View Transition da galeria só
  roda com ela ≤ ~2 telas de altura: o snapshot do WebKit é do elemento
  inteiro, não da parte visível. No toque o `large.jpg` vai só pros
  `LARGE_MAX_TILES` (11) tiles mais perto do centro da tela
  (`reconcileLargeTiles`, IntersectionObserver, despejando o mais longe) e a
  grade tem no máximo 9 colunas. A **tira de fotos do modal do passeio**
  segue a mesma regra: só miniaturas (`large.jpg` só no visualizador) — ela
  derrubava o Safari nos passeios grandes.
- **Galeria com milhares de mídias (v441; medido com as 8.375 de 11/2026).**
  Quatro regras que seguram a galeria leve — não desfazer:
  - **O catálogo carrega num worker** (`lib/gallery-worker.js` →
    `MQ.loadMediaModel`): download + parse do Turtle + records fora da thread
    da página (eram 1,9 s de página travada num desktop e 7,3 s num celular —
    e do APP junto: o iframe da galeria divide a thread com o mapa). Os
    records saem de um **índice leve** (`RECORD_PREDICATES` em
    `media-query.js`), não de um N3.Store: predicado novo lido por
    `buildMediaRecords` entra nessa lista (o índice recusa o que não tem). O
    N3.Store só é montado no 1º uso da consulta Avançado (`ensureStore`).
    Worker ausente/quebrado → o mesmo caminho roda na página. A galeria e o
    worker carregam `media-query.js?api=N` — suba o N nos dois juntos.
  - **Só os tiles perto da tela são renderizados** (`content-visibility: auto`
    no `.group > .tiles` — não no grupo: o cabeçalho fica de fora, com a
    altura real) e a altura de cada grade pulada é calculada
    (`syncGroupHeights`; exata na grade quadrada). Quem mudar o tamanho dos
    tiles (zoom, layout, resize) passa por `applyGalleryLayout` ou chama
    `syncGroupHeights`, senão a barra de rolagem e a linha do tempo mentem.
  - **O `<img>` do tile entra depois** (`hydrateTile`: por grupo quando chega
    a uma tela de distância; em levas nos contêineres grandes). Criar os 8 mil
    `<img>` junto com a grade era 70–75 % de todo render. Quem lê a grade lê os
    TILES (todos no DOM desde o render), pelo `tileIndex()` — nunca
    `querySelector` por IRI nem "todos os `<img>`".
  - **`large.jpg` só no que PAROU na tela, com teto, também no desktop**
    (48 tiles; 11 no toque). Numa tela Retina o zoom padrão já passa do limiar
    do large, e com "todo tile de large, lazy" 4 s de rolagem pediam 830
    `large.jpg` (332 MB).
- **Barra da Galeria (v486).** Os filtros nascem fechados em toda tela
  (`phidro:filtersCollapsed` = `'0'` só pra quem os deixou abertos). Agrupar,
  layout e zoom (`#tb-groups`) moram na linha fixa da barra com ≥ 1100 px de
  largura e vão pra dentro do botão Filtros abaixo disso ou em tela baixa — só
  CSS, o nó não muda de lugar. No visualizador, a foto nasce no tamanho final
  pela proporção da miniatura (`sizeLbMedia`, `--ar`). As datas saem de
  `lib/dates.js` (`fmtDateShort`…), o mesmo módulo do app.js.
- **Galeria sem Comunica na visão padrão.** As facetas filtram em JS
  (`MQ.facetRows`, em `lib/media-query.js`) — tem que continuar EQUIVALENTE ao
  `buildQueryFromFacets` (mude os dois juntos); o Comunica só carrega no
  Avançado (SPARQL), e `albumSequence` é síncrono. A faceta **Série** (v445,
  `facets.series`, várias = qualquer uma) filtra pela série do PASSEIO da
  mídia: cada record leva `seriesIris` e o model leva `series` (IRI → `{code,
  title}`, o catálogo das opções); passeio que é edição de duas séries casa
  as duas e a mídia sai uma vez só. `test/media-facets.test.mjs` cobre o lado
  JS e o texto da consulta. A faceta de data usa a
  data de CALENDÁRIO gravada (`SUBSTR(STR(?d),1,10)`): o Comunica aplica o
  fuso do navegador, com o sinal trocado, a limites de data sem fuso (pedais
  noturnos sumiam). Standalone, o lightbox empilha histórico também fora de
  álbum (estado `{phLb, iri}`; voltar fecha a foto); embutida, nunca mexe em
  histórico. Mensagens: `phidro-gallery-back` (← Mapa, toque),
  `phidro-gallery-show`, `phidro-gallery-reload` (galeria → app) e
  `phidro-gallery-pick {hash}` (app → galeria: "Ver grande" abre a foto no
  mesmo documento, sem recarregar). No modo seleção do toque, "Selecionar
  tudo" e a contagem ficam no ☰ e na barra de baixo (a barra de cima não
  quebra linha).
- **Mapa no toque.** Toda rota tem uma polyline `hit` invisível na pane de
  rotas (`ROUTE_HIT_WEIGHT`: 22 px no toque, 10 px no mouse) — caminho novo
  de mostrar/esconder rota adiciona/remove `r.hit` junto; no Traçar o toque
  nela adiciona ponto (e foto/clipe perto do toque ganha da rota). Um toque a
  ≤ 16 px da borda de uma bolinha abre a foto/clipe mais próximo. O
  `focusRoute` usa `routeFitOptions()` (no celular, padding de baixo = altura
  da folha). Relaxação das fotos = base + tick (`computeRelaxBase` /
  `relaxFromBase`), sempre via `scheduleRelax(rebuild)`; `commitRelax` só
  escreve valor que mudou; `--photo-scale` fica no container do mapa, não em
  cada marcador. O slider de datas atualiza a lista no `input` e as fotos só
  no `change` (ou 250 ms parado).
- **Traçar: o MODO de roteamento é por trecho (v444).** Cada trecho lembra
  o modo que o produziu — `path.mode`, no waypoint em que ele CHEGA
  (`'straight'|'cycling'|'foot'|'energy'|'energy_road'`; ausente = sem
  proveniência: geometria importada, ou roteamento que falhou). O seletor da
  barra (`routingMode`) é só o modo dos trechos criados ou mexidos DAQUI PRA
  FRENTE: **trocar o seletor não refaz nada**, a não ser com "Refazer a rota
  inteira" ligada (v477, `traceAutoReroute`, desligada por padrão: chama o
  `rerouteAllInSelectedMode`) (até a v443 re-roteava o
  rascunho inteiro). Em A-B-C-D, arrastar B refaz A-B e B-C no modo
  selecionado; C-D fica. Regras:
  - Um trecho só muda de modo em `routeNewSegment(tp)` — ponto novo,
    arrastado, removido, inserido. Reta de propósito é `straightSegment`
    (carimbada `'straight'`); `straightPath` cru é a reta PROVISÓRIA de um
    roteamento em voo, ou o que sobra de um que falhou.
  - Refazer um trecho sem mexer nele usa o modo DELE, não o do seletor:
    `refetchPath(tp, modo)`. A varredura de pendentes roteia cada um no modo
    em que foi pedido (`_routePending`); um toggle de fonte de dados
    (`rerouteCurrentDraft` → `segmentDependsOn`, que devolve o modo) refaz os
    trechos cujo modo depende da fonte, com o seletor em qualquer posição.
  - Onde o modo viaja: undo/rascunho (`snapshot().mode`), GPX
    (`userWaypoints[].mode`), e a rota salva / link `#st=` — **`sm`**, uma
    letra por trecho na ordem do `sg` (`s c f e r`, `-` = sem proveniência;
    `segModesToString` / `segModeFromState`, o bloco "modos por trecho" do
    app.js, testado por `test/route-modes.test.mjs`). `rm` segue sendo o modo
    do SELETOR ao salvar. O backend guarda o estado como vem e só lê `wp`+`sg`.
  - **O `sg` vai sempre que há geometria** (`shareSegments`) — antes só ia com
    o seletor num modo roteado, e salvar com ele em "Reta" jogava fora a rota
    inteira (15 das 38 rotas salvas de produção em 11/2026 estão assim: `rm:
    straight`, sem `sg`). Trecho reto vai como `''`; com `rm` roteado o `sg`
    vai mesmo todo vazio (um app.js antigo trata "sem sg" como link v1 e
    re-rotearia tudo).
  - Estado antigo (sem `sm`) e GPX antigo (sem `mode`): `segModeFromState`
    deduz — com `rm` roteado, todo trecho com geometria guardada herda o
    `rm`; em `straight`, reta é reta de propósito. Nada é re-roteado ao abrir.
  - **"Editar este traçado"** num passeio cuja rota é do amora
    (`entry.provider === 'amora'`) abre a ROTA SALVA (`/saved-route/<id>` →
    `applyShareState`, adotando o id: salvar atualiza a rota do passeio) — não
    mais ~100 pontos reamostrados do `routes.json` ligados em reta. Rota do
    RideWithGPS segue no traçado amostrado (retas de propósito).
  - O popup do ponto mostra "Trecho até aqui: <modo>" (`segmentModeNote`).
  - Refazer o traçado INTEIRO no modo selecionado é uma ação à parte, no ⋯ da
    barra ("Refazer a rota inteira" → `rerouteAllInSelectedMode`; ícone `reroute`
    do vocabulário): vale pra todos os trechos, inclusive geometria importada,
    pede confirmação acima de `REROUTE_CONFIRM_THRESHOLD` e entra no
    histórico.
- **Painéis vivos: ajustar OLHANDO o mapa (v480; `.modal-window`, "Painéis vivos"
  no app.js).** Ajustes da rota (`#params-modal`, a engrenagem do Traçar),
  Câmera Topográfica (`#camera-topo-modal`) e Viário OSM (`#viario-modal`, v481)
  não são diálogos: sem véu, sem `inert`
  no fundo, sem prender o Tab (`isBlocking`), z `ui.layer.window` (abaixo dos
  modais). Um conjunto de painéis, dois arranjos — é o tamanho da tela que decide
  (`placePanes` → `data-pane`, que o CSS só lê):
  - `dock` (≥ 1000 px, ou janela baixa e larga): na vaga da direita, a mesma da
    folha do passeio, no lugar da lista. UM por vez; a folha do passeio some
    embaixo e volta quando ele fecha; abrir um passeio fecha o painel.
    `syncRightDock` é a fonte única de quanto do mapa a vaga cobre (`--dock-cover`,
    `_rightDockCover`): controle novo na direita do mapa desconta dela. A lista
    embaixo da vaga não conta como aberta (`routesSidebarOpen` = à vista): tocar
    em Passeios fecha quem estiver na frente e a mostra.
  - `float`: o `dock` depois de "Soltar" ou de arrastar pelo título; "Encaixar"
    devolve.
  - `sheet` (o resto): folha de 38vh em cima da barra do editor ou da navegação
    (`--pane-bottom`; o perfil some no celular). Puxar pra cima = `.is-tall`; pra
    baixo recolhe, depois fecha.
  **Ajuste de uma camada só mora no ⋯ › Configurar dela, não em Ajustes (v499)**: um
  `.layer-pane` no `index.html` feito de controles `data-setting="grupo.chave"`
  (`data-unit`/`data-scale` pro número ao lado da régua; `data-keep` = "Restaurar
  padrões" não mexe), mais `gear: '<dica do menu>'` e `edit: () => openLayerPane(id)`
  na entrada dela em `OVERLAY_LAYERS`. `wireSettingsControls` liga todos, os de
  Ajustes e os dos painéis; em Ajustes fica o que vale pro amora inteiro.
  Painel novo: `class="modal modal-window"`, abrir com `openPane(modal)`, fechar
  com `hidden = true` (um observer desfaz a vaga) — e o conteúdo tem que caber em
  420 px e numa folha baixa, o que importa primeiro. Com ele aberto o editor está
  VIVO: handler de teclado ou de mapa não pode supor o contrário. `openPane`
  traz de volta à vista o traçado que ficou embaixo (`keepTraceInView`, só se
  estava INTEIRO à vista); enquadre de rascunho usa `paneFitOptions()`.
  **Com o painel aberto, outra coisa pode mudar os mesmos ajustes** (cena, chip
  "Camadas da rota", importação): quem os muda por fora chama `syncPaneInputs()`,
  senão o próximo toque num campo grava de volta os valores velhos.
- **Peso, força e bike não refazem o caminho sozinhos (v480).** Cada trecho de
  menor energia guarda com que preços foi roteado (`path.costKey`,
  `routingCostKey`: só as RAZÕES entre os custos do `readCost` + o limiar de
  subida). Diferente do de agora → o aviso `#route-stale` oferece "Refazer com
  estes valores", que refaz só esses, cada um no seu modo. O carimbo viaja no
  desfazer e no rascunho, como o `mode`; rota salva, link e GPX não o levam: trecho
  sem carimbo conta como feito com os valores de agora. Propriedade nova que
  mude o custo por aresta entra na `routingCostKey`.
- **Menor energia pelo terreno: trecho longo vai por partes (v479).** Até
  `ENERGY_SINGLE_GRID_KM` (20 km), uma grade só de ~30 m (`energyRouteInner`).
  Acima, `energyRouteLong`: um GUIA na área inteira (`energyGuide`, overviews do
  FABDEM, 60–500 m por célula, sem baixar o viário: a água não barra, ganha um
  pedágio em altura por travessia e por metro) e depois partes de 15 km no cálculo
  de sempre, das quais só os primeiros 70 % ficam (a emenda não entorta a rota: num
  trecho de 40 km a energia deu 0,003 % da grade única). Nas partes o mar (0 m
  exato no FABDEM) também barra. Só a área que nem a grade de 16″ comporta
  (~1.000 km de lado) vira reta, com aviso.
- **Menor energia pelo viário: vias que ficam de fora (v475).** Quatro opções no
  painel Ajustes da rota (`#params-modal`, "Vias que a rota evita"; "Restaurar
  padrões" as desliga; ajuste técnico novo nesse painel entra em "Avançado"): sem vias rápidas (motorway/
  trunk/primary sem cicloinfra — a regra do Simujaules), sem caminhos a pé
  (path/footway/steps…, menos `bicycle=designated`), sem portões e ruas
  privadas e sem contramão (v476). A soma dos tipos é `traceAvoid` (`phidro:traceAvoid`, fora do
  `params` de propósito). Regras:
  - **A regra mora em DOIS lugares** — `web/lib/road-filter.js` e
    `_road_class` / `_road_oneway` do `build-viario.py` —, com os mesmos casos
    (`test/road-filter-cases.json`, que o `npm test` roda nos dois).
  - O grafo de SP não diz o tipo das vias: quem diz é
    `web/geo/sampa-viario-vias.bin` (commitado, vai no container), que só vale
    pro grafo de que saiu. **Re-assou o grafo → refaça este arquivo e publique os
    dois juntos** (`build-viario.py --graph-types`, ver o cabeçalho do script);
    um que não bate é recusado pelo worker e o trecho cai pro FGB. Refazer só ele
    atualiza os tipos com o OSM de hoje.
  - **Portões são NÓS do OSM**: só esse arquivo os conhece (toda aresta que
    encosta num portão é fechada; numa esquina, só as vias menores). Fora do
    grafo a opção avisa (`noteAvoidUnknown`), e o acesso particular vem das
    colunas `access`/`vehicle` do FGB (na América do Sul desde 28/12/2026).
  - **A contramão depende do SENTIDO**, não é tipo de via: vem de `roadOneway`
    (1/-1/0, na ordem em que a via está desenhada), não de `roadClass`. No arquivo
    dos tipos são os bits 3 e 4 de cada aresta (PHVC v2); no worker, uma entrada do
    `xc` por sentido. "Inverter" com a opção ligada roteia de novo os trechos do
    "pelo viário". O `south-america-viario.fgb` tem a coluna `oneway` desde
    28/12/2026; os do resto do mundo a ganham no próximo build mensal (até lá
    `noteAvoidUnknown` avisa, e some sozinho quando a coluna aparecer — aí os
    `title` das duas opções no `index.html`, que dizem onde elas valem, mudam).
  - Sem caminho só pelas permitidas, uma 2ª busca usa o MÍNIMO das outras
    (`AVOID_J_PER_M` no worker = `VIARIO_AVOID_J_PER_M` no app.js) e um aviso diz
    quantos metros (`path.avoidedM`).
- **Editor de traçado (Traçar).** Roteamento POR SEGMENTO: cada trecho tem
  seu carimbo (`tp._routeSeq`) e um resultado só entra se o carimbo, o
  vizinho anterior e as duas pontas ainda batem; `pendingRouteSeq` virou a
  ÉPOCA do rascunho (desfazer/descartar/inverter/carregar incrementam).
  Trecho pendente fica marcado no snapshot e `sweepPendingRoutes` re-pede o
  que sobrou quando nada está em voo. O histórico é empilhado ANTES do
  `await` e completado por `patchPendingHistory` (o push tardio apagava o
  refazer). Rotear em lote: `routeSegmentsBatch(tps)`, por referência, nunca
  por índice. Os snapshots do desfazer COMPARTILHAM os arrays de
  `pathFromPrev` — nunca mute um path no lugar, substitua; `HISTORY_MAX` =
  100. Carregar link `#st=`/`#rt=`, rota salva, GPX, "Editar este traçado"
  ou "Traçar a partir daqui" guarda o rascunho deslocado em
  `phidro:traceDraft:prev` (`prepareEditorReplace` / `announceStashedDraft`,
  "↺ Restaurar" no aviso e no 📂 Carregar); `saveTraceDraft` não faz nada
  fora do editor ou com o mapa vazio, e só o Descartar do ⋯ apaga o rascunho. O vínculo
  com a rota do servidor (id/nome) é por "linhagem" (`_lineageMeta`) — mudou
  id/nome fora do `pushHistory`, chame `syncLineageMeta()`. No toque,
  inserir no meio da linha exige SEGURAR (300 ms, 8 px; 2º dedo cancela). O
  movimento e a soltura desse arraste são ouvidos na JANELA, não no `<path>`
  (captura de ponteiro perdida deixava o gesto sem fim: fantasma no mapa e pan
  travado); mouse andando sem botão encerra o gesto.
  GPX em Reta com > 200 pontos vira ~150 pontos editáveis (Douglas–Peucker
  por importância) com a geometria exata no `pathFromPrev`. Gotcha do
  Leaflet: `bubblingMouseEvents:false` só vale em layer que ESCUTA o evento —
  por isso a linha do rascunho tem um listener de click vazio (sem ele o
  clique na linha vazava pro mapa e criava ponto no fim).
- **Arte de anúncio (`lib/poster.js`, Novo › Arte de anúncio).** Passo a passo pensado
  pro celular (`STEPS`: 1 rota · 2 informações · 3 mapa · 4 rótulos · 5 texto
  do post · 6 publicar; Voltar/Próximo no pé, folha mais baixa nos passos de
  mexer na arte, que sobe junto com o teclado via `visualViewport`). Usa o
  PRÓPRIO mapa como palco: o `#map` ganha o tamanho real da arte em px de
  CSS (1080×1350 / 1080×1080 / 1080×1920) + `transform: scale(s)` — o Leaflet
  1.9 e a pinça do leaflet-rotate descontam a escala do contêiner, então as
  camadas visíveis, a ordem e a rotação vêm de graça e px de tela = px da arte
  (WYSIWYG). Enquanto aberto: `body.poster-mode` esconde barra/lista/controles
  e o `norotatePane` (marcadores, popups); o `.layer-panel` é MOVIDO pro painel
  do editor e devolvido ao sair; zoomSnap 0.05 e `map._zoomAnimated = false`
  (com animação os rótulos, desenhados no canvas da arte, ficavam 250 ms atrás);
  cliques no mapa são engolidos na captura do documento (nada de popup de rota
  / foto perto do toque). Ao sair, tamanho, opções e vista voltam. A arte
  (rótulos, caixa, logos, créditos) é UM canvas desenhado pela mesma
  `renderArt` da exportação; um `<svg>` por cima tem só alvos de toque e alças
  (nós por chave, atualizados no lugar — recriar o nó debaixo do dedo soltaria
  o arraste). Rótulos são presos ao CHÃO (`a`/`b` = pontas, `c` = ponto da
  curva em t=½, lat/lng) e sempre lidos da esquerda pra direita; caixa e logos
  presos à arte. Texto letra a letra com avanço = largura do prefixo (mantém
  o kerning); a sombra sai pelo truque do shadowOffset (letra fora da tela) —
  sem depender de `ctx.filter` (suporte irregular no Safari). **Exportar** (`composeMap`) percorre
  os panes e desenha cada `<img>`/`<canvas>`/`<svg>` com a cadeia de
  transforms/opacidade de CSS até o mapa (o rotate do rotatePane incluso);
  tile sem crossOrigin é rebuscado em CORS (host sem ACAO fica de fora, com
  aviso); tiles transbordam ½ px (emenda). Estado inteiro em
  `phidro:poster:v1` (logos em data URL; sem cota, salva sem elas). Fontes
  OFL vendoradas em `fonts/` (ChunkFive, Fredoka — no lugar da Genty Sans do
  modelo, que não é livre —, Open Sans). Cores-padrão dos rótulos (do
  anúncio-modelo PH 111): rio `#ffbd59`, morro `#ff751f`, anomalia `#c2ffe1`,
  saída/chegada `#c1ff72`. `poster.js` está no `SHELL_ASSETS` (versão casada
  com o app.js); o app passa o que o módulo precisa por `createPoster(ctx)`.
  Regras do passo a passo: o toque na arte só edita o que o passo edita
  (`STEPS[].hits` — no passo do mapa todo toque move o mapa); os 3 textos da
  caixa são VINCULADOS (`bind: title|name|when`) às informações do passo 2 até
  alguém escrever por cima; legenda e descrição da imagem (alt) são geradas
  até serem editadas (`captionEdited`/`altEdited`); rótulo novo fica
  "posicionando" (o próximo toque no mapa o centra ali) e some se sair sem
  texto. O rascunho do Traçar guarda o caminho de cada ponto em `path` (não
  `pathFromPrev` — é o formato do `snapshot()`); `draftShareState` (app.js) o
  converte pro formato do `/save-route`. **Publicar**: rota em rascunho é
  salva primeiro (`/save-route`, nome único → slug); o passeio vai pelo
  `POST /upload-tour` de sempre (título, `dcterms:date`, edição da série,
  `ph:departureLocation`/`ph:arrivalLocation`, `ph:linkRoute` provider
  `ph:amora` com o host PÚBLICO — nunca localhost — e a arte em JPEG no campo
  `announcement`); `censo.key` (série/número) amarra o tourId — salvar de
  novo a mesma edição é patch, outra edição é passeio novo (não sobrescreve o
  da semana passada); "Usar os dados dele" (passo 2) liga a arte a um passeio
  que JÁ existe (patch nele). Colisão de edição vira mensagem clara. **sabiá**
  (repo irmão): o botão abre `sabia.pedalhidrografi.co/#amora=<base64url
  JSON>` ({v:1, source, title, text, images:[{url, alt}], event:{title,
  start, place, text}, link}) numa aba nova (âncora target=_blank — é o que
  sai do app da tela de início/shell nativo); a arte vai pela URL pública que
  o `/upload-tour` devolveu (`storage.googleapis.com/phidro-state/…`, CORS
  aberto) — o composer do sabiá só aceita imagem desse bucket e de
  amora.pedalhidrografi.co. Nada é publicado do amora: quem publica é a
  pessoa, no sabiá. Mudou o formato do payload → mude o `importFromAmora` do
  sabiá junto.
- **Memória e rede do roteamento (Traçar).** `touchRoutingMemory` /
  `releaseRoutingMemory` soltam o worker do grafo, os tiles de DEM, o LRU do
  FGB e os produtos do viário 30 s depois de sair do editor (ou 5 min parado
  dentro dele). DEM (SP, FABDEM, custom) SÓ pela seção "Leitura de COGs":
  `openCogHandle` (4xx = definitivo; rede/5xx/timeout = toast + nova
  tentativa em 30 s, e os pontos de uma fonte pior são refeitos quando a
  boa volta), `demTile` (LRU de tiles 512² com orçamento em bytes — 24 MB no
  toque, 64 MB no desktop — e abort contado por referência),
  `sampleDemPoints` (perfis: resolução cheia, só os tiles com pontos) e
  `loadDemHandleMosaic` (terreno: o overview mais grosso ainda ≤ 1″ — no DEM
  de SP, o IFD2 de ~21 m). **O DEM de SP tem uma moldura de até ~700 m gravada
  como 0 m, sem nodata declarado** (v482): `openSampaDem` põe `nodata = 0` e
  `frame`; o mosaico que encosta na moldura vai inteiro pro FABDEM (nos overviews
  a borda mistura zero com relevo) e o perfil passa de uma fonte pra outra nos
  últimos 300 m (`blendSampaEdge`). Não voltar a ler
  janelas do IFD0 sobre a bbox inteira (34 MB e 30 s de long tasks por trecho
  de 9 km). O grafo baixa por `fetch` simples (o SW é quem o guarda —
  `phidro-graph-v1`), com timeout de INATIVIDADE de 20 s e progresso.
  `energyRoute(from, to, mode, superseded)` devolve null quando cancelado —
  quem chama não grava esse null. **Gotcha do FGB:** o flatgeobuf 4.4 pede
  todos os lotes de feições de uma vez depois do índice e não aceita
  AbortSignal; o cancelamento marca os range requests de cada consulta com
  o header `x-phidro-fgb-query` (5º argumento do `deserialize`) e
  `installFgbFetchAbort` (wrapper do `window.fetch`) troca o marcador pelo
  signal da consulta e o remove antes da rede — numa atualização do
  flatgeobuf, confira que ele ainda chama o `fetch` global com esses
  headers. `streamFgbFeatures(url, bb, useCache, {isStale, signal, maxParts,
  keep})`: no teto devolve o parcial com `.capped`; stale rejeita com
  AbortError. `makeOsmFgbLayer` reaproveita a última carga completa enquanto
  a vista couber nela (`padFrac`/`density0`; limites podem ser função). Viário
  OSM: abre no zoom 10; até 700 mil vias no toque e 1,2 milhão no desktop,
  afinadas acima de 800 / 3200 km²; `PackedLinesLayer` cobre o quadrado da diagonal com o mapa
  girado (redesenha só quando um canto sai dele), acompanha a pinça pelo
  evento `zoom` e limita o DPR do canvas a 2. Trocar uma fonte de dados só
  re-roteia os trechos que dependem dela (proveniência `path.mode`, cada um no
  seu modo — ver "o MODO de roteamento é por trecho"): parâmetro novo que
  afete o roteamento entra em `routingSettingsNow()` e em `segmentDependsOn()`.
- **Campos de formulário no iPhone.** `showPicker()` não faz nada no iOS em
  input de data (e não lança): no toque o padrão é um input transparente
  POR CIMA do controle (`.dt-overlay` nos forms de passeio,
  `.date-pick-overlay` no filtro de datas do mapa); `showPicker()` só no
  desktop. A narrativa (`dcterms:description`) vai como literal de UMA linha
  com escapes — o multipart/form-data transforma quebra de linha nua em CRLF;
  não voltar pros `"""longos"""` nos forms. Submissão implícita (Enter) é um
  clique simulado no botão default (o `ev.submitter` não distingue): bloqueie
  o Enter no `keydown`. Inputs com 16 px no toque (menos que isso o Safari
  dá zoom ao focar).
- **Letra das páginas fora do mapa: `lib/page.css` (v489).** Censo, Memória,
  Pessoas, Custos, os formulários, `privacidade` e `changelog` linkam
  `fonts.css` → `tokens.css` → `page.css` antes do `<style>` delas; o `page.css`
  põe as três letras (título, texto, número) e o tamanho no `body` — nunca no
  `html`, que os formulários medem em `rem`. O `<style>` da página só declara o
  que é dela, sem `font-family` escrita à mão e sem letra abaixo de 13 px
  (`test/pages.test.mjs`). As páginas que o servidor monta (`/serie`, `/terms`,
  `/camadas`, `/rotas`, a ficha de `/route/…`) usam os mesmos arquivos, por
  `_DOC_PAGE_LINKS`/`_DOC_PAGE_CSS`/`_DOC_PAGE_NAV`/`_DOC_PAGE_FOOTER` do
  `main.py`; data curta no HTML do servidor = `_date_short_pt`.
- **Helpers das páginas embutidas moram em `lib/utils.js`** (`escapeHtml`,
  `safeUrl` — ver "Conteúdo sem JavaScript" —, `turtleEscape`, `TTL_PREFIXES`, `slugifyList` — tem que seguir igual ao do
  app.js, os slugs de álbum dependem disso —, `randPersonSlug`, loaders de
  N3/Tom Select/scripts, `setupEmbeddedPage`, helpers do form de passeio) e os
  tokens de cor em `lib/tokens.css` (gerado — ver "Design tokens" em Conventions;
  só tokens, linkado ANTES do `<style>` de
  cada página). As páginas importam `./lib/utils.js?api=N` — suba o N de quem
  passar a importar um nome novo (mesmo motivo do `media-pipeline.js`); o
  app.js importa sem query (vem do mesmo precache). Não recopie esses helpers
  numa página. Exceção: `memoria.html` é script clássico e tem os seus.
- **Os forms avisam o app-pai por `postMessage`** — `phidro-media-changed`
  (upload_images.html: envio, edição) e `phidro-tour-changed`
  (upload_tour.html e backfill_tours.html: save, delete). O app marca o modal como "sujo" e só
  chama `reloadPhotos()` ao fechar se algo foi salvo; fechar sem salvar não
  custa mais 4 dumps + rebuild de marcadores. Um novo caminho de escrita num
  form precisa emitir a mensagem, senão o mapa só atualiza no próximo reload.
- **Vídeo transcoda num passe só** (`transcodeClip` em upload_images.html:
  um `<video>`, dois canvases no mesmo rAF, três MediaRecorders — áudio-only,
  720p, 360p — com a trilha de áudio clonada). MediaRecorder é tempo real:
  os três passes em série custavam 3× a duração do recorte. Falhou (browser
  recusa 3 recorders)? Cai pro sequencial antigo, que fica no arquivo por
  isso. Acima dos dois está o caminho **WebCodecs** (`transcodeClipFast`,
  mediabunny — segundos em vez de tempo real); a cadeia mora em
  `processClip`. Uma mudança no modelo de saída (bitrates, lado curto,
  codecs) tem que ser feita nos DOIS motores (`VIDEO_BITRATE` é compartilhado).
- **`/upload-video` grava os blobs em paralelo** (`_write_clip_blobs`,
  ThreadPoolExecutor — eram 4 round-trips em série no GCS) e lê
  `request.files` antes de qualquer thread; continua fora do `_state_lock`.
- **Bump `sw.js` `VERSION`** on *any* change to files in `web/` —
  otherwise the service worker serves stale cached copies and the change
  won't reach users. It's a monotonic `phidro-vN` integer counter; just
  increment. For user-visible changes, also add an entry at the top of the
  `<dl class="changelog">` in `web/changelog.html` (dated, keyed to the new
  vN). That page IS the changelog: the Ajuda modal's
  `<details id="help-changelog">` in `index.html` only holds a placeholder
  and app.js fetches the `<dl>` on first open (it was ~110 KB, more than half
  of the shell, shipped on every `/passeio/` page too). Since v416 this is
  STRICT: shell and pages are served cache-first from the version's precache.
- **Contagem de uso (v458):** `web/lib/atencao.js` is a COPY of
  `client/atencao.js` in `pedalhidro/atencao` (change it there; activity codes
  and factors live in that repo's `config.json`). `web/lib/atencao-amora.js`
  says which activity each page is; on the map it's `atividadeAtual()` at the
  end of `app.js`. A new window or page that isn't plain map browsing goes in
  one of the two. What it sends must stay within what `privacidade.html` says.
- **Créditos públicos (v459):** `web/lib/creditos.js` + `creditos.css` are
  byte-for-byte COPIES of `client/creditos.{js,css}` in `pedalhidro/atencao`
  (never edit them here; re-sync by copying both, then `cmp`): the pool of
  public credits that pays the sites' cloud — alert bar, balance badge
  ("🪙 restam R$ …") and Pix recharge dialog, read from
  `atencao.pedalhidrografi.co/pool`. Loaded by `index.html` (both in
  `SHELL_ASSETS`), and by the Galeria opened outside the app only while the
  pool is empty; never inside an iframe. Rules:
  - **State at the top of `app.js`, start on its last lines.** `poolEmpty`
    (seeded from `Creditos.cached()`) sits right after the imports because
    `restoreLayerState()` calls layer `show()` mid-module;
    `window.__phidroCreditos` is the handle for the console and browser tests.
  - **At level `empty` only what spends cloud money waits**, each behind an
    `if (poolEmpty)` at its entry point — the list is the comment at the top
    of `app.js`: new uploads / new tours (`openUploadModal`, `openTourModal`;
    edits and a form with a pending batch pass), the poster's publish
    (`poolHold` → `saveCenso` in `lib/poster.js`), ghost video and audio loop,
    the Câmera Topográfica relief, the three FGB map layers (`refresh()` in
    `makeOsmFgbLayer`), `fillThumbHidro`, FABDEM elevation
    (`sampleFabdemBatch`: the next source answers, provisional) and energy
    routing outside the baked graph (`energyRouteInner`: straight segment,
    which does NOT re-route by itself later), and **photos and videos on
    display** (v461, `photosOnHold`): map dots (`applyPhotoVisibility`), the
    ride sheet's strip (`renderRoutePhotos`), `galleryShowMedia` / `#midia=`,
    the mosaic, the Galeria (`openImagensModal…`) and the whole-archive .zip.
    `loadPhotos()` itself is NOT gated: ride stats and clips come from the same
    catalog; only the image files wait. Photos from a local kit are not held.
    The Galeria opened outside the app (album / media links) asks the pool by
    itself (`poolCredits` in `imagens.html`) and loads the widget only when it
    is empty. Still showing thumbnails: `/memoria`, `/pessoas` and the HTML the
    server sends to who has no JS. Map, rides, saving a route and live location
    are never gated; standalone `/subir` and the forms inside iframes are not
    gated either.
  - **Gate inside the function, never through the checkbox** — unchecking a
    row would make `persistLayerState` overwrite the person's choice.
    `applyPool` puts everything back when the level leaves `empty`, no reload.
    A new gated layer: `pool: '<o quê> volta'` in its registry entry (dims the
    row, feeds the notice) + a line in `applyPool`. Every gated action answers
    with `poolNotice('<o quê> volta')`: the reason + "Recarregar com Pix".
  - **Placement lives in `style.css` ("v459 — créditos públicos")**, by
    setting `--creditos-*` / overriding `.creditos-bar` (reading those vars
    there fails `npm test`). At `empty` the bar cannot be dismissed, so it
    must not sit on anything in use: centred on the MAP above the toasts
    (desktop, where the open layer panel ends above it), above the nav / "+
    Novo" / map chips (phone); hidden under a modal, in the poster editor and,
    on phones, with the layer sheet open or in Traçar. The badge is a SIBLING
    Leaflet control of the map credit (`poolBadgeSlot`), moving corners with it.
  - **The recharge is a native `<dialog>`** that opens over app sheets: it is
    excluded from the modal controller's inert pass (`bgEls`) and a `window`
    capture listener keeps Esc/Tab from reaching the app while it is open.
  - **`sw.js` never answers `atencao.pedalhidrografi.co` from cache** (early
    return in the fetch handler). What the page reads and what the Pix form
    sends must stay within `privacidade.html#creditos`.
  - **Live use is the SERVER's side of it (`backend/creditos.py`, 12/2026; no
    web change).** `_pool_count` (a `before_request` in `main.py`) counts every
    request that reaches the server — what Cloud Run bills — and the module
    tells the pool the TOTAL since the process started, with a random process
    `ID` (`POST /pool/use` in atencao, site `amora`). There only what is new is
    charged, so the balance falls with amora's real requests instead of a daily
    average, and a repeated, late or lost report neither doubles nor loses use.
    Same design as cameratopo's `creditos.py` (here `fine` is always 0: the
    PAGE reads the elevation store, not this server). No secret: the identity
    token of the Cloud Run service account comes from the metadata server and
    the pool checks it against `METER_AMORA` in atencao's `wrangler.toml` —
    changed the deploy's service account, change it there. `phidro` runs as the
    project's DEFAULT compute account, shared with other services of the
    project: the token proves "a service of this project", not "amora". Cloud
    Run only gives CPU during a request, so the report leaves on a thread
    started by a request (at most every `FLUSH_S`, 15 s) and at process exit;
    it never delays or fails a request (3 s timeout, errors swallowed, one JSON
    log line a minute: "amora pool report failed"). Off outside Cloud Run (no
    `K_SERVICE`); `AMORA_POOL=off` turns it off there, `AMORA_POOL=<url>` +
    `AMORA_POOL_TOKEN_URL` are for tests (`test/live.test.mjs` in atencao). One
    `ID` per process: keep `--workers 1` (or never `--preload`). The module is
    in the Dockerfile's `COPY` by name.
- **Service worker = one precache per deploy (v416).** Every file that
  `index.html`/`app.js` loads at boot goes in `SHELL_ASSETS` — ONE atomic
  `cache.addAll` (`{cache:'no-cache'}`: fresh but 304 when unchanged), so a
  404 there blocks everyone's update (the old SW keeps control with its
  complete set). Iframe pages and their libs go in `PAGE_ASSETS`
  (best-effort). No `?v=` anywhere — `VERSION` is the only version
  mechanism; code is cache-first, so HTML and JS of two deploys never mix. A
  query-versioned import (`media-pipeline.js?api=N`) falls back offline to
  the precached copy without the query. Navigations to `/`, `/index.html`,
  `/passeio/<slug>` (the app opens tours from the path — the SSR only reaches
  crawlers and clients without a SW), `/imagens/lista/…`,
  `/imagens/passeio/…`, `/midia/<hash>`,
  `/pessoas/<slug>`, `/subir` and the iframe pages come from the precache; `?format=` bypasses
  the SW. Unversioned caches (`KEEP_CACHES`; anything else is DELETED on
  activate — don't add a page-side Cache Storage): `phidro-data-v1`
  (network-first racing a 3.5 s timer — the cached copy wins on weak 4G and
  the network updates it in the background; `data_graphs.ttl` is SWR),
  `phidro-media-v1` (photo/clip `thumb.jpg`, refetched in CORS through the
  302, FIFO 3000; `large.jpg` goes to the network and falls back to the
  thumb offline; `original.*`, clip video/audio and `tour_assets/` are never
  cached), `phidro-tiles-v1` (only layers with `crossOrigin: ''` on hosts that
  ALWAYS send ACAO — osm, satellite, rmsampa, 1850; not sara1930, whose
  WMS only sends it with an Origin), `phidro-cdn-v1`, `phidro-graph-v1` (the
  baked viário graph, cache-first, HEAD-revalidated ≤ 1×/24 h, one shared
  in-flight GET) and the FGB block cache. Install copies data/graph/CDN
  entries from the old versioned caches; opaque responses are never cached.
  Updates: skipWaiting + clients.claim, `registration.update()` when the page
  becomes visible (throttled 15 min), and `watchSwUpdates` shows "Nova versão
  do amora disponível — ↻ Atualizar" (asks first if a form is busy/dirty).
  Clients without a SW still get JS/CSS up to 4 h stale: Cloudflare's Browser
  Cache TTL rewrites the origin's `no-cache` to `max-age=14400` ("Respect
  Existing Headers" there would fix it). routes.json with no cached copy and
  no network shows "↻ Tentar de novo" (sidebar + banner, `showActionToast`)
  and retries by itself on `online`.
- **Media blob Cache-Control (`storage.blob_cache_control`).** Photo
  `thumb`/`large` (content-addressed by pHash): 1 year immutable; `original.*`
  keeps the short default (it carries the EXIF/GPS, and a privacy delete must
  not stay servable from Google's edge cache for a year); clips (keyed by the
  SOURCE vHash — a re-upload with another trim rewrites them): 1 day. Applied
  to new GCS writes and to local-mode Flask responses; objects written before
  keep 1 h until a `gcloud storage objects update --cache-control`. The
  `/photos` and `/clips` 302 itself is `public, max-age=2592000, immutable`
  (30 days): moving buckets means keeping the old one readable that long.
- **Compression + ETags are load-bearing.** The backend uses
  `flask-compress` (best-effort import; `COMPRESS_STREAMS = True` is
  required or `send_from_directory` responses — app.js, style.css — go out
  raw) and the string-built responses (`/routes.json`, `/data/<ttl>`) get
  `resp.add_etag()` + `make_conditional()` via `_conditional()`. Without
  the ETags, the SW's network-first strategy re-downloads the full 2 MB
  `routes.json` every visit instead of getting a 304. Don't strip either
  when touching those handlers. `index.html` also `<link rel="preload">`s
  `routes.json`, and app.js fetches it *without* `cache: 'no-cache'` so
  the two requests coalesce — keep them matched.
- **No backend auth.** Anyone who can reach the server can upload/delete —
  this is an intentional decision (trusted access assumed). Don't reintroduce
  a token; restrict at the edge if needed.
- **Captura: a ausência do passe é um dado, não um vazio.** O `ph:MediaSweep`
  (nó derivado `pas:<slug>_sweep`) registra o passe de coleta no grupo do zap —
  quando foi feito, quantos arquivos vieram, quem compartilhou. Os três estados
  são semanticamente distintos e não devem ser colapsados: **nó ausente** = o
  passe nunca foi feito; **`ph:collectedFileCount 0`** = foi feito e ninguém
  compartilhou; **`n`** = n arquivos. Os contribuintes ficam como LITERAL (o
  slug cru do nome do arquivo), não como IRI de pessoa — assim o passe nunca
  trava esperando alguém ser cadastrado; a resolução é um join via
  `schema:alternateName`. `ph:mediaCount` é a versão velha disso, está
  `owl:deprecated`, e **não se escreve mais nele**. Ver `docs/CAPTURA.md`.
- **Livro-razão da sincronização (`scripts/media_ledger.py`, estado em
  `.sync-state/`).** `media-ledger.jsonl` (só acrescenta; a última linha de
  cada origem é o estado dela) e `media-seen.json` (todo hash que o amora já
  teve). Fica FORA dos catálogos e do git de propósito: o repo é público e os
  nomes de arquivo carregam nome de gente — e um registro guardado nas triples
  da mídia morreria junto com ela, fazendo a foto apagada por privacidade subir
  de novo. Regras: a chave é `drive:<item-id>` (xattr
  `com.google.drivefs.item-id#S`, lido via ctypes — sobrevive a renomear
  pasta) ou `photos:<uuid>`, nunca o caminho; só `ingested`/`duplicate`/
  `excluded` encerram um arquivo (não é relido) — "sem GPS", erro e `held` são
  notas, reavaliadas a cada rodada; a sincronização é só aditiva (apagou no
  amora → respeitado; sumiu na origem → relatado, nunca propagado); **lápide**
  = hash que o amora já teve e não tem mais, e um arquivo novo a ≤
  `LAPIDE_HAMMING` (10 — mais largo que os 5 da dedup, porque errar pra menos
  republica foto apagada) de uma lápide fica `held` até alguém `liberar`;
  **falha fechada**: `--apply` sem livro PARA (clone novo/worktree tem
  `.sync-state/` vazio — o 1º uso é `semear` + `--iniciar-livro`), catálogo que
  não baixa do servidor PARA (sem fallback pro `images.ttl` do repo), arquivo
  sem id do Drive não sobe. Dry-run nunca grava no livro. Quem escrever uma
  ingestão nova (as do Fotos) usa `L.abre_livro` / `L.prepara` /
  `L.estado_da_origem` / `livro.registra` como as duas existentes.
- **"Original é sempre melhor": o original SUBSTITUI a cópia, no mesmo IRI.**
  Quando uma ingestão acha que o amora já tem a foto (Hamming ≤ 5) numa versão
  pior — sem coordenada e o original tem GPS (`ganha-gps`), só com o dia e o
  original tem hora (`ganha-hora`), ou veio do zap (`schema:datePublished`, que
  só o `ingest-whatsapp.py` grava) —, o original toma o lugar dela:
  `/upload-image` com o TTL de `med:<hash DA QUE JÁ ESTÁ>` (o endpoint é
  purge-and-replace e regrava os blobs). O IRI fica porque links, álbuns e o
  livro-razão apontam pra ele; apagar e subir de novo quebraria os três e
  criaria uma lápide segurando as outras cópias da mesma foto. Como é
  purge-and-replace, o que a mídia antiga tinha é HERDADO (`herdado` /
  `props_herdados` em `ingest-drive.py`: licença, passeio, autoria, crédito,
  álbuns, e a coordenada se o original não traz uma); o
  `schema:datePublished` NÃO é herdado — é a ausência dele (mais a data-hora/
  GPS já presentes) que impede uma segunda substituição. **Vídeo** também
  substitui (`/upload-video` com `id` = o vhash antigo), mas o casamento é
  outro: o vhash separa mal (vídeos DIFERENTES ficam a 13–20 bits; a cópia
  do zap fica a ~11 do original), então pra substituir vale o critério
  composto de `gemeo_de_video` — mesma duração (±0,25 s) E Hamming ≤ 12. A
  hora do vídeo original vem do `CreationDate` (Apple, com fuso); o
  `CreateDate` (mvhd) só vale se cair a ≤ 36 h do passeio — em arquivo que
  passou por app ele é a hora em que foi SALVO. No livro vira `ingested` com `replaced:
  <motivo>` e `media` = o hash antigo. `--sem-substituir` desliga. Mídia
  `ph:anonymized`/`ph:compressed` NUNCA é substituída (`herdado["protegida"]`):
  o arquivo publicado foi limpo de propósito, e o original devolveria o EXIF
  que a pessoa tirou. Limites:
  `thumb`/`large` têm cache imutável de 1 ano na mesma chave (quem já viu a
  cópia segue vendo a versão antiga) e um `original.jpg` antigo sobra no bucket
  quando o original novo é `.heic`.
- **Hora estimada mora em `ph:estimatedCaptureTime`, nunca no `dcterms:date`.**
  O 4º estado da data de mídia: sem hora de verdade (só o dia, ou nada), mas
  posicionada à mão num passeio que tem gravação GPS → a hora em que a
  gravação passou por aquele ponto (`georef-tracks.py --hora`; só quando passa
  UMA vez a ≤ 60 m — ida-e-volta e ponto de encontro de pedal circular ficam
  sem estimativa). Um `xsd:dateTime` no `dcterms:date` segue querendo dizer
  hora REAL e sempre ganha. Nos leitores: `effectiveDate(raw, tourDate,
  estimated)` devolve `datetime` = a estimativa (ordena no lugar certo do dia,
  não às 23:59) e `estimated: true` → os records/fotos levam `dateEstimated`,
  e a hora sai com "≈" (`fmtRecWhen`, `fmtMediaWhen`). Espelhos que mudam
  JUNTO: o SPARQL de `buildQueryFromFacets` (`?dh` = dateTime real, senão a
  estimada; depois `COALESCE(?dh, ?dm, ?dt)`) e `_media_instant` no backend.
  O `--hora` também LIMPA a estimativa que ficou velha (a mídia ganhou hora
  real, ou perdeu a posição à mão). Validação do método irmão (posição pela
  hora), em 11/2026: 579 mídias com GPS e hora de verdade → mediana de 5 m
  entre o GPS do arquivo e a posição da gravação, p90 25 m, p95 55 m.
- **Coordenada que não veio do arquivo é marcada (`ph:coordinateSource`).**
  Mídia sem GPS (a do zap) pode ser posicionada à mão: na edição
  (`upload_images.html?edit=` → "🗺 Posicionar no mapa") ou em lote na
  `georef.html` (escolhe o passeio, clica na foto, clica na rota — grava na
  hora via `/update-image` / `/update-video`, patch). O seletor desenha a rota
  do passeio (`routes.json`) e o clique gruda na linha a ≤ 36 px de TELA
  (`SNAP_PX`; "prender à rota" desliga). A marca vai no NÓ `<mídia>_geo`:
  `ph:coordinateSource ph:placedManually` (ou `ph:interpolatedFromTrack`,
  reservado pro rastro com hora). AUSENTE = lida do arquivo — o histórico todo,
  sem backfill. Regras: "à mão" é QUALQUER coordenada que não saiu do arquivo
  (nos cards de envio compara-se com `card.fileGps` no envio — digitar também
  conta; na edição toda coordenada nova é à mão); editar outro campo NÃO toca
  o nó (o patch só mexe em `schema:locationCreated` quando lat/lon mudam);
  os popups do mapa dizem "aproximada" (`geoSourceKind`/`geoSourceLabel`);
  e nas ingestões o GPS de verdade ganha da coordenada aproximada
  (`motivo_substituir` → `ganha-gps`), enquanto um original SEM GPS herda a
  coordenada COM a marca (`linha_fonte_geo`). A substituição relê a mídia no
  servidor na hora (`herdado_agora`) — o retrato do começo da rodada perderia
  uma coordenada colocada no meio dela. A lista "Padrão" segue sendo o filtro
  default do mapa: posicionar uma foto não a põe lá.
- **Predicados que penduram em nó aninhado têm `rdfs:domain` da CLASSE DO NÓ.**
  O validador roda com `inference="rdfs"`: um `rdfs:domain ph:Tour` num
  predicado do nó do passe tiparia `pas:<slug>_sweep` como `ph:Tour`, jogando-o
  na `ph:TourShape` (que exige título e data) → Violation. Vale pra
  `ph:MediaSweep`, `ph:RouteReference`, `ph:SeriesEdition`.
- **`ph:totalDuration` é fallback, não fonte.** O tempo total (saída→chegada)
  é DERIVADO de `ph:arrivedAt − ph:departedAt` sempre que os dois existem; o
  literal `ph:totalDuration` (xsd:duration) só é gravado quando NENHUM dos
  dois horários existe (o form `upload_tour.html` deduz o horário que falta
  quando há só um, e REMOVE o predicado no patch quando há os dois). Leitores
  (censo) derivam primeiro e caem no literal. Não gravar os dois juntos.
- **Um patch que não mexe na rota não rebusca a geometria.** `_sync_tour_route`
  reusa os `latlngs` já em `routes.json` quando o `ph:linkRoute` não mudou, e
  não reescreve o arquivo se a entrada ficou idêntica. Sem isso, escritas em
  lote (87 passes, 87 gravações) viravam centenas de fetches de GPX no RWGPS +
  centenas de rewrites de um JSON de 2 MB — e, com Object Versioning, cada
  rewrite deixa uma geração noncurrent parada por 90 dias. Pra forçar a
  rebusca: `scripts/build-routes.py`.
- **`PUBLIC_BASE_URL`**: sem ela, o backend grava no catálogo o host pelo qual
  o cliente chegou (`request.host_url`) — e um backend de dev assa
  `http://localhost:8080/…` num `schema:image` que depois sobe pra produção
  (foi o que aconteceu com o PH/96). Quem auto-hospeda deve setá-la. As shapes
  avisam e o painel de captura mostra a arte local como lacuna.
- **Ontology:** reuse consolidated vocabularies (schema.org, PROV-O, QUDT,
  GeoSPARQL, Dublin Core); mint `ph:` terms only for what is specific to
  Pedal Hidrográfico.
- **Cloud Run is the hosted deploy target** at
  `https://amora.pedalhidrografi.co/` via `scripts/deploy-cloudrun.sh`;
  the same backend (`backend/main.py`) also runs locally for dev or
  self-hosting — `storage.py` abstracts state via `STORAGE_BACKEND=local`
  (filesystem) vs `gcs` (bucket). The old Raspberry Pi deploy was retired.
  The old read-only static mirror at `tiles.pedalhidrografi.co/rotas_app`
  (deployed by the now-removed `scripts/deploy.sh`) is retired.
- **gunicorn runs with `--workers 1` everywhere** (Dockerfile, .plist).
  The mutation lock (`_state_lock`) is per-process; with 2+
  workers, concurrent uploads land in different processes and the second
  read-modify-write of the TTL catalogs silently discards the first (lost
  update). Concurrency comes from threads; Cloud Run scales by instances.
  Don't "tune" the worker count up.
- **Local↔bucket sync is guarded against lost updates.** The dual-writer
  state files — `uploads.ttl`, `tours.ttl`, `routes.json` — are mutated both
  locally (build scripts, edits) and server-side (uploads, Tour CRUD via the
  bucket). `data_graphs.ttl` is pushed alongside them but is NOT itself
  dual-writer: the backend never mutates it (it's a static VoID shim, see
  Architecture above), so it only ever changes if you hand-edit it locally.
  `web/saved_routes.json` (the route-editor's save library, `/save-route` /
  `/delete-route`) is also server-mutated bucket-first state but currently
  sits outside this guarded sync — there's no local↔bucket round-trip for it
  yet. `scripts/sync-guard.sh`
  (sourced by `deploy-cloudrun.sh` and `pull-cloudrun.sh`) stashes the MD5
  of the last successful sync in `.sync-state/` (gitignored, per-machine)
  and refuses any copy whose destination changed since that baseline AND
  differs from the source — exit 3 with reconciliation instructions.
  `--force` overrides (and establishes the baseline on first use on a new
  machine). Don't bypass the guard with raw `gcloud storage cp`; photos/
  and clips/ are content-addressed and additive, so they stay unguarded.
- **The server is the sole writer of the catalogs in normal ops.** Photo/
  video uploads, Tour CRUD, and deletes all go through the backend
  (`upload_*.html` forms → POST); `routes.json` is server-owned (incremental
  sync on Tour CRUD). The only local catalog-writers left are the **batch/
  recovery** scripts: `build-clips.py` (writes `uploads.ttl`) and
  `build-routes.py` (full `routes.json` rebuild). Treat them as round-trip:
  `pull-cloudrun.sh` → run → `deploy-cloudrun.sh --state[-only]` (sync-guarded).
  Don't hand-edit `tours.ttl`/`uploads.ttl` — edit tours via
  `upload_tour.html?id=` (`mode=patch`) or `backfill_tours.html`; if you must
  hand-edit, pull first and push immediately through the guarded scripts.
- **The bucket has Object Versioning + a lifecycle rule** (enabled idempotently
  on every `deploy-cloudrun.sh`, mirroring the CORS block). Every server write
  to a state file keeps the prior generation; noncurrent versions expire after
  90 days (`daysSinceNoncurrentTime` — never `age`, which would delete live
  objects). This is the recovery net for a clobber / bad purge / lost update.
  Browse + recover with `scripts/state-history.sh list|diff|restore <file>`;
  `restore` is non-destructive (writes a new current generation) — follow it
  with `POST /reload` so the backend re-reads. Local (`STORAGE_BACKEND=local`)
  has no equivalent; history there is just git for the tracked TTLs.
- **GCS read gotcha (Cloud Run).** Always use `bucket.get_blob(key)`
  rather than `bucket.blob(key) + download_as_text()` — the bare-blob form
  produced silently-stale content in Cloud Run despite the bucket having
  one current generation. See `GCSStateStore.read_text` in
  `backend/storage.py` for the fix.
- **Cloud Run container stays magrinho.** `.gcloudignore` /
  `.dockerignore` exclude `web/photos/` and `web/clips/` entirely (not
  just `raw/`). The runtime handlers `/photos/<path>` and `/clips/<path>`
  redirect to the bucket's public URL in `gcs` mode (302 → much faster
  than streaming through Flask). To populate the bucket with local
  `build-clips.py` outputs and locally-collected uploads, run
  `scripts/deploy-cloudrun.sh --state-only`.
- Comments and UI strings are in Portuguese; code identifiers in English.

## Verify before finishing

- JS in `web/`: load it in a browser (or the existing dev server) — the
  browser surfaces syntax errors immediately. No standalone JS tooling here.
- Bump `web/sw.js` `VERSION` if any file under `web/` changed.
- `python -m py_compile backend/main.py`
- Mexeu num renderer de página, num shell (`index`/`imagens`/`pessoas`/
  `censo.html`) ou no `backend/mdhtml.py`: `python3 test/test_mdhtml.py` e
  `python3 scripts/check-nojs.py http://127.0.0.1:<porta>` com o backend local
  no ar (ver "Conteúdo sem JavaScript").
- `npm test` (tokens, cores, ícones, `safeUrl`, modos por trecho do Traçar,
  facetas da galeria, campos do relevo da Câmera Topográfica, vias do "pelo
  viário") se mexeu em
  `web/style.css`, `web/index.html`, `web/app.js`, `web/sw.js`,
  `web/lib/utils.js`, `web/lib/media-query.js`, `web/lib/ctopo-field.js`,
  `web/lib/road-filter.js`, `scripts/build-viario.py`, `web/memoria.html` ou `design/`.
- Ontology / shapes / data: parse with `rdflib` after editing `*.ttl`.

## Build & deploy

- `python scripts/build-routes.py` — **full rebuild** of `web/routes.json` by
  reading `web/data/tours.ttl` (the Tour catalog) and fetching each
  referenced GPX from RideWithGPS. Requires `python-dotenv` plus
  `RWGPS_API_KEY` / `RWGPS_AUTH_TOKEN` in `.env`. **Not the normal path** —
  the backend keeps `routes.json` incrementally on every Tour CRUD; use this
  only for bake/recovery, then push via `deploy-cloudrun.sh --state`.
- `python scripts/build-clips.py` — re-encode anything in `web/clips/raw/`
  to 360p/720p mp4 + `.m4a` audio + thumbnail, and upsert each as a
  `ph:Video` in `web/data/uploads.ttl` (associates with nearest tour
  within ±12 h). See "Clips workflow" above. Requires `ffmpeg` + `exiftool`.
- **Every push to `main` deploys to production** (amora.pedalhidrografi.co):
  `.github/workflows/deploy.yml` runs `deploy-cloudrun.sh --no-catalog-push`
  via keyless WIF (code + shapes/ontology only — never catalogs or state).
  Pushes touching only `docs/`, `design/`, `test/`, `research/`, `eink/`, `*.md`,
  `.vscode/` or `.github/` skip it; the Actions tab has a manual "Run workflow" button. So
  don't push half-done `web/` work to `main` — use a branch. The manual script
  below is still the path for `--state`/`--state-only` syncs.
- `bash scripts/deploy-cloudrun.sh` — build + deploy backend to Cloud Run
  (project `pedal-hidrografico`, region `southamerica-east1`, service
  `phidro`, bucket `phidro-state`). Reads `RWGPS_API_KEY`/`RWGPS_AUTH_TOKEN`
  from the local `.env` and injects them as service env vars (the `.env`
  itself never enters the build context — it's in `.gcloudignore`). Flags:
  - `--state` build + deploy + sync mutable state (`uploads.ttl`,
    `data_graphs.ttl`, `routes.json`, `photos/`, `clips/`, `tour_assets/`)
    to the bucket
  - `--state-only` just sync mutable state, skip rebuild
  - `--mirror` make the bucket an exact mirror of local (deletes objects
    that no longer exist locally; pairs with `--state`/`--state-only`)
  - `--force` override the anti-clobber guard (see Conventions)
  - `--dry-run` preview without executing
- Local backend: `pip install -r backend/requirements.txt && python backend/main.py`
  (defaults to port 8000; override with `PORT=…`). See `backend/README.md`.

## Open loose ends

- **`web/data/uploads.ttl` and `web/photos/<phash>/`** are runtime artifacts
  of the backend — gitignore or commit per your deploy strategy. The CDN
  mirror shows no photos until those files exist at the destination.
- **`web/clips/raw/`** holds source videos (large; ~800 MB total).
  Probably want gitignored. The build artifacts (`*.360p.mp4`,
  `*.720p.mp4`, `audio/*.m4a`, `*.thumb.jpg`) are smaller and can be
  committed if you want the static mirror to ship clips, or generated in
  CI. The catalog of triples lives in `web/data/uploads.ttl` (single
  source of truth for both images and videos). For Cloud Run, all of
  `web/clips/` and `web/photos/` is excluded from the container and lives
  in the `phidro-state` bucket — push local outputs with
  `scripts/deploy-cloudrun.sh --state-only`.
- **`web/upload_videos.html`** is a permanent redirect stub pointing at
  `upload_images.html` (which now handles both media types). Safe to
  delete once you're sure no bookmark uses the old URL.

## Notes

- Working files we changed this cycle are likely uncommitted — check
  `git status` and commit with meaningful messages.
- Permanent deletions (files, data) should be left to the user — provide the
  commands rather than running them.
