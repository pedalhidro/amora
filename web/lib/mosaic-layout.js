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
// de referência (~15 m em São Paulo). Não há quadro: foto de fora de São Paulo
// fica onde foi tirada.

export const MOSAIC_REF_ZOOM = 14;
export const MOSAIC_LONG_PX = 20;
// Lado maior em células. 12 acerta 1:1, 4:3 (9) e 3:2 (8) em cheio e erra
// 16:9 (7) por 4 % — o único recorte do mosaico é esse arredondamento.
export const MOSAIC_LONG_UNITS = 12;
export const MOSAIC_UNIT_PX = MOSAIC_LONG_PX / MOSAIC_LONG_UNITS;
export const MOSAIC_UNITS_PER_WORLD = (256 * 2 ** MOSAIC_REF_ZOOM) / MOSAIC_UNIT_PX;

const HOW = { geo: 0, route: 1, tour: 2, any: 3 };
export const MOSAIC_HOW = Object.keys(HOW);

// Espalhamento (células) em volta da mídia georreferenciada do mesmo passeio.
const TOUR_SPREAD_UNITS = 40;
const SE = [-23.5503, -46.6339];   // sem rota nenhuma carregada: em volta da Sé

export function lngToUnit(lng) {
  return ((lng + 180) / 360) * MOSAIC_UNITS_PER_WORLD;
}
export function latToUnit(lat) {
  const s = Math.sin((Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI) / 180);
  return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * MOSAIC_UNITS_PER_WORLD;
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
function makeSampler(latlngs) {
  const n = latlngs.length;
  if (n < 2) return null;
  const x = new Float64Array(n), y = new Float64Array(n), cum = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    x[i] = lngToUnit(latlngs[i][1]);
    y[i] = latToUnit(latlngs[i][0]);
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
 * Devolve arrays tipados, prontos pra ir pro worker: ax/ay (atrator, em
 * células), bw/bh (bloco), how (índice em MOSAIC_HOW) e order (ordem de
 * encaixe: quem tem coordenada primeiro — fica mais perto do lugar certo —,
 * depois o resto; dentro de cada leva, embaralhado pelo hash).
 */
export function prepareMosaic(items, routes) {
  const n = items.length;
  const ax = new Float64Array(n), ay = new Float64Array(n);
  const bw = new Uint8Array(n), bh = new Uint8Array(n), how = new Uint8Array(n);
  const samplers = new Map();
  const entries = routes instanceof Map ? routes.entries() : Object.entries(routes || {});
  for (const [iri, latlngs] of entries) {
    const s = Array.isArray(latlngs) ? makeSampler(latlngs) : null;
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
      ax[i] = lngToUnit(it.lng); ay[i] = latToUnit(it.lat); how[i] = HOW.geo;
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
      p = [ax[j] + gauss(rng) * TOUR_SPREAD_UNITS, ay[j] + gauss(rng) * TOUR_SPREAD_UNITS];
      how[i] = HOW.tour;
    } else if (pool.length) {
      const d = rng() * poolTotal;
      let k = 0;
      while (k < pool.length - 1 && poolCum[k] < d) k++;
      p = samplers.get(pool[k]).sample(rng); how[i] = HOW.any;
    } else {
      p = [lngToUnit(SE[1]) + gauss(rng) * 400, latToUnit(SE[0]) + gauss(rng) * 400];
      how[i] = HOW.any;
    }
    ax[i] = p[0]; ay[i] = p[1];
  }

  // Ordem: chave = (tem coordenada?, hash embaralhado, hash) — estável.
  const key = new Float64Array(n);
  for (let i = 0; i < n; i++) key[i] = (how[i] === HOW.geo ? 0 : 1) + seededRandom(`ordem:${items[i].hash}`)() * 0.999;
  const order = new Uint32Array(n);
  for (let i = 0; i < n; i++) order[i] = i;
  order.sort((a, b) => key[a] - key[b] || (items[a].hash < items[b].hash ? -1 : 1));
  return { n, ax, ay, bw, bh, how, order };
}

// ─── Encaixe ────────────────────────────────────────────────────────────────
// Ocupação em pedaços de 64×64 células criados sob demanda (o mundo tem
// 2,5 milhões de células de lado; o acervo ocupa uns poucos milhares de
// pedaços). A vaga de cada bloco é a posição livre mais próxima do atrator em
// distância euclidiana: os deslocamentos possíveis são pré-ordenados por
// distância e percorridos em ordem.
//
// O que segura o custo no centro denso: a ocupação só CRESCE. Se pra um bloco
// w×h tudo estava cheio até a distância ρ de um atrator, continua cheio — e,
// pra outro atrator a d células dali, tudo está cheio até ρ − d. Guardamos esse
// raio por (região de 4×4 células, tamanho) e a busca seguinte começa dele em
// vez de começar do zero.
const CHUNK_BITS = 6, CHUNK = 1 << CHUNK_BITS, CHUNK_MASK = CHUNK - 1;
const FULL_BUCKET = 4;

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
  // startOf[r] = índice do primeiro deslocamento com distância ≥ r.
  const startOf = new Uint32Array(rmax + 2);
  for (let r = 0; r <= rmax; r++) startOf[r] = counts[r * r];
  startOf[rmax + 1] = total;
  return { rmax, ox, oy, startOf, total };
}

