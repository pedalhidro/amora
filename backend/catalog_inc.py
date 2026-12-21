"""Catálogo incremental: o que uma gravação custa não depende mais do tamanho
do catálogo.

Até a v458 cada gravação (uma foto, um passeio, uma lista) re-serializava o
dump inteiro em Turtle e, na leitura seguinte, copiava a união dos catálogos
pra um snapshot novo. Com 164 mil triples no images.ttl (12/2026, depois da
ingestão do acervo do zap) isso dava ~6 s de serialização + ~2,6 s de snapshot
+ ~5 s da fatia georreferenciada POR FOTO — no Cloud Run, de 1 vCPU e 1
instância, ~15 s de CPU a 100 %. Com a CPU saturada o Cloud Run para de
entregar requisições à instância e, sem poder abrir outra, devolve 429 ("The
request was aborted after waiting too long for an available instance") pra
tudo o que chega — os outros envios do mesmo lote e quem só estava abrindo o
mapa.

Três peças, usadas pelo main.py:

  TrackedMemory   o store dos grafos VIVOS: anota os nós tocados por cada
                  add/remove. Todo o resto se apoia nisso.
  DumpBlocks      o texto Turtle de um dump como um bloco por sujeito. Uma
                  gravação re-escreve só os blocos dos sujeitos tocados e
                  junta tudo. Os blocos saem do PRÓPRIO serializador do rdflib,
                  na ordem dele: o arquivo é byte a byte o que
                  `graph.serialize(format="turtle")` escreveria.
  refresh_snapshot  o snapshot de leitura como base imutável + o estado atual
                  dos sujeitos que mudaram desde ela; a base só é recopiada de
                  tempos em tempos.

O que o DumpBlocks NÃO cobre levanta NeedsFull, e quem chama volta pra
serialização completa do rdflib (o comportamento antigo): nó em branco
referenciado por mais de um lugar, ciclo de nós em branco, listas RDF
(rdf:first/rdf:nil), instâncias de rdfs:Class, e qualquer divergência entre a
contagem de triples dos blocos e a do grafo — a rede de segurança contra uma
mutação que escape do rastreio. Nada disso existe nos catálogos do amora; os
nós em branco que existem (geo/hash legados, um por mídia) são cobertos.
"""
from __future__ import annotations

from bisect import bisect_left, insort

from rdflib import RDF, RDFS, BNode, Graph, Literal, URIRef
from rdflib.plugins.serializers import turtle as _turtle
from rdflib.plugins.serializers.turtle import TurtleSerializer
from rdflib.plugins.stores.memory import Memory
from rdflib.store import Store

_GEN_QNAME_FOR_DT = getattr(_turtle, "_GEN_QNAME_FOR_DT", False)
# O método do serializador que dá o nome prefixado de um IRI: `get_pname` nos
# rdflib recentes, `getQName` até o 7.1 (o requirements aceita os dois).
_PNAME = "get_pname" if hasattr(TurtleSerializer, "get_pname") else "getQName"
_base_pname = getattr(TurtleSerializer, _PNAME)


class NeedsFull(Exception):
    """O grafo saiu do que os blocos cobrem: serialize inteiro com o rdflib."""


# ── Store que anota o que mudou ──────────────────────────────────────────
class TrackedMemory(Memory):
    """Memory do rdflib + dois conjuntos de nós tocados desde a última leitura:

      touched           sujeitos E objetos (não-literais) de toda triple
                        acrescentada ou removida — consumido pelo DumpBlocks
                        (o objeto entra porque a posição de um bloco no
                        arquivo depende de quantas vezes o sujeito dele é
                        referenciado, e porque um nó em branco é escrito
                        dentro do bloco de quem o referencia);
      touched_subjects  só os sujeitos — consumido pelo snapshot.

    Toda mutação do Memory passa por add/remove (addN e remove_graph chamam os
    dois; Graph.parse, `+=`, `-=`, set e o SPARQL Update passam por Graph.add/
    remove), então não há caminho que mude o grafo sem anotar."""

    def __init__(self, configuration=None, identifier=None):
        super().__init__(configuration, identifier)
        self.touched = set()
        self.touched_subjects = set()
        self.blocks = None     # DumpBlocks deste grafo, quando o main.py o cria

    def add(self, triple, context, quoted=False):
        s, _p, o = triple
        self.touched.add(s)
        self.touched_subjects.add(s)
        if not isinstance(o, Literal):
            self.touched.add(o)
        super().add(triple, context, quoted=quoted)

    def remove(self, triple_pattern, context=None):
        # O padrão pode ter None: anota o que ele REALMENTE casa, antes de sumir.
        for (s, _p, o), _ctx in list(self.triples(triple_pattern, context=context)):
            self.touched.add(s)
            self.touched_subjects.add(s)
            if not isinstance(o, Literal):
                self.touched.add(o)
        super().remove(triple_pattern, context=context)

    def reset_tracking(self):
        self.touched.clear()
        self.touched_subjects.clear()


