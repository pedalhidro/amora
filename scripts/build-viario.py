#!/usr/bin/env python
"""Constrói os FlatGeobuf (FGB) do viário da América do Sul a partir do
extrato Geofabrik, próprios pra leitura por RANGE REQUEST no navegador
("Menor energia pelo viário" / modo terreno).

Antes este script enxugava um gpkg local de SP (~152 MB → ~125 MB) que o app
baixava INTEIRO e consultava via sql.js. A migração pra FlatGeobuf muda tudo:
o índice espacial (packed Hilbert R-tree) do FGB permite ao cliente buscar só
os BYTES da bbox visível via HTTP Range — o tamanho do arquivo deixa de
importar pro usuário, o que viabiliza cobrir a América do Sul inteira.

Pipeline (fonte = south-america-latest.osm.pbf, ~4 GB, cacheado em ignore/):

  - `osmium tags-filter w/highway` pré-filtra o pbf (load-bearing: sem isso o
    driver OSM do ogr2ogr varre o continente inteiro por camada);
  - ogr2ogr → `south-america-viario.fgb` com geometria + colunas finas
    (VIARIO_COLUMNS) promovidas a campo via um osmconf.ini mínimo escrito
    pelo script (substitui o antigo instr/substr no hstore `other_tags`).
    Valores CRUS do OSM — o cliente já trata (`bridge && bridge !== 'no'`,
    `tunnel === 'yes'`, `parseInt(layer)`). `bridge`/`tunnel`/`layer` servem
    ao roteamento; o tipo da via (`highway`) e a cicloinfra (`bicycle`,
    `cycleway*`) são o que o Simujaules lê pra deixar de fora vias expressas
    e avenidas principais sem cicloinfra (custam ~8 % no tamanho);
  - `--water`: `osmium tags-filter` de água → dois FGBs (FGB é mono-camada):
    `south-america-water-areas.fgb` (polígonos: natural=water /
    landuse=reservoir / waterway=riverbank) e
    `south-america-water-rivers.fgb` (linhas: waterway=river);
  - `--sea`: `world-sea.fgb`, o MAR como polígonos, do MUNDO inteiro (~1,3 GB,
    ~53 mil feições). Não vem do extrato Geofabrik: é o produto "water
    polygons" do osmdata.openstreetmap.de (FOSSGIS), que o osmcoastline deriva
    do `natural=coastline` do OSM e já entrega fechado, com a orientação
    resolvida e recortado em ladrilhos que se sobrepõem 0,001°. Aqui é só
    baixar o zip (~910 MB) e converter com um ogr2ogr (~1,5 min) — não precisa
    do pbf nem do osmium, então `--no-viario --sea` roda sozinho. É o que barra
    o oceano na máscara de água do Simujaules: os dois FGBs do `--water` não
    trazem o mar (o OSM não tem polígono de mar, só a linha de costa), e o
    FABDEM guarda o mar como terreno válido a 0 m;
  - `--layers`: os dois FGBs das CAMADAS DE MAPA (o que antes vinha do
    Overpass ao vivo):
    `south-america-hidro.fgb` (linhas: `waterway=*` + `natural=ridge`, com
    `tunnel`/`name` — a camada "Morros e Águas"),
    `south-america-cicloinfra.fgb` (linhas: ciclovias, caminhos compartilhados
    e vias com ciclofaixa — a camada "Cicloinfra OSM");
  - EPSG:4326 nativo do pbf — nada de reprojeção; índice espacial é o
    default do driver FlatGeobuf.

Depois de gerar, suba pro mesmo host dos DEMs. ATENÇÃO: **SEM -Z nos .fgb** —
`Content-Encoding: gzip` no GCS quebra os range requests que o cliente usa
(o transcoding decompressivo ignora Range):

    gcloud storage cp --cache-control="public,max-age=86400" \\
        ignore/south-america-water-areas.fgb \\
        ignore/south-america-water-rivers.fgb \\
        gs://telhas/viario/
    # acima de 500 MB (viário, world-sea): `private`, senão a Cloudflare tenta
    # cachear, ignora o Range e devolve o arquivo inteiro (ver build-fgb.yml)
    gcloud storage cp --cache-control="private,max-age=86400" \\
        ignore/south-america-viario.fgb \\
        ignore/world-sea.fgb \\
        gs://telhas/viario/

(servidos em https://fabdem.pedalhidrografi.co/viario/<nome>.fgb (R2) — ver
VIARIO_FGB_URL / WATER_*_FGB_URL em web/app.js). Verificação pós-upload:

    curl -sI -H 'Range: bytes=0-15' \\
        https://fabdem.pedalhidrografi.co/viario/south-america-viario.fgb
    # esperar: 206 + Content-Range, sem Content-Encoding

Requisitos: ogr2ogr (GDAL ≥ 3.1, driver FlatGeobuf) e osmium no PATH;
`--graph` requer também os bindings Python do GDAL (`from osgeo import ogr` —
brew install gdal / apt install python3-gdal).

Roda:
    python scripts/build-viario.py                # só o viário
    python scripts/build-viario.py --water        # viário + água
    python scripts/build-viario.py --water --graph
    # o que o job semanal roda (pula o viário, que é o build caro):
    python scripts/build-viario.py --no-viario --water --layers --sea
    # só o mar (não baixa o pbf de ~4 GB nem precisa do osmium):
    python scripts/build-viario.py --no-viario --sea
    # teste rápido com um extrato pequeno (mesmos nomes de saída!):
    python scripts/build-viario.py --extract \\
        https://download.geofabrik.de/south-america/ecuador-latest.osm.pbf

Além dos FGBs, `--graph` (ou `--graph-only`, se o FGB do viário já existe)
cozinha o GRAFO BINÁRIO pré-pronto `ignore/sampa-viario-graph.bin` — nós com
elevação já amostrada (DEM de SP + FABDEM via /vsicurl) e tabuleiros
achatados — que é o que o "Menor energia pelo viário" baixa em vez de montar
o grafo por sessão. O grafo segue RECORTADO à região de SP (GRAPH_BBOX — a
cobertura dos DEMs manda; fora dela o roteamento cai pro FGB/Overpass).

As elevações levam o TRATAMENTO σ do mapa (`--graph-sigma`, default 30 m =
o demSmoothSigmaM do app.js) sobre o mosaico fundido, ANTES de amostrar por
nó — senão o grafo pré-cozido seria o único consumidor de roteamento lendo
relevo cru, e o ruído sub-célula inflaria h₊ (medido num trecho plano de
5,5 km: 110 kJ com elevação crua contra 79 kJ tratada, pra uma estimativa
route-level de 66 kJ). `--graph-src` aceita um `/vsicurl/https://…`, então
dá pra assar sem baixar os ~4,5 GB do FGB (o índice serve só a bbox).

Ver o bloco "Grafo pré-cozido" abaixo. Sobe pro R2 (bucket `telhas`, que é quem
responde por telhas.pedalhidrografi.co desde 11/2026 — o `gs://telhas` não é
mais lido pelo navegador), guardado em gzip com Content-Encoding (ok: é baixado
inteiro). Credenciais R2_TELHAS_* e R2_FABDEM_ENDPOINT no `.env`:

    gzip -9 -c ignore/sampa-viario-graph.bin | \\
      AWS_ACCESS_KEY_ID=$R2_TELHAS_ACCESS_KEY_ID \\
      AWS_SECRET_ACCESS_KEY=$R2_TELHAS_ACCESS_SECRET AWS_REGION=auto \\
      s5cmd --endpoint-url $R2_FABDEM_ENDPOINT pipe \\
        --content-encoding gzip --content-type application/octet-stream \\
        --cache-control "public,max-age=86400, no-transform" \\
        s3://telhas/viario/sampa-viario-graph.bin

O bake também escreve `web/geo/sampa-viario-vias.bin` — o tipo de cada via do
grafo (via rápida / caminho a pé / portão ou via particular), que as opções do
"Menor energia pelo viário" usam. Ele só vale pro grafo de que saiu: suba o
grafo e commite este arquivo JUNTOS. Só os tipos, pro grafo que já está
publicado (pede osmium, numpy e scipy; menos de 2 min):

    curl --compressed -o ignore/sampa-viario-graph.bin \\
        https://telhas.pedalhidrografi.co/viario/sampa-viario-graph.bin
    curl -L -o ignore/sao-paulo.osm.pbf \\
        https://download.openstreetmap.fr/extracts/south-america/brazil/southeast/sao-paulo-latest.osm.pbf
    python scripts/build-viario.py --graph-types ignore/sampa-viario-graph.bin \\
        --types-pbf ignore/sao-paulo.osm.pbf
"""
from __future__ import annotations
import argparse
import functools
import gzip
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import time
from array import array
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IGNORE = ROOT / "ignore"

# Fonte: extrato Geofabrik da América do Sul (~4 GB). Cacheado em ignore/ e
# MANTIDO por padrão (re-baixar dói) — `--drop-pbf` apaga ao final.
GEOFABRIK_URL = "https://download.geofabrik.de/south-america-latest.osm.pbf"

OUT_VIARIO = IGNORE / "south-america-viario.fgb"
OUT_WATER_AREAS = IGNORE / "south-america-water-areas.fgb"
OUT_WATER_RIVERS = IGNORE / "south-america-water-rivers.fgb"
# Camadas de mapa (--layers): o que a "Morros e Águas" e a "Cicloinfra OSM"
# liam do Overpass ao vivo, agora assadas pro mesmo host dos outros FGBs.
# O mar (--sea): polígonos de oceano do mundo inteiro, do osmdata.openstreetmap.de
# (FOSSGIS; dados © OpenStreetMap, ODbL). "split" = recortado em ladrilhos, o
# que mantém cada feição pequena pro range request; "4326" = já em lon/lat.
OSMDATA_SEA_URL = "https://osmdata.openstreetmap.de/download/water-polygons-split-4326.zip"
OSMDATA_SEA_SHP = "water-polygons-split-4326/water_polygons.shp"   # caminho DENTRO do zip
OUT_SEA = IGNORE / "world-sea.fgb"
OUT_HIDRO = IGNORE / "south-america-hidro.fgb"
OUT_CICLOINFRA = IGNORE / "south-america-cicloinfra.fgb"

