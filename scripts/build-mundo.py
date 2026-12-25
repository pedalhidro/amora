#!/usr/bin/env python
"""Assa os arquivos do MUNDO que o Simujaules lê por range request, fora da
América do Sul (essa é do build-viario.py):

  world-viario-<parte>.fgb         as vias (highway=*), com as mesmas colunas
                                   do south-america-viario.fgb
  world-water-areas-<parte>.fgb    lagos, represas e rios largos (polígonos)
  world-water-rivers-<parte>.fgb   rios (linhas)
  world-population.fgb             quantas pessoas moram em cada hexágono de
                                   ~400 m (Kontur Population, CC BY 4.0),
                                   coluna `pop`

Um continente por vez: o runner grátis do GitHub tem ~85 GB livres. Os grandes
saem em partes, cortadas por longitude; o que cruza um corte vai inteiro nas
duas, e quem lê as duas descarta o repetido. Com `--then CMD`, cada arquivo
pronto e conferido é entregue a CMD (o publicar-r2.sh) e apagado do disco.

As PARTES são também a tabela de `lib/street-files.js`, no pedalhidro/simujaules:
é por ela que o app sabe que arquivos abrir. Mude as duas juntas.

Roda (é o que o .github/workflows/build-mundo.yml chama):
    python scripts/build-mundo.py africa
    python scripts/build-mundo.py population
    # teste rápido, com outro extrato no lugar do continente:
    python scripts/build-mundo.py africa --extract <url ou arquivo .osm.pbf>

Requisitos: osmium e ogr2ogr (GDAL ≥ 3.6) no PATH.
"""
from __future__ import annotations
import argparse
import importlib.util
import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

_spec = importlib.util.spec_from_file_location("build_viario", Path(__file__).with_name("build-viario.py"))
bv = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bv)
IGNORE = bv.IGNORE

# continente (nome do extrato da Geofabrik) → parte → caixas (O, S, L, N).
# As caixas de um continente cobrem o contorno do extrato (<continente>.poly).
# A Rússia está nos extratos da Europa (até ~45° L) e da Ásia; a Turquia, no da
# Europa; o Havaí e o México, no da América do Norte.
PARTES: dict[str, dict[str, list[tuple[float, float, float, float]]]] = {
    "africa": {
        "africa-w": [(-27.5, -60.5, 20, 38)],
        "africa-e": [(20, -60.5, 67, 38)],
    },
    "asia": {
        "asia-1": [(31.5, -13.5, 78, 85)],
        "asia-2": [(78, -13.5, 105, 85)],
        "asia-3": [(105, -13.5, 122, 85)],
        "asia-4": [(122, -13.5, 180, 85), (-180, 58, -168, 78)],
    },
    "australia-oceania": {
        "oceania": [(62, -57.5, 180, 26.5), (-180, -46, -104, 12)],
    },
    "central-america": {
        # três caixas, para que um terreno na Colômbia ou na Venezuela não abra
        # este arquivo à toa: o istmo, o Caribe, Trinidad.
        "central-america": [(-100, 3, -77, 28.5), (-77, 10.9, -44.5, 28.5), (-62, 9.9, -60, 11)],
    },
    "europe": {
        "europe-w": [(-33, 29.5, 6, 82)],
        "europe-c": [(6, 29.5, 16, 82)],
        "europe-e": [(16, 29.5, 45.5, 82)],
    },
    "north-america": {
        "north-america-w": [(-180, 5.5, -95, 85.5), (170.5, 50, 180, 56.5)],
        # o Caribe e a América Central vêm do outro extrato; aqui, ao sul dos
        # 24° N só há o México.
        "north-america-e": [(-95, 13.5, -86, 85.5), (-86, 24, -5, 85.5)],
    },
}

