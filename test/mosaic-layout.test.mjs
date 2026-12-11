// Mosaico de fotos: a parte pura (web/lib/mosaic-layout.js) — atratores e
// encaixe. O desenho, a carga e o toque são conferidos no navegador.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MOSAIC_LONG_UNITS, MOSAIC_HOW, blockSize, seededRandom, lngToUnit, latToUnit,
  prepareMosaic, layoutMosaic, createPacker, unitsPerWorld, MOSAIC_UNITS_PER_WORLD,
} from '../web/lib/mosaic-layout.js';

const hex = (i) => i.toString(16).padStart(16, '0');
// Uma rota de ~3 km pelo centro de São Paulo.
const ROUTE = [[-23.55, -46.64], [-23.56, -46.63], [-23.565, -46.615]];
const TOUR = 'https://id.pedalhidrografi.co/passeio/aaaaaaaa';
const OTHER = 'https://id.pedalhidrografi.co/passeio/bbbbbbbb';

function acervo(n) {
  const rng = seededRandom('acervo de teste');
  const items = [];
  for (let i = 0; i < n; i++) {
    const tall = rng() < 0.4;
    const it = { hash: hex(i * 7919 + 1), w: tall ? 192 : 256, h: tall ? 256 : 192, lat: null, lng: null, tour: null };
    const kind = i % 4;
    if (kind === 0) { it.lat = -23.55 + (rng() - 0.5) * 0.002; it.lng = -46.64 + (rng() - 0.5) * 0.002; it.tour = OTHER; }
    else if (kind === 1) it.tour = TOUR;          // sem coordenada, passeio com rota
    else if (kind === 2) it.tour = OTHER;         // sem coordenada, passeio sem rota
    items.push(it);                               // kind 3: sem nada
  }
  return items;
}

test('o lado maior tem sempre MOSAIC_LONG_UNITS células; o outro segue a proporção', () => {
  assert.deepEqual(blockSize(256, 192), [12, 9]);       // 4:3
  assert.deepEqual(blockSize(192, 256), [9, 12]);
  assert.deepEqual(blockSize(256, 171), [12, 8]);       // 3:2
  assert.deepEqual(blockSize(256, 256), [12, 12]);
  assert.deepEqual(blockSize(256, 144), [12, 7]);       // 16:9 — o único arredondamento que se nota
  assert.deepEqual(blockSize(0, 0), [12, 9], 'sem dimensão: 4:3 deitada');
  assert.deepEqual(blockSize(256, 2), [12, 1], 'nunca zero');
  assert.equal(MOSAIC_LONG_UNITS, 12);
});

test('cada mídia ganha o atrator do seu caso', () => {
  const items = acervo(40);
  const prep = prepareMosaic(items, new Map([[TOUR, ROUTE]]));
  const how = [...prep.how].map((k) => MOSAIC_HOW[k]);
  items.forEach((it, i) => {
    const expected = it.lat != null ? 'geo' : it.tour === TOUR ? 'route' : it.tour === OTHER ? 'tour' : 'any';
    assert.equal(how[i], expected, `mídia ${i}`);
  });
  // geo: o atrator é a própria coordenada
  assert.ok(Math.abs(prep.ax[0] - lngToUnit(items[0].lng)) < 1e-6);
  assert.ok(Math.abs(prep.ay[0] - latToUnit(items[0].lat)) < 1e-6);
  // route: cai dentro da caixa da rota
  const xs = ROUTE.map((p) => lngToUnit(p[1])), ys = ROUTE.map((p) => latToUnit(p[0]));
  items.forEach((it, i) => {
    if (how[i] !== 'route') return;
    assert.ok(prep.ax[i] >= Math.min(...xs) - 1e-6 && prep.ax[i] <= Math.max(...xs) + 1e-6);
    assert.ok(prep.ay[i] >= Math.min(...ys) - 1e-6 && prep.ay[i] <= Math.max(...ys) + 1e-6);
  });
});

test('quem tem coordenada é encaixado primeiro', () => {
  const prep = prepareMosaic(acervo(60), new Map([[TOUR, ROUTE]]));
  const seq = [...prep.order].map((i) => MOSAIC_HOW[prep.how[i]] === 'geo');
  assert.ok(seq.indexOf(false) === seq.lastIndexOf(true) + 1, 'todas as geo antes das outras');
  assert.equal(new Set(prep.order).size, prep.n, 'a ordem é uma permutação');
});

test('o sorteio é por mídia: acervo maior não muda o atrator de quem já estava', () => {
  const routes = new Map([[TOUR, ROUTE]]);
  const small = acervo(30), big = acervo(90);
  const a = prepareMosaic(small, routes), b = prepareMosaic(big, routes);
  for (let i = 0; i < small.length; i++) {
    assert.equal(small[i].hash, big[i].hash);
    if (MOSAIC_HOW[a.how[i]] === 'tour') continue;   // depende de QUAIS vizinhas têm coordenada
    assert.equal(a.ax[i], b.ax[i]);
    assert.equal(a.ay[i], b.ay[i]);
  }
});