# ─── Licença dos dados ────────────────────────────────────────────────────────
# Todo arquivo que sai daqui é banco de dados DERIVADO do OpenStreetMap. A ODbL
# (e a diretriz de atribuição da OSMF: "in a readme or metadata") pede que o
# crédito e a licença acompanhem o arquivo. Vai dos dois jeitos:
#   - `LICENSE.txt`, publicado na mesma pasta dos arquivos (write_licence_notice;
#     o build-fgb.yml sobe ele junto);
#   - no cabeçalho de cada FGB, título + descrição (_licence_lco) — só quando o
#     GDAL sabe gravar: `-lco TITLE=` / `DESCRIPTION=` existem a partir do 3.9, e
#     o runner do CI (Ubuntu 24.04) traz o 3.8. Lá vale só o LICENSE.txt.
OSM_COPYRIGHT_URL = "https://www.openstreetmap.org/copyright"
ODBL_URL = "https://opendatacommons.org/licenses/odbl/1-0/"
OUT_LICENCE = IGNORE / "LICENSE.txt"
FGB_LICENCE_LINE = ("© OpenStreetMap contributors. Open Database License (ODbL) 1.0: "
                    f"{ODBL_URL} - {OSM_COPYRIGHT_URL}")
LICENCE_NOTICE = """\
Pedal Hidrográfico (amora): dados derivados do OpenStreetMap
============================================================

© OpenStreetMap contributors (colaboradores do OpenStreetMap)
Licença: Open Database License (ODbL) 1.0
  {odbl}
Direitos autorais e licença do OpenStreetMap:
  {osm}

Os arquivos desta pasta são extraídos do OpenStreetMap:

  south-america-viario.fgb        vias (highway=*) da América do Sul
  south-america-hidro.fgb         cursos d'água e cristas da América do Sul
  south-america-cicloinfra.fgb    infraestrutura cicloviária da América do Sul
  south-america-water-areas.fgb   corpos d'água (polígonos) da América do Sul
  south-america-water-rivers.fgb  rios (linhas) da América do Sul
  world-sea.fgb                   oceano, polígonos do mundo
  world-viario-*.fgb              vias (highway=*) do resto do mundo, em partes
  world-water-areas-*.fgb         corpos d'água do resto do mundo, em partes
  world-water-rivers-*.fgb        rios do resto do mundo, em partes
  sampa-viario-graph.bin          grafo viário da Grande São Paulo (a malha é
                                  do OpenStreetMap; as altitudes vêm de modelos
                                  de elevação, que têm licença própria)

Você pode copiar, distribuir e adaptar estes dados, desde que dê o crédito ao
OpenStreetMap e a quem contribui com ele. Se alterar os dados ou construir
sobre eles, o resultado só pode ser distribuído sob a mesma licença.

Origem: extratos por continente da Geofabrik (download.geofabrik.de); o
oceano vem dos "water polygons" do osmdata.openstreetmap.de (FOSSGIS).
Gerado por scripts/build-viario.py, em https://github.com/pedalhidro/amora
Este aviso foi escrito em {date} (UTC).

------------------------------------------------------------------------

English

The files in this folder are extracts of OpenStreetMap data, © OpenStreetMap
contributors, made available under the Open Database License (ODbL) 1.0:
  {odbl}
See {osm} for the copyright and licence of OpenStreetMap.

You are free to copy, distribute and adapt the data, as long as you credit
OpenStreetMap and its contributors. If you alter or build upon the data, you
may distribute the result only under the same licence. In the road graph
(sampa-viario-graph.bin) the network is OpenStreetMap; the elevations come
from elevation models that carry their own licences.
"""


def write_licence_notice() -> Path:
    """Escreve o LICENSE.txt que acompanha os arquivos publicados."""
    OUT_LICENCE.write_text(
        LICENCE_NOTICE.format(odbl=ODBL_URL, osm=OSM_COPYRIGHT_URL,
                              date=time.strftime("%Y-%m-%d", time.gmtime())),
        encoding="utf-8")
    return OUT_LICENCE


