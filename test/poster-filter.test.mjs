// O filtro do "OpenStreetMap claro" refeito nos pixels (Safari sem ctx.filter).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// O módulo mexe no DOM ao carregar: aqui só a função pura, tirada do texto.
const src = readFileSync(new URL('../web/lib/poster.js', import.meta.url), 'utf8');
const body = /^export (function filterRgb[\s\S]*?^})/m.exec(src)[1];
const filterRgb = new Function(`return (${body})`)();

const css = readFileSync(new URL('../web/style.css', import.meta.url), 'utf8');
const filter = /\.osm-claro \{ filter: ([^;]+);/.exec(css)[1];

test('o filtro do style.css usa só funções que o filterRgb conhece', () => {
  for (const [, fn] of filter.matchAll(/([a-z]+)\(/g)) assert.ok(['grayscale', 'contrast', 'brightness'].includes(fn), fn);
});
test('cinza, claro e na mesma ordem de tons', () => {
  const water = filterRgb([170, 211, 223], filter);
  const text = filterRgb([40, 40, 40], filter);
  assert.ok(Math.max(...water) - Math.min(...water) < 1e-6);
  assert.ok(text[0] < water[0]);
  assert.deepEqual(filterRgb([255, 255, 255], filter).map(Math.round), [241, 241, 241]);
  // preto: ((0 − 127,5) × 0,55 + 127,5) × 1,22
  assert.equal(Math.round(filterRgb([0, 0, 0], filter)[0]), 70);
});
