// A regra das vias que o "Menor energia pelo viário" deixa de fora: os mesmos
// casos no navegador (lib/road-filter.js) e no script que assa o tipo das vias
// do grafo (build-viario.py) — e o arquivo assado bem formado.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { ROAD_CLOSED, ROAD_FAST, ROAD_FOOT, roadClass } from '../web/lib/road-filter.js';

const cases = JSON.parse(readFileSync(new URL('./road-filter-cases.json', import.meta.url)));
const expected = cases.map((c) => (c.fast ? ROAD_FAST : 0) | (c.foot ? ROAD_FOOT : 0) | (c.closed ? ROAD_CLOSED : 0));

test('road-filter.js: cada caso', () => {
  cases.forEach((c, i) => assert.equal(roadClass((k) => c.tags[k]), expected[i], JSON.stringify(c.tags)));
});

test('build-viario.py: os mesmos casos', () => {
  const py = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("bv", sys.argv[1])
bv = importlib.util.module_from_spec(spec); sys.modules["bv"] = bv; spec.loader.exec_module(bv)
print(json.dumps([bv._road_class({k.replace(":", "_"): v for k, v in c["tags"].items()}.get)
                  for c in json.load(open(sys.argv[2]))]))`;
  const at = (p) => new URL(p, import.meta.url).pathname;
  const out = execFileSync('python3', ['-c', py, at('../scripts/build-viario.py'), at('./road-filter-cases.json')]);
  assert.deepEqual(JSON.parse(out), expected);
});

test('geo/sampa-viario-vias.bin: cabeçalho e trechos', () => {
  const b = readFileSync(new URL('../web/geo/sampa-viario-vias.bin', import.meta.url));
  assert.equal(b.toString('latin1', 0, 4), 'PHVC');
  assert.equal(b.readUInt32LE(4), 1);
  const N = b.readUInt32LE(8), EX = b.readUInt32LE(16);
  const count = new Array(8).fill(0);
  for (let p = 20; p < b.length;) {
    let x = 0, mul = 1, c;
    do { c = b[p++]; x += (c & 127) * mul; mul *= 128; } while (c & 128);
    count[x % 8] += Math.floor(x / 8);
  }
  const total = count.reduce((a, c) => a + c, 0);
  assert.ok(total > EX && total < N + EX, 'uma entrada por aresta');
  assert.ok(count[0] > total / 2 && count[1] > 0 && count[2] > 0 && count[4] > 0);
});
