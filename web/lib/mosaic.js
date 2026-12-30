// Mosaico de fotos — a camada do mapa. import() do app.js quando a camada é
// ligada pela primeira vez.
//
// Uma amostra das mídias do acervo (fotos e as miniaturas dos vídeos; quantas
// é um ajuste) vira blocos pequenos presos ao chão, cada um na proporção da
// mídia, encostados nos vizinhos. É TUDO no navegador — não há backend nem
// arquivo assado:
//   1. o worker (lib/mosaic-worker.js) lê o catálogo, `data/images.ttl`;
//   2. lib/mosaic-layout.js sorteia a amostra e o ATRATOR de cada mídia;
//   3. a `thumb.jpg` de cada uma é buscada (é ali que se descobre a proporção),
//      encolhida numa casa de 32 px de um ATLAS em memória, e o bloco é
//      encaixado na vaga livre mais perto do atrator. O mosaico aparece aos
//      poucos; o encaixe segue a ordem do sorteio mesmo com as miniaturas
//      chegando fora dela, então o desenho final é o mesmo em toda visita.
// Custo: uma requisição de ~13 kB por mídia da amostra (o acervo inteiro são
// ~135 MB) — por isso a amostra, e por isso a carga só anda com a camada ligada.
//
// Desenho: UM canvas no pane da camada (gira e dá zoom com o mapa, como o
// PackedLinesLayer do app.js). De longe cada bloco sai do atlas; quando o bloco
// passa de ~40 px de tela, as mídias mais perto do centro trocam pela
// `thumb.jpg` de verdade (do cache HTTP), num LRU com orçamento em bytes.
//
// Nada aqui é clicável por DOM (o canvas é pointer-events: none, pra não
// engolir o arraste nem as camadas de baixo): o app.js pergunta `hitTest` no
// clique do mapa.
import {
  MOSAIC_REF_ZOOM, clampLongPx,
  prepareMosaic, createPacker, blockSize, lngToUnit, latToUnit,
} from './mosaic-layout.js';

const MAX_DPR = 2;               // acima disso o canvas custa 9× a área e ninguém vê
const MAX_CANVAS_PX = 12e6;      // teto do backing store (o Safari do iPhone corta em ~16,7 MP)
const PAD = 0.2;                 // folga do canvas em volta da tela, pro arraste não mostrar borda
const CELL = 32;                 // casa do atlas, em px: a miniatura vai ESTICADA pra casa inteira
const COLS = 32;                 // casas por linha de uma página do atlas (1024 px)
const PER = COLS * COLS;         // casas por página
const THUMB_FROM = 1.25;         // troca pela thumb.jpg quando o bloco passa de 1,25× a casa
const THUMB_SIZES = [64, 128, 256];
const THUMB_PARALLEL = 6;
const THUMB_RETRY_MS = 60000;
const COMMIT_SLICE_MS = 8;       // encaixe em fatias: nunca trava a página
const LOAD_DRAW_MS = 200;        // intervalo mínimo entre desenhos pedidos pela carga
const NET_FAILS_TO_PAUSE = 12;   // falhas de rede seguidas: para e avisa (não marca o acervo todo como perdido)
const SAMPLE_DEFAULT = 2500;      // = SETTINGS_DEFAULTS.mosaic.sample do app.js
const RELEASE_MS = 30000;        // camada desligada: solta as imagens depois disto

async function decode(blob, opts) {
  if (opts) {
    try { return await createImageBitmap(blob, opts); } catch { /* sem opções de redimensionar */ }
  }
  return createImageBitmap(blob);
}

/**
 * ctx: {
 *   map, pane,               — mapa Leaflet e o nome do pane da camada
 *   routes(): Promise<Map>,  — IRI do passeio → [[lat, lng], …] (resolve quando as rotas carregaram)
 *   params(): {count, longPx} — quantas mídias sortear (0 = todas) e o lado maior, em px no zoom 14
 *   coarse: boolean,         — toque: orçamentos menores
 *   upright(): boolean,      — com o mapa girado, as fotos ficam de pé? (padrão: sim)
 *   onProblem(what, err),    — falha de carga (o app avisa)
 * }
 */
