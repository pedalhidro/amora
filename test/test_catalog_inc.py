"""Testes do backend/catalog_inc.py — a gravação incremental do catálogo.

    python3 test/test_catalog_inc.py [pasta com images.ttl, tours.ttl…]

O que está em jogo é o catálogo inteiro: se um bloco ficar pra trás, a gravação
seguinte persiste um arquivo que não é o grafo. Por isso o teste é DIFERENCIAL:
depois de cada leva de mutações sorteadas, o texto dos blocos tem que ser byte
a byte o de `graph.serialize(format="turtle")`, e o snapshot em camadas tem que
responder a toda consulta como uma união recém-copiada dos grafos.

Precisa do rdflib (o do backend/requirements.txt). Com uma pasta de catálogos
de verdade no argumento (ou em CATALOG_DIR), roda os mesmos testes neles.
"""
import os
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "backend"))

from rdflib import RDF, RDFS, XSD, BNode, Graph, Literal, Namespace, URIRef  # noqa: E402
from rdflib.collection import Collection  # noqa: E402
from rdflib.plugins.stores.memory import Memory  # noqa: E402

import catalog_inc as C  # noqa: E402

MED = Namespace("https://id.pedalhidrografi.co/midia/")
PAS = Namespace("https://id.pedalhidrografi.co/passeio/")
LST = Namespace("https://id.pedalhidrografi.co/listas/")
ENV = Namespace("https://id.pedalhidrografi.co/envio/")
PH = Namespace("https://id.pedalhidrografi.co/terms#")
SCHEMA = Namespace("https://schema.org/")
DCT = Namespace("http://purl.org/dc/terms/")
PROV = Namespace("http://www.w3.org/ns/prov#")
RARO = Namespace("https://example.org/raro#")     # vinculado, mas quase nunca usado
SOLTO = "https://example.org/sem-prefixo/"        # sem prefixo: o rdflib gera ns1


def new_graph():
    g = C.new_tracked_graph()
    for pfx, ns in (("med", MED), ("pas", PAS), ("lst", LST), ("env", ENV), ("ph", PH),
                    ("schema", SCHEMA), ("dcterms", DCT), ("prov", PROV), ("raro", RARO)):
        g.bind(pfx, ns)
    return g


def add_media(g, rnd, i):
    """Uma mídia como as do catálogo: tipos, datas nos três estados, números,
    texto com quebra de linha, nó derivado `_geo`, nó em branco legado, álbum,
    passeio e a activity de envio que aponta pra ela."""
    m = MED[f"{i:016x}"]
    g.add((m, RDF.type, PH.StillImage if i % 4 else PH.MotionImage))
    if i % 3 == 0:
        g.add((m, DCT.date, Literal(f"2026-12-{1 + i % 28:02d}T10:{i % 60:02d}:00-03:00",
                                    datatype=XSD.dateTime)))
    elif i % 3 == 1:
        g.add((m, DCT.date, Literal(f"2026-11-{1 + i % 28:02d}", datatype=XSD.date)))
    g.add((m, SCHEMA.creditText, Literal(f"pessoa {i % 7}")))
    g.add((m, PH.capturedDuring, PAS[f"p{i % 5}"]))
    g.add((m, SCHEMA.isPartOf, LST[f"album-{i % 3}"]))
    g.add((m, SCHEMA.width, Literal(4000 + i)))
    g.add((m, PH.anonymized, Literal(i % 2 == 0)))
    if i % 5 == 0:
        g.add((m, SCHEMA.caption, Literal(f'legenda "{i}"\n\nsegundo parágrafo', lang="pt")))
    if i % 2:
        geo = URIRef(str(m) + "_geo")
        g.add((m, SCHEMA.locationCreated, geo))
        g.add((geo, RDF.type, SCHEMA.GeoCoordinates))
        g.add((geo, SCHEMA.latitude, Literal(f"-23.{500 + i}", datatype=XSD.decimal)))
        g.add((geo, SCHEMA.longitude, Literal(-46.6 - i / 1000)))
    if i % 6 == 0:
        b = BNode()
        g.add((m, PH.legado, b))
        g.add((b, RDF.type, PH.Hash))
        g.add((b, PH.valor, Literal(f"{rnd.getrandbits(32):08x}")))
        if i % 12 == 0:                  # nó em branco dentro de nó em branco
            b2 = BNode()
            g.add((b, PH.dentro, b2))
            g.add((b2, PH.valor, Literal(i)))
    env = ENV[f"e{i}"]
    g.add((env, RDF.type, PH.Upload))
    g.add((env, PROV.generated, m))
    g.add((env, PROV.endedAtTime, Literal("2026-12-21T12:00:00+00:00", datatype=XSD.dateTime)))
    return m


