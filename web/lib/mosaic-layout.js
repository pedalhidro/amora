// Mosaico de fotos — a parte PURA: atratores e encaixe. Sem DOM nem Leaflet:
// roda na página, num worker (mosaic-worker.js) e no node
// (test/mosaic-layout.test.mjs).
//
// Cada mídia do acervo vira um bloco pequeno, na proporção dela, preso ao
// CHÃO: tem tamanho em metros, não em pixels (MOSAIC_LONG_PX de lado maior no
// zoom MOSAIC_REF_ZOOM, dobrando a cada nível). O bloco vai pra vaga livre mais
// perto do ATRATOR da mídia:
//   geo   — a coordenada da própria mídia;
//   route — sem coordenada: um ponto sorteado na rota do passeio dela;
//   tour  — passeio sem rota: perto de uma mídia georreferenciada do passeio;
//   any   — sem passeio: um ponto sorteado numa rota qualquer.
// O sorteio é por mídia (semente = o hash dela): a mesma foto cai no mesmo
// atrator em toda visita, e uma foto nova no acervo não muda o atrator das
// outras (a vaga pode mudar — quem chega disputa espaço).
//
// A grade é o mundo inteiro em Web Mercator, em células de UNIT_PX px do zoom
// de referência (~15 m em São Paulo no tamanho padrão). Não há quadro: foto de
// fora de São Paulo fica onde foi tirada.
//
// Dois parâmetros vêm de Ajustes: o LADO MAIOR da foto (`longPx`, em px no zoom
// de referência — muda o tamanho da célula, não a contagem: o lado maior tem
// sempre MOSAIC_LONG_UNITS células) e QUANTAS mídias entram (`count`; 0 =
// todas). A amostra é sorteada pelo hash: a mesma em toda visita, e aumentar a
// contagem só ACRESCENTA mídia.

export const MOSAIC_REF_ZOOM = 14;
export const MOSAIC_LONG_PX = 20;
export const MOSAIC_LONG_PX_MIN = 5;      // abaixo disso as chaves da grade (22 bits) não cobrem o mundo
export const MOSAIC_LONG_PX_MAX = 100;
// Lado maior em células. 12 acerta 1:1, 4:3 (9) e 3:2 (8) em cheio e erra
// 16:9 (7) por 4 % — o único recorte do mosaico é esse arredondamento.
export const MOSAIC_LONG_UNITS = 12;
export const MOSAIC_UNIT_PX = MOSAIC_LONG_PX / MOSAIC_LONG_UNITS;
export const MOSAIC_UNITS_PER_WORLD = (256 * 2 ** MOSAIC_REF_ZOOM) / MOSAIC_UNIT_PX;

export function clampLongPx(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return MOSAIC_LONG_PX;
  return Math.min(MOSAIC_LONG_PX_MAX, Math.max(MOSAIC_LONG_PX_MIN, n));
}
/** Células por volta do mundo pra fotos de `longPx` px de lado maior no zoom de referência. */
export function unitsPerWorld(longPx = MOSAIC_LONG_PX) {
  return (256 * 2 ** MOSAIC_REF_ZOOM) / (clampLongPx(longPx) / MOSAIC_LONG_UNITS);
}

const HOW = { geo: 0, route: 1, tour: 2, any: 3 };
export const MOSAIC_HOW = Object.keys(HOW);

// Espalhamento em volta da mídia georreferenciada do mesmo passeio, em células
// do tamanho padrão (~600 m): com outro tamanho de foto, é convertido.
const TOUR_SPREAD_UNITS = 40;
const SE = [-23.5503, -46.6339];   // sem rota nenhuma carregada: em volta da Sé