test('o encaixe não sobrepõe ninguém, é determinístico e deixa as geo perto de casa', () => {
  const items = acervo(1200);
  const prep = prepareMosaic(items, new Map([[TOUR, ROUTE]]));
  const out = layoutMosaic(prep);
  const again = layoutMosaic(prepareMosaic(items, new Map([[TOUR, ROUTE]])));
  assert.deepEqual([...out.x], [...again.x]);
  assert.deepEqual([...out.y], [...again.y]);
  const seen = new Set();
  let geoMax = 0;
  for (let i = 0; i < prep.n; i++) {
    assert.equal(out.placed[i], 1, `mídia ${i} foi encaixada`);
    for (let yy = 0; yy < prep.bh[i]; yy++) {
      for (let xx = 0; xx < prep.bw[i]; xx++) {
        const key = (out.y[i] + yy) * 4194304 + (out.x[i] + xx);
        assert.ok(!seen.has(key), `célula repetida (mídia ${i})`);
        seen.add(key);
      }
    }
    if (MOSAIC_HOW[prep.how[i]] === 'geo') {
      geoMax = Math.max(geoMax, Math.hypot(out.x[i] + prep.bw[i] / 2 - prep.ax[i], out.y[i] + prep.bh[i] / 2 - prep.ay[i]));
    }
  }
  // 300 fotos de 12×9 células disputando ~15×15 células de chão: a mancha
  // cresce, mas ninguém vai parar longe (raio de um disco com a área delas ≈ 110).
  assert.ok(geoMax < 160, `geo mais deslocada: ${geoMax.toFixed(1)} células`);
});

test('sem rota nenhuma carregada, ninguém fica sem lugar', () => {
  const items = acervo(50);
  const prep = prepareMosaic(items, new Map());
  const out = layoutMosaic(prep);
  assert.ok([...prep.ax].every(Number.isFinite) && [...prep.ay].every(Number.isFinite));
  assert.equal([...out.placed].reduce((a, b) => a + b, 0), items.length);
});

test('a amostra é sorteada pelo hash: a mesma sempre, e aumentar só acrescenta', () => {
  const items = acervo(400);
  const routes = new Map([[TOUR, ROUTE]]);
  const pick = (count) => new Set([...prepareMosaic(items, routes, { count }).order].map((i) => items[i].hash));
  const a = pick(50), b = pick(50), c = pick(120);
  assert.equal(a.size, 50);
  assert.deepEqual([...a].sort(), [...b].sort());
  for (const h of a) assert.ok(c.has(h), 'quem estava na amostra de 50 segue na de 120');
  assert.equal(pick(0).size, 400);            // 0 = todas
  assert.equal(pick(9999).size, 400);
  // Fora da amostra não é encaixado.
  const prep = prepareMosaic(items, routes, { count: 50 });
  const out = layoutMosaic(prep);
  assert.equal(out.placed.reduce((n, v) => n + v, 0), 50);
});

test('o tamanho da foto muda a célula, não a contagem: o mesmo lugar no chão', () => {
  assert.equal(unitsPerWorld(20), MOSAIC_UNITS_PER_WORLD);
  assert.equal(unitsPerWorld(40), MOSAIC_UNITS_PER_WORLD / 2);
  assert.equal(unitsPerWorld(1), unitsPerWorld(5));       // piso
  assert.equal(unitsPerWorld(1000), unitsPerWorld(100));  // teto
  const items = acervo(40);
  const routes = new Map([[TOUR, ROUTE]]);
  const a = prepareMosaic(items, routes), b = prepareMosaic(items, routes, { longPx: 60 });
  assert.equal(b.longPx, 60);
  assert.equal(b.unitPx, 5);
  for (let i = 0; i < items.length; i++) {
    if (MOSAIC_HOW[a.how[i]] !== 'geo' && MOSAIC_HOW[a.how[i]] !== 'route') continue;
    // mesmo ponto do mundo: a coordenada em células escala com a grade
    assert.ok(Math.abs(a.ax[i] / a.unitsPerWorld - b.ax[i] / b.unitsPerWorld) < 1e-9);
    assert.ok(Math.abs(a.ay[i] / a.unitsPerWorld - b.ay[i] / b.unitsPerWorld) < 1e-9);
  }
  // Fotos pequenas: a grade fica 4× mais fina e o encaixe segue sem sobrepor.
  const small = prepareMosaic(acervo(600), routes, { longPx: 5 });
  const out = layoutMosaic(small);
  const seen = new Set();
  for (let i = 0; i < small.n; i++) {
    assert.equal(out.placed[i], 1);
    for (let dy = 0; dy < small.bh[i]; dy++) for (let dx = 0; dx < small.bw[i]; dx++) {
      const k = `${out.x[i] + dx},${out.y[i] + dy}`;
      assert.ok(!seen.has(k), 'célula ocupada duas vezes');
      seen.add(k);
    }
  }
});

test('o encaixador incremental dá o mesmo resultado que o encaixe de uma vez', () => {
  const prep = prepareMosaic(acervo(300), new Map([[TOUR, ROUTE]]));
  const all = layoutMosaic(prep);
  const packer = createPacker();
  for (const i of prep.order) {
    const at = packer.place(prep.ax[i], prep.ay[i], prep.bw[i], prep.bh[i]);
    assert.deepEqual(at, [all.x[i], all.y[i]]);
  }
});