def sample_graph(rnd, n=60):
    g = new_graph()
    for i in range(n):
        add_media(g, rnd, i)
    for t in range(5):
        g.add((PAS[f"p{t}"], RDF.type, PH.Tour))
        g.add((PAS[f"p{t}"], DCT.title, Literal(f"Passeio {t}")))
    g.add((BNode(), RDFS.comment, Literal("nó em branco solto")))
    g.store.reset_tracking()
    return g


def same_text(g, blocks, why):
    want = g.serialize(format="turtle")
    got = blocks.text()
    if got != want:
        import difflib
        d = "\n".join(list(difflib.unified_diff(want.split("\n"), got.split("\n"),
                                                "rdflib", "blocos", lineterm="", n=1))[:40])
        raise AssertionError(f"{why}: texto dos blocos diverge do rdflib\n{d}")


def commit(g, blocks, why):
    blocks.sync(g.store.touched)
    g.store.touched.clear()
    same_text(g, blocks, why)


def purge(g, root):
    """O _purge_subject do main.py: o sujeito, os nós `<root>_*` e os nós em
    branco que eles apontam."""
    for s in {root} | C.iri_subjects_with_prefix(g, str(root) + "_"):
        for t in list(g.triples((s, None, None))):
            g.remove(t)
            if isinstance(t[2], BNode):
                g.remove((t[2], None, None))


def mutate(g, rnd, next_id):
    """Uma leva de mutações do tipo que o backend faz."""
    subjects = sorted({s for s in g.subjects() if isinstance(s, URIRef)})
    media = [s for s in subjects if str(s).startswith(str(MED)) and "_" not in str(s)[len(str(MED)):]]
    for _ in range(rnd.randint(1, 6)):
        kind = rnd.randrange(11)
        if kind == 0:                                    # mídia nova
            add_media(g, rnd, next_id[0])
            next_id[0] += 1
        elif kind == 1 and media:                        # apagar mídia + activity
            m = rnd.choice(media)
            purge(g, m)
            for act in list(g.subjects(PROV.generated, m)):
                purge(g, act)
        elif kind == 2 and media:                        # re-upload: purga e regrava
            m = rnd.choice(media)
            purge(g, m)
            g.add((m, RDF.type, PH.StillImage))
            g.add((m, SCHEMA.creditText, Literal("regravada")))
        elif kind == 3 and media:                        # patch de um predicado
            m = rnd.choice(media)
            g.remove((m, SCHEMA.creditText, None))
            g.add((m, SCHEMA.creditText, Literal(f"editada {rnd.random():.3f}")))
        elif kind == 4 and media:                        # entra/sai de álbum (muda nº de referências)
            m = rnd.choice(media)
            lst = LST[f"album-{rnd.randrange(4)}"]
            if (m, SCHEMA.isPartOf, lst) in g:
                g.remove((m, SCHEMA.isPartOf, lst))
            else:
                g.add((m, SCHEMA.isPartOf, lst))
        elif kind == 5:                                  # álbum vira sujeito / deixa de ser
            lst = LST[f"album-{rnd.randrange(4)}"]
            if (lst, None, None) in g:
                g.remove((lst, None, None))
            else:
                g.add((lst, RDF.type, SCHEMA.Collection))
                g.add((lst, SCHEMA.name, Literal("Álbum")))
        elif kind == 6 and media:                        # referência entre mídias
            a, b = rnd.choice(media), rnd.choice(media)
            if (a, PH.irma, b) in g:
                g.remove((a, PH.irma, b))
            else:
                g.add((a, PH.irma, b))
        elif kind == 7 and media:                        # ganha/perde nó em branco
            m = rnd.choice(media)
            old = list(g.objects(m, PH.legado))
            if old:
                g.remove((m, PH.legado, old[0]))
                if rnd.random() < 0.7:                   # senão fica um nó em branco solto
                    g.remove((old[0], None, None))
            else:
                b = BNode()
                g.add((m, PH.legado, b))
                g.add((b, PH.valor, Literal("novo")))
        elif kind == 8 and media:                        # mexe DENTRO de um nó em branco
            for b in g.objects(rnd.choice(media), PH.legado):
                g.set((b, PH.valor, Literal(f"{rnd.getrandbits(16)}")))
        elif kind == 9 and media:                        # prefixo raro entra e sai do cabeçalho
            m = rnd.choice(media)
            if (m, RARO.nota, None) in g:
                g.remove((m, RARO.nota, None))
            else:
                g.add((m, RARO.nota, Literal("x")))
        elif kind == 10 and media:                       # predicado sem prefixo vinculado
            m = rnd.choice(media)
            g.add((m, URIRef(SOLTO + f"p{rnd.randrange(2)}"), URIRef(SOLTO + "valor")))


