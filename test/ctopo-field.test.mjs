// Relevo colorido no navegador (web/lib/ctopo-field.js): a decodificação do
// campo e a pintura têm que dar a MESMA conta do servidor do cameratopo
// (render.py: `field_tile` + `shade`). Aqui o servidor é refeito em JS, a
// partir das fórmulas de lá — mudou o contrato lá, este teste e o módulo
// mudam juntos.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CMO_PHASE, FIELD_SIZE, decodeField, estimateRange, makePaint, paintField, roundRange, slopeOfCode,
} from '../web/lib/ctopo-field.js';

const N = FIELD_SIZE * FIELD_SIZE;
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

// = render.field_tile(): RGBA de 256 × 512 como o getImageData entregaria.
function encodeField(h, s, mask) {
  const out = new Uint8ClampedArray(N * 2 * 4);
  for (let i = 0; i < N; i++) {
    const v = Math.round((Math.min(9000, Math.max(-11000, h[i])) + 32768) * 16) / 16;
    const vi = Math.floor(v);
    out[i * 4] = Math.floor(vi / 256);
    out[i * 4 + 1] = vi % 256;
    out[i * 4 + 2] = Math.floor((v - vi) * 256);
    out[i * 4 + 3] = 255;
    const k = s[i] > 1e-6 ? Math.min(65535, Math.round(Math.log(s[i] / 1e-6) / Math.log1p(0.02)) + 1) : 0;
    const j = (N + i) * 4;
    out[j] = k >> 8;
    out[j + 1] = k & 255;
    out[j + 2] = mask[i] ? 255 : 0;
    out[j + 3] = 255;
  }
  return out;
}

// = render.shade() num pixel, em ponto flutuante de 64 bits.
function shadeRef(h, s, { elevMin, elevMax, slopeMax, gamma, cycles }) {
  const t0 = Math.min(1, Math.max(0, (h - elevMin) / (elevMax - elevMin))) * cycles;
  const t = t0 - Math.floor(t0);
  const f = t * (CMO_PHASE.length - 1);
  const k = Math.min(CMO_PHASE.length - 2, Math.max(0, Math.floor(f)));
  const fac = 1 - Math.pow(Math.min(1, s / Math.max(1e-9, slopeMax)), 1 / Math.max(0.05, gamma));
  return [0, 1, 2].map((c) => Math.trunc((CMO_PHASE[k][c] + (CMO_PHASE[k + 1][c] - CMO_PHASE[k][c]) * (f - k)) * fac));
}

// Um terreno de mentira: rampa de 650 a 1250 m com ondas, declividade de 0 a
// 45 %, e uma faixa sem dado.
function terrain() {
  const h = new Float64Array(N), s = new Float64Array(N), mask = new Uint8Array(N);
  for (let y = 0; y < FIELD_SIZE; y++) {
    for (let x = 0; x < FIELD_SIZE; x++) {
      const i = y * FIELD_SIZE + x;
      h[i] = 650 + 600 * (x / 255) + 40 * Math.sin(y / 9) + 0.0371 * y;
      s[i] = y < 4 ? 0 : 0.45 * ((x * 7 + y * 13) % 256) / 255;
      mask[i] = y >= 250 ? 0 : 1;
    }
  }
  return { h, s, mask };
}

test('campo: a decodificação devolve elevação, declividade e máscara', () => {
  const { h, s, mask } = terrain();
  const f = decodeField(encodeField(h, s, mask));
  let maxElevErr = 0, maxSlopeRel = 0;
  for (let i = 0; i < N; i++) {
    if (!mask[i]) { assert.ok(Number.isNaN(f.elev[i]), `pixel ${i} sem dado tinha que ser NaN`); continue; }
    maxElevErr = Math.max(maxElevErr, Math.abs(f.elev[i] - h[i]));
    const got = slopeOfCode(f.code[i]);
    if (s[i] > 1e-6) maxSlopeRel = Math.max(maxSlopeRel, Math.abs(got - s[i]) / s[i]);
    else assert.equal(got, 0);
  }
  assert.ok(maxElevErr <= 1 / 32 + 1e-3, `elevação: erro de ${maxElevErr} m (o passo é 1/16 m)`);
  assert.ok(maxSlopeRel <= 0.0101, `declividade: erro relativo de ${maxSlopeRel} (o passo é 2 %)`);
  assert.throws(() => decodeField(new Uint8ClampedArray(16)), /tamanho/);
});

test('campo: a pintura bate com o shade() do servidor', () => {
  const { h, s, mask } = terrain();
  const field = decodeField(encodeField(h, s, mask));
  const out = new Uint8ClampedArray(N * 4);
  const settings = [
    { elevMin: 700, elevMax: 1200, slopeMax: 0.30, gamma: 1.2, cycles: 1 },
    { elevMin: 650, elevMax: 1250, slopeMax: 0.16, gamma: 1.0, cycles: 3 },
    { elevMin: 900, elevMax: 905, slopeMax: 1.20, gamma: 4, cycles: 1 },
  ];
  for (const p of settings) {
    paintField(field, makePaint(p), out);
    let worst = 0;
    for (let i = 0; i < N; i++) {
      if (!mask[i]) { assert.equal(out[i * 4 + 3], 0, 'sem dado → transparente'); continue; }
      assert.equal(out[i * 4 + 3], 255);
      // A referência parte dos valores DECODIFICADOS: o que se confere aqui é
      // a conta da cor, não a quantização do campo (essa é do teste acima).
      const ref = shadeRef(field.elev[i], slopeOfCode(field.code[i]), p);
      for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(out[i * 4 + c] - ref[c]));
    }
    assert.ok(worst <= 1, `diferença de ${worst} níveis em ${JSON.stringify(p)}`);
  }
});

