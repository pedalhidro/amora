/* Contagem de uso do amora: qual atividade está em curso em cada página.
 * O contador em si é o atencao.js, cópia de pedalhidro/atencao (mude lá); os
 * códigos e fatores moram no config.json de lá. Só somas por dia, sem cookie
 * nem identificador (ver privacidade.html).
 *
 * No mapa quem decide é o app.js (atividadeAtual). As outras páginas contam
 * sozinhas quando abertas fora do mapa; dentro de um iframe dele, não: o mapa
 * já conta por elas.
 */
(() => {
  'use strict';
  const PAGINAS = {
    memoria: 'MEMORIA', censo: 'CENSO', pessoas: 'CENSO',
    subir: 'UPLOAD', upload_images: 'UPLOAD', upload_tour: 'UPLOAD', georef: 'UPLOAD', backfill_tours: 'UPLOAD',
  };
  const GALERIA = new Set(['imagens', 'midia']);
  // Segundos sem toque até parar de contar (o resto: 60). null = sem limite.
  const PARADO = { VIEWRIDE: 180, MEMORIA: 180, CENSO: 180, UPLOAD: 180, LIVE: null };

  const nome = (win) => (win.location.pathname.split('/')[1] || '').replace(/\.html$/, '');
  function daPagina(win) {
    const n = nome(win);
    if (GALERIA.has(n)) return win.document.getElementById('lightbox')?.hidden === false ? 'VIEWRIDE' : 'BROWSE';
    return PAGINAS[n] || null;
  }
  function contar(activity) {
    return window.Atencao?.start({ site: 'AMORA', hosts: ['amora.pedalhidrografi.co'], idle: PARADO, activity });
  }
  window.amoraAtencao = { daPagina, contar, PARADO };

  if (window.parent === window && daPagina(window)) contar(() => daPagina(window));
})();