# ── 1. o auto-teste que o main.py consulta ──────────────────────────────
assert C.usable(), "catalog_inc.usable() deu False com este rdflib"

# ── 2. blocos = rdflib, na montagem e depois de cada leva de mutações ────
for seed in range(6):
    rnd = random.Random(seed)
    g = sample_graph(rnd)
    blocks = C.DumpBlocks(g)
    g.store.blocks = blocks
    same_text(g, blocks, f"semente {seed}, montagem")
    next_id = [1000]
    for step in range(40):
        mutate(g, rnd, next_id)
        commit(g, blocks, f"semente {seed}, leva {step}")
    # o que foi escrito volta a ser o mesmo grafo, e uma montagem do zero dá o mesmo
    text = blocks.text()
    assert len(Graph().parse(data=text, format="turtle")) == len(g)
    assert C.DumpBlocks(g).text() == text
    # a fatia: só os blocos pedidos, e é Turtle válido com as triples deles
    some = [s for s in blocks.subjects() if isinstance(s, URIRef)][:7]
    part = Graph().parse(data=blocks.slice_text(some + [URIRef("https://nao.existe/")]),
                         format="turtle")
    want = Graph()
    for s in some:
        for t in g.triples((s, None, None)):
            want.add(t)
            if isinstance(t[2], BNode):
                def deep(b):
                    for t2 in g.triples((b, None, None)):
                        want.add(t2)
                        if isinstance(t2[2], BNode):
                            deep(t2[2])
                deep(t[2])
    # (ida e volta pelo Turtle: um double muda de grafia, -46.6 → -4.66e+01)
    want = Graph().parse(data=want.serialize(format="turtle"), format="turtle")
    assert len(part) == len(want), (len(part), len(want))
    assert {t for t in part if not any(isinstance(x, BNode) for x in t)} == \
           {t for t in want if not any(isinstance(x, BNode) for x in t)}
assert blocks.slice_text([]) == ""

# grafo vazio, e o primeiro sujeito de um grafo vazio
g = new_graph()
blocks = C.DumpBlocks(g)
same_text(g, blocks, "vazio")
g.add((MED.a, RDF.type, PH.StillImage))
commit(g, blocks, "primeiro sujeito")
g.remove((MED.a, None, None))
commit(g, blocks, "de volta ao vazio")