export function lngToUnit(lng, upw = MOSAIC_UNITS_PER_WORLD) {
  return ((lng + 180) / 360) * upw;
}
export function latToUnit(lat, upw = MOSAIC_UNITS_PER_WORLD) {
  const s = Math.sin((Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * upw;
}

// Tamanho do bloco, em células, de uma imagem w×h. Sem dimensão conhecida
// (mídia que ainda não entrou na folha de miniaturas): 4:3 deitada.
export function blockSize(w, h) {
  if (!(w > 0 && h > 0)) return [MOSAIC_LONG_UNITS, Math.round(MOSAIC_LONG_UNITS * 0.75)];
  const L = MOSAIC_LONG_UNITS;
  return w >= h
    ? [L, Math.max(1, Math.round((L * h) / w))]
    : [Math.max(1, Math.round((L * w) / h)), L];
}

// xmur3 + mulberry32: sorteio determinístico a partir de um texto.
export function seededRandom(text) {
  let h = 1779033703 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  h = Math.imul(h ^ (h >>> 16), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  let a = (h ^ (h >>> 16)) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gauss(rng) {
  const u = Math.max(rng(), 1e-12), v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// Polilinha (em células) → sorteio de um ponto, proporcional ao comprimento.
function makeSampler(latlngs, upw) {
  const n = latlngs.length;
  if (n < 2) return null;
  const x = new Float64Array(n), y = new Float64Array(n), cum = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = lngToUnit(latlngs[i][1], upw);
    y[i] = latToUnit(latlngs[i][0], upw);
    if (i) cum[i] = cum[i - 1] + Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]);
  }
  const total = cum[n - 1];
  if (!(total > 0)) return null;
  return {
    total,
    sample(rng) {
      const d = rng() * total;
      let lo = 1, hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] < d) lo = mid + 1; else hi = mid;
      }
      const seg = cum[lo] - cum[lo - 1];
      const t = seg > 0 ? (d - cum[lo - 1]) / seg : 0;
      return [x[lo - 1] + (x[lo] - x[lo - 1]) * t, y[lo - 1] + (y[lo] - y[lo - 1]) * t];
    },
  };
}

const validGeo = (lat, lng) => Number.isFinite(lat) && Number.isFinite(lng)
  && Math.abs(lat) <= 85 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);

/**
 * Atratores, tamanhos e ordem de encaixe.
 *   items  — [{hash, w, h, lat, lng, tour}] (lat/lng/tour podem faltar)
 *   routes — Map ou objeto: IRI do passeio → [[lat, lng], …]
 *   opts   — { longPx, count }: lado maior da foto e tamanho da amostra (0 = todas)
 * Devolve arrays tipados: ax/ay (atrator, em células), bw/bh (bloco — só de
 * quem já tem w/h; a camada do mapa só conhece a proporção quando a miniatura
 * chega, e chama blockSize ali), how (índice em MOSAIC_HOW) e order (ordem de
 * encaixe, SÓ com a amostra: quem tem coordenada primeiro — fica mais perto do
 * lugar certo —, depois o resto; dentro de cada leva, embaralhado pelo hash).
 */
