"""Testes do backend/ttl_slice.py — a fatia do mapa cortada do texto do catálogo.

    python3 test/test_ttl_slice.py [images.ttl de verdade]

DIFERENCIAL: a fatia do texto tem que ter exatamente as triples que sairiam do
grafo parseado, em catálogos sorteados com o que costuma quebrar um corte por
texto (linha em branco dentro de literal, aspas, nó em branco, vários tipos,
sujeito sem tipo). Fora da forma do rdflib, tem que recusar — nunca responder errado.
Precisa do rdflib.
"""
import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "backend"))

from rdflib import RDF, XSD, BNode, Graph, Literal, Namespace, URIRef  # noqa: E402
from rdflib.compare import isomorphic  # noqa: E402

import ttl_slice as T  # noqa: E402

MED = Namespace("https://id.pedalhidrografi.co/midia/")
ENV = Namespace("https://id.pedalhidrografi.co/envio/")
PH = Namespace("https://id.pedalhidrografi.co/terms#")
SCHEMA = Namespace("https://schema.org/")
PROV = Namespace("http://www.w3.org/ns/prov#")
DUMP = URIRef("https://amora.pedalhidrografi.co/data/images.ttl")
MEDIA = (PH.StillImage, PH.MotionImage)


def from_graph(g):
    """A referência: a mesma regra, escrita sobre o grafo."""
    roots = {s for t in MEDIA for s in g.subjects(RDF.type, t)
             if (s, SCHEMA.locationCreated, None) in g or (s, RDF.type, PH.GeoreferencedImage) in g}
    keep = roots | {DUMP} | {s for r in roots for s in g.subjects(PROV.generated, r)}
    keep |= {s for s in set(g.subjects()) if isinstance(s, URIRef)
             and "_" in s.rsplit("/", 1)[-1] and URIRef(s.rsplit("_", 1)[0]) in roots}
    out, todo = Graph(), list(keep)
    while todo:
        for t in g.triples((todo.pop(), None, None)):
            out.add(t)
            if isinstance(t[2], BNode):
                todo.append(t[2])
    return out


def from_text(text):
    return T.slice_media_text(text, {str(t) for t in MEDIA}, str(PH.GeoreferencedImage),
                              str(SCHEMA.locationCreated), str(PROV.generated), {str(DUMP)})


def check(g, what):
    out = from_text(g.serialize(format="turtle"))
    assert isomorphic(Graph().parse(data=out, format="turtle"), from_graph(g)), what
    return out


NASTY = [
    "simples", "", 'com "aspas"', 'três """ aspas', "termina em aspa\"", "barra \\ no fim\\",
    "duas\nlinhas", "linha\n\nem branco", "\n\n", '"\n\n"', '"""\n\n"""', "ponto .\n\nmed:falso a ph:StillImage ;",
    "x ;\n    schema:nada 1 .", "a ph:StillImage ;", "vírgula, ponto; e ponto .", "\ttab\r\n\r\nfim",
]


def graph(rng, prefixes=True):
    g = Graph()
    if prefixes:
        for p, ns in (("med", MED), ("env", ENV), ("ph", PH), ("schema", SCHEMA), ("prov", PROV)):
            g.bind(p, ns)
    g.add((DUMP, SCHEMA.license, URIRef("https://creativecommons.org/licenses/by-sa/4.0/")))
    media = []
    for i in range(rng.randint(1, 40)):
        m = MED[f"{rng.getrandbits(64):016x}"]
        media.append(m)
        for t in rng.sample([PH.StillImage, PH.MotionImage, PH.GeoreferencedImage, SCHEMA.Thing], rng.randint(0, 3)):
            g.add((m, RDF.type, t))
        for _ in range(rng.randint(0, 3)):
            g.add((m, SCHEMA.caption, Literal(rng.choice(NASTY))))
        how = rng.randrange(5)
        if how < 2:
            geo = URIRef(str(m) + "_geo") if how else BNode()
            g.add((m, SCHEMA.locationCreated, geo))
            g.add((geo, RDF.type, SCHEMA.GeoCoordinates))
            g.add((geo, SCHEMA.latitude, Literal("-23.5", datatype=XSD.decimal)))
        elif how == 2:                       # a coordenada é de um nó aninhado, não da mídia
            inner = BNode()
            g.add((m, SCHEMA.about, inner))
            g.add((inner, SCHEMA.locationCreated, MED.longe))
            g.add((inner, RDF.type, SCHEMA.Thing))     # com mais de um predicado, cada um ganha a sua linha
        if rng.random() < .5:
            h = URIRef(str(m) + "_hash")
            g.add((h, SCHEMA.value, Literal(rng.choice(NASTY))))
    for i in range(rng.randint(0, 12)):
        e = ENV[f"2026{i}T-Z"]
        g.add((e, RDF.type, PH.Upload))
        for m in rng.sample(media, min(len(media), rng.randint(0, 3))):
            g.add((e, PROV.generated, m))
        if rng.random() < .3:
            g.add((e, SCHEMA.caption, Literal(rng.choice(NASTY))))
    return g


def refuses(text, what):
    try:
        from_text(text)
    except T.NotPlain:
        return
    raise AssertionError(f"devia recusar: {what}")


for seed in range(400):
    check(graph(random.Random(seed), prefixes=seed % 10 != 0), f"semente {seed}")

# Fora da forma: recusar.
base = graph(random.Random(7)).serialize(format="turtle")
refuses("", "vazio")
refuses("# um comentário\n" + base, "comentário no cabeçalho")
refuses(base.replace("@prefix med:", "PREFIX med:", 1), "PREFIX do SPARQL")
refuses(base + "\n# nota\n", "comentário no fim")
refuses(base + "\nmed:x a ph:StillImage ; schema:locationCreated med:y .med:z a ph:StillImage.\n", "dois sujeitos na linha")
refuses(base + "\nnada:x a nada:Y .\n", "prefixo sem declaração")
two = graph(random.Random(7))
shared = BNode()
two.add((shared, SCHEMA.latitude, Literal(1)))
for n in ("a", "b"):
    two.add((MED[n], RDF.type, PH.StillImage))
    two.add((MED[n], SCHEMA.locationCreated, shared))
refuses(two.serialize(format="turtle"), "nó em branco com rótulo")

for path in sys.argv[1:]:
    text = Path(path).read_text(encoding="utf-8")
    g = Graph().parse(data=text, format="turtle")
    out = from_text(text)
    ref = from_graph(g)
    got = Graph().parse(data=out, format="turtle")
    assert len(got) == len(ref) and isomorphic(got, ref), path
    print(f"{path}: {len(g)} → {len(got)} triples")
print("ttl_slice ok")