test('campo: com a quantização do campo, a cor fica a poucos níveis do terreno real', () => {
  const { h, s, mask } = terrain();
  const p = { elevMin: 700, elevMax: 1200, slopeMax: 0.30, gamma: 1.2, cycles: 1 };
  const out = new Uint8ClampedArray(N * 4);
  paintField(decodeField(encodeField(h, s, mask)), makePaint(p), out);
  let worst = 0;
  for (let i = 0; i < N; i++) {
    if (!mask[i]) continue;
    const ref = shadeRef(h[i], s[i], p);
    for (let c = 0; c < 3; c++) worst = Math.max(worst, Math.abs(out[i * 4 + c] - ref[c]));
  }
  assert.ok(worst <= 3, `diferença de ${worst} níveis (o cameratopo mediu ≤ 3)`);
});

test('campo: os limites da pintura são os do servidor', () => {
  assert.equal(makePaint({ elevMin: 10, elevMax: 10, slopeMax: 0.1, gamma: 1, cycles: 1 }).span, 1);
  assert.equal(makePaint({ elevMin: 10, elevMax: 5, slopeMax: 0.1, gamma: 1, cycles: 1 }).span, 1);
  assert.equal(makePaint({ elevMin: 0, elevMax: 9, slopeMax: 0.1, gamma: 1, cycles: 99 }).cycles, 16);
  assert.equal(makePaint({ elevMin: 0, elevMax: 9, slopeMax: 0.1, gamma: 1, cycles: 0 }).cycles, 1);
  assert.equal(makePaint({ elevMin: 0, elevMax: 9, slopeMax: 0.1, gamma: 1, cycles: 2.9 }).cycles, 2);
  const flat = makePaint({ elevMin: 0, elevMax: 9, slopeMax: 0.1, gamma: 1, cycles: 1 });
  assert.equal(flat.lut[0], 1, 'declividade zero não escurece');
  assert.equal(flat.lut[65535], 0, 'acima do máximo fica preto');
});

test('campo: a faixa de reserva sai dos percentis do que está na tela', () => {
  const h = new Float64Array(N), s = new Float64Array(N), mask = new Uint8Array(N).fill(1);
  for (let i = 0; i < N; i++) { h[i] = 1000 * (i / (N - 1)); s[i] = 0.5 * (i / (N - 1)); }
  const raw = estimateRange([decodeField(encodeField(h, s, mask))]);
  assert.ok(Math.abs(raw.elevMin - 50) < 5, `p5 = ${raw.elevMin}`);
  assert.ok(Math.abs(raw.elevMax - 800) < 5, `p80 = ${raw.elevMax}`);
  // (1 amostra a cada 4 px e o passo de 2 % do código: perto de 0,49, não exato)
  assert.ok(Math.abs(raw.slopeMax - 0.49) < 0.02, `p98 = ${raw.slopeMax}`);
  const r = roundRange(raw);
  assert.deepEqual([r.elevMin, r.elevMax], [50, 800]);
  assert.equal(estimateRange([decodeField(encodeField(h, s, new Uint8Array(N)))]), null, 'sem dado → sem faixa');
  assert.equal(estimateRange([]), null);
});

test('campo: o arredondamento da faixa é o da página do cameratopo', () => {
  assert.deepEqual(roundRange({ elevMin: 722.4, elevMax: 788.1, slopeMax: 0.3162 }), { elevMin: 720, elevMax: 790, slopeMax: 0.32 });
  assert.deepEqual(roundRange({ elevMin: 1.9, elevMax: 2.1, slopeMax: 0.0004 }), { elevMin: 0, elevMax: 5, slopeMax: 0.01 });
  assert.deepEqual(roundRange({ elevMin: 100, elevMax: 4000, slopeMax: 3 }), { elevMin: 100, elevMax: 4000, slopeMax: 1.2 });
  assert.equal(roundRange(null), null);
  assert.equal(roundRange({ elevMin: 1, elevMax: NaN, slopeMax: 0.1 }), null);
});

test('service worker: todo módulo que o app.js importa no boot está no precache', () => {
  const sw = read('../web/sw.js');
  const shell = sw.slice(sw.indexOf('const SHELL_ASSETS = ['), sw.indexOf('];', sw.indexOf('const SHELL_ASSETS = [')));
  const imports = [...read('../web/app.js').matchAll(/^import\s[^;]*?from\s+'(\.\/[^']+)';/gms)].map((m) => m[1]);
  assert.ok(imports.includes('./lib/ctopo-field.js'), 'o app.js importa o módulo do relevo');
  for (const f of imports) assert.ok(shell.includes(`'${f}'`), `${f} fora do SHELL_ASSETS`);
});