export function prepareMosaic(items, routes, opts = {}) {
  const n = items.length;
  const longPx = clampLongPx(opts.longPx);
  const upw = unitsPerWorld(longPx);
  const perDefault = MOSAIC_LONG_PX / longPx;     // células daqui por célula do tamanho padrão
  const spread = TOUR_SPREAD_UNITS * perDefault;
  const ax = new Float64Array(n), ay = new Float64Array(n);
  const bw = new Uint8Array(n), bh = new Uint8Array(n), how = new Uint8Array(n);
  const samplers = new Map();
  const entries = routes instanceof Map ? routes.entries() : Object.entries(routes || {});
  for (const [iri, latlngs] of entries) {
    const s = Array.isArray(latlngs) ? makeSampler(latlngs, upw) : null;
    if (s) samplers.set(iri, s);
  }
  // "Uma rota qualquer": proporcional ao comprimento, em ordem estável de IRI.
  const pool = [...samplers.keys()].sort();
  const poolCum = [];
  let poolTotal = 0;
  for (const iri of pool) { poolTotal += samplers.get(iri).total; poolCum.push(poolTotal); }

  const tourGeo = new Map();   // passeio → índices das mídias com coordenada
  for (let i = 0; i < n; i++) {
    const it = items[i];
    [bw[i], bh[i]] = blockSize(it.w, it.h);
    if (validGeo(it.lat, it.lng)) {
      ax[i] = lngToUnit(it.lng, upw); ay[i] = latToUnit(it.lat, upw); how[i] = HOW.geo;
      if (it.tour) {
        if (!tourGeo.has(it.tour)) tourGeo.set(it.tour, []);
        tourGeo.get(it.tour).push(i);
      }
    } else {
      how[i] = 255;
    }
  }
  for (let i = 0; i < n; i++) {
    if (how[i] !== 255) continue;
    const it = items[i];
    const rng = seededRandom(`amora:${it.hash}`);
    let p;
    if (it.tour && samplers.has(it.tour)) {
      p = samplers.get(it.tour).sample(rng); how[i] = HOW.route;
    } else if (it.tour && tourGeo.has(it.tour)) {
      const g = tourGeo.get(it.tour);
      const j = g[Math.min(g.length - 1, Math.floor(rng() * g.length))];
      p = [ax[j] + gauss(rng) * spread, ay[j] + gauss(rng) * spread];
      how[i] = HOW.tour;
    } else if (pool.length) {
      const d = rng() * poolTotal;
      let k = 0;
      while (k < pool.length - 1 && poolCum[k] < d) k++;
      p = samplers.get(pool[k]).sample(rng); how[i] = HOW.any;
    } else {
      p = [lngToUnit(SE[1], upw) + gauss(rng) * 400 * perDefault, latToUnit(SE[0], upw) + gauss(rng) * 400 * perDefault];
      how[i] = HOW.any;
    }
    ax[i] = p[0]; ay[i] = p[1];
  }

  // Ordem: chave = (tem coordenada?, hash embaralhado, hash) — estável.
  const key = new Float64Array(n);
  for (let i = 0; i < n; i++) key[i] = (how[i] === HOW.geo ? 0 : 1) + seededRandom(`ordem:${items[i].hash}`)() * 0.999;
  const byHash = (a, b) => (items[a].hash < items[b].hash ? -1 : items[a].hash > items[b].hash ? 1 : 0);
  // Amostra: as `count` mídias de menor sorteio (semente = o hash).
  const count = Math.floor(Number(opts.count)) || 0;
  let chosen = new Uint32Array(n);
  for (let i = 0; i < n; i++) chosen[i] = i;
  if (count > 0 && count < n) {
    const draw = new Float64Array(n);
    for (let i = 0; i < n; i++) draw[i] = seededRandom(`amostra:${items[i].hash}`)();
    chosen.sort((a, b) => draw[a] - draw[b] || byHash(a, b));
    chosen = chosen.slice(0, count);
  }
  const order = chosen;
  order.sort((a, b) => key[a] - key[b] || byHash(a, b));
  return { n, ax, ay, bw, bh, how, order, longPx, unitsPerWorld: upw, unitPx: longPx / MOSAIC_LONG_UNITS };
}

// ─── Encaixe ────────────────────────────────────────────────────────────────
// Ocupação em pedaços de 64×64 células criados sob demanda (o mundo tem
// milhões de células de lado; o acervo ocupa uns poucos milhares de pedaços).
// A vaga de cada bloco é a posição livre mais próxima do atrator em distância
// euclidiana (do canto do bloco ao canto que ele teria centrado no atrator).
//
// A busca tem dois passos:
//   1. espiral curta — os deslocamentos até SPIRAL_R células, pré-ordenados
//      por distância. Resolve quase tudo onde o mosaico é ralo;
//   2. por pedaços — anéis de pedaços em volta do atrator, do mais perto pro
//      mais longe. Dentro de um pedaço a varredura parte do ponto mais perto do
//      atrator e é podada pela melhor vaga já achada. A ocupação só CRESCE: um
//      pedaço onde um bloco w×h não coube em posição nenhuma nunca mais vai
//      caber, e fica marcado — no miolo cheio de um mosaico denso a busca
//      atravessa os pedaços marcados sem olhar célula nenhuma. (Sem isso, o
//      acervo inteiro com fotos grandes levava mais de um minuto.)
const CHUNK_BITS = 6, CHUNK = 1 << CHUNK_BITS, CHUNK_MASK = CHUNK - 1;
const SPIRAL_R = 24;