def new_tracked_graph():
    """Grafo vazio sobre um TrackedMemory (o grafo vivo de um dump)."""
    return Graph(store=TrackedMemory())


# ── Texto em blocos ──────────────────────────────────────────────────────
class _InDegree(dict):
    """`_references` do serializador, calculado na hora a partir do grafo (o
    do rdflib é uma contagem feita numa passada pelo grafo inteiro). O
    serializador só o consulta pra nós em branco, e só importa se é 0, 1 ou
    mais — a contagem para em 2."""

    def __init__(self, graph):
        super().__init__()
        self._graph = graph

    def __missing__(self, node):
        if not isinstance(node, BNode):
            return 0
        n = 0
        for _ in self._graph.triples((None, None, node)):
            n += 1
            if n > 1:
                break
        return n


class _BlockWriter(TurtleSerializer):
    """O serializador Turtle do rdflib escrevendo UM sujeito por vez.

    O formato de cada bloco é o do rdflib porque é o código dele que escreve
    (`statement`). O que muda é o que no rdflib vem de uma passada pelo grafo
    inteiro: a contagem de referências (`_InDegree`) e os prefixos usados
    (anotados por bloco em `addNamespace`, pra montar o cabeçalho)."""

    def __init__(self, graph):
        super().__init__(graph)
        self.base = graph.base
        self._references = _InDegree(graph)
        self._buf = []
        self._used = set()
        self._count = 0
        # Predicados e datatypes são poucos e repetem em todo bloco: o nome
        # prefixado de cada um é calculado uma vez. termo → (rótulo, prefixo).
        self._verbs = {}
        self._datatypes = {}
        self._prefix_sets = {}     # os blocos repetem meia dúzia de conjuntos

    def write(self, text):
        self._buf.append(text)

    def addNamespace(self, prefix, namespace):
        prefix = super().addNamespace(prefix, namespace)
        self._used.add(prefix)
        self._last_prefix = prefix
        return prefix

    def _pname(self, uri, gen_prefix=True):
        # (Instalado mais abaixo com o nome que o rdflib chama — `_PNAME`.)
        # gen_prefix=True é como o serializador pede o nome de um PREDICADO;
        # com False, o de sujeito, objeto ou datatype — destes só os datatypes
        # (anotados em buildPredicateHash) entram no cache.
        cache = self._verbs if gen_prefix else self._datatypes
        hit = cache.get(uri)
        if hit is None:
            if not gen_prefix:
                return _base_pname(self, uri, gen_prefix)
            hit = self._remember(cache, uri, gen_prefix)
        if hit[1] is not None:
            self._used.add(hit[1])
        return hit[0]

    def prebind(self, predicate):
        """O que a 1ª passada do rdflib (preprocessTriple) faz com um
        predicado: se o namespace dele não tem prefixo, gera um (ns1, ns2…) e
        o vincula no grafo. Tem que acontecer ANTES de escrever qualquer bloco:
        um IRI desse namespace em posição de sujeito ou objeto só sai
        abreviado se o prefixo já existir."""
        if predicate not in self.keywords and predicate not in self._verbs:
            self._remember(self._verbs, predicate, True)

    def _remember(self, cache, uri, gen_prefix):
        self._last_prefix = None
        label = _base_pname(self, uri, gen_prefix)
        hit = cache[uri] = (label, self._last_prefix if label else None)
        return hit

    def buildPredicateHash(self, subject):
        properties = {}
        for _s, p, o in self.store.triples((subject, None, None)):
            if p in properties:
                properties[p].append(o)
            else:
                properties[p] = [o]
            self._count += 1
            # O cabeçalho do rdflib declara o prefixo do datatype mesmo quando
            # o literal sai na forma curta (1, true), que não o escreve.
            if isinstance(o, Literal) and o.datatype is not None:
                hit = self._datatypes.get(o.datatype)
                if hit is None:
                    hit = self._remember(self._datatypes, o.datatype, _GEN_QNAME_FOR_DT)
                if hit[1] is not None:
                    self._used.add(hit[1])
        return properties

    def block(self, subject):
        """(texto do bloco sem a quebra inicial, nº de triples, prefixos)."""
        self._buf = []
        self._used = set()
        self._count = 0
        self._serialized = {}
        self.depth = 0
        self.statement(subject)
        used = frozenset(self._used)
        used = self._prefix_sets.setdefault(used, used)
        return "".join(self._buf)[1:], self._count, used