# Lugares que têm de estar na parte: um corte errado, ou um extrato que mudou de
# contorno, deixaria um país inteiro sem ruas sem nenhum erro. (lon, lat)
LUGARES: dict[str, dict[str, tuple[float, float]]] = {
    "africa-w": {"Lagos": (3.39, 6.50), "Dacar": (-17.45, 14.70), "Kinshasa": (15.31, -4.33), "Las Palmas": (-15.43, 28.12)},
    "africa-e": {"Cairo": (31.24, 30.05), "Nairóbi": (36.82, -1.29), "Joanesburgo": (28.04, -26.20), "Antananarivo": (47.52, -18.90)},
    "asia-1": {"Mumbai": (72.84, 18.97), "Teerã": (51.39, 35.69), "Riade": (46.71, 24.65), "Ecaterimburgo": (60.60, 56.84)},
    "asia-2": {"Calcutá": (88.36, 22.57), "Bangcoc": (100.52, 13.75), "Colombo": (79.86, 6.92), "Novosibirsk": (82.92, 55.03)},
    "asia-3": {"Pequim": (116.40, 39.90), "Jacarta": (106.83, -6.18), "Hanói": (105.84, 21.03), "Manila": (120.98, 14.59)},
    "asia-4": {"Tóquio": (139.76, 35.68), "Seul": (126.98, 37.57), "Vladivostok": (131.89, 43.12), "Davao": (125.61, 7.07)},
    "oceania": {"Sydney": (151.21, -33.87), "Auckland": (174.76, -36.85), "Suva": (178.44, -18.14), "Papeete": (-149.57, -17.54)},
    "central-america": {"Havana": (-82.37, 23.13), "San Juan": (-66.06, 18.40), "Cidade da Guatemala": (-90.51, 14.63), "Cidade do Panamá": (-79.52, 8.98)},
    "europe-w": {"Paris": (2.35, 48.86), "Londres": (-0.13, 51.51), "Lisboa": (-9.14, 38.72), "Amsterdã": (4.90, 52.37), "Reykjavik": (-21.90, 64.14)},
    "europe-c": {"Berlim": (13.40, 52.52), "Roma": (12.50, 41.90), "Oslo": (10.75, 59.91), "Copenhague": (12.57, 55.68)},
    "europe-e": {"Moscou": (37.62, 55.75), "Istambul": (28.98, 41.01), "Atenas": (23.73, 37.98), "Kiev": (30.52, 50.45), "Ancara": (32.86, 39.93)},
    "north-america-w": {"São Francisco": (-122.42, 37.77), "Cidade do México": (-99.13, 19.43), "Honolulu": (-157.86, 21.31), "Anchorage": (-149.89, 61.22)},
    "north-america-e": {"Nova York": (-73.99, 40.73), "Toronto": (-79.38, 43.65), "Miami": (-80.20, 25.77), "Chicago": (-87.63, 41.88)},
}

KONTUR_URL = ("https://geodata-eu-central-1-kontur-public.s3.amazonaws.com/kontur_datasets/"
              "kontur_population_20261201.gpkg.gz")
OUT_POPULATION = IGNORE / "world-population.fgb"
OUT_POPULATION_LICENCE = IGNORE / "LICENSE-population.txt"
POPULATION_NOTICE = """\
Pedal Hidrográfico (amora): população do mundo
===============================================

world-population.fgb

© Kontur: Kontur Population, hexágonos H3 de ~400 m. Licença CC BY 4.0
  https://creativecommons.org/licenses/by/4.0/
  https://data.humdata.org/dataset/kontur-population-dataset
O Kontur combina GHSL (Comissão Europeia), Facebook HRSL, Microsoft Buildings,
Copernicus Global Land Service, Land Information New Zealand e OpenStreetMap.

O que mudou aqui: convertido para FlatGeobuf em EPSG:4326, só com a coluna
`pop` (pessoas no hexágono, arredondada), sem os hexágonos vazios.
Origem: {url}
Gerado por scripts/build-mundo.py, em https://github.com/pedalhidro/amora
Este aviso foi escrito em {date} (UTC).

English: © Kontur, Kontur Population, CC BY 4.0. Changes: converted to
FlatGeobuf in EPSG:4326, one column (`pop`), empty hexagons left out.
"""


def out_of(parte: str, what: str = "viario") -> Path:
    return IGNORE / f"world-{what}-{parte}.fgb"


def _boxes_geojson(parte: str, boxes: list) -> Path:
    path = IGNORE / f"{parte}.geojson"
    path.write_text(json.dumps({"type": "Feature", "properties": {}, "geometry": {
        "type": "MultiPolygon",
        "coordinates": [[[[w, s], [e, s], [e, n], [w, n], [w, s]]] for w, s, e, n in boxes]}}))
    return path


def _cut(parte: str, src: Path, strategy: str) -> Path:
    """O pedaço de `src` que cabe à parte."""
    dst = IGNORE / f"{parte}-{src.name}"
    bv._run(["osmium", "extract", "-s", strategy, "-p", IGNORE / f"{parte}.geojson",
             src, "-o", dst, "--overwrite"])
    return dst