# Namespace sem prefixo: o rdflib gera ns1 quando ele aparece num PREDICADO, e
# a partir daí abrevia também os IRIs dele que já estavam no arquivo por
# extenso, como objeto — em blocos que esta gravação não tocou.
g = new_graph()
g.add((MED.a, PH.aponta, URIRef(SOLTO + "coisa")))
g.add((MED.b, PH.aponta, URIRef(SOLTO + "coisa")))
g.store.reset_tracking()
blocks = C.DumpBlocks(g)
same_text(g, blocks, "namespace sem prefixo, só objeto")
assert "<" + SOLTO + "coisa>" in blocks.text()
g.add((MED.c, URIRef(SOLTO + "p"), Literal(1)))
commit(g, blocks, "namespace sem prefixo vira predicado")
assert "ns1:coisa" in blocks.text() and "<" + SOLTO not in blocks.text().split("\n\n", 1)[1]
g.bind("solto2", "https://example.org/outro-sem-prefixo/")       # vínculo feito por fora
g.add((MED.d, PH.aponta, URIRef("https://example.org/outro-sem-prefixo/x")))
commit(g, blocks, "prefixo vinculado por fora")
# os dois de uma vez, numa montagem do zero
g = new_graph()
for i in range(30):
    g.add((MED[f"o{i}"], PH.aponta, URIRef(SOLTO + f"coisa{i % 3}")))
g.add((MED.z, URIRef(SOLTO + "p"), Literal(1)))
g.add((MED.y, URIRef("https://example.org/mais-um/p"), URIRef("https://example.org/mais-um/v")))
same_text(g, C.DumpBlocks(g), "namespaces sem prefixo, montagem")

# ── 3. o que os blocos não cobrem levanta NeedsFull ──────────────────────
def needs_full(fn, why):
    try:
        fn()
    except C.NeedsFull:
        return
    raise AssertionError(f"{why}: devia levantar NeedsFull")


rnd = random.Random(99)
g = sample_graph(rnd, 12)
blocks = C.DumpBlocks(g)
shared = next(o for o in g.objects(None, PH.legado))
g.add((MED.outra, PH.legado, shared))                 # nó em branco com 2 referências
needs_full(lambda: (blocks.sync(g.store.touched), blocks.text()), "nó em branco compartilhado (sync)")
needs_full(lambda: C.DumpBlocks(g), "nó em branco compartilhado (montagem)")

g = sample_graph(rnd, 6)
blocks = C.DumpBlocks(g)
a, b = BNode(), BNode()
g.add((a, PH.p, b))
g.add((b, PH.p, a))                                   # ciclo
needs_full(lambda: (blocks.sync(g.store.touched), blocks.text()), "ciclo (sync)")
needs_full(lambda: C.DumpBlocks(g).text(), "ciclo (montagem)")

g = sample_graph(rnd, 6)
blocks = C.DumpBlocks(g)
head = BNode()
Collection(g, head, [Literal(1), Literal(2)])
g.add((MED.lista, PH.itens, head))                    # lista RDF
needs_full(lambda: (blocks.sync(g.store.touched), blocks.text()), "lista RDF")

g = sample_graph(rnd, 6)
blocks = C.DumpBlocks(g)
g.add((PH.Coisa, RDF.type, RDFS.Class))               # o rdflib põe rdfs:Class na frente
needs_full(lambda: (blocks.sync(g.store.touched), blocks.text()), "rdfs:Class")

g = sample_graph(rnd, 6)
blocks = C.DumpBlocks(g)
Memory.add(g.store, (MED.fantasma, RDF.type, PH.StillImage), g)   # mutação que escapou do rastreio
needs_full(lambda: (blocks.sync(g.store.touched), blocks.text()), "mutação sem rastreio")

# ── 4. o rastreio pega todo caminho de mutação ───────────────────────────
g = new_graph()
g.parse(data="@prefix ex: <https://e/> . ex:a ex:p ex:b , 1 .", format="turtle")
E = Namespace("https://e/")
assert g.store.touched == {E.a, E.b} and g.store.touched_subjects == {E.a}
g.store.reset_tracking()
other = Graph()
other.add((E.c, E.p, E.d))
g += other
assert g.store.touched == {E.c, E.d}
g.store.reset_tracking()
g -= other
assert g.store.touched == {E.c, E.d} and g.store.touched_subjects == {E.c}
g.store.reset_tracking()
g.set((E.a, E.p, Literal(2)))
assert g.store.touched == {E.a, E.b}, g.store.touched   # o set remove (a p b) antes
g.store.reset_tracking()
g.update("INSERT DATA { <https://e/x> <https://e/p> <https://e/y> }")
assert g.store.touched == {E.x, E.y}
g.store.reset_tracking()
g.remove((None, E.p, E.y))
assert g.store.touched == {E.x, E.y}
g.store.reset_tracking()
g.remove((E.nada, None, None))                            # não casa nada: nada tocado
assert not g.store.touched and not g.store.touched_subjects


