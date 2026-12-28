// lib/cloud-files.js (cópia do simujaules): qual arquivo de vias cobre cada lugar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudFiles, featureKey } from '../web/lib/cloud-files.js';

const names = (what, w, s, e, n) => cloudFiles(what, { minX: w, minY: s, maxX: e, maxY: n })
  .map((u) => u.split('/').pop());

test('cada lugar abre o arquivo dele', () => {
  const at = (lng, lat) => names('viario', lng - 0.05, lat - 0.05, lng + 0.05, lat + 0.05);
  assert.deepEqual(at(-46.63, -23.55), ['south-america-viario.fgb']);       // São Paulo
  assert.deepEqual(at(2.35, 48.86), ['world-viario-europe-w.fgb']);         // Paris
  assert.deepEqual(at(13.4, 52.52), ['world-viario-europe-c.fgb']);         // Berlim
  assert.deepEqual(at(139.7, 35.68), ['world-viario-asia-4.fgb']);          // Tóquio
  assert.deepEqual(at(36.82, -1.29), ['world-viario-africa-e.fgb']);        // Nairóbi
  assert.deepEqual(at(-74, 40.7), ['world-viario-north-america-e.fgb']);    // Nova York
  assert.deepEqual(at(151.2, -33.87), ['world-viario-oceania.fgb']);        // Sydney
});

test('no corte entre partes, os dois arquivos; água pelos mesmos cortes', () => {
  assert.deepEqual(names('viario', 5.95, 46.1, 6.1, 46.3),
    ['world-viario-europe-w.fgb', 'world-viario-europe-c.fgb']);
  assert.deepEqual(names('water-rivers', 2.3, 48.8, 2.4, 48.9), ['world-water-rivers-europe-w.fgb']);
});

test('featureKey: a mesma via nas duas partes tem a mesma chave', () => {
  const f = (coords, highway) => ({ geometry: { type: 'LineString', coordinates: coords }, properties: { highway } });
  const line = [[6, 46], [6.01, 46.01], [6.02, 46]];
  assert.equal(featureKey(f(line, 'path')), featureKey(f(line, 'path')));
  assert.notEqual(featureKey(f(line, 'path')), featureKey(f(line, 'primary')));
});