setattr(_BlockWriter, _PNAME, _BlockWriter._pname)


class DumpBlocks:
    """O texto Turtle de um grafo vivo, mantido como um bloco por sujeito.

    `sync(tocados)` re-escreve os blocos dos sujeitos tocados; `text()` junta
    tudo na ordem do rdflib. Um nó em branco referenciado uma vez só não tem
    bloco: é escrito dentro do bloco de quem o referencia (a "raiz" dele).
    Sempre sob o lock de quem muta o grafo."""

    def __init__(self, graph):
        self.graph = graph
        self.writer = _BlockWriter(graph)
        self.blocks = {}        # raiz → (texto, nº de triples, prefixos, chave de ordem)
        self.order = []         # as chaves de ordem, ordenadas: a sequência do arquivo
        self.total = 0          # soma dos nº de triples dos blocos
        self.prefix_use = {}    # prefixo → nº de blocos que o usam
        self._bindings = None   # prefixos vinculados no grafo quando os blocos foram escritos
        self.rebuild()

    # -- manutenção -------------------------------------------------------
    def rebuild(self):
        self.blocks.clear()
        del self.order[:]
        self.prefix_use.clear()
        self.total = 0
        refc = {}
        subjects = set()
        prebind = self.writer.prebind
        for s, p, o in self.graph:
            subjects.add(s)
            prebind(p)              # na ordem em que o rdflib os veria
            if not isinstance(o, Literal):
                refc[o] = refc.get(o, 0) + 1
        self._bindings = self._bindings_now()
        for s in subjects:
            n = refc.get(s, 0)
            if isinstance(s, BNode):
                if n == 1:
                    continue        # escrito dentro do bloco de quem o referencia
                if n > 1:
                    raise NeedsFull("nó em branco referenciado mais de uma vez")
            self._put(s, n, ordered=False)
        self.order.sort()

    def sync(self, touched):
        """Põe os blocos em dia com o grafo, dado o que foi tocado."""
        g = self.graph
        prebind = self.writer.prebind
        for n in touched:
            for _s, p, _o in g.triples((n, None, None)):
                prebind(p)
        if self._bindings_now() != self._bindings:
            # Prefixo novo no grafo (gerado agora pra um predicado de namespace
            # desconhecido, ou vinculado por fora): blocos já escritos podem
            # ter IRIs desse namespace por extenso, que o rdflib agora
            # abreviaria. Raro — uma vez por namespace novo — e refaz tudo.
            self.rebuild()
            return
        roots = set()
        for n in touched:
            roots.add(n)
            if isinstance(n, BNode):
                roots.add(self._root_of(n))
        for r in roots:
            self._drop(r)
            if next(g.triples((r, None, None)), None) is None:
                continue            # não é (mais) sujeito
            n = sum(1 for _ in g.triples((None, None, r)))
            if isinstance(r, BNode):
                if n == 1:
                    continue
                if n > 1:
                    raise NeedsFull("nó em branco referenciado mais de uma vez")
            self._put(r, n)

    def _bindings_now(self):
        return frozenset(self.graph.namespaces())

    def _root_of(self, node):
        """O sujeito em cujo bloco `node` é escrito: sobe pelas referências
        enquanto for nó em branco referenciado uma vez só."""
        seen = set()
        while isinstance(node, BNode):
            if node in seen:
                raise NeedsFull("ciclo de nós em branco")
            seen.add(node)
            refs = self.graph.triples((None, None, node))
            first = next(refs, None)
            if first is None:
                return node
            if next(refs, None) is not None:
                raise NeedsFull("nó em branco referenciado mais de uma vez")
            node = first[0]
        return node

    def _drop(self, root):
        old = self.blocks.pop(root, None)
        if old is None:
            return
        del self.order[bisect_left(self.order, old[3])]
        self.total -= old[1]
        for p in old[2]:
            self.prefix_use[p] -= 1

    def _put(self, root, refs, ordered=True):
        text, n, prefixes = self.writer.block(root)
        # A ordem do rdflib (RecursiveSerializer.orderSubjects): IRIs antes de
        # nós em branco, depois pelo nº de referências, depois pelo termo —
        # que entre termos do mesmo tipo é a ordem das strings. (A raiz vai no
        # fim só pra chegar no bloco; a comparação nunca chega nela.)
        key = (isinstance(root, BNode), refs, str(root), root)
        self.blocks[root] = (text, n, prefixes, key)
        if ordered:
            insort(self.order, key)
        else:
            self.order.append(key)
        self.total += n
        use = self.prefix_use
        for p in prefixes:
            use[p] = use.get(p, 0) + 1

    # -- leitura ----------------------------------------------------------
    def _check(self):
        g = self.graph
        if self.total != len(g):
            raise NeedsFull(f"blocos somam {self.total} triples, o grafo tem {len(g)}")
        if self._bindings_now() != self._bindings:
            raise NeedsFull("os prefixos do grafo mudaram depois do último sync")
        if ((None, RDF.first, None) in g or (None, None, RDF.nil) in g
                or (None, RDF.type, RDFS.Class) in g):
            raise NeedsFull("lista RDF ou rdfs:Class no grafo")

    def _assemble(self, keys, prefixes):
        ns = self.writer.namespaces
        head = "".join("@prefix %s: <%s> .\n" % (p, ns[p]) for p in sorted(prefixes))
        blocks = self.blocks
        return head + "\n" + "\n\n".join(blocks[k[3]][0] for k in keys) + "\n\n"

    def text(self):
        """O dump inteiro — o mesmo texto de `graph.serialize(format="turtle")`."""
        if not self.blocks and len(self.graph) == 0:
            return self.graph.serialize(format="turtle")
        self._check()
        return self._assemble(
            self.order, (p for p, n in self.prefix_use.items() if n > 0))

    def slice_text(self, subjects):
        """Turtle só com os blocos de `subjects` (os que não têm bloco próprio
        são ignorados) — pra uma fatia derivada do dump."""
        self._check()
        blocks = self.blocks
        keys = sorted(blocks[s][3] for s in set(subjects) if s in blocks)
        if not keys:
            return ""
        prefixes = set()
        for k in keys:
            prefixes |= blocks[k[3]][2]
        return self._assemble(keys, prefixes)

    def subjects(self):
        """Os sujeitos com bloco próprio (todo sujeito IRI tem um)."""
        return self.blocks.keys()