function makeOffsets(rmax) {
  // Deslocamentos (dx, dy) do disco de raio rmax, ordenados por d² (counting sort).
  const r2 = rmax * rmax;
  const counts = new Uint32Array(r2 + 2);
  for (let dy = -rmax; dy <= rmax; dy++) {
    for (let dx = -rmax; dx <= rmax; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 <= r2) counts[d2 + 1]++;
    }
  }
  for (let i = 1; i < counts.length; i++) counts[i] += counts[i - 1];
  const total = counts[r2 + 1];
  const ox = new Int16Array(total), oy = new Int16Array(total);
  const fill = counts.slice(0, r2 + 1);
  for (let dy = -rmax; dy <= rmax; dy++) {
    for (let dx = -rmax; dx <= rmax; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      const k = fill[d2]++;
      ox[k] = dx; oy[k] = dy;
    }
  }
  return { ox, oy, total };
}
let SPIRAL = null;

/**
 * Encaixador incremental: `place(ax, ay, w, h)` devolve o canto superior
 * esquerdo [x, y] (em células) da vaga livre mais perto do atrator e a ocupa,
 * ou null se não há vaga até `maxRadius` células dali. O resultado depende da
 * ORDEM das chamadas — quem chama garante a ordem (a camada do mapa encaixa
 * na ordem de prepareMosaic mesmo com as miniaturas chegando fora dela).
 */