/**
 * Encaixa os blocos. Recebe o que prepareMosaic devolve; devolve o canto
 * superior esquerdo de cada bloco (x, y em células; -1 em `placed` = 0 pra
 * quem não coube — só acontece além de MAX_RADIUS células do atrator).
 */
export function layoutMosaic({ n, ax, ay, bw, bh, order }, { maxRadius = 2048 } = {}) {
  const x = new Int32Array(n), y = new Int32Array(n), placed = new Uint8Array(n);
  const chunks = new Map();
  let lastKey = -1, last = null;
  const chunkAt = (cx, cy, create) => {
    const key = cy * 65536 + cx;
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

  let offs = makeOffsets(128);
  const full = new Map();   // (região, tamanho) → raio até onde tudo está cheio
  for (let k = 0; k < n; k++) {
    const i = order[k];
    const w = bw[i], h = bh[i];
    const x0 = Math.round(ax[i] - w / 2), y0 = Math.round(ay[i] - h / 2);
    const bx = Math.floor(x0 / FULL_BUCKET), by = Math.floor(y0 / FULL_BUCKET);
    const fkey = (bx * 1048576 + by) * 256 + (w * 13 + h);
    // Distância deste atrator ao centro da região (pra traduzir o raio guardado).
    const dcx = x0 - (bx + 0.5) * FULL_BUCKET, dcy = y0 - (by + 0.5) * FULL_BUCKET;
    const dc = Math.hypot(dcx, dcy);
    const known = full.get(fkey) || 0;
    let r = Math.max(0, Math.floor(known - dc));
    let found = -1;
    for (;;) {
      if (r > offs.rmax) {
        if (offs.rmax >= maxRadius) break;
        offs = makeOffsets(Math.min(maxRadius, offs.rmax * 2));
      }
      const { ox, oy, startOf } = offs;
      const end = startOf[offs.rmax + 1];
      let j = startOf[r];
      for (; j < end; j++) {
        const c = chunkAt((x0 + ox[j]) >> CHUNK_BITS, (y0 + oy[j]) >> CHUNK_BITS, false);
        // Teste barato primeiro: a célula do canto.
        if (c && c[(((y0 + oy[j]) & CHUNK_MASK) << CHUNK_BITS) | ((x0 + ox[j]) & CHUNK_MASK)]) continue;
        if (blockFree(x0 + ox[j], y0 + oy[j], w, h)) { found = j; break; }
      }
      if (found >= 0) break;
      r = offs.rmax + 1;
    }
    if (found < 0) continue;
    const { ox, oy } = offs;
    x[i] = x0 + ox[found]; y[i] = y0 + oy[found]; placed[i] = 1;
    occupy(x[i], y[i], w, h);
    // Tudo estritamente mais perto que a vaga achada estava cheio.
    const dist = Math.hypot(ox[found], oy[found]);
    const reach = dist - dc - 1e-9;
    if (reach > known) full.set(fkey, reach);
  }
  return { x, y, placed };
}