# ── Snapshot em camadas ──────────────────────────────────────────────────
_NO_CONTEXTS = ()

# Teto da camada de mudanças (triples + sujeitos) antes de recopiar a base —
# recopiar é o que custava ~2,6 s por gravação. Uma foto muda ~15 triples, logo
# a base é recopiada a cada ~1.300 fotos. A camada é indexada por predicado e
# por objeto no 1º uso (`_layer_index`), então consulta sem sujeito não a
# percorre inteira.
SNAPSHOT_LAYER_MAX = 20000


class _SnapshotStore(Store):
    """União imutável dos catálogos: uma base (Graph que ninguém mais muta) +
    `changed`, o estado ATUAL de cada sujeito que mudou desde a base (tupla de
    triples; vazia = o sujeito sumiu). Só leitura."""

    context_aware = False
    formula_aware = False
    graph_aware = False

    def __init__(self, base, changed, size, layer=0):
        super().__init__()
        self._base = base
        self._changed = changed
        self._size = size
        self._layer = layer            # triples + sujeitos em `changed`
        self._names = Memory()
        self._base_subjects = None
        self._index = None

    def _layer_index(self):
        """(por predicado, por objeto) das triples da camada. Montado no 1º
        uso; duas threads podem montar ao mesmo tempo — dá no mesmo."""
        index = self._index
        if index is None:
            by_p, by_o = {}, {}
            for current in self._changed.values():
                for t in current:
                    by_p.setdefault(t[1], []).append(t)
                    by_o.setdefault(t[2], []).append(t)
            index = self._index = (by_p, by_o)
        return index

    def add(self, triple, context, quoted=False):
        raise TypeError("o snapshot do catálogo é só leitura")

    def remove(self, triple_pattern, context=None):
        raise TypeError("o snapshot do catálogo é só leitura")

    def triples(self, triple_pattern, context=None):
        s, p, o = triple_pattern
        changed = self._changed
        if s is not None:
            current = changed.get(s)
            if current is None:
                for t in self._base.triples((s, p, o)):
                    yield t, _NO_CONTEXTS
            else:
                for t in current:
                    if (p is None or t[1] == p) and (o is None or t[2] == o):
                        yield t, _NO_CONTEXTS
            return
        if not changed:
            for t in self._base.triples((None, p, o)):
                yield t, _NO_CONTEXTS
            return
        for t in self._base.triples((None, p, o)):
            if t[0] not in changed:
                yield t, _NO_CONTEXTS
        if o is not None:
            for t in self._layer_index()[1].get(o, ()):
                if p is None or t[1] == p:
                    yield t, _NO_CONTEXTS
        elif p is not None:
            for t in self._layer_index()[0].get(p, ()):
                yield t, _NO_CONTEXTS
        else:
            for current in changed.values():
                for t in current:
                    yield t, _NO_CONTEXTS

    def __len__(self, context=None):
        return self._size

    def contexts(self, triple=None):
        return iter(())

    def bind(self, prefix, namespace, override=True):
        self._names.bind(prefix, namespace, override)

    def namespace(self, prefix):
        return self._names.namespace(prefix)

    def prefix(self, namespace):
        return self._names.prefix(namespace)

    def namespaces(self):
        return self._names.namespaces()

    def iri_subjects(self):
        """Os sujeitos IRI do snapshot (pra busca por prefixo)."""
        if self._base_subjects is None:
            self._base_subjects = frozenset(
                s for s in self._base.subjects() if isinstance(s, URIRef))
        changed = self._changed
        if not changed:
            return self._base_subjects
        live = [s for s in self._base_subjects if s not in changed]
        live.extend(s for s, current in changed.items()
                    if current and isinstance(s, URIRef))
        return live