export function createMosaic(ctx) {
  const L = globalThis.L;
  const { map } = ctx;
  const THUMB_BUDGET = ctx.coarse ? 20e6 : 48e6;        // bytes de bitmap decodificado
  const THUMB_VISIBLE = ctx.coarse ? 160 : 420;         // miniaturas de verdade por desenho
  const LOAD_PARALLEL = ctx.coarse ? 6 : 10;            // miniaturas do atlas em voo

  // Catálogo (fixo depois da carga): n, hash, thumbUrl, items, routes.
  // Por mídia: w/h (0 = miniatura ainda não vista), slot (casa no atlas, -1 = fora), failed.
  // Encaixe (refeito quando um ajuste muda): ax/ay, order, unitPx, longPx, upw,
  // packer, cursor (quantos de `order` já foram resolvidos), bw/bh, x/y, placed.
  let st = null;
  let loading = null;
  let pages = [];           // canvases do atlas
  let nextSlot = 0;
  const inflight = new Map();   // i → AbortController (miniaturas do atlas)
  let netFails = 0, paused = false, commitTimer = 0, lastLoadDraw = 0, loadDrawTimer = 0;
  const thumbs = new Map(); // i → { bmp, size, bytes, used }
  const pending = new Map();// i → AbortController
  const failedAt = new Map();
  let thumbBytes = 0, queue = [], queueSize = 0, tick = 0;
  let releaseTimer = 0;
  // Mapa girado: por padrão as fotos ficam DE PÉ (só o lugar delas gira com o
  // chão — vizinhas passam a se sobrepor um pouco nos cantos); com
  // `ctx.upright() === false` giram junto com o mapa, encaixadas como no norte.
  const bearingRad = () => (map.getBearing ? ((map.getBearing() % 360) * Math.PI) / 180 : 0);
  const uprightOn = () => ctx.upright?.() !== false;
  const readParams = () => {
    const p = ctx.params?.() || {};
    // 0 = todas, de propósito. Campo vazio ou lixo NÃO é "todas" (seriam
    // 130 MB baixados enquanto a pessoa ainda digita): vale o padrão.
    const raw = p.count === null || p.count === '' ? NaN : Number(p.count);
    const count = raw === 0 ? 0 : raw > 0 ? Math.floor(raw) : SAMPLE_DEFAULT;
    return { count, longPx: clampLongPx(p.longPx) };
  };
  const active = () => !!(layer._map && st);

  // ── carga do catálogo ────────────────────────────────────────────────────
  function fetchCatalog() {
    return new Promise((resolve, reject) => {
      let w;
      try { w = new Worker(new URL('./mosaic-worker.js', import.meta.url)); }
      catch (err) { reject(err); return; }
      const done = (fn, v) => { clearTimeout(timer); try { w.terminate(); } catch { /* já foi */ } fn(v); };
      const timer = setTimeout(() => done(reject, new Error('o catálogo demorou demais')), 90000);
      w.onmessage = (ev) => (ev.data?.error ? done(reject, new Error(ev.data.error)) : done(resolve, ev.data));
      w.onerror = (ev) => done(reject, new Error(ev.message || 'worker do mosaico falhou'));
      w.postMessage({ id: 1, url: new URL('data/images.ttl', document.baseURI).href });
    });
  }

  async function load() {
    const [cat, routes] = await Promise.all([fetchCatalog(), ctx.routes()]);
    const tours = Array.isArray(cat.tours) ? cat.tours : [];
    const rows = Array.isArray(cat.media) ? cat.media : [];
    const n = rows.length;
    const items = new Array(n), hash = new Array(n), thumbUrl = new Array(n);
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      hash[i] = r[0];
      if (r[1]) {
        // Miniatura de vídeo: literal livre do catálogo — por segmento, sem "..".
        const name = typeof r[5] === 'string' && !r[5].includes('..') && !r[5].startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(r[5]) ? r[5] : '';
        thumbUrl[i] = name ? `clips/${name.split('/').map(encodeURIComponent).join('/')}` : '';
      } else {
        thumbUrl[i] = `photos/${r[0]}/thumb.jpg`;
      }
      items[i] = { hash: r[0], w: 0, h: 0, lat: r[2], lng: r[3], tour: r[4] >= 0 ? tours[r[4]] : null };
    }
    st = { n, hash, thumbUrl, items, routes,
      w: new Uint16Array(n), h: new Uint16Array(n), slot: new Int32Array(n).fill(-1), failed: new Uint8Array(n),
      bw: new Uint8Array(n), bh: new Uint8Array(n), x: new Int32Array(n), y: new Int32Array(n), placed: new Uint8Array(n) };
    relayout();
    return st;
  }

  function ensureLoaded() {
    loading ??= load().catch((err) => {
      loading = null;
      ctx.onProblem?.('o mosaico de fotos', err);
      throw err;
    });
    return loading;
  }

  // ── amostra + encaixe ────────────────────────────────────────────────────
  // (Re)começa o encaixe com os ajustes de agora. O que já está no atlas é
  // reaproveitado: só a posição é refeita.
  function relayout() {
    if (!st) return;
    const params = readParams();
    const prep = prepareMosaic(st.items, st.routes, params);
    Object.assign(st, { ax: prep.ax, ay: prep.ay, order: prep.order, unitPx: prep.unitPx, longPx: prep.longPx,
      upw: prep.unitsPerWorld, count: params.count, packer: createPacker(), cursor: 0 });
    st.placed.fill(0);
    st.failed.fill(0);
    for (const ctrl of inflight.values()) ctrl.abort();
    inflight.clear();
    netFails = 0; paused = false;
    layer.requestDraw();
    pump();
  }
  function applyParams() {
    if (!st) return;
    const p = readParams();
    if (p.count !== st.count || p.longPx !== st.longPx) relayout();
  }

  // Resolve `order` em sequência: mídia no atlas → encaixa; miniatura que
  // falhou → pula; ainda não chegou → para e espera (é o que mantém o desenho
  // igual em toda visita). Em fatias de tempo.
  function commit() {
    const { order, slot, failed } = st;
    const t0 = performance.now();
    let moved = false, steps = 0;
    while (st.cursor < order.length) {
      const i = order[st.cursor];
      if (slot[i] >= 0) {
        const [bw, bh] = blockSize(st.w[i], st.h[i]);
        const at = st.packer.place(st.ax[i], st.ay[i], bw, bh);
        if (at) { st.bw[i] = bw; st.bh[i] = bh; st.x[i] = at[0]; st.y[i] = at[1]; st.placed[i] = 1; moved = true; }
      } else if (!failed[i]) break;
      st.cursor++;
      if ((++steps & 31) === 0 && performance.now() - t0 > COMMIT_SLICE_MS) {
        clearTimeout(commitTimer);
        commitTimer = setTimeout(pump, 0);
        break;
      }
    }
    if (moved) drawSoon();
  }
  // Durante a carga cada leva encaixada pede um desenho; com milhares de
  // fotos na tela um desenho custa dezenas de ms — no máximo um a cada 200 ms.
  function drawSoon() {
    const wait = LOAD_DRAW_MS - (performance.now() - lastLoadDraw);
    if (wait <= 0) { lastLoadDraw = performance.now(); layer.requestDraw(); return; }
    if (!loadDrawTimer) {
      loadDrawTimer = setTimeout(() => { loadDrawTimer = 0; lastLoadDraw = performance.now(); layer.requestDraw(); }, wait);
    }
  }

  function pump() {
    if (!active() || !st.order) return;
    commit();
    if (paused) return;
    const { order, slot, failed } = st;
    // Só adianta buscar perto do cursor: quem está longe na fila não pode ser
    // encaixado antes dos da frente.
    const end = Math.min(order.length, st.cursor + LOAD_PARALLEL * 4);
    for (let k = st.cursor; k < end && inflight.size < LOAD_PARALLEL; k++) {
      const i = order[k];
      if (slot[i] < 0 && !failed[i] && !inflight.has(i)) startAtlas(i);
    }
  }

  function pageFor(sl) {
    const pi = (sl / PER) | 0;
    if (!pages[pi]) {
      const c = document.createElement('canvas');
      c.width = c.height = COLS * CELL;
      pages[pi] = c;
    }
    return pages[pi];
  }

  function startAtlas(i) {
    const target = st;
    if (!target.thumbUrl[i]) { target.failed[i] = 1; return; }
    const ctrl = new AbortController();
    inflight.set(i, ctrl);
    let http = false;
    fetch(new URL(target.thumbUrl[i], document.baseURI), { signal: ctrl.signal })
      .then((res) => {
        http = true;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => decode(blob))
      .then((bmp) => {
        if (ctrl.signal.aborted || st !== target) { bmp.close?.(); return; }
        netFails = 0;
        if (!(bmp.width > 0 && bmp.height > 0)) { bmp.close?.(); target.failed[i] = 1; return; }
        target.w[i] = Math.min(65535, bmp.width); target.h[i] = Math.min(65535, bmp.height);
        const sl = nextSlot++;
        const g = pageFor(sl).getContext('2d');
        const si = sl % PER;
        g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
        g.drawImage(bmp, (si % COLS) * CELL, ((si / COLS) | 0) * CELL, CELL, CELL);
        bmp.close?.();
        target.slot[i] = sl;
      })
      .catch((err) => {
        if (err?.name === 'AbortError' || st !== target) return;
        target.failed[i] = 1;
        if (http) { netFails = 0; return; }       // 404, imagem quebrada: só esta mídia
        if (++netFails >= NET_FAILS_TO_PAUSE && !paused) {
          paused = true;
          for (const c of inflight.values()) c.abort();
          ctx.onProblem?.('as fotos do mosaico', err);
        }
      })
      .finally(() => {
        if (inflight.get(i) === ctrl) inflight.delete(i);
        if (st === target) pump();
      });
  }

  // Sem rede no meio da carga: quando ela volta, recomeça (as que falharam
  // são tentadas de novo; o que já está no atlas fica).
  window.addEventListener('online', () => { if (active() && (paused || st.failed.includes(1))) relayout(); });

  // ── miniaturas de verdade (de perto) ─────────────────────────────────────
  function wantThumbs(list, size) {
    const wanted = new Set(list);
    for (const [i, ctrl] of pending) if (!wanted.has(i)) { ctrl.abort(); pending.delete(i); }
    const now = Date.now();
    queue = list.filter((i) => {
      if (pending.has(i) || !st.thumbUrl[i]) return false;
      if (now - (failedAt.get(i) || 0) < THUMB_RETRY_MS) return false;
      const t = thumbs.get(i);
      const natural = Math.max(st.w[i], st.h[i]) || 256;
      return !t || (t.size < size && t.size < natural);
    });
    queueSize = size;
    pumpThumbs();
  }
  function pumpThumbs() {
    while (pending.size < THUMB_PARALLEL && queue.length) startThumb(queue.shift(), queueSize);
  }
  function startThumb(i, size) {
    const ctrl = new AbortController();
    pending.set(i, ctrl);
    const target = st;
    const w = target.w[i], h = target.h[i];
    const scale = w && h ? Math.min(1, size / Math.max(w, h)) : 1;
    const opts = scale < 1
      ? { resizeWidth: Math.max(1, Math.round(w * scale)), resizeHeight: Math.max(1, Math.round(h * scale)), resizeQuality: 'medium' }
      : null;
    fetch(new URL(target.thumbUrl[i], document.baseURI), { signal: ctrl.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.blob();
      })
      .then((blob) => decode(blob, opts))
      .then((bmp) => {
        if (ctrl.signal.aborted || st !== target) { bmp.close?.(); return; }
        const old = thumbs.get(i);
        if (old) { thumbBytes -= old.bytes; old.bmp.close?.(); }
        const bytes = bmp.width * bmp.height * 4;
        thumbs.set(i, { bmp, size, bytes, used: tick });
        thumbBytes += bytes;
        evictThumbs();
        layer.requestDraw();
      })
      .catch((err) => { if (err?.name !== 'AbortError') failedAt.set(i, Date.now()); })
      .finally(() => {
        if (pending.get(i) === ctrl) pending.delete(i);
        pumpThumbs();
      });
  }
  function evictThumbs() {
    if (thumbBytes <= THUMB_BUDGET) return;
    // As menos usadas primeiro; as do desenho corrente (used === tick) ficam.
    const old = [...thumbs.entries()].filter(([, t]) => t.used < tick).sort((a, b) => a[1].used - b[1].used);
    for (const [i, t] of old) {
      if (thumbBytes <= THUMB_BUDGET * 0.85) break;
      thumbs.delete(i); thumbBytes -= t.bytes; t.bmp.close?.();
    }
  }
  function dropThumbs() {
    for (const ctrl of pending.values()) ctrl.abort();
    pending.clear(); queue = [];
    for (const t of thumbs.values()) t.bmp.close?.();
    thumbs.clear(); thumbBytes = 0; failedAt.clear();
  }
  // Solta tudo que pesa (miniaturas de perto e o atlas). A proporção de cada
  // mídia fica; religar a camada rebusca as miniaturas (do cache HTTP).
  function dropImages() {
    dropThumbs();
    for (const ctrl of inflight.values()) ctrl.abort();
    inflight.clear();
    clearTimeout(commitTimer);
    for (const c of pages) if (c) c.width = c.height = 0;    // devolve a memória já (WebKit)
    pages = []; nextSlot = 0;
    if (st) {
      st.slot.fill(-1); st.placed.fill(0); st.failed.fill(0);
      st.cursor = 0; st.packer = createPacker();
    }
  }

  // ── a camada ─────────────────────────────────────────────────────────────
  const MosaicLayer = L.Layer.extend({
    // L.Layer não tem `initialize`: sem este, as opções do construtor se perdem e
    // o canvas cai no overlayPane, por cima de toda a ordem das camadas.
    initialize(options) { L.setOptions(this, options); },
    onAdd() {
      clearTimeout(releaseTimer);
      // leaflet-zoom-animated: pega a transição de transform do CSS do Leaflet.
      this._canvas = L.DomUtil.create('canvas', 'leaflet-zoom-animated mosaic-canvas');
      this._canvas.style.pointerEvents = 'none';
      this._canvas.style.opacity = this.options.opacity ?? 1;
      this.getPane().appendChild(this._canvas);
      // Primeira vez: carrega o catálogo. Depois: retoma de onde parou (ou do
      // começo, se as imagens já foram soltas), com os ajustes de agora.
      ensureLoaded().then(() => { if (this._map) { applyParams(); paused = false; pump(); } }, () => {});
      this._draw();
    },
    onRemove() {
      cancelAnimationFrame(this._raf);
      this._raf = 0;
      L.DomUtil.remove(this._canvas);
      this._canvas = null;
      this._box = null;
      for (const ctrl of pending.values()) ctrl.abort();
      pending.clear(); queue = [];
      // Camada desligada não gasta rede: o que estava em voo é cancelado.
      for (const ctrl of inflight.values()) ctrl.abort();
      inflight.clear();
      clearTimeout(commitTimer);
      clearTimeout(releaseTimer);
      releaseTimer = setTimeout(dropImages, RELEASE_MS);
    },
    getEvents() {
      const ev = { moveend: this._draw, resize: this._draw, move: this._onMove,
        rotate: this._onRotate, zoom: this._onZoom };
      if (this._map.options.zoomAnimation && L.Browser.any3d) ev.zoomanim = this._animateZoom;
      return ev;
    },
    setOpacity(frac) {
      this.options.opacity = frac;
      if (this._canvas) this._canvas.style.opacity = frac;
    },
    requestDraw() {
      if (!this._map || !this._canvas || this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = 0;
        // No meio da animação de zoom o canvas está escalado por CSS: o
        // moveend do fim redesenha.
        if (this._map && !this._map._animatingZoom) this._draw();
      });
    },
    // Arraste: só redesenha quando um canto da tela sai do canvas.
    _onMove() {
      if (this._map._animatingZoom || this._covers()) return;
      this.requestDraw();
    },
    // Giro: o canvas gira com o pane. Com as fotos de pé, cada passo do giro
    // redesenha (elas são contra-giradas no desenho); girando junto, só quando
    // um canto da tela sai do canvas.
    _onRotate() {
      if (this._map._animatingZoom) return;
      if (uprightOn() || !this._covers()) this.requestDraw();
    },
    _covers() {
      const map = this._map, box = this._box;
      if (!map || !box || map.getZoom() !== this._zoom) return false;
      const size = map.getSize();
      for (const p of [[0, 0], [size.x, 0], [0, size.y], [size.x, size.y]]) {
        const lp = map.containerPointToLayerPoint(p);
        if (lp.x < box.min.x || lp.y < box.min.y || lp.x > box.max.x || lp.y > box.max.y) return false;
      }
      return true;
    },
    _animateZoom(e) { this._transform(e.center, e.zoom); },
    _onZoom() {
      if (!this._canvas || !this._topLeft || this._map._animatingZoom) return;
      this._transform(this._map.getCenter(), this._map.getZoom());
    },
    _transform(center, zoom) {
      const map = this._map;
      L.DomUtil.setTransform(this._canvas,
        map._latLngToNewLayerPoint(this._topLeft, zoom, center), map.getZoomScale(zoom, this._zoom));
    },
    _draw() {
      const map = this._map, c = this._canvas;
      if (!map || !c) return;
      const size = map.getSize();
      // O canvas vive no referencial das CAMADAS: cobre a caixa dos quatro
      // cantos da tela (girado, a tela é um losango ali) mais uma folga.
      const corners = [[0, 0], [size.x, 0], [0, size.y], [size.x, size.y]]
        .map((p) => map.containerPointToLayerPoint(p));
      const screen = L.bounds(corners);
      const pad = Math.round(Math.max(size.x, size.y) * PAD);
      const topLeft = screen.min.subtract([pad, pad]).floor();
      const cssW = Math.ceil(screen.max.x + pad) - topLeft.x, cssH = Math.ceil(screen.max.y + pad) - topLeft.y;
      let dpr = Math.min(MAX_DPR, window.devicePixelRatio || 1);
      if (cssW * cssH * dpr * dpr > MAX_CANVAS_PX) dpr = Math.sqrt(MAX_CANVAS_PX / (cssW * cssH));
      L.DomUtil.setPosition(c, topLeft);           // e zera a escala da animação
      this._topLeft = map.layerPointToLatLng(topLeft);
      this._zoom = map.getZoom();
      this._box = L.bounds(topLeft, topLeft.add([cssW, cssH]));
      const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr);
      if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
      c.style.width = `${cssW}px`; c.style.height = `${cssH}px`;
      const g = c.getContext('2d');
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, W, H);
      if (!st || !st.order) return;
      tick++;
      const { x, y, bw, bh, placed, slot, w, h, order } = st;
      const cell = CELL, cols = COLS, per = PER;
      // px de CSS por célula neste zoom; k = px do canvas por célula.
      const s = st.unitPx * 2 ** (this._zoom - MOSAIC_REF_ZOOM);
      const k = s * dpr;
      const o = topLeft.add(map.getPixelOrigin());          // px global do canto do canvas
      const ox = o.x * dpr, oy = o.y * dpr;
      const ux0 = o.x / s, uy0 = o.y / s, ux1 = (o.x + cssW) / s, uy1 = (o.y + cssH) / s;
      const longDev = st.longPx * 2 ** (this._zoom - MOSAIC_REF_ZOOM) * dpr;
      const useThumbs = longDev > cell * THUMB_FROM;
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = longDev < cell ? 'medium' : 'low';
      const vis = useThumbs ? [] : null;
      // Fotos de pé com o mapa girado: o pane gira o canvas em +rumo, então
      // cada foto é desenhada girada em −rumo em volta do próprio centro.
      const turn = uprightOn() ? -bearingRad() : 0;
      const cosT = Math.cos(turn), sinT = Math.sin(turn);
      const margin = turn ? 9 : 0;               // meia diagonal do bloco, em células
      // Na ordem do encaixe: é a ordem de empilhamento quando as fotos de pé
      // se sobrepõem (o hitTest percorre ao contrário).
      for (let q = 0, qn = st.cursor; q < qn; q++) {
        const i = order[q];
        if (!placed[i]) continue;
        const bx = x[i], by = y[i], wu = bw[i], hu = bh[i];
        if (bx + wu + margin <= ux0 || bx - margin >= ux1 || by + hu + margin <= uy0 || by - margin >= uy1) continue;
        let dx0, dy0, dw, dh;
        if (turn) {
          dw = Math.max(1, wu * k); dh = Math.max(1, hu * k);
          dx0 = -dw / 2; dy0 = -dh / 2;
          g.setTransform(cosT, sinT, -sinT, cosT, (bx + wu / 2) * k - ox, (by + hu / 2) * k - oy);
        } else {
          // Bordas arredondadas pro px do canvas: vizinhos dividem a mesma
          // borda, sem fresta de anti-aliasing entre as fotos.
          dx0 = Math.round(bx * k - ox); dy0 = Math.round(by * k - oy);
          dw = Math.max(1, Math.round((bx + wu) * k - ox) - dx0);
          dh = Math.max(1, Math.round((by + hu) * k - oy) - dy0);
        }
        const ab = wu / hu;                      // proporção do bloco
        const t = useThumbs ? thumbs.get(i) : null;
        if (vis) vis.push(i);
        if (t) {
          t.used = tick;
          drawCover(g, t.bmp, 0, 0, t.bmp.width, t.bmp.height, t.bmp.width / t.bmp.height, ab, dx0, dy0, dw, dh);
          continue;
        }
        const sl = slot[i];
        const sheet = sl >= 0 ? pages[(sl / per) | 0] : null;
        if (!sheet) continue;
        const si = sl % per;
        // A casa guarda a imagem ESTICADA; meio px de recuo pra interpolação
        // não puxar a casa vizinha.
        drawCover(g, sheet, (si % cols) * cell + 0.5, ((si / cols) | 0) * cell + 0.5, cell - 1, cell - 1,
          w[i] && h[i] ? w[i] / h[i] : ab, ab, dx0, dy0, dw, dh);
      }
      if (turn) g.setTransform(1, 0, 0, 1, 0, 0);
      if (vis) {
        let list = vis;
        if (list.length > THUMB_VISIBLE) {
          const cx = (ux0 + ux1) / 2, cy = (uy0 + uy1) / 2;
          const d = (i) => (x[i] + bw[i] / 2 - cx) ** 2 + (y[i] + bh[i] / 2 - cy) ** 2;
          list = list.map((i) => [d(i), i]).sort((a, b) => a[0] - b[0]).slice(0, THUMB_VISIBLE).map((p) => p[1]);
        }
        wantThumbs(list, THUMB_SIZES.find((v) => v >= longDev) || THUMB_SIZES[THUMB_SIZES.length - 1]);
      } else if (pending.size || queue.length) {
        wantThumbs([], 0);
      }
    },
  });

  // Desenha a fonte (de proporção `ai` DEPOIS de desesticada) cobrindo o
  // destino de proporção `ab`: o recorte é só o do arredondamento da grade.
  function drawCover(g, img, sx, sy, sw, sh, ai, ab, dx, dy, dw, dh) {
    if (ai > ab) {
      const cw = (sw * ab) / ai;
      g.drawImage(img, sx + (sw - cw) / 2, sy, cw, sh, dx, dy, dw, dh);
    } else {
      const ch = (sh * ai) / ab;
      g.drawImage(img, sx, sy + (sh - ch) / 2, sw, ch, dx, dy, dw, dh);
    }
  }

  const layer = new MosaicLayer({ pane: ctx.pane, opacity: 1 });

  return {
    layer,
    ready: () => ensureLoaded(),
    count: () => (st ? st.n : 0),
    redraw: () => layer.requestDraw(),
    /** Os ajustes (amostra, tamanho) mudaram: refaz o encaixe se for o caso. */
    applyParams,
    /** Mídia sob um ponto do mapa: { hash, index } ou null. */
    hitTest(latlng) {
      if (!st || !st.order) return null;
      const u = lngToUnit(latlng.lng, st.upw), v = latToUnit(latlng.lat, st.upw);
      const { x, y, bw, bh, placed, order } = st;
      const qn = st.cursor;
      const turn = uprightOn() ? bearingRad() : 0;
      if (turn) {
        // Fotos de pé num mapa girado se sobrepõem: vale a de cima — a última
        // desenhada. O deslocamento até o centro da foto é levado pro
        // referencial da tela (o mesmo giro do pane).
        const cosT = Math.cos(turn), sinT = Math.sin(turn);
        for (let q = qn - 1; q >= 0; q--) {
          const i = order[q];
          if (!placed[i]) continue;
          const dx = u - (x[i] + bw[i] / 2), dy = v - (y[i] + bh[i] / 2);
          if (Math.abs(dx * cosT - dy * sinT) <= bw[i] / 2 && Math.abs(dx * sinT + dy * cosT) <= bh[i] / 2) {
            return { hash: st.hash[i], index: i };
          }
        }
        return null;
      }
      for (let q = 0; q < qn; q++) {
        const i = order[q];
        if (placed[i] && u >= x[i] && v >= y[i] && u < x[i] + bw[i] && v < y[i] + bh[i]) {
          return { hash: st.hash[i], index: i };
        }
      }
      return null;
    },
    /** Pra testes e diagnóstico. */
    debug: () => ({ loaded: !!(st && st.order), n: st?.n || 0, sample: st?.order?.length || 0,
      done: st?.cursor || 0, atlas: nextSlot, pages: pages.filter(Boolean).length, paused,
      longPx: st?.longPx, thumbs: thumbs.size, thumbBytes, pending: pending.size }),
    /** Canto e tamanho do bloco de uma mídia, em células da grade — pros testes. */
    boundsOf(index) {
      if (!st || !st.order || !st.placed[index]) return null;
      return { x: st.x[index], y: st.y[index], w: st.bw[index], h: st.bh[index] };
    },
  };
}