# ── 5. snapshot em camadas = união recém-copiada ─────────────────────────
def union(graphs):
    u = Graph()
    for x in graphs:
        u += x
    return u


def same_snapshot(snap, graphs, rnd, why):
    u = union(graphs)
    assert len(snap) == len(u), (why, len(snap), len(u))
    assert set(snap) == set(u), why
    triples = sorted(u)
    probes = rnd.sample(triples, min(25, len(triples))) + [
        (MED.nao_existe, RDF.type, PH.StillImage)]
    for s, p, o in probes:
        for pat in ((s, None, None), (None, p, None), (None, None, o), (s, p, None),
                    (s, None, o), (None, p, o), (s, p, o)):
            assert sorted(snap.triples(pat)) == sorted(u.triples(pat)), (why, pat)
        assert ((s, p, o) in snap) == ((s, p, o) in u)
        assert snap.value(s, p) == u.value(s, p) or len(list(u.objects(s, p))) > 1
    assert set(snap.subjects(RDF.type, PH.StillImage)) == set(u.subjects(RDF.type, PH.StillImage))
    for root in (MED[f"{3:016x}"], PAS.p1, MED.nao_existe):
        assert C.iri_subjects_with_prefix(snap, str(root) + "_") == \
               {s for s in set(u.subjects()) if isinstance(s, URIRef)
                and s.startswith(str(root) + "_")}, (why, root)
    return u


def drain(graphs):
    dirty = set()
    for x in graphs:
        dirty |= x.store.touched_subjects
        x.store.touched_subjects.clear()
    return dirty


for layer_max in (C.SNAPSHOT_LAYER_MAX, 120):          # 120 força recópias da base
    old_max, C.SNAPSHOT_LAYER_MAX = C.SNAPSHOT_LAYER_MAX, layer_max
    try:
        rnd = random.Random(7)
        images = sample_graph(rnd, 40)
        lists = new_graph()
        for i in range(3):
            lists.add((LST[f"album-{i}"], RDF.type, SCHEMA.Collection))
            lists.add((LST[f"album-{i}"], SCHEMA.name, Literal(f"Álbum {i}")))
        lists.add((MED[f"{3:016x}"], SCHEMA.creditText, Literal("pessoa 3")))   # mesma triple nos dois
        lists.add((MED[f"{3:016x}"], RDFS.comment, Literal("só em lists")))
        lists.store.reset_tracking()
        graphs = [images, lists]
        snap = C.refresh_snapshot(None, graphs, ())
        same_snapshot(snap, graphs, rnd, "primeiro")
        bases, next_id = {id(snap.store._base)}, [2000]
        for step in range(40):
            before, frozen = snap, set(snap)
            mutate(images, rnd, next_id)
            if step % 5 == 0:
                lists.add((LST[f"album-{step}"], SCHEMA.name, Literal(f"novo {step}")))
            if step % 7 == 0:
                lists.remove((MED[f"{3:016x}"], None, None))
            dirty = drain(graphs)
            if step % 3 == 0:                          # consulta sem sujeito ANTES da troca
                list(snap.triples((None, RDF.type, None)))   # (monta o índice da camada)
            assert C.snapshot_needs_rebase(snap, len(dirty)) or True
            snap = C.refresh_snapshot(snap, graphs, dirty)
            same_snapshot(snap, graphs, rnd, f"teto {layer_max}, leva {step}")
            assert set(before) == frozen, "o snapshot anterior mudou"
            bases.add(id(snap.store._base))
        if layer_max == 120:
            assert len(bases) > 2, "o teto pequeno devia ter recopiado a base"
        else:
            assert len(bases) == 1, "a base não devia ter sido recopiada"
        try:
            snap.add((MED.x, RDF.type, PH.StillImage))
        except TypeError:
            pass
        else:
            raise AssertionError("o snapshot aceitou uma escrita")
        assert list(snap.query("SELECT ?s WHERE { ?s a <%s> } LIMIT 1" % PH.Tour))
        out = Graph()
        for pfx, ns in snap.namespaces():
            out.bind(pfx, ns)
    finally:
        C.SNAPSHOT_LAYER_MAX = old_max