def refresh_snapshot(previous, graphs, dirty_subjects):
    """Snapshot de leitura da união de `graphs` (os grafos vivos, sob o lock).

    `previous` é o snapshot anterior e `dirty_subjects` os sujeitos tocados
    desde ele: o novo reaproveita a base do anterior e relê só esses sujeitos.
    `previous=None` (primeira vez, ou depois de um grafo vivo ser descartado)
    copia tudo. O snapshot anterior não é alterado — quem ainda o lê segue
    vendo o que via."""
    old = previous.store if previous is not None else None
    if isinstance(old, _SnapshotStore):
        changed = dict(old._changed)
        size, layer = old._size, old._layer
        for s in dirty_subjects:
            before = changed.get(s)
            fresh = before is None
            if fresh:
                before = tuple(old._base.triples((s, None, None)))
            now = tuple(dict.fromkeys(
                t for g in graphs for t in g.triples((s, None, None))))
            if fresh:
                if not now and not before:
                    continue        # tocado, mas nunca foi nem é sujeito
                layer += 1
            else:
                layer -= len(before)
            changed[s] = now
            size += len(now) - len(before)
            layer += len(now)
        if layer <= SNAPSHOT_LAYER_MAX:
            store = _SnapshotStore(old._base, changed, size, layer)
            store._base_subjects = old._base_subjects
            return Graph(store=store)
    return full_snapshot(graphs)


def full_snapshot(graphs):
    """Snapshot novo, com a base recopiada dos grafos vivos."""
    base = Graph()
    for g in graphs:
        base += g
    return Graph(store=_SnapshotStore(base, {}, len(base)))


def snapshot_needs_rebase(previous, n_dirty):
    """True se `refresh_snapshot` vai (ou pode) recopiar a base — quem chama
    solta o snapshot anterior ANTES, pra não ter as duas bases na memória."""
    old = previous.store if previous is not None else None
    if not isinstance(old, _SnapshotStore):
        return True
    # Pior caso por sujeito sujo: ~40 triples (um passeio com tudo preenchido).
    return old._layer + 41 * n_dirty > SNAPSHOT_LAYER_MAX


