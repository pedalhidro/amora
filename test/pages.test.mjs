// Páginas fora do mapa: as três letras do amora, vindas de lib/page.css, e nada
// menor que 13 px (docs/DESIGN-VISUAL.md). O app e a Galeria têm regras próprias.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const PAGES = ['censo', 'memoria', 'pessoas', 'custos', 'georef', 'subir', 'upload_images',
  'upload_tour', 'backfill_tours', 'privacidade', 'changelog'];
const read = (p) => readFileSync(new URL(`../web/${p}`, import.meta.url), 'utf8');

for (const name of PAGES) {
  const html = read(`${name}.html`);
  const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));

  test(`${name}.html linka fonts, tokens e page.css, nessa ordem, antes do <style>`, () => {
    const at = ['./fonts/fonts.css', './lib/tokens.css', './lib/page.css'].map((f) => html.indexOf(`href="${f}"`));
    assert.ok(at.every((i) => i > 0), `falta um link: ${at}`);
    assert.ok(at[0] < at[1] && at[1] < at[2] && at[2] < html.indexOf('<style>'), `ordem: ${at}`);
  });

  test(`${name}.html não escreve família de letra nem letra abaixo de 13 px`, () => {
    const css = style.replace(/\/\*[\s\S]*?\*\//g, '');
    const fam = [...css.matchAll(/font(?:-family)?:[^;}]*(?:monospace|sans-serif|system-ui|Plex|Menlo)[^;}]*/g)].map((m) => m[0]);
    assert.deepEqual(fam, []);
    const small = [...css.matchAll(/font(?:-size)?:[^;}]*?([\d.]+)(px|rem)/g)]
      .filter(([, n, u]) => Number(n) * (u === 'rem' ? 16 : 1) < 13).map((m) => m[0]);
    assert.deepEqual(small, []);
  });
}

test('page.css não mexe no tamanho do html (os formulários medem em rem)', () => {
  const css = read('lib/page.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /(^|[\s,}])html\b/);
});

test('as páginas perguntam pelo lib/ask.js: nada de alert(), e confirm() só ao sair no meio', () => {
  const leaving = /fechar mesmo assim|sair desta página|\bsair\b|BUSY_LEAVE_MSG|mesmo assim\?|Voltar ao censo/i;
  for (const name of [...PAGES, 'imagens']) {
    const html = read(`${name}.html`).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(html, /[^\w.]alert\(/, `${name}.html usa alert()`);
    for (const m of html.matchAll(/[^\w.]confirm\((?!\))[^\n]*/g)) assert.match(m[0], leaving, `${name}.html: ${m[0].slice(0, 90)}`);
    if (/\bask\(\{/.test(html)) assert.ok(html.includes("import { ask } from './lib/ask.js';"), `${name}.html chama ask() sem importar`);
  }
  assert.ok(read('sw.js').includes("'./lib/ask.js'"), 'ask.js fora do PAGE_ASSETS');
});