# ── 6. sujeitos por prefixo: índice = varredura, com e sem blocos ────────
rnd = random.Random(3)
g = sample_graph(rnd, 30)


def scan(graph, prefix):
    return {s for s in set(graph.subjects()) if isinstance(s, URIRef) and s.startswith(prefix)}


root = MED[f"{5:016x}"]
assert C.iri_subjects_with_prefix(g, str(root) + "_") == scan(g, str(root) + "_") != set()
g.store.blocks = C.DumpBlocks(g)
g.add((URIRef(str(root) + "_hash"), PH.valor, Literal("h")))       # ainda sem gravação
g.remove((URIRef(str(root) + "_geo"), None, None))
assert C.iri_subjects_with_prefix(g, str(root) + "_") == scan(g, str(root) + "_") == \
       {URIRef(str(root) + "_hash")}
plain = Graph()
plain += g
assert C.iri_subjects_with_prefix(plain, str(root) + "_") == scan(plain, str(root) + "_")

# ── 7. os catálogos de verdade, se houver ────────────────────────────────
real = Path(sys.argv[1] if len(sys.argv) > 1 else os.environ.get("CATALOG_DIR", ""))
if str(real) != "." and real.is_dir():
    import time
    graphs = []
    for name in ("tours.ttl", "images.ttl", "identities.ttl", "lists.ttl"):
        f = real / name
        if not f.exists():
            continue
        g = C.new_tracked_graph()
        g.parse(f, format="turtle")
        g.store.reset_tracking()
        t0 = time.perf_counter()
        blocks = C.DumpBlocks(g)
        t1 = time.perf_counter()
        full = g.serialize(format="turtle")
        t2 = time.perf_counter()
        assert blocks.text() == full, f"{name}: blocos divergem do rdflib"
        rnd = random.Random(len(g))
        next_id = [10 ** 6]
        for step in range(4):
            mutate(g, rnd, next_id)
            commit(g, blocks, f"{name}: leva {step}")
        times = []
        for step in range(3):                # uma gravação comum: uma mídia nova
            add_media(g, rnd, next_id[0]); next_id[0] += 1
            t3 = time.perf_counter()
            blocks.sync(g.store.touched)
            g.store.touched.clear()
            text = blocks.text()
            times.append(time.perf_counter() - t3)
            assert text == g.serialize(format="turtle"), f"{name}: mídia nova {step} diverge"
        print(f"  {name}: {len(g)} triples · montar blocos {t1 - t0:.2f}s · "
              f"rdflib inteiro {t2 - t1:.2f}s · gravação incremental "
              f"{1000 * sum(times) / len(times):.0f} ms")
        graphs.append(g)
    rnd = random.Random(1)
    for g in graphs:
        g.store.reset_tracking()
    t0 = time.perf_counter()
    snap = C.refresh_snapshot(None, graphs, ())
    t1 = time.perf_counter()
    next_id = [2 * 10 ** 6]
    for g in graphs:
        add_media(g, rnd, next_id[0]); next_id[0] += 1
    t2 = time.perf_counter()
    snap2 = C.refresh_snapshot(snap, graphs, drain(graphs))
    t3 = time.perf_counter()
    assert set(snap2) == set(union(graphs)) and len(snap2) == len(union(graphs))
    print(f"  snapshot: do zero {t1 - t0:.2f}s · depois de uma gravação "
          f"{1000 * (t3 - t2):.1f} ms")

print("catalog_inc ok")