@functools.lru_cache(maxsize=1)
def _gdal_version() -> tuple[int, int]:
    """(major, minor) do ogr2ogr no PATH; (0, 0) se não der pra ler."""
    try:
        out = subprocess.run(["ogr2ogr", "--version"], capture_output=True,
                             text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        return (0, 0)
    m = re.search(r"GDAL (\d+)\.(\d+)", out)
    return (int(m.group(1)), int(m.group(2))) if m else (0, 0)


def _licence_lco(title: str) -> list[str]:
    """Opções do ogr2ogr que gravam crédito + licença no cabeçalho do FGB.

    Vazio com GDAL < 3.9 (a opção não existe; ver o bloco acima).
    """
    if _gdal_version() < (3, 9):
        return []
    return ["-lco", f"TITLE={title}", "-lco", f"DESCRIPTION={FGB_LICENCE_LINE}"]

# Valores de `cycleway[:left|:right|:both]` que contam como ciclofaixa — os
# MESMOS do regex que a consulta Overpass usava, agora como lista SQL (o
# -where do OGR não tem regex portátil).
CYCLEWAY_LANE_VALUES = ("lane", "track", "opposite_lane", "opposite_track",
                        "shared_lane", "share_busway")

# Colunas do south-america-viario.fgb, com os nomes SANEADOS pelo GDAL (ver
# OSMCONF). Um nome que não exista no OSMCONF derruba o ogr2ogr, e o build.
VIARIO_COLUMNS = ("bridge", "tunnel", "layer", "highway", "bicycle",
                  "cycleway", "cycleway_left", "cycleway_right", "cycleway_both",
                  "access", "vehicle",
                  "oneway", "oneway_bicycle", "junction", "cycleway_oneway",
                  "cycleway_left_oneway", "cycleway_right_oneway", "cycleway_both_oneway")

# osmconf.ini mínimo pro driver OSM do GDAL. `attributes=` é a UNIÃO do que
# todas as saídas precisam (highway fica implícito no pré-filtro, mas entra
# como campo pra permitir -where "highway IS NOT NULL" — proteção contra um
# pbf não pré-filtrado). Listar demais NÃO engorda saída nenhuma: cada build
# fixa o próprio schema com `-select`, e `other_tags=no` mantém os FGBs finos.
#
# ATENÇÃO ao `:` — o GDAL aceita a chave crua do OSM aqui (`cycleway:left`)
# mas SANEIA o nome do campo pra `cycleway_left`. É esse nome saneado que vale
# no `-select`, no `-where` e do lado do cliente (`props.cycleway_left` em
# web/app.js); usar `cycleway:left` ali dá
# `ERROR 1: "cycleway:left" not recognised as an available field`.
OSMCONF = """\
closed_ways_are_polygons=aeroway,amenity,boundary,building,craft,geological,historic,landuse,leisure,military,natural,office,place,shop,sport,tourism,highway=platform,public_transport=platform

[points]
osm_id=no
attributes=name
other_tags=no

[lines]
osm_id=no
attributes=highway,bridge,tunnel,layer,waterway,natural,name,bicycle,surface,cycleway,cycleway:left,cycleway:right,cycleway:both,access,vehicle,oneway,oneway:bicycle,junction,cycleway:oneway,cycleway:left:oneway,cycleway:right:oneway,cycleway:both:oneway
other_tags=no

[multipolygons]
osm_id=no
osm_way_id=no
attributes=natural,landuse,waterway
other_tags=no

[multilinestrings]
osm_id=no
attributes=type
other_tags=no

[other_relations]
osm_id=no
attributes=type
other_tags=no
"""


def _run(cmd: list[str]) -> None:
    print("$ " + " ".join(str(c) for c in cmd))
    subprocess.run([str(c) for c in cmd], check=True)


def download_pbf(url: str, dest: Path) -> None:
    if dest.exists():
        print(f"→ reusando {dest.name} ({dest.stat().st_size / 1e6:.0f} MB) — apague pra re-baixar")
        return
    print(f"→ baixando extrato Geofabrik → {dest.name}")
    _run(["curl", "-fL", "--retry", "10", "--retry-delay", "60", "--retry-all-errors", "-C", "-", "-o", dest, url])


def build_viario_fgb(pbf: Path, out: Path) -> None:
    """south-america-viario.fgb: linhas highway com as VIARIO_COLUMNS."""
    hw_pbf = IGNORE / (pbf.stem + "-highways.osm.pbf")
    if hw_pbf.exists() and hw_pbf.stat().st_mtime >= pbf.stat().st_mtime:
        print(f"→ reusando {hw_pbf.name} (apague pra re-filtrar)")
    else:
        _run(["osmium", "tags-filter", pbf, "w/highway", "-o", hw_pbf, "--overwrite"])
    viario_fgb_from_highways(hw_pbf, out, "Vias da América do Sul (OpenStreetMap)")


def viario_fgb_from_highways(hw_pbf: Path, out: Path, title: str) -> None:
    """Um pbf só de vias → FGB com as VIARIO_COLUMNS (também o build-mundo.py)."""
    conf = _write_osmconf()
    out.unlink(missing_ok=True)
    # OSM_MAX_TMPFILE_SIZE (MB): cache de nós do driver OSM num tempfile só.
    # TEMPORARY_DIR: o sort Hilbert do driver FGB escreve temporários grandes —
    # aponta pra ignore/ (o /tmp do sandbox/laptop pode ser pequeno).
    _run(["ogr2ogr", "-f", "FlatGeobuf", out, hw_pbf, "lines",
          "-oo", f"CONFIG_FILE={conf}",
          "-select", ",".join(VIARIO_COLUMNS),
          "-where", "highway IS NOT NULL",
          "-nlt", "LINESTRING",
          "-lco", f"TEMPORARY_DIR={IGNORE}",
          *_licence_lco(title),
          "--config", "OSM_MAX_TMPFILE_SIZE", "4000"])
    print(f"→ {out.name}: {out.stat().st_size / 1e6:.0f} MB")


def build_water_fgbs(pbf: Path) -> None:
    """Água em DOIS FGBs (FGB é mono-camada; polígono e linha separados —
    mesma razão dos dois pipelines osmium antigos: o contorno do polígono não
    pode duplicar como linha). O app rasteriza: polígono→preenche, linha→barreira."""
    ar_pbf = IGNORE / "water-area.osm.pbf"
    rv_pbf = IGNORE / "water-river.osm.pbf"
    filter_water(pbf, ar_pbf, rv_pbf)
    water_fgbs_from(ar_pbf, rv_pbf, OUT_WATER_AREAS, OUT_WATER_RIVERS, "da América do Sul")
    for tmp in (ar_pbf, rv_pbf):
        tmp.unlink(missing_ok=True)


def filter_water(pbf: Path, ar_pbf: Path, rv_pbf: Path) -> None:
    """Do extrato inteiro, só a água: áreas num pbf, rios no outro."""
    _run(["osmium", "tags-filter", pbf, "-o", ar_pbf, "--overwrite",
          "nwr/natural=water", "nwr/landuse=reservoir", "nwr/waterway=riverbank"])
    _run(["osmium", "tags-filter", pbf, "-o", rv_pbf, "--overwrite", "w/waterway=river"])


def water_fgbs_from(ar_pbf: Path, rv_pbf: Path, out_areas: Path, out_rivers: Path, where: str) -> None:
    """Os dois pbfs de água → os dois FGBs (também o build-mundo.py)."""
    conf = _write_osmconf()
    out_areas.unlink(missing_ok=True)
    _run(["ogr2ogr", "-f", "FlatGeobuf", out_areas, ar_pbf, "multipolygons",
          "-oo", f"CONFIG_FILE={conf}",
          "-select", "natural",
          "-nlt", "MULTIPOLYGON",
          "-lco", f"TEMPORARY_DIR={IGNORE}",
          *_licence_lco(f"Corpos d'água {where} (OpenStreetMap)"),
          "--config", "OSM_MAX_TMPFILE_SIZE", "4000"])
    out_rivers.unlink(missing_ok=True)
    _run(["ogr2ogr", "-f", "FlatGeobuf", out_rivers, rv_pbf, "lines",
          "-oo", f"CONFIG_FILE={conf}",
          "-select", "waterway",
          "-nlt", "LINESTRING",
          "-lco", f"TEMPORARY_DIR={IGNORE}",
          *_licence_lco(f"Rios {where} (OpenStreetMap)"),
          "--config", "OSM_MAX_TMPFILE_SIZE", "4000"])
    print(f"→ {out_areas.name}: {out_areas.stat().st_size / 1e6:.0f} MB · "
          f"{out_rivers.name}: {out_rivers.stat().st_size / 1e6:.0f} MB")


def build_sea_fgb() -> None:
    """world-sea.fgb: o oceano como polígonos (mundo inteiro).

    O OSM não tem polígono de mar — só `natural=coastline`, linhas com a terra
    à esquerda. O osmcoastline (FOSSGIS) fecha essas linhas em polígonos de
    água e publica o resultado todo dia; aqui só convertemos o shapefile pra
    FlatGeobuf (o índice espacial é o default do driver). Sem atributos
    (`-select ""`): o cliente só preenche a geometria.

    Os ladrilhos SE SOBREPÕEM (0,001°) de propósito, pra não sobrar fresta na
    emenda — quem rasteriza tem que tratar cada feição como um corpo próprio
    (um par-ímpar único sobre dois polígonos sobrepostos cancela a faixa).
    """
    zip_path = IGNORE / Path(OSMDATA_SEA_URL).name
    if zip_path.exists():
        print(f"→ reusando {zip_path.name} ({zip_path.stat().st_size / 1e6:.0f} MB) — apague pra re-baixar")
    else:
        print(f"→ baixando os polígonos de mar (osmdata.openstreetmap.de) → {zip_path.name}")
        _run(["curl", "-fL", "--retry", "4", "-C", "-", "-o", zip_path, OSMDATA_SEA_URL])
    OUT_SEA.unlink(missing_ok=True)
    _run(["ogr2ogr", "-f", "FlatGeobuf", OUT_SEA,
          f"/vsizip/{zip_path.resolve()}/{OSMDATA_SEA_SHP}",
          "-nln", "sea",
          "-select", "",
          "-nlt", "POLYGON",
          "-lco", f"TEMPORARY_DIR={IGNORE}",
          *_licence_lco("Oceano, polígonos do mundo (OpenStreetMap)")])
    print(f"→ {OUT_SEA.name}: {OUT_SEA.stat().st_size / 1e6:.0f} MB")


# ─── Camadas de mapa (--layers) ───────────────────────────────────────────────
# "Morros e Águas" e "Cicloinfra OSM" liam o Overpass a cada pan/zoom: lento,
# sujeito ao rate limit do servidor do OSM e sem funcionar offline. Agora saem
# daqui, pros MESMOS range requests que o viário já usa — o cliente busca só os
# bytes da bbox visível (ver web/app.js §"Camadas OSM por FlatGeobuf").


def _write_osmconf() -> Path:
    """Escreve (idempotente) o osmconf.ini compartilhado e devolve o caminho."""
    conf = IGNORE / "osmconf-viario.ini"
    conf.write_text(OSMCONF)
    return conf


def _write_hidro_osmconf() -> Path:
    """osmconf só do hidro, com `natural` FORA de closed_ways_are_polygons.

    `natural` está na lista compartilhada por causa do build de água, que lê
    `natural=water` da camada multipolygons. Mas a lista é global por arquivo de
    config: com ela, uma way FECHADA de `natural=ridge` (uma crista em laço) é
    roteada pro multipolygons e some da camada `lines` — some, portanto, da
    "Morros e Águas", que a consulta Overpass (`way["natural"="ridge"]`, sem
    distinguir aberta de fechada) trazia. Tirar `natural` daqui devolve as
    cristas fechadas pras linhas; `natural=water` fechado continua irrelevante
    porque o -where do hidro só aceita waterway=* ou natural=ridge.
    """
    conf = IGNORE / "osmconf-hidro.ini"
    head, _, rest = OSMCONF.partition("\n")
    kept = ",".join(k for k in head.split("=", 1)[1].split(",") if k != "natural")
    conf.write_text(f"closed_ways_are_polygons={kept}\n{rest}")
    return conf


def build_hidro_fgb(pbf: Path) -> None:
    """south-america-hidro.fgb: linhas de água + cristas ("Morros e Águas").

    Mesmo conjunto que a consulta Overpass trazia (`way["waterway"]` +
    `way["natural"="ridge"]`), mais `tunnel` (o traço pontilhado dos trechos
    canalizados) e `name` (o tooltip). Sem filtrar valor de `waterway`: a
    camada desenha rio (verde, grosso) e todo o resto (ocre, fino), igual antes.
    """
    hi_pbf = IGNORE / (pbf.stem + "-hidro.osm.pbf")
    _run(["osmium", "tags-filter", pbf, "-o", hi_pbf, "--overwrite",
          "w/waterway", "w/natural=ridge"])
    conf = _write_hidro_osmconf()
    OUT_HIDRO.unlink(missing_ok=True)
    # "natural" precisa de aspas — é palavra reservada de SQL (NATURAL JOIN).
    _run(["ogr2ogr", "-f", "FlatGeobuf", OUT_HIDRO, hi_pbf, "lines",
          "-oo", f"CONFIG_FILE={conf}",
          "-select", "waterway,natural,tunnel,name",
          "-where", "waterway IS NOT NULL OR \"natural\" = 'ridge'",
          "-nlt", "LINESTRING",
          "-lco", f"TEMPORARY_DIR={IGNORE}",
          *_licence_lco("Cursos d'água e cristas da América do Sul (OpenStreetMap)"),
          "--config", "OSM_MAX_TMPFILE_SIZE", "4000"])
    hi_pbf.unlink(missing_ok=True)
    print(f"→ {OUT_HIDRO.name}: {OUT_HIDRO.stat().st_size / 1e6:.0f} MB")


def build_cicloinfra_fgb(pbf: Path) -> None:
    """south-america-cicloinfra.fgb: ciclovias, caminhos compartilhados e vias
    com ciclofaixa ("Cicloinfra OSM")."""
    ci_pbf = IGNORE / (pbf.stem + "-cicloinfra.osm.pbf")
    # `tags-filter` é UNIÃO de expressões e não casa valor por regex, então não
    # dá pra exprimir "highway=* E cycleway~lane|track|…" nele. Pré-filtra um
    # SUPERCONJUNTO barato (qualquer via com uma dessas chaves) e deixa o
    # -where do OGR fechar a conta exata — que é o mesmo predicado da consulta
    # Overpass antiga.
    _run(["osmium", "tags-filter", pbf, "-o", ci_pbf, "--overwrite",
          "w/highway=cycleway", "w/cycleway", "w/cycleway:left",
          "w/cycleway:right", "w/cycleway:both", "w/bicycle"])
    conf = _write_osmconf()
    vals = ",".join(f"'{v}'" for v in CYCLEWAY_LANE_VALUES)
    # Nomes SANEADOS pelo GDAL (`cycleway:left` → `cycleway_left`) — ver OSMCONF.
    lane = " OR ".join(f"{c} IN ({vals})" for c in
                       ("cycleway", "cycleway_left", "cycleway_right", "cycleway_both"))
    where = ("highway = 'cycleway'"
             " OR (highway = 'path' AND bicycle IN ('yes','designated'))"
             f" OR (highway IS NOT NULL AND ({lane}))")
    OUT_CICLOINFRA.unlink(missing_ok=True)
    _run(["ogr2ogr", "-f", "FlatGeobuf", OUT_CICLOINFRA, ci_pbf, "lines",
          "-oo", f"CONFIG_FILE={conf}",
          "-select", "highway,bicycle,cycleway,cycleway_left,cycleway_right,"
                     "cycleway_both,surface,name",
          "-where", where,
          "-nlt", "LINESTRING",
          "-lco", f"TEMPORARY_DIR={IGNORE}",
          *_licence_lco("Infraestrutura cicloviária da América do Sul (OpenStreetMap)"),
          "--config", "OSM_MAX_TMPFILE_SIZE", "4000"])
    ci_pbf.unlink(missing_ok=True)
    print(f"→ {OUT_CICLOINFRA.name}: {OUT_CICLOINFRA.stat().st_size / 1e6:.0f} MB")


# ─── Grafo pré-cozido (--graph) ───────────────────────────────────────────────
# Em vez de o navegador consultar o FGB + amostrar o DEM + montar o grafo A
# CADA sessão, o bake produz `sampa-viario-graph.bin`: um grafo binário
# compacto com as ELEVAÇÕES JÁ AMOSTRADAS por nó (DEM de SP ~5 m onde cobre,
# FABDEM no resto — mesma prioridade do runtime) e os tabuleiros (ponte/túnel)
# já achatados em rampa entre os apoios. O app decodifica com typed arrays
# (zero parse pesado) e roteia direto — ver ensureViarioGraph /
# bakedViarioRoute em web/app.js.
#
# Fidelidade com o viarioGraphRoute do app: mesma quantização de junção
# (1e-6 grau), mesma fórmula de distância (equiretangular · cos da latitude
# média) e arestas longas DENSIFICADAS a ~1 célula do FABDEM (30,9 m) — os
# substeps do profile-sampling do runtime viram nós de grau 2, o que dá o
# MESMO custo total por aresta (o custo v2 é aditivo ao longo da cadeia) sem
# precisar do DEM no cliente.
#
# Formato (little-endian; seções alinhadas a 4 bytes — pad entre elas):
#   header: magic 'PHVG' (4 bytes), u32 version=1, u32 N, u32 NESC, u32 EX,
#           u32 reserved
#   dLat  i16[N]   delta em µgrau do nó anterior na ordem de emissão
#   dLng  i16[N]   (sentinela dLat=-32768 → coords absolutas na lista esc)
#   elev  i16[N]   elevação em decímetros (nodata → 0, igual ao runtime)
#   flags u8[N]    bit0 = interior de tabuleiro (deck), bit1 = aresta de
#                  cadeia pro nó i+1 (dist em chainDist[i])
#   chainDist u16[N]  comprimento da aresta de cadeia em dm (0 se sem bit1)
#   escIdx u32[NESC], escLat i32[NESC], escLng i32[NESC]  escapes (µgrau abs)
#   exU u32[EX], exV u32[EX], exDist u16[EX]  arestas explícitas (junções)
#
# O JS reconstrói o CSR (indptr/targets) num passe — ver decodeViarioGraph.

# R2 (custom domain; tiles na raiz do bucket, sem segmento /fabdem/)
FABDEM_BASE = "https://fabdem.pedalhidrografi.co/"
SAMPA_DEM_URL = "https://telhas.pedalhidrografi.co/dem/sampa_geral.tif"
ARCSEC = 1.0 / 3600.0            # célula do FABDEM (~30,9 m) — grade do bake
M_DEG = 111320.0                 # mesma constante do app.js
DENSIFY_M = ARCSEC * M_DEG       # ~30,92 m — casa com o cellM do runtime
DECK_MAX_SEG_M = 600.0           # só pra caber em u16 dm; rampa é linear mesmo
DEFAULT_GRAPH_OUT = IGNORE / "sampa-viario-graph.bin"
EARTH_R = 6378137.0              # mesma constante do energyRoute (app.js)
# Tratamento σ do mapa aplicado ao mosaico ANTES de amostrar as elevações por
# nó — espelha o DEFAULT_PARAMS.demSmoothSigmaM do app.js (Entry 74). Manter
# os dois em sincronia: é o mesmo relevo que o roteamento por energia lê.
DEFAULT_GRAPH_SIGMA_M = 30.0
# Guarda de sanidade entre as duas fontes de DEM ao fundir o mosaico do bake:
# acima disto o valor do DEM de SP é considerado buraco/artefato e fica o
# FABDEM. Ver o comentário em DemSampler.__init__.
SRC_DISAGREE_MAX_M = 100.0
GRAPH_TMP = IGNORE / "graph-tmp"

# Recorte do grafo: a extensão do antigo gpkg de SP (a cobertura DEM manda —
# fora dela não há elevação boa pra assar). O FGB continental é filtrado a
# esta bbox via SetSpatialFilterRect. Sobrepõe com --graph-bbox W,S,E,N.
GRAPH_BBOX = (-47.419098, -24.041109, -45.807267, -23.088709)


def fabdem_tile_name(lat: int, lon: int) -> str:
    ns = "N" if lat >= 0 else "S"
    ew = "E" if lon >= 0 else "W"
    return f"{ns}{abs(lat):02d}{ew}{abs(lon):03d}_FABDEM_V1-2.tif"


def _url_exists(url: str) -> bool:
    # curl em vez de urllib: o Python do python.org no macOS vem sem os
    # certificados TLS do sistema (CERTIFICATE_VERIFY_FAILED); o curl usa os
    # do SO — e o script já depende dele pro download do Geofabrik.
    r = subprocess.run(["curl", "-sIf", "-o", os.devnull, "--max-time", "30", url])
    return r.returncode == 0


def _parse_envi_hdr(hdr: Path) -> tuple[int, int]:
    """(samples, lines) do header ENVI."""
    samples = lines = None
    for ln in hdr.read_text().splitlines():
        k, _, v = ln.partition("=")
        k = k.strip().lower()
        if k == "samples":
            samples = int(v.strip())
        elif k == "lines":
            lines = int(v.strip())
    if not samples or not lines:
        raise RuntimeError(f"header ENVI sem samples/lines: {hdr}")
    return samples, lines


def _warp_to_grid(src: str, dst: Path, bbox: tuple[float, float, float, float],
                  nodata: str | None) -> None:
    """gdalwarp da fonte pra grade global do FABDEM (ARCSEC) recortada à bbox.
    -r near = mesmo vizinho-mais-próximo do runtime. Reusa o artefato se já
    existe (apague ignore/graph-tmp/ pra forçar re-warp)."""
    if dst.with_suffix(".bin").exists():
        print(f"→ reusando {dst.with_suffix('.bin').name} (apague ignore/graph-tmp/ pra re-warpar)")
        return
    w, s, e, n = bbox
    cmd = ["gdalwarp", "-of", "ENVI", "-ot", "Float32", "-r", "near",
           "-te", f"{w:.10f}", f"{s:.10f}", f"{e:.10f}", f"{n:.10f}",
           "-tr", f"{ARCSEC:.12f}", f"{ARCSEC:.12f}",
           "-multi", "-wo", "NUM_THREADS=ALL_CPUS",
           "-dstnodata", "-9999"]
    if nodata is not None:
        cmd += ["-srcnodata", nodata]
    cmd += [src, str(dst.with_suffix(".bin"))]
    _run(cmd)


def _smooth_heights_in_place(height, mask, H: int, W: int,
                             dx_m: float, dy_m: float, sigma_m: float):
    """Tratamento σ do mapa (bicycling-energy-model, Entry 74) — PORTE FIEL do
    smoothHeightsInPlace do app.js (que por sua vez é cópia à mão do sampasimu,
    travada pelo test-dem-smoothing.mjs de lá).

    Gaussiana SEPARÁVEL (horizontal e depois vertical), NORMALIZADA PELA
    MÁSCARA (num/den só soma vizinhos válidos e dentro da grade), truncada em
    3σ, com σ_px por eixo derivado do passo em metros. Escreve só onde a
    máscara vale. NÃO trocar por um blur genérico: os σ do estudo só valem
    pra ESTA transformação.

    Sem isto, o grafo pré-cozido saía com elevação CRUA enquanto todo o resto
    do roteamento por energia lia o mosaico tratado — o ruído sub-célula
    fabricava micro-subidas e inflava h₊ (e portanto o custo v2).

    Recebe/devolve um array 1-D (H·W) float32 do numpy.
    """
    try:
        import numpy as np
    except ImportError as e:                                  # pragma: no cover
        raise RuntimeError("numpy ausente — necessário pro tratamento σ do bake "
                           "(pip install numpy, ou use --graph-sigma 0)") from e
    if not (sigma_m > 0):
        return np.asarray(height, dtype=np.float32).ravel()

    h = np.asarray(height, dtype=np.float64).reshape(H, W)
    m = np.asarray(mask, dtype=bool).reshape(H, W)
    mf = m.astype(np.float64)

    for sig_px, horizontal in ((sigma_m / dx_m, True), (sigma_m / dy_m, False)):
        R = math.ceil(3 * sig_px)
        if R < 1:
            continue
        w = [math.exp(-(k * k) / (2 * sig_px * sig_px)) for k in range(R + 1)]
        v = np.where(m, h, 0.0)
        num = w[0] * v
        den = w[0] * mf
        for k in range(1, R + 1):
            wk = w[k]
            # `k >= W` (ou `>= H`): não existe vizinho a essa distância na
            # linha/coluna — pular. Sem a guarda, `W - k` fica negativo e o
            # slice devolve uma fatia deslocada em vez de vazia.
            if horizontal:
                if k >= W:
                    continue
                # vizinho em c+k contribui pra saída em c, e vice-versa.
                num[:, :W - k] += wk * v[:, k:];  den[:, :W - k] += wk * mf[:, k:]
                num[:, k:]     += wk * v[:, :W - k]; den[:, k:]  += wk * mf[:, :W - k]
            else:
                if k >= H:
                    continue
                num[:H - k, :] += wk * v[k:, :];  den[:H - k, :] += wk * mf[k:, :]
                num[k:, :]     += wk * v[:H - k, :]; den[k:, :]  += wk * mf[:H - k, :]
        safe = den > 0
        h = np.where(m & safe, num / np.where(safe, den, 1.0), h)

    return h.astype(np.float32).ravel()


class DemSampler:
    """Elevação por lat/lng na grade do bake: DEM de SP (5 m, reamostrado) onde
    cobre, FABDEM no resto, 0.0 onde nenhum cobre (igual ao sampleElev do
    runtime, que devolve 0 fora da máscara).

    As duas fontes são FUNDIDAS num mosaico único (SP onde vale, FABDEM no
    resto) e esse mosaico leva o TRATAMENTO σ do mapa antes de qualquer
    amostragem — o mesmo que o runtime aplica em energyRoute. Antes as
    elevações eram assadas cruas, e o grafo pré-cozido (fonte PRIMÁRIA do
    "menor energia pelo viário" em SP) era o único consumidor de roteamento
    lendo relevo não-tratado."""

    def __init__(self, bbox: tuple[float, float, float, float],
                 sigma_m: float = DEFAULT_GRAPH_SIGMA_M) -> None:
        GRAPH_TMP.mkdir(parents=True, exist_ok=True)
        w, s, e, n = bbox
        self.west, self.north = w, n
        self.W = round((e - w) / ARCSEC)
        self.H = round((n - s) / ARCSEC)

        # FABDEM: VRT dos tiles 1°×1° que existem no bucket.
        tiles = []
        for lat in range(math.floor(s), math.floor(n - 1e-9) + 1):
            for lon in range(math.floor(w), math.floor(e - 1e-9) + 1):
                url = FABDEM_BASE + fabdem_tile_name(lat, lon)
                if _url_exists(url):
                    tiles.append("/vsicurl/" + url)
                else:
                    print(f"  (FABDEM ausente: {fabdem_tile_name(lat, lon)} — pulando)")
        if not tiles:
            raise RuntimeError("nenhum tile FABDEM encontrado pra bbox")
        vrt = GRAPH_TMP / "fabdem.vrt"
        if not vrt.exists():
            _run(["gdalbuildvrt", str(vrt)] + tiles)
        _warp_to_grid(str(vrt), GRAPH_TMP / "fabdem-grid", bbox, nodata="-9999")
        _warp_to_grid("/vsicurl/" + SAMPA_DEM_URL, GRAPH_TMP / "sampa-grid", bbox, nodata=None)

        # Funde as duas fontes num mosaico único (SP onde vale, FABDEM no
        # resto) e aplica o tratamento σ — o runtime suaviza o mosaico, não
        # cada fonte separada, então a fusão vem ANTES da suavização.
        try:
            import numpy as np
        except ImportError as e:                              # pragma: no cover
            raise RuntimeError("numpy ausente — necessário pro bake do grafo "
                               "(pip install numpy)") from e
        fab = np.asarray(self._read_grid(GRAPH_TMP / "fabdem-grid"), dtype=np.float32)
        sampa = np.asarray(self._read_grid(GRAPH_TMP / "sampa-grid"), dtype=np.float32)
        ok_s = (sampa != -9999.0) & np.isfinite(sampa)
        ok_f = (fab != -9999.0) & np.isfinite(fab)
        # O DEM municipal de SP tem BURACOS gravados como ~0 m em vez de
        # nodata — ~91 mil células marcando nível do mar no meio da cidade,
        # espalhadas pelo INTERIOR da extensão dele (não só na borda). O bake
        # antigo amostrava esses 0 direto (o grafo em produção tem nó a 0,2 m
        # em plena SP) e, com o tratamento σ, cada buraco desses passaria a
        # contaminar a vizinhança inteira. Onde as duas fontes discordam
        # MUITO, fica o FABDEM (global e consistente): a discordância real
        # entre um DEM de 5 m e um de 30 m fica uma ordem de grandeza abaixo
        # deste limiar (medido: 2,9% das células > 20 m, e quase todas elas
        # > 400 m — ou seja, os dois regimes são bem separados).
        bad_s = ok_s & ok_f & (np.abs(sampa - fab) > SRC_DISAGREE_MAX_M)
        n_bad = int(bad_s.sum())
        if n_bad:
            print(f"→ DEM de SP: {n_bad} células descartadas por discordarem "
                  f">{SRC_DISAGREE_MAX_M:g} m do FABDEM (buracos gravados como 0 m)")
        ok_s = ok_s & ~bad_s
        self.mask = (ok_s | ok_f)
        self.h = np.where(ok_s, sampa, np.where(ok_f, fab, 0.0)).astype(np.float32)
        del fab, sampa, ok_s, ok_f
        cover = int(self.mask.sum())
        print(f"→ mosaico fundido: {cover}/{self.W * self.H} células com cobertura "
              f"({100.0 * cover / (self.W * self.H):.1f}%)")

        # Passo da célula em metros na latitude média — MESMA fórmula do
        # energyRoute (EARTH_R e cos da latitude média da bbox).
        mid_lat = (s + n) / 2.0
        dy = ARCSEC * math.pi / 180.0 * EARTH_R
        dx = dy * math.cos(math.radians(mid_lat))
        self.sigma_m = sigma_m
        if sigma_m > 0:
            t0 = time.time()
            self.h = _smooth_heights_in_place(self.h, self.mask, self.H, self.W,
                                              dx, dy, sigma_m)
            print(f"→ tratamento σ={sigma_m:g} m aplicado ao mosaico "
                  f"(dx={dx:.2f} m, dy={dy:.2f} m) em {time.time() - t0:.1f} s")
        else:
            print("→ tratamento σ DESLIGADO (--graph-sigma 0) — elevação crua")

    def _read_grid(self, base: Path) -> array:
        samples, lines = _parse_envi_hdr(base.with_suffix(".hdr"))
        if (samples, lines) != (self.W, self.H):
            raise RuntimeError(f"{base.name}: grade {samples}×{lines} ≠ esperada {self.W}×{self.H}")
        a = array("f")
        with open(base.with_suffix(".bin"), "rb") as f:
            a.fromfile(f, self.W * self.H)
        if sys.byteorder != "little":
            a.byteswap()
        return a

    def elev(self, lat: float, lng: float) -> float:
        r = round((self.north - lat) / ARCSEC)
        c = round((lng - self.west) / ARCSEC)
        if r < 0 or r >= self.H or c < 0 or c >= self.W:
            return 0.0
        i = r * self.W + c
        return float(self.h[i]) if self.mask[i] else 0.0


def _seg_len_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Mesma equiretangular do app.js (M_DEG e cos da latitude média)."""
    d_lat = (b[1] - a[1]) * M_DEG
    d_lng = (b[0] - a[0]) * M_DEG * math.cos(math.radians((a[1] + b[1]) / 2))
    return math.hypot(d_lat, d_lng)


def _iter_fgb_lines(fgb: Path, bbox: tuple[float, float, float, float],
                    with_class: bool = False):
    """Itera (pts, bridge, tunnel) das linhas do FGB que tocam a bbox, via
    bindings Python do GDAL (o índice espacial do FGB serve o filtro); com
    `with_class`, mais o _road_class da via (e os bits _NO_AHEAD, _NO_BACK e _STREET). pts = [(lng, lat), …]. Substitui o antigo leitor sqlite3+WKB do gpkg."""
    try:
        from osgeo import ogr
    except ImportError as e:
        raise RuntimeError(
            "bindings Python do GDAL ausentes (from osgeo import ogr) — "
            "brew install gdal / apt install python3-gdal") from e
    ogr.UseExceptions()
    if str(fgb).startswith("/vsi"):
        # A Cloudflare que fronteia o bucket às vezes responde o HEAD de sonda
        # do GDAL sem `Accept-Ranges`, e ele desiste com "Range downloading not
        # supported by this server!" — mesmo com o GET ranged funcionando
        # (206). Sem o HEAD, o driver vai direto no range e o índice do FGB
        # baixa só a faixa da bbox.
        from osgeo import gdal
        gdal.SetConfigOption("CPL_VSIL_CURL_USE_HEAD", "NO")
        gdal.SetConfigOption("GDAL_DISABLE_READDIR_ON_OPEN", "YES")
    ds = ogr.Open(str(fgb))
    if ds is None:
        raise RuntimeError(f"não consegui abrir {fgb}")
    lyr = ds.GetLayer(0)
    w, s, e, n = bbox
    lyr.SetSpatialFilterRect(w, s, e, n)
    defn = lyr.GetLayerDefn()
    i_bridge = defn.GetFieldIndex("bridge")
    i_tunnel = defn.GetFieldIndex("tunnel")
    index = {k: defn.GetFieldIndex(k) for k in VIARIO_COLUMNS}
    if with_class and min(index["highway"], index["access"], index["oneway"]) < 0:
        raise RuntimeError(f"{fgb}: sem as colunas highway/access/oneway — não dá pra saber o tipo das vias")
    for feat in lyr:
        g = feat.GetGeometryRef()
        if g is None:
            continue
        bridge = feat.GetField(i_bridge) if i_bridge >= 0 else None
        tunnel = feat.GetField(i_tunnel) if i_tunnel >= 0 else None
        cls = 0
        if with_class:
            def tag(k: str):
                return feat.GetField(index[k]) if index[k] >= 0 else None
            cls = _road_class(tag) | {0: 0, 1: _NO_BACK, -1: _NO_AHEAD}[_road_oneway(tag)]
            if feat.GetField(index["highway"]) not in _MINOR_WAYS:
                cls |= _STREET
        t = g.GetGeometryType()
        flat = ogr.GT_Flatten(t)
        if flat == ogr.wkbLineString:
            parts = [g]
        elif flat == ogr.wkbMultiLineString:
            parts = [g.GetGeometryRef(k) for k in range(g.GetGeometryCount())]
        else:
            continue
        for part in parts:
            pts = [(p[0], p[1]) for p in part.GetPoints()]
            if len(pts) >= 2:
                if with_class:
                    yield pts, bridge, tunnel, cls
                else:
                    yield pts, bridge, tunnel


def bake_graph(fgb: Path | str, out: Path, graph_bbox: tuple[float, float, float, float],
               sigma_m: float = DEFAULT_GRAPH_SIGMA_M) -> None:
    pad = 0.01
    bbox = (math.floor((graph_bbox[0] - pad) / ARCSEC) * ARCSEC,
            math.floor((graph_bbox[1] - pad) / ARCSEC) * ARCSEC,
            math.ceil((graph_bbox[2] + pad) / ARCSEC) * ARCSEC,
            math.ceil((graph_bbox[3] + pad) / ARCSEC) * ARCSEC)
    print(f"→ bbox do grafo: {bbox}")
    dem = DemSampler(bbox, sigma_m)
    print(f"→ DEM {dem.W}×{dem.H} pronto")

    # Nós — mesma identidade de junção do runtime: round(coord · 1e6).
    key2id: dict[tuple[int, int], int] = {}
    lat_us = array("i"); lng_us = array("i")     # µgrau absoluto
    elev_dm = array("h"); flags = array("B"); chain_dm = array("H")
    ex_u = array("I"); ex_v = array("I"); ex_dm = array("H")

    def get_node(lng: float, lat: float, elev_m: float | None, deck: bool) -> int:
        k = (round(lat * 1e6), round(lng * 1e6))
        nid = key2id.get(k)
        if nid is not None:
            return nid                      # primeiro registro vence (como no app)
        nid = len(lat_us)
        key2id[k] = nid
        lat_us.append(k[0]); lng_us.append(k[1])
        h = dem.elev(lat, lng) if elev_m is None else elev_m
        elev_dm.append(max(-32767, min(32767, round(h * 10))))
        flags.append(1 if deck else 0)
        chain_dm.append(0)
        return nid

    def add_edge(a: int, b: int, dist_m: float) -> None:
        if a == b:
            return
        dm = min(65535, round(dist_m * 10))
        if b == a + 1 and (flags[a] & 2) == 0:
            flags[a] |= 2
            chain_dm[a] = dm
        else:
            ex_u.append(a); ex_v.append(b); ex_dm.append(dm)

    n_feat = n_deck = 0
    for pts, bridge, tunnel in _iter_fgb_lines(fgb, graph_bbox):
        is_deck = bool(bridge and bridge != "no") or tunnel == "yes"
        n_feat += 1
        if is_deck:
            n_deck += 1
        # Rampa do tabuleiro: elevação linear (por comprimento de arco)
        # entre os apoios NO SOLO — igual ao `flat` do viarioGraphRoute.
        ramp = None
        if is_deck:
            h0 = dem.elev(pts[0][1], pts[0][0])
            h1 = dem.elev(pts[-1][1], pts[-1][0])
            arc = [0.0]
            for i in range(1, len(pts)):
                arc.append(arc[-1] + _seg_len_m(pts[i - 1], pts[i]))
            total = arc[-1]
            ramp = [h0 + (h1 - h0) * (a / total) if total > 0 else h0 for a in arc]
        prev_id = -1
        for i, (lng, lat) in enumerate(pts):
            interior = is_deck and 0 < i < len(pts) - 1
            nid = get_node(lng, lat, ramp[i] if interior else None, interior)
            if prev_id >= 0 and nid != prev_id:
                d = _seg_len_m(pts[i - 1], pts[i])
                step = DECK_MAX_SEG_M if is_deck else DENSIFY_M
                nsub = max(1, math.ceil(d / step))
                if nsub == 1:
                    add_edge(prev_id, nid, d)
                else:
                    # Densifica: os substeps do profile-sampling do runtime
                    # viram nós de grau 2 (custo aditivo → total idêntico).
                    # Num tabuleiro, os pontos intermediários seguem a rampa.
                    la0, lg0 = pts[i - 1][1], pts[i - 1][0]
                    la1, lg1 = lat, lng
                    pid = prev_id
                    for sct in range(1, nsub):
                        tt = sct / nsub
                        slat = la0 + (la1 - la0) * tt
                        slng = lg0 + (lg1 - lg0) * tt
                        selev = None
                        if is_deck:
                            selev = ramp[i - 1] + (ramp[i] - ramp[i - 1]) * tt
                        sid = get_node(slng, slat, selev, is_deck)
                        add_edge(pid, sid, d / nsub)
                        pid = sid
                    add_edge(pid, nid, d / nsub)
            prev_id = nid

    n = len(lat_us)
    n_chain = sum(1 for f in flags if f & 2)
    print(f"→ grafo: {n} nós · {n_chain} arestas de cadeia · {len(ex_u)} explícitas · "
          f"{n_feat} linhas ({n_deck} tabuleiros)")

    # Deltas µgrau (i16) na ordem de emissão; overflow → escape absoluto.
    d_lat = array("h"); d_lng = array("h")
    esc_idx = array("I"); esc_lat = array("i"); esc_lng = array("i")
    p_lat = p_lng = 0
    for i in range(n):
        dla = lat_us[i] - p_lat
        dlg = lng_us[i] - p_lng
        if -32767 <= dla <= 32767 and -32767 <= dlg <= 32767:
            d_lat.append(dla); d_lng.append(dlg)
        else:
            d_lat.append(-32768); d_lng.append(0)
            esc_idx.append(i); esc_lat.append(lat_us[i]); esc_lng.append(lng_us[i])
        p_lat, p_lng = lat_us[i], lng_us[i]

    def pad4(f) -> None:
        f.write(b"\0" * ((4 - f.tell() % 4) % 4))

    with open(out, "wb") as f:
        f.write(b"PHVG")
        f.write(struct.pack("<IIIII", 1, n, len(esc_idx), len(ex_u), 0))
        for arr in (d_lat, d_lng, elev_dm, flags, chain_dm,
                    esc_idx, esc_lat, esc_lng, ex_u, ex_v, ex_dm):
            pad4(f)
            if sys.byteorder != "little":
                arr = array(arr.typecode, arr); arr.byteswap()
            arr.tofile(f)
    raw_mb = out.stat().st_size / 1e6
    with open(out, "rb") as f:
        gz = len(gzip.compress(f.read(), 6)) / 1e6
    print(f"\nok: {out.name} — {raw_mb:.0f} MB raw, ~{gz:.0f} MB gzip. Suba pro R2 `telhas`\n"
          f"(set -a; . ./.env; set +a — R2_TELHAS_* e R2_FABDEM_ENDPOINT):\n"
          f"    gzip -9 -c {out} | \\\n"
          f"      AWS_ACCESS_KEY_ID=$R2_TELHAS_ACCESS_KEY_ID \\\n"
          f"      AWS_SECRET_ACCESS_KEY=$R2_TELHAS_ACCESS_SECRET AWS_REGION=auto \\\n"
          f"      s5cmd --endpoint-url $R2_FABDEM_ENDPOINT pipe \\\n"
          f"        --content-encoding gzip --content-type application/octet-stream \\\n"
          f"        --cache-control \"public,max-age=86400, no-transform\" \\\n"
          f"        s3://telhas/viario/sampa-viario-graph.bin\n"
          f"(gzip + Content-Encoding, como o antigo `gcloud storage cp -Z`; ver\n"
          f"VIARIO_GRAPH_URL em web/app.js)")


# ─── Tipo das vias do grafo (geo/sampa-viario-vias.bin) ──────────────────────
# O grafo (PHVG) não diz que via é cada aresta. Este arquivo pequeno, que vai no
# repositório e no container, diz: é o que deixa o "Menor energia pelo viário"
# passar sem as vias rápidas, os caminhos a pé, os portões e ruas privadas ou a contramão. Sai do grafo PUBLICADO (não
# de um bake paralelo), casando cada aresta pela coordenada das pontas com as
# vias do FGB; assim dá pra fazer (ou refazer) os tipos sem re-assar o grafo.
# Vale SÓ pro grafo de que saiu: o cabeçalho leva N/NESC/EX, e o worker ignora
# um arquivo que não bate (o app cai pro FGB, mais lento). Re-assou o grafo →
# refaça e commite este arquivo junto.
#
# Formato: magic 'PHVC', u32 version=2, u32 N, u32 NESC, u32 EX, e varints
# LEB128, um por trecho de arestas seguidas do mesmo tipo: (quantas << 5) | tipo.
# Ordem: as arestas de cadeia (nós com bit1, em ordem), depois as explícitas.
# tipo: bit0 = via rápida, bit1 = caminho a pé, bit2 = via particular
# ou fechada (as regras de _road_class) ou aresta que encosta num portão; bit3 =
# ir de u pra v é contramão, bit4 = ir de v pra u é (_road_oneway).
OUT_GRAPH_TYPES = ROOT / "web" / "geo" / "sampa-viario-vias.bin"

# As MESMAS regras do web/lib/road-filter.js (casos: test/road-filter-cases.json).
_MAIN_ROAD = re.compile(r"^(motorway|trunk|primary)(_link)?$")
_FOOT_WAYS = {"path", "footway", "steps", "bridleway", "corridor"}
_CLOSED = {"private", "no", "permit", "residents"}
_BIKE_OK = {"yes", "designated", "permissive"}
# Portões (nós do OSM). Um sem tag de acesso conta como fechado.
GATES = ("gate", "lift_gate", "swing_gate", "sliding_gate", "hampshire_gate", "wicket_gate")
# Vias que um portão numa ESQUINA fecha; a rua de passagem segue aberta.
_MINOR_WAYS = _FOOT_WAYS | {"service", "track", "driveway", "services"}
_NO_AHEAD, _NO_BACK = 8, 16   # contramão na ordem em que a via está desenhada / na inversa
_STREET = 32   # bit só do bake: a via não é _MINOR_WAYS
_SENSE = {"yes": 1, "true": 1, "1": 1, "-1": -1, "reverse": -1}
_CYCLEWAY_COLUMNS = ("cycleway", "cycleway_left", "cycleway_right", "cycleway_both")


def _road_class(tag) -> int:
    """`tag(coluna)` → valor ou None. bit0 = via rápida sem cicloinfra, bit1 = a pé,
    bit2 = particular ou fechada."""
    def values(k: str) -> list[str]:
        return [v.strip() for v in (tag(k) or "").split(";")]
    hw = values("highway")
    main = any(_MAIN_ROAD.match(v) for v in hw)
    foot = any(v in _FOOT_WAYS for v in hw)
    bike = values("bicycle")
    c = 0
    if not _BIKE_OK & set(bike) and _CLOSED & {*bike, *values("vehicle"), *values("access")}:
        c |= 4
    if not main and not foot:
        return c
    signed = "designated" in bike
    if main and not signed and not any(v in CYCLEWAY_LANE_VALUES
                                       for k in _CYCLEWAY_COLUMNS for v in values(k)):
        c |= 1
    if foot and (not signed or "steps" in hw):
        c |= 2
    return c


def _road_oneway(tag) -> int:
    """O sentido da bicicleta na via: 1 = só na ordem em que está desenhada, -1 = só
    na inversa, 0 = nos dois. A mesma regra do roadOneway de web/lib/road-filter.js."""
    if tag("oneway") is not None:
        cars = _SENSE.get(tag("oneway"), 0)
    else:
        cars = int(tag("junction") in ("roundabout", "circular") or tag("highway") == "motorway")
    bike = tag("oneway_bicycle")
    if bike == "no":
        return 0
    sense = cars or _SENSE[bike] if bike in _SENSE else cars
    if not sense:
        return 0
    for k in _CYCLEWAY_COLUMNS:
        lane, own = tag(k) or "", tag(k + "_oneway")
        if lane.startswith("opposite"):
            return 0
        if lane in CYCLEWAY_LANE_VALUES and (own == "no" or _SENSE.get(own) == -sense):
            return 0
    return sense


def _flip(cls):
    """O mesmo tipo, com a aresta lida ao contrário (troca _NO_AHEAD e _NO_BACK)."""
    return (cls & ~(_NO_AHEAD | _NO_BACK)) | ((cls & _NO_AHEAD) << 1) | ((cls & _NO_BACK) >> 1)


def _closed_gates(pbf: Path, bbox: tuple[float, float, float, float]) -> list[tuple[float, float]]:
    """(lng, lat) dos portões por onde a bicicleta não passa, na bbox."""
    nodes = IGNORE / (pbf.stem + "-portoes.osm.pbf")
    points = IGNORE / (pbf.stem + "-portoes.geojsonseq")
    _run(["osmium", "tags-filter", pbf, "n/barrier=" + ",".join(GATES), "-R", "-o", nodes, "--overwrite"])
    _run(["osmium", "export", nodes, "--geometry-types=point", "-f", "geojsonseq",
          "-o", points, "--overwrite"])
    out = []
    for line in points.read_text(encoding="utf-8").split("\n"):
        if not line.strip("\x1e "):
            continue
        feat = json.loads(line.lstrip("\x1e"))
        lng, lat = feat["geometry"]["coordinates"]
        if not (bbox[0] <= lng <= bbox[2] and bbox[1] <= lat <= bbox[3]):
            continue
        tags = feat["properties"]
        if tags.get("bicycle") in _BIKE_OK:
            continue
        if tags.get("access") in ("yes", "public", "permissive") and tags.get("bicycle") not in _CLOSED:
            continue
        out.append((lng, lat))
    return out


def _read_graph_edges(path: Path):
    """(cabeçalho, lat µ°, lng µ°, u, v, metros) do PHVG, na ordem do formato acima."""
    import numpy as np
    buf = path.read_bytes()
    magic, version, n, nesc, ex, _ = struct.unpack_from("<4sIIIII", buf)
    if magic != b"PHVG" or version != 1:
        raise RuntimeError(f"{path.name}: não é um grafo PHVG v1")
    off = 24

    def sec(dt: str, count: int):
        nonlocal off
        off = (off + 3) & ~3
        a = np.frombuffer(buf, dt, count, off)
        off += a.nbytes
        return a
    d_lat, d_lng, _elev = sec("<i2", n), sec("<i2", n), sec("<i2", n)
    flags, chain = sec("u1", n), sec("<u2", n)
    esc, esc_lat, esc_lng = sec("<u4", nesc), sec("<i4", nesc), sec("<i4", nesc)
    ex_u, ex_v, ex_dm = sec("<u4", ex), sec("<u4", ex), sec("<u2", ex)

    def absolute(delta, at_esc):
        # Soma corrida dos deltas; cada escape recomeça na coordenada absoluta dele.
        d = delta.astype(np.int64)
        d[esc] = 0
        c = np.cumsum(d)
        if not nesc:
            return c
        k = np.searchsorted(esc, np.arange(n), "right") - 1
        return c + np.where(k >= 0, (at_esc.astype(np.int64) - c[esc])[np.maximum(k, 0)], 0)
    ce = np.flatnonzero(flags & 2).astype(np.int64)
    u = np.concatenate([ce, ex_u.astype(np.int64)])
    v = np.concatenate([ce + 1, ex_v.astype(np.int64)])
    m = np.concatenate([chain[ce], ex_dm]) * 0.1
    return (n, nesc, ex), absolute(d_lat, esc_lat), absolute(d_lng, esc_lng), u, v, m


def _coord_key(lat_us, lng_us):
    return lat_us * 1_000_000_000 + lng_us + 500_000_000


def bake_graph_types(fgb: Path | str, pbf: Path, graph: Path, out: Path,
                     bbox: tuple[float, float, float, float]) -> None:
    """`fgb` = as vias, com as VIARIO_COLUMNS; `pbf` = o extrato de onde saem os portões."""
    try:
        import numpy as np
        from scipy.spatial import cKDTree
    except ImportError as e:
        raise RuntimeError("os tipos das vias pedem numpy e scipy (pip install numpy scipy)") from e
    head, lat, lng, u, v, metres = _read_graph_edges(graph)
    n = head[0]

    # Cada via do FGB cortada como o bake_graph a cortou (mesmos subpontos).
    ka, kb, kc = array("q"), array("q"), array("B")
    for pts, bridge, tunnel, cls in _iter_fgb_lines(fgb, bbox, with_class=True):
        step = DECK_MAX_SEG_M if (bridge and bridge != "no") or tunnel == "yes" else DENSIFY_M
        keys = [_coord_key(round(pts[0][1] * 1e6), round(pts[0][0] * 1e6))]
        for (lg0, la0), (lg1, la1) in zip(pts, pts[1:]):
            nsub = max(1, math.ceil(_seg_len_m((lg0, la0), (lg1, la1)) / step))
            for j in range(1, nsub):
                t = j / nsub
                keys.append(_coord_key(round((la0 + (la1 - la0) * t) * 1e6),
                                       round((lg0 + (lg1 - lg0) * t) * 1e6)))
            keys.append(_coord_key(round(la1 * 1e6), round(lg1 * 1e6)))
        ka.extend(keys[:-1]); kb.extend(keys[1:]); kc.extend([cls] * (len(keys) - 1))
    ka, kb, kc = (np.frombuffer(a, dt) for a, dt in ((ka, "i8"), (kb, "i8"), (kc, "u1")))

    # 1) Casamento exato, pelas pontas. Duas vias sobre a mesma aresta: ela só
    #    fica de fora se as duas ficam (&). O sentido é guardado do nó menor pro maior.
    node_key = _coord_key(lat, lng)
    order = np.argsort(node_key)
    sorted_key = node_key[order]

    def node_of(k):
        p = np.minimum(np.searchsorted(sorted_key, k), n - 1)
        return np.where(sorted_key[p] == k, order[p], -1)
    a, b = node_of(ka), node_of(kb)
    ok = (a >= 0) & (b >= 0) & (a != b)

    def pair(x, y):
        return np.minimum(x, y) * n + np.maximum(x, y)
    uniq, inv = np.unique(pair(a[ok], b[ok]), return_inverse=True)
    uniq_cls = np.full(len(uniq), 31 | _STREET, np.uint8)
    np.bitwise_and.at(uniq_cls, inv, np.where(a[ok] < b[ok], kc[ok], _flip(kc[ok])))
    want = pair(u, v)
    p = np.minimum(np.searchsorted(uniq, want), len(uniq) - 1)
    exact = uniq[p] == want
    cls = np.where(exact, np.where(u < v, uniq_cls[p], _flip(uniq_cls[p])), _STREET).astype(np.uint8)

    # 2) O que o OSM mexeu desde o bake do grafo: o tipo da via mais perto que
    #    corre junto (≤ 8 m de lado, ~30° de rumo). Sem nenhuma: via comum.
    m_deg = M_DEG / 1e6
    cos_lat = math.cos(math.radians((bbox[1] + bbox[3]) / 2))

    def xy(la, lg):
        return np.c_[lg * m_deg * cos_lat, la * m_deg]
    la_a, la_b = ka // 1_000_000_000, kb // 1_000_000_000
    pa = xy(la_a, ka - la_a * 1_000_000_000 - 500_000_000)
    pb = xy(la_b, kb - la_b * 1_000_000_000 - 500_000_000)
    seg_len = np.hypot(*(pb - pa).T)
    keep = seg_len > 0.2
    mid, seg_len, seg_cls = ((pa + pb) / 2)[keep], seg_len[keep], kc[keep]
    seg_dir = (pb - pa)[keep] / seg_len[:, None]
    miss = np.flatnonzero(~exact)
    ea, eb = xy(lat[u[miss]], lng[u[miss]]), xy(lat[v[miss]], lng[v[miss]])
    e_len = np.maximum(np.hypot(*(eb - ea).T), 1e-6)
    e_dir, e_mid = (eb - ea) / e_len[:, None], (ea + eb) / 2
    _, near = cKDTree(mid).query(e_mid, k=8, distance_upper_bound=40, workers=-1)
    best = np.full(len(miss), np.inf)
    found = np.full(len(miss), _STREET, np.uint8)
    for k in range(near.shape[1]):
        j = near[:, k]
        valid = j < len(mid)
        j = np.where(valid, j, 0)
        r, d = e_mid - mid[j], seg_dir[j]
        along = np.abs((r * d).sum(1))
        side = np.abs(r[:, 0] * d[:, 1] - r[:, 1] * d[:, 0])
        same = (e_dir * d).sum(1)
        hit = (valid & (side < 8) & (side < best) & (along <= (seg_len[j] + e_len) / 2)
               & (np.abs(same) > 0.85))
        best[hit] = side[hit]
        found[hit] = np.where(same > 0, seg_cls[j], _flip(seg_cls[j]))[hit]
    cls[miss] = found

    # 3) Portões: fecham as arestas que encostam neles. Numa esquina com rua de
    #    passagem, só as vias menores (o acesso que o portão guarda).
    where = _closed_gates(pbf, bbox)
    glng, glat = (np.array([g[k] for g in where]) for k in (0, 1))
    at = node_of(_coord_key(np.round(glat * 1e6).astype(np.int64), np.round(glng * 1e6).astype(np.int64)))
    is_gate = np.zeros(n, bool)
    is_gate[at[at >= 0]] = True
    street = (cls & _STREET) > 0
    cls &= 31
    degree = np.bincount(u, minlength=n) + np.bincount(v, minlength=n)
    has_street = np.zeros(n, bool)
    has_street[u[street]] = has_street[v[street]] = True
    corner = is_gate & (degree >= 3) & has_street
    cls[((is_gate & ~corner)[u]) | ((is_gate & ~corner)[v])] |= 4
    cls[(corner[u] | corner[v]) & ~street] |= 4
    #    Portão mais novo que o grafo: a aresta em cima da qual ele caiu.
    g_xy = xy(glat[at < 0] * 1e6, glng[at < 0] * 1e6)
    ea, eb = xy(lat[u], lng[u]), xy(lat[v], lng[v])
    _, near = cKDTree((ea + eb) / 2).query(g_xy, k=10, distance_upper_bound=40, workers=-1)
    gate_off, edge = np.full(len(g_xy), 0.5), np.full(len(g_xy), -1)
    for k in range(near.shape[1]):
        j = np.where(near[:, k] < len(u), near[:, k], 0)
        d = eb[j] - ea[j]
        t = np.clip(((g_xy - ea[j]) * d).sum(1) / np.maximum((d * d).sum(1), 1e-9), 0, 1)
        off = np.hypot(*(g_xy - ea[j] - t[:, None] * d).T)
        hit = (near[:, k] < len(u)) & (off < gate_off)
        gate_off[hit], edge[hit] = off[hit], j[hit]
    cls[edge[edge >= 0]] |= 4
    print(f"→ portões fechados: {len(where)} — {int(is_gate.sum())} em nós do grafo ({int(corner.sum())} em "
          f"esquina), {int((edge >= 0).sum())} mais novos que ele, o resto fora das vias")

    km = metres / 1000
    print(f"→ tipos das vias: {km[exact].sum() / km.sum():.1%} dos km casados pela coordenada, "
          f"{km[miss][np.isfinite(best)].sum():.0f} km pela via vizinha, "
          f"{km[miss][~np.isfinite(best)].sum():.0f} km sem par (contam como via comum)")
    print(f"→ de {km.sum():.0f} km: {km[(cls & 1) > 0].sum():.0f} de vias rápidas, "
          f"{km[(cls & 2) > 0].sum():.0f} de caminhos a pé, "
          f"{km[(cls & 4) > 0].sum():.0f} de vias fechadas ou junto de portão, "
          f"{km[(cls & 24) > 0].sum():.0f} de mão única")

    starts = np.concatenate([[0], np.flatnonzero(np.diff(cls)) + 1])
    runs = np.diff(np.concatenate([starts, [len(cls)]]))
    body = bytearray()
    for count, c in zip(runs.tolist(), cls[starts].tolist()):
        x = (count << 5) | c
        while x > 127:
            body.append((x & 127) | 128)
            x >>= 7
        body.append(x)
    out.write_bytes(b"PHVC" + struct.pack("<IIII", 2, *head) + bytes(body))
    print(f"ok: {out.relative_to(ROOT) if out.is_relative_to(ROOT) else out} — "
          f"{out.stat().st_size / 1e3:.0f} kB. Commite junto (vai no container).")


def _print_upload_help(built: list[Path], notice: Path) -> None:
    fgbs = [p for p in built if p.suffix == ".fgb"]
    if fgbs:
        print("\nsuba pro bucket (SEM -Z nos .fgb — gzip quebraria os range requests):")
        # Acima de 500 MB → `private`: com `public` a Cloudflare tenta cachear,
        # ignora o Range e devolve o arquivo inteiro (ver build-fgb.yml).
        big = [p for p in fgbs if p.stat().st_size > 500_000_000]
        for cc, group in (("public,max-age=86400", [p for p in fgbs if p not in big]),
                          ("private,max-age=86400", big)):
            if group:
                print(f"    gcloud storage cp --cache-control=\"{cc}\" \\\n"
                      + "".join(f"        {p} \\\n" for p in group)
                      + "        gs://telhas/viario/")
        print("e, na mesma pasta, o aviso de licença (crédito ao OpenStreetMap + ODbL):\n"
              "    gcloud storage cp --cache-control=\"public,max-age=86400\" \\\n"
              "        --content-type=\"text/plain; charset=utf-8\" \\\n"
              f"        {notice} gs://telhas/viario/LICENSE.txt")
        print("(e o espelho no R2, de onde o navegador lê — ver build-fgb.yml)")
    print("\ne confira VIARIO_FGB_URL / WATER_*_FGB_URL / OSM_FGB_* em web/app.js.")


def main() -> int:
    ap = argparse.ArgumentParser(
        description="Constrói os FGBs do viário/água da América do Sul (+ grafo de SP).")
    ap.add_argument("--extract", metavar="URL", default=GEOFABRIK_URL,
                    help="URL de extrato Geofabrik alternativo (teste rápido; "
                         "MESMOS nomes de saída)")
    ap.add_argument("--out", dest="dst", type=Path, default=OUT_VIARIO,
                    help=f"FGB de saída do viário (default: {OUT_VIARIO.relative_to(ROOT)})")
    ap.add_argument("--water", action="store_true",
                    help="também gera os dois FGBs de água (áreas + rios)")
    ap.add_argument("--layers", action="store_true",
                    help="também gera as camadas de mapa: hidro + cicloinfra (FGB)")
    ap.add_argument("--sea", action="store_true",
                    help="também gera o world-sea.fgb (polígonos de oceano do mundo, "
                         "do osmdata.openstreetmap.de) — não usa o pbf nem o osmium")
    ap.add_argument("--no-viario", action="store_true",
                    help="pula o FGB do viário (~4,5 GB, o build mais caro) — "
                         "é o modo do job semanal, que só refaz água + camadas")
    ap.add_argument("--drop-pbf", action="store_true",
                    help="apaga o .pbf do Geofabrik ao final (default: mantém — é caro re-baixar)")
    ap.add_argument("--graph", action="store_true",
                    help="depois dos FGBs, também cozinha o grafo binário (sampa-viario-graph.bin)")
    ap.add_argument("--graph-only", action="store_true",
                    help="só cozinha o grafo a partir do FGB de --out (que já deve existir)")
    ap.add_argument("--graph-types", metavar="GRAFO", type=Path,
                    help="SÓ refaz web/geo/sampa-viario-vias.bin (o tipo de cada via do grafo de SP) "
                         "pra um grafo já assado; as vias e os portões vêm de --types-pbf")
    ap.add_argument("--types-pbf", metavar="PBF", type=Path,
                    help="extrato do OSM que cobre o grafo (ex.: o do estado de São Paulo)")
    ap.add_argument("--graph-out", type=Path, default=DEFAULT_GRAPH_OUT,
                    help=f"saída do grafo binário (default: {DEFAULT_GRAPH_OUT.relative_to(ROOT)})")
    ap.add_argument("--graph-bbox", metavar="W,S,E,N",
                    help="recorte do grafo (default: extensão SP do antigo gpkg)")
    ap.add_argument("--graph-src", metavar="SRC",
                    help="fonte OGR do viário pro bake do grafo — aceita um "
                         "caminho local OU um /vsicurl/https://… (o filtro "
                         "espacial do FGB só baixa a faixa da bbox por range "
                         "request, em vez dos ~4,5 GB). Default: --out")
    ap.add_argument("--graph-sigma", type=float, default=DEFAULT_GRAPH_SIGMA_M,
                    metavar="M",
                    help=f"σ (m) do tratamento do mapa aplicado ao mosaico DEM "
                         f"antes de amostrar as elevações por nó "
                         f"(default: {DEFAULT_GRAPH_SIGMA_M:g}, igual ao "
                         f"demSmoothSigmaM do app.js; 0 = cru)")
    args = ap.parse_args()

    graph_bbox = GRAPH_BBOX
    if args.graph_bbox:
        parts = [float(x) for x in args.graph_bbox.split(",")]
        if len(parts) != 4:
            print("erro: --graph-bbox precisa de W,S,E,N", file=sys.stderr)
            return 1
        graph_bbox = (parts[0], parts[1], parts[2], parts[3])

    if not shutil.which("ogr2ogr"):
        print("erro: ogr2ogr (GDAL) não está no PATH "
              "(brew install gdal / apt install gdal-bin).", file=sys.stderr)
        return 1

    if args.graph_types:
        if not args.types_pbf:
            ap.error("--graph-types precisa do --types-pbf")
        IGNORE.mkdir(exist_ok=True)
        ways = IGNORE / "graph-types-viario.fgb"
        try:
            build_viario_fgb(args.types_pbf, ways)
            bake_graph_types(ways, args.types_pbf, args.graph_types, OUT_GRAPH_TYPES, graph_bbox)
        except (subprocess.CalledProcessError, RuntimeError, OSError) as e:
            print(f"erro: {e}", file=sys.stderr)
            return 1
        return 0

    if args.graph_only:
        # `--graph-src` pode ser um /vsicurl/… (remoto): aí não há arquivo local
        # pra checar — o OGR resolve, e o índice do FGB baixa só a bbox.
        graph_src = args.graph_src or str(args.dst)
        is_remote = graph_src.startswith(("/vsicurl/", "/vsi"))
        if not is_remote and not Path(graph_src).exists():
            print(f"erro: --graph-only precisa do FGB já gerado em {graph_src}", file=sys.stderr)
            return 1
        try:
            bake_graph(graph_src, args.graph_out, graph_bbox, args.graph_sigma)
            print(f"FALTA: refazer os tipos das vias deste grafo — --graph-types {args.graph_out} --types-pbf …")
        except (subprocess.CalledProcessError, RuntimeError) as e:
            print(f"erro: bake do grafo falhou: {e}", file=sys.stderr)
            return 1
        return 0

    if args.no_viario and not (args.water or args.layers or args.graph or args.sea):
        print("erro: --no-viario sem --water/--layers/--graph/--sea não faria nada.",
              file=sys.stderr)
        return 1

    # Só o mar (`--no-viario --sea`) não lê o extrato Geofabrik: nem baixa os
    # ~4 GB do pbf, nem exige o osmium.
    sea_only = args.sea and args.no_viario and not (args.water or args.layers or args.graph)
    if not sea_only and not shutil.which("osmium"):
        print("erro: osmium não está no PATH (brew install osmium-tool / "
              "apt install osmium-tool).", file=sys.stderr)
        return 1

    IGNORE.mkdir(exist_ok=True)
    notice = write_licence_notice()
    pbf = IGNORE / Path(args.extract).name
    built: list[Path] = []
    try:
        if not sea_only:
            download_pbf(args.extract, pbf)
        if args.sea:
            build_sea_fgb()
            built.append(OUT_SEA)
        if not args.no_viario:
            build_viario_fgb(pbf, args.dst)
            built.append(args.dst)
        if args.water:
            build_water_fgbs(pbf)
            built += [OUT_WATER_AREAS, OUT_WATER_RIVERS]
        if args.layers:
            build_hidro_fgb(pbf)
            build_cicloinfra_fgb(pbf)
            built += [OUT_HIDRO, OUT_CICLOINFRA]
        if args.graph:
            bake_graph(args.graph_src or args.dst, args.graph_out, graph_bbox,
                       args.graph_sigma)
            bake_graph_types(args.graph_src or args.dst, pbf, args.graph_out, OUT_GRAPH_TYPES, graph_bbox)
    except (subprocess.CalledProcessError, RuntimeError) as e:
        print(f"erro: {e}", file=sys.stderr)
        return 1

    if args.drop_pbf:
        pbf.unlink(missing_ok=True)
    _print_upload_help(built, notice)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