export function createPacker({ maxRadius = 2048 } = {}) {
  SPIRAL ??= makeOffsets(SPIRAL_R);
  const chunks = new Map();
  let lastKey = -1, last = null;
  const chunkAt = (cx, cy, create) => {
    const key = cy * 1048576 + cx;
    if (key === lastKey && (last || !create)) return last;
    let c = chunks.get(key);
    if (!c && create) { c = new Uint8Array(CHUNK * CHUNK); chunks.set(key, c); }
    lastKey = key; last = c || null;
    return last;
  };
  const blockFree = (x0, y0, w, h) => {
    for (let yy = y0; yy < y0 + h; yy++) {
      const cy = yy >> CHUNK_BITS, row = (yy & CHUNK_MASK) << CHUNK_BITS;
      for (let xx = x0; xx < x0 + w; xx++) {
        const c = chunkAt(xx >> CHUNK_BITS, cy, false);
        if (c && c[row | (xx & CHUNK_MASK)]) return false;
      }
    }
    return true;
  };
  const occupy = (x0, y0, w, h) => {
    for (let yy = y0; yy < y0 + h; yy++) {
      const cy = yy >> CHUNK_BITS, row = (yy & CHUNK_MASK) << CHUNK_BITS;
      for (let xx = x0; xx < x0 + w; xx++) chunkAt(xx >> CHUNK_BITS, cy, true)[row | (xx & CHUNK_MASK)] = 1;
    }
  };

  // Pedaços onde um bloco deste tamanho não cabe em posição nenhuma.
  const noRoom = new Set();
  let bestD2 = 0, bestX = 0, bestY = 0;

  // Procura no pedaço (cx, cy) uma posição mais perto de (x0, y0) que a melhor
  // até aqui. Devolve true se TODAS as posições foram testadas e nenhuma serve.
  const scanChunk = (cx, cy, x0, y0, w, h) => {
    const c = chunks.get(cy * 1048576 + cx);
    const left = cx << CHUNK_BITS, top = cy << CHUNK_BITS;
    const nx = Math.min(left + CHUNK_MASK, Math.max(left, x0));
    const ny = Math.min(top + CHUNK_MASK, Math.max(top, y0));
    let skipped = false, fit = false;
    // Linhas a partir da mais perto do atrator: ny, ny−1, ny+1, ny−2, …
    for (let step = 0; step < 2 * CHUNK; step++) {
      const yy = ny + ((step & 1) ? -((step + 1) >> 1) : (step >> 1));
      if (yy < top || yy > top + CHUNK_MASK) continue;
      const dy2 = (yy - y0) * (yy - y0);
      if (dy2 >= bestD2) { skipped = true; continue; }
      const row = (yy & CHUNK_MASK) << CHUNK_BITS;
      // Em cada sentido a distância só cresce: a 1ª vaga achada é a melhor dele.
      for (let dir = 1; dir >= -1; dir -= 2) {
        for (let xx = dir > 0 ? nx : nx - 1; xx >= left && xx <= left + CHUNK_MASK; xx += dir) {
          const d2 = (xx - x0) * (xx - x0) + dy2;
          if (d2 >= bestD2) { skipped = true; break; }
          if (c && c[row | (xx & CHUNK_MASK)]) continue;
          if (blockFree(xx, yy, w, h)) { bestD2 = d2; bestX = xx; bestY = yy; fit = true; break; }
        }
      }
    }
    return !skipped && !fit;
  };

  return {
    place(axi, ayi, w, h) {
      const x0 = Math.round(axi - w / 2), y0 = Math.round(ayi - h / 2);
      // 1. espiral curta
      const { ox, oy, total } = SPIRAL;
      for (let j = 0; j < total; j++) {
        const px = x0 + ox[j], py = y0 + oy[j];
        const c = chunkAt(px >> CHUNK_BITS, py >> CHUNK_BITS, false);
        // Teste barato primeiro: a célula do canto.
        if (c && c[((py & CHUNK_MASK) << CHUNK_BITS) | (px & CHUNK_MASK)]) continue;
        if (blockFree(px, py, w, h)) { occupy(px, py, w, h); return [px, py]; }
      }
      // 2. por pedaços, em anéis
      const size = w * 16 + h;                         // w, h ≤ 12
      const acx = x0 >> CHUNK_BITS, acy = y0 >> CHUNK_BITS;
      const limit2 = maxRadius * maxRadius;
      bestD2 = limit2 + 1;
      const rings = Math.ceil(maxRadius / CHUNK) + 1;
      for (let k = 0; k <= rings; k++) {
        // Todo pedaço do anel k fica a pelo menos (k−1)·64 células do atrator.
        if (k > 0) { const near = (k - 1) * CHUNK; if (near * near >= bestD2) break; }
        for (let cy = acy - k; cy <= acy + k; cy++) {
          if (cy < 0) continue;
          const edgeRow = cy === acy - k || cy === acy + k;
          for (let cx = acx - k; cx <= acx + k; cx += edgeRow ? 1 : 2 * k || 1) {
            if (cx < 0) continue;
            const flag = (cy * 1048576 + cx) * 256 + size;
            if (noRoom.has(flag)) continue;
            // Distância do atrator ao retângulo do pedaço.
            const left = cx << CHUNK_BITS, top = cy << CHUNK_BITS;
            const ddx = x0 < left ? left - x0 : x0 > left + CHUNK_MASK ? x0 - left - CHUNK_MASK : 0;
            const ddy = y0 < top ? top - y0 : y0 > top + CHUNK_MASK ? y0 - top - CHUNK_MASK : 0;
            if (ddx * ddx + ddy * ddy >= bestD2) continue;
            if (scanChunk(cx, cy, x0, y0, w, h)) noRoom.add(flag);
          }
        }
      }
      if (bestD2 > limit2) return null;
      occupy(bestX, bestY, w, h);
      return [bestX, bestY];
    },
  };
}

/**
 * Encaixa de uma vez o que prepareMosaic devolve (os blocos de `order`, na
 * ordem). Devolve o canto superior esquerdo de cada bloco (x, y em células);
 * `placed` = 0 pra quem ficou fora da amostra ou não coube.
 */
export function layoutMosaic({ n, ax, ay, bw, bh, order }, opts = {}) {
  const x = new Int32Array(n), y = new Int32Array(n), placed = new Uint8Array(n);
  const packer = createPacker(opts);
  for (let k = 0; k < order.length; k++) {
    const i = order[k];
    const at = packer.place(ax[i], ay[i], bw[i], bh[i]);
    if (!at) continue;
    x[i] = at[0]; y[i] = at[1]; placed[i] = 1;
  }
  return { x, y, placed };
}
