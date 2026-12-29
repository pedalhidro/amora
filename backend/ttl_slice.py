"""Fatia de um arquivo Turtle direto do TEXTO, sem parsear.

O mapa só usa a mídia com coordenada, e a fatia dela (`/data/images-geo.ttl`) saía
do catálogo parseado: num servidor recém-ligado isso levava 14 s (12/2026, 167
mil triples) enquanto todo o resto da página estava pronto em menos de 1 s — era
o que a primeira pessoa depois de um intervalo esperava pra ver as fotos.

O arquivo que o rdflib escreve (e só ele escreve os catálogos) tem um bloco por
sujeito, separados por linha em branco, com o tipo na 1ª linha e um predicado por
linha com 4 espaços de recuo. Isso basta pra escolher blocos inteiros e juntá-los.
Qualquer coisa fora dessa forma — arquivo editado à mão, nó em branco com rótulo —
levanta NotPlain, e quem chama usa o caminho pelo grafo. Sem rdflib de propósito:
importá-lo já custa o que esta conta inteira leva.

Teste: `python3 test/test_ttl_slice.py [images.ttl de verdade]`.
"""
from __future__ import annotations

import re


class NotPlain(Exception):
    """O texto não tem a forma que o rdflib escreve: use o grafo."""


_TERM = r"(?:<[^<>\"\s]*>|[\w.-]*:[^\s,;]*[^\s,;.])"
_PREFIX_RE = re.compile(r"@prefix ([\w.-]*): <([^<>\"\s]*)> \.")
_SUBJECT_RE = re.compile(rf"({_TERM}) (?:a ({_TERM}(?:,\s+{_TERM})*)(?= [;.]))?")


def text_blocks(text):
    """(cabeçalho, prefixos, [bloco]) de um arquivo Turtle no formato do rdflib.
    NotPlain se ele não tiver essa forma (editado à mão, por exemplo)."""
    head, sep, rest = text.partition("\n\n")
    prefixes = {}
    for line in head.split("\n"):
        m = _PREFIX_RE.fullmatch(line)
        if m is None:
            raise NotPlain("cabeçalho fora do formato do rdflib")
        prefixes[m[1]] = m[2]
    blocks = rest.strip("\n").split("\n\n")
    if '"""' in rest:
        # Literal com quebra de linha: uma linha em branco DENTRO dele não separa
        # blocos. O rdflib escapa toda \"\"\" do conteúdo, então elas vêm aos pares.
        joined, open_ = [], False
        for b in blocks:
            if open_:
                joined[-1] += "\n\n" + b
            else:
                joined.append(b)
            open_ ^= b.count('"""') % 2 == 1
        blocks = joined
    return head, prefixes, [b.strip("\n") for b in blocks]


def slice_media_text(text, types, geo_type, geo_predicate, generated, extra):
    """Turtle só com a mídia que tem coordenada, direto do texto do dump: os
    blocos cujo tipo está em `types` e que têm `geo_predicate` (ou o tipo
    `geo_type`), os nós derivados deles (`<iri>_*`), quem os gerou (`generated`) e
    os sujeitos de `extra`. IRIs por extenso, em str. NotPlain se o texto não
    tiver a forma esperada — quem chama tem o caminho lento."""
    head, prefixes, blocks = text_blocks(text)

    def full(term):
        if term[0] == "<":
            return term[1:-1]
        pfx, _, local = term.partition(":")
        if pfx not in prefixes or "\\" in local:
            raise NotPlain(f"nome que não sei abrir: {term}")
        return prefixes[pfx] + local

    def objects(iri):
        """Regex dos objetos de um predicado do próprio sujeito (não os de um nó
        em branco aninhado, que têm recuo maior)."""
        names = ["<" + re.escape(iri) + ">"]
        names += [re.escape(f"{p}:{iri[len(ns):]}") for p, ns in prefixes.items()
                  if iri.startswith(ns) and iri != ns]
        return re.compile(rf"(?:\A{_TERM}|\n   ) (?:{'|'.join(names)}) ({_TERM}(?:,\s+{_TERM})*)?")

    has_geo, made = objects(geo_predicate), objects(generated)
    opened = {}                       # os tipos são meia dúzia: abre cada lista uma vez
    subjects, roots, makers = [], set(), []
    for b in blocks:
        m = _SUBJECT_RE.match(b)
        if m is None or b[-2:] != " ." or (m[2] is None and b.startswith("a ", m.end())):
            raise NotPlain("bloco fora do formato do rdflib")
        subj = full(m[1])
        subjects.append(subj)
        kinds = opened.get(m[2])
        if kinds is None:
            kinds = opened[m[2]] = {full(t) for t in re.split(r",\s+", m[2] or "") if t}
        if not kinds.isdisjoint(types) and (geo_type in kinds or has_geo.search(b)):
            roots.add(subj)
        if (g := made.search(b)) is not None and g[1]:
            makers.append((subj, [full(t) for t in re.split(r",\s+", g[1])]))
    wanted = set(extra) | roots
    wanted.update(s for s, made_iris in makers if not roots.isdisjoint(made_iris))
    keep = [b for s, b in zip(subjects, blocks)
            if s in wanted or ("_" in s.rsplit("/", 1)[-1] and s.rsplit("_", 1)[0] in roots)]
    return "\n\n".join([head, *keep]) + "\n\n"