def build_continent(continent: str, extract: str | None, done) -> None:
    src = extract or f"https://download.geofabrik.de/{continent}-latest.osm.pbf"
    pbf = Path(src) if Path(src).exists() else IGNORE / f"{continent}.osm.pbf"
    mine = pbf.parent == IGNORE
    if mine:
        bv.download_pbf(src, pbf)
    hw, ar, rv = (IGNORE / f"{what}.osm.pbf" for what in ("highways", "water-areas", "water-rivers"))
    bv._run(["osmium", "tags-filter", pbf, "w/highway", "-o", hw, "--overwrite"])
    bv.filter_water(pbf, ar, rv)
    if mine:
        pbf.unlink()   # 33 GB, no caso da Europa: o disco é das partes agora
    for parte, boxes in PARTES[continent].items():
        cut = len(PARTES[continent]) > 1
        _boxes_geojson(parte, boxes)
        # complete_ways: a via que cruza o corte vai inteira, nos dois lados.
        part = _cut(parte, hw, "complete_ways") if cut else hw
        bv.viario_fgb_from_highways(part, out_of(parte), f"Vias, {parte} (OpenStreetMap)")
        part.unlink()
        if not extract:
            check_places(parte)
        done(out_of(parte))
        # smart: idem para os lagos, que são relações de várias vias.
        parts = (_cut(parte, ar, "smart"), _cut(parte, rv, "complete_ways")) if cut else (ar, rv)
        outs = (out_of(parte, "water-areas"), out_of(parte, "water-rivers"))
        bv.water_fgbs_from(*parts, *outs, f"({parte})")
        for f in parts:
            f.unlink()
        for f in outs:
            done(f)
    for f in (hw, ar, rv):
        f.unlink(missing_ok=True)


def ways_near(fgb: Path, lon: float, lat: float, d: float = 0.02) -> int:
    # Um -where faz o ogrinfo contar SÓ o que cai na caixa.
    out = subprocess.run(["ogrinfo", "-so", "-al", "-spat", str(lon - d), str(lat - d), str(lon + d), str(lat + d),
                          "-where", "highway IS NOT NULL", str(fgb)], capture_output=True, text=True, check=True).stdout
    return int(next(ln for ln in out.splitlines() if ln.startswith("Feature Count:")).split(":")[1])


def check_places(parte: str) -> None:
    few = []
    for nome, (lon, lat) in LUGARES[parte].items():
        n = ways_near(out_of(parte), lon, lat)
        print(f"→ {parte}: {nome}, {n} vias")
        if n < 100:
            few.append(nome)
    if few:
        raise RuntimeError(f"{parte}: quase sem ruas em {', '.join(few)}; nada desta parte foi publicado")


def build_population(src: str, done) -> None:
    gpkg = IGNORE / "kontur.gpkg"
    if not gpkg.exists():
        # `pipefail` num bash só: um download cortado não pode passar por inteiro.
        bv._run(["bash", "-c", 'set -o pipefail; curl -fsSL --retry 4 "$0" | gunzip > "$1.part" && mv "$1.part" "$1"', src, gpkg])
    OUT_POPULATION.unlink(missing_ok=True)
    # O hexágono que cruza os 180° sai com a largura do mundo: fica de fora.
    bv._run(["ogr2ogr", "-f", "FlatGeobuf", OUT_POPULATION, gpkg,
             "-sql", "SELECT geom, CAST(round(population) AS INTEGER) AS pop FROM population "
                     "WHERE population >= 0.5 AND ST_MaxX(geom) - ST_MinX(geom) < 100000",
             "-t_srs", "EPSG:4326", "-nln", "population", "-nlt", "POLYGON",
             "-lco", f"TEMPORARY_DIR={IGNORE}",
             *([] if bv._gdal_version() < (3, 9) else ["-lco", "TITLE=Kontur Population", "-lco", "DESCRIPTION=© Kontur, CC BY 4.0"])])
    gpkg.unlink()
    OUT_POPULATION_LICENCE.write_text(
        POPULATION_NOTICE.format(url=src, date=time.strftime("%Y-%m-%d", time.gmtime())), encoding="utf-8")
    done(OUT_POPULATION)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("alvo", choices=[*PARTES, "population"])
    ap.add_argument("--extract", help="outro extrato (.osm.pbf, url ou arquivo) no lugar do continente; não confere os lugares")
    ap.add_argument("--then", metavar="CMD", help="roda `CMD <arquivo>` com cada arquivo pronto e o apaga em seguida")
    args = ap.parse_args()
    for tool in ("ogr2ogr", "osmium"):
        if not shutil.which(tool):
            print(f"erro: {tool} não está no PATH", file=sys.stderr)
            return 1
    IGNORE.mkdir(exist_ok=True)

    def done(out: Path) -> None:
        print(f"→ {out.name}: {out.stat().st_size / 1e6:.0f} MB", flush=True)
        if args.then:
            bv._run([args.then, out])
            out.unlink()

    try:
        if args.alvo == "population":
            build_population(KONTUR_URL, done)
        else:
            bv.write_licence_notice()
            build_continent(args.alvo, args.extract, done)
    except (subprocess.CalledProcessError, RuntimeError) as e:
        print(f"erro: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
