// push(...lista) passa cada item como ARGUMENTO: com o catálogo inteiro isso estoura
// o teto do navegador (65.536 no Safari) e a página fica sem fotos. Onde a lista é a
// saída do parser de Turtle, tem que ser um laço.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const WEB = new URL('../web/', import.meta.url);
const files = [
  ...readdirSync(WEB).filter((f) => /\.(html|js)$/.test(f)),
  ...readdirSync(new URL('lib/', WEB)).filter((f) => /\.js$/.test(f) && !/\.min\.js$|flatgeobuf|exifr/.test(f)).map((f) => `lib/${f}`),
];

test('os triples do catálogo nunca passam por push(...)', () => {
  const bad = [];
  for (const f of files) {
    readFileSync(new URL(f, WEB), 'utf8').split('\n').forEach((line, i) => {
      if (/\w*quads\.push\(\s*\.\.\./i.test(line)) bad.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, []);
});