# ── Sujeitos por prefixo ─────────────────────────────────────────────────
def iri_subjects_with_prefix(graph, prefix):
    """Os sujeitos IRI de `graph` cujo IRI começa com `prefix`. Nos grafos do
    catálogo (vivo com blocos, snapshot) sai de um índice de sujeitos; num
    grafo qualquer, da varredura das triples."""
    # `str.startswith` direto: o `startswith` dos termos do rdflib é um método
    # Python (uma chamada a mais por sujeito, e são dezenas de milhares).
    starts = str.startswith
    store = graph.store
    if isinstance(store, _SnapshotStore):
        return {s for s in store.iri_subjects() if starts(s, prefix)}
    blocks = getattr(store, "blocks", None)
    if isinstance(store, TrackedMemory) and isinstance(blocks, DumpBlocks):
        # Os blocos estão em dia até a última gravação; o que mudou depois
        # está em `touched`. Confere no grafo quem É sujeito agora.
        found = {s for s in blocks.subjects() if starts(s, prefix)}
        found.update(s for s in store.touched if starts(s, prefix))
        return {s for s in found if isinstance(s, URIRef)
                and next(graph.triples((s, None, None)), None) is not None}
    return {s for s in set(graph.subjects())
            if isinstance(s, URIRef) and starts(s, prefix)}


# ── Auto-teste ───────────────────────────────────────────────────────────
_usable = None


def usable():
    """True se, com o rdflib INSTALADO, os blocos reproduzem byte a byte a
    serialização dele num grafo pequeno que exercita o que os catálogos têm
    (e o que mudar entre gravações faz). O _BlockWriter se apoia em métodos
    internos do serializador; se uma versão nova do rdflib os mudar, isto dá
    False e o main.py fica na serialização completa. Calculado uma vez."""
    global _usable
    if _usable is None:
        try:
            _usable = _self_test()
        except Exception as e:  # noqa: BLE001 — qualquer surpresa = não usar
            print(f"[catalog_inc] auto-teste levantou {e!r}")
            _usable = False
        if not _usable:
            print("[catalog_inc] blocos NÃO reproduzem o rdflib instalado — "
                  "gravações seguem na serialização completa")
    return _usable


def _self_test():
    from rdflib import XSD, Namespace
    ex = Namespace("https://example.org/t/")
    other = Namespace("https://example.org/outro#")
    g = new_tracked_graph()
    g.bind("ex", ex)
    g.bind("outro", other)
    for i in range(6):
        s = ex[f"m{i}"]
        g.add((s, RDF.type, ex.Midia))
        g.add((s, RDFS.label, Literal(f"mídia {i}", lang="pt")))
        g.add((s, ex.quando, Literal("2026-12-21T10:00:00-03:00", datatype=XSD.dateTime)))
        g.add((s, ex.n, Literal(i)))
        g.add((s, ex.ok, Literal(i % 2 == 0)))
        g.add((s, ex.texto, Literal('duas\nlinhas "com aspas"')))
        g.add((s, ex.parte, ex[f"m{(i + 1) % 3}"]))
        g.add((s, ex.geo, ex[f"m{i}_geo"]))
        g.add((ex[f"m{i}_geo"], ex.lat, Literal("-23.55", datatype=XSD.decimal)))
        b = BNode()
        g.add((s, ex.hash, b))
        g.add((b, ex.valor, Literal("abc")))
    g.store.reset_tracking()
    blocks = DumpBlocks(g)
    if blocks.text() != g.serialize(format="turtle"):
        return False
    # Uma gravação: some um sujeito, entra outro (com prefixo que ainda não
    # estava em uso), muda a contagem de referências de um terceiro.
    g.remove((ex.m4, None, None))
    g.add((ex.novo, other.p, ex.m5))
    g.add((ex.m0, RDFS.comment, Literal(1.5)))
    blocks.sync(g.store.touched)
    g.store.touched.clear()
    text = blocks.text()
    if text != g.serialize(format="turtle"):
        return False
    back = Graph().parse(data=text, format="turtle")
    return len(back) == len(g)
