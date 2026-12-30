// A colagem do fim do envio (web/lib/collage.js): as fotos cobrem a imagem
// INTEIRA e nenhuma some atrás da etiqueta. Só a parte pura; o desenho é
// conferido no navegador.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { justifiedRows, collageCells, uncovered, wrapText, COLLAGE_W as W, COLLAGE_H as H, SAFE_BOTTOM } from '../web/lib/collage.js';

const LABEL = { x: 48, w: W - 96, top: SAFE_BOTTOM - 336, bottom: SAFE_BOTTOM };
const GAP = 4;
// Gerador determinístico de proporções (retrato, paisagem, quadrada, panorama).
function aspects(n, seed) {
  const pool = [0.75, 1.333, 0.5625, 1.777, 1, 3.2, 0.4];
  let s = seed;
  return Array.from({ length: n }, () => pool[(s = (s * 1103515245 + 12345) & 0x7fffffff) % pool.length]);
}
function checkTiling(cells, n, w, h) {
  assert.equal(cells.length, n);
  let area = 0;
  for (const c of cells) {
    assert.ok(c.w > 0 && c.h > 0, 'célula vazia');
    assert.ok(c.x >= 0 && c.y >= 0 && c.x + c.w <= w && c.y + c.h <= h, 'célula fora da imagem');
    area += c.w * c.h;
  }
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    const a = cells[i], b = cells[j];
    assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${i} e ${j} se sobrepõem`);
  }
  // Encosta nas quatro bordas, e o que falta é só o fio de 4 px entre vizinhas.
  assert.equal(Math.min(...cells.map((c) => c.x)), 0);
  assert.equal(Math.min(...cells.map((c) => c.y)), 0);
  assert.equal(Math.max(...cells.map((c) => c.x + c.w)), w);
  assert.equal(Math.max(...cells.map((c) => c.y + c.h)), h);
  const rows = new Map();
  for (const c of cells) rows.set(c.y, [...(rows.get(c.y) || []), c]);
  const lines = [...rows.values()];
  const gaps = (lines.length - 1) * GAP * w + lines.reduce((s, r) => s + (r.length - 1) * GAP * r[0].h, 0);
  assert.equal(area + gaps, w * h, 'sobrou buraco');
}

test('as fotos cobrem a imagem inteira, sem buraco nem sobreposição', () => {
  for (let n = 1; n <= 60; n++) for (const seed of [1, 7, 42]) {
    checkTiling(justifiedRows(aspects(n, seed), W, H, GAP), n, W, H);
    checkTiling(collageCells(aspects(n, seed), LABEL, W, H, GAP), n, W, H);
  }
});

test('nenhuma foto fica escondida atrás da etiqueta', () => {
  // Fotos de celular: todas deitadas, todas em pé, alternadas e sortidas.
  const sets = (n) => [Array(n).fill(4 / 3), Array(n).fill(3 / 4), Array.from({ length: n }, (_, i) => (i % 2 ? 0.75 : 4 / 3)),
    aspects(n, 1), aspects(n, 7), aspects(n, 42)];
  for (let n = 1; n <= 60; n++) sets(n).forEach((as, k) => {
    const worst = Math.min(...collageCells(as, LABEL, W, H, GAP).map((c) => uncovered(c, LABEL)));
    assert.ok(worst >= 0.4, `${n} fotos (conjunto ${k}): a mais coberta mostra só ${(worst * 100).toFixed(0)}%`);
  });
});

test('foto só, e proporção ilegível', () => {
  assert.deepEqual(justifiedRows([1.5], W, H), [{ x: 0, y: 0, w: W, h: H }]);
  assert.deepEqual(justifiedRows([], W, H), []);
  checkTiling(justifiedRows([NaN, 0, -1, Infinity], W, H, GAP), 4, W, H);
});

test('wrapText quebra por palavra e corta com reticências', () => {
  const m = (t) => t.length;
  assert.deepEqual(wrapText('PH 115: Adutora de Cotia', 12, 2, m), ['PH 115:', 'Adutora de…']);
  assert.deepEqual(wrapText('curto', 12, 2, m), ['curto']);
  assert.deepEqual(wrapText('', 12, 2, m), []);
  assert.deepEqual(wrapText('Pindamonhangaba', 8, 2, m), ['Pindamo…']);
});
