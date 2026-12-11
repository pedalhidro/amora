// Mosaico de fotos — a camada do mapa. import() do app.js quando a camada é
// ligada pela primeira vez.
//
// Toda mídia do acervo (fotos e as miniaturas dos vídeos) vira um bloco
// pequeno preso ao chão, na proporção dela, encostado nos vizinhos. Não há
// backend: a lista e as FOLHAS de miniaturas são arquivos estáticos assados
// por `scripts/build-mosaic.py --layer` (ver o cabeçalho dele) e publicados em
// `baseUrl`; ONDE cada bloco fica é decidido aqui, a cada carga
// (lib/mosaic-layout.js — no worker lib/mosaic-worker.js quando dá).
//
// Desenho: UM canvas no pane da camada (gira e dá zoom com o mapa, como o
// PackedLinesLayer do app.js). De longe cada bloco sai da folha (casa de 32 px,
// 11 imagens pro acervo inteiro); quando o bloco passa de ~40 px de tela, as
// mídias mais perto do centro trocam pela `thumb.jpg` de verdade, buscada sob
// demanda e guardada num LRU com orçamento em bytes.
//
// Nada aqui é clicável por DOM (o canvas é pointer-events: none, pra não
// engolir o arraste nem as camadas de baixo): o app.js pergunta `hitTest` no
// clique do mapa.
import {
  MOSAIC_REF_ZOOM, MOSAIC_LONG_PX, MOSAIC_UNIT_PX,
  prepareMosaic, layoutMosaic, lngToUnit, latToUnit,
} from './mosaic-layout.js';

const MAX_DPR = 2;               // acima disso o canvas custa 9× a área e ninguém vê
const MAX_CANVAS_PX = 12e6;      // teto do backing store (o Safari do iPhone corta em ~16,7 MP)
const PAD = 0.2;                 // folga do canvas em volta da tela, pro arraste não mostrar borda
const THUMB_FROM = 1.25;         // troca pela thumb.jpg quando o bloco passa de 1,25× a casa
const THUMB_SIZES = [64, 128, 256];
const THUMB_PARALLEL = 6;
const THUMB_RETRY_MS = 60000;
const SHEET_PARALLEL = 4;
const RELEASE_MS = 30000;        // camada desligada: solta as imagens depois disto
const HASH_RE = /^[0-9a-f]{8,32}$/;

async function decode(blob, opts) {
  if (opts) {
    try { return await createImageBitmap(blob, opts); } catch { /* sem opções de redimensionar */ }
  }
  return createImageBitmap(blob);
}

/**
 * ctx: {
 *   map, pane,               — mapa Leaflet e o nome do pane da camada
 *   baseUrl,                 — onde estão index.json e as folhas (termina em /)
 *   routes(): Promise<Map>,  — IRI do passeio → [[lat, lng], …] (resolve quando as rotas carregaram)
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

  let st = null;            // { n, hash, w, h, slot, thumbUrl, bw, bh, x, y, placed, cell, cols, per, pages }
  let loading = null;
  let lastReload = 0;
  let sheets = [];          // ImageBitmap | null por folha
  let sheetBusy = new Set();
  let sheetGen = 0;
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

  // ── carga ────────────────────────────────────────────────────────────────
  async function fetchIndex() {
    const res = await fetch(`${ctx.baseUrl}index.json`, { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const idx = await res.json();
    if (idx?.v !== 1 || !Array.isArray(idx.media) || !Array.isArray(idx.pages)
        || !(idx.cell > 0) || !(idx.cols > 0) || !(idx.per > 0)) throw new Error('índice do mosaico em formato desconhecido');
    return idx;
  }

  function runLayout(prep) {
    const input = { n: prep.n, ax: prep.ax, ay: prep.ay, bw: prep.bw, bh: prep.bh, order: prep.order };
    return new Promise((resolve) => {
      let done = false, w = null, timer = 0;
      const finish = (out) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { w?.terminate(); } catch { /* já foi */ }
        resolve(out || layoutMosaic(input));
      };
      try {
        w = new Worker(new URL('./mosaic-worker.js', import.meta.url), { type: 'module' });
      } catch { finish(null); return; }
      timer = setTimeout(() => finish(null), 30000);
      w.onmessage = (ev) => finish(ev.data?.out || null);
      w.onerror = () => finish(null);
      w.postMessage({ id: 1, input });
    });
  }

  async function load() {
    const [idx, routes] = await Promise.all([fetchIndex(), ctx.routes()]);
    const tours = Array.isArray(idx.tours) ? idx.tours : [];
    const rows = idx.media.filter((r) => Array.isArray(r) && HASH_RE.test(r[0]));
    const n = rows.length;
    const items = new Array(n);
    const hash = new Array(n), thumbUrl = new Array(n);
    const w = new Uint16Array(n), h = new Uint16Array(n), slot = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      hash[i] = r[0];
      w[i] = r[2] > 0 ? r[2] : 0; h[i] = r[3] > 0 ? r[3] : 0;
      slot[i] = Number.isInteger(r[4]) ? r[4] : -1;
      if (r[1]) {
        // Miniatura de vídeo: literal livre do catálogo — por segmento, sem "..".
        const name = typeof r[8] === 'string' && !r[8].includes('..') && !r[8].startsWith('/') ? r[8] : '';
        thumbUrl[i] = name ? `clips/${name.split('/').map(encodeURIComponent).join('/')}` : '';
      } else {
        thumbUrl[i] = `photos/${r[0]}/thumb.jpg`;
      }
      items[i] = { hash: r[0], w: w[i], h: h[i], lat: r[6], lng: r[7], tour: r[5] >= 0 ? tours[r[5]] : null };
    }
    const prep = prepareMosaic(items, routes);
    // As folhas começam a baixar enquanto o encaixe roda.
    const next = { n, hash, w, h, slot, thumbUrl, bw: prep.bw, bh: prep.bh,
      x: null, y: null, placed: null, cell: idx.cell, cols: idx.cols, per: idx.per,
      pages: idx.pages.map((k) => (typeof k === 'string' && /^[0-9a-f]{16}$/.test(k) ? k : null)) };
    dropImages();
    sheets = new Array(next.pages.length).fill(null);
    const gen = ++sheetGen;
    loadSheets(next, gen);
    const out = await runLayout(prep);
    next.x = out.x; next.y = out.y; next.placed = out.placed;
    st = next;
    layer.requestDraw();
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

  // Folha que sumiu (404): o índice que temos é de uma rodada anterior — pede
  // de novo, no máximo uma vez por minuto.
  function reloadSoon() {
    if (Date.now() - lastReload < 60000) return;
    lastReload = Date.now();
    loading = null;
    ensureLoaded().catch(() => {});
  }

  function loadSheets(target, gen) {
    let next = 0, active = 0;
    const pump = () => {
      while (active < SHEET_PARALLEL && next < target.pages.length) {
        const pi = next++;
        const k = target.pages[pi];
        if (!k) continue;
        active++;
        sheetBusy.add(pi);
        fetch(`${ctx.baseUrl}${k}.jpg`)
          .then((res) => {
            if (res.status === 404) reloadSoon();
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            return res.blob();
          })
          .then((blob) => decode(blob))
          .then((bmp) => {
            if (gen !== sheetGen) { bmp.close?.(); return; }
            sheets[pi] = bmp;
            layer.requestDraw();
          })
          .catch((err) => console.warn(`[mosaico] folha ${k}:`, err))
          .finally(() => { active--; sheetBusy.delete(pi); if (gen === sheetGen) pump(); });
      }
    };
    pump();
  }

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
  function dropImages() {
    dropThumbs();
    sheetGen++;
    for (const bmp of sheets) bmp?.close?.();
    sheets = []; sheetBusy = new Set();
  }

  // ── a camada ─────────────────────────────────────────────────────────────
  const MosaicLayer = L.Layer.extend({
    onAdd() {
      clearTimeout(releaseTimer);
      // leaflet-zoom-animated: pega a transição de transform do CSS do Leaflet.
      this._canvas = L.DomUtil.create('canvas', 'leaflet-zoom-animated mosaic-canvas');
      this._canvas.style.pointerEvents = 'none';
      this._canvas.style.opacity = this.options.opacity ?? 1;
      this.getPane().appendChild(this._canvas);
      if (st && sheets.length === 0) {
        // Voltou depois de soltar as imagens: as folhas saem do cache.
        sheets = new Array(st.pages.length).fill(null);
        loadSheets(st, ++sheetGen);
      }
      ensureLoaded().catch(() => {});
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
      if (!st || !st.x) return;
      tick++;
      const { n, x, y, bw, bh, placed, slot, w, h, cell, cols, per } = st;
      // px de CSS por célula neste zoom; k = px do canvas por célula.
      const s = MOSAIC_UNIT_PX * 2 ** (this._zoom - MOSAIC_REF_ZOOM);
      const k = s * dpr;
      const o = topLeft.add(map.getPixelOrigin());          // px global do canto do canvas
      const ox = o.x * dpr, oy = o.y * dpr;
      const ux0 = o.x / s, uy0 = o.y / s, ux1 = (o.x + cssW) / s, uy1 = (o.y + cssH) / s;
      const longDev = MOSAIC_LONG_PX * 2 ** (this._zoom - MOSAIC_REF_ZOOM) * dpr;
      const useThumbs = longDev > cell * THUMB_FROM;
      g.imageSmoothingEnabled = true;
      g.imageSmoothingQuality = longDev < cell ? 'medium' : 'low';
      const vis = useThumbs ? [] : null;
      // Fotos de pé com o mapa girado: o pane gira o canvas em +rumo, então
      // cada foto é desenhada girada em −rumo em volta do próprio centro.
      const turn = uprightOn() ? -bearingRad() : 0;
      const cosT = Math.cos(turn), sinT = Math.sin(turn);
      const margin = turn ? 9 : 0;               // meia diagonal do bloco, em células
      for (let i = 0; i < n; i++) {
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
        const sheet = sl >= 0 ? sheets[(sl / per) | 0] : null;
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
    /** Mídia sob um ponto do mapa: { hash, index } ou null. */
    hitTest(latlng) {
      if (!st || !st.x) return null;
      const u = lngToUnit(latlng.lng), v = latToUnit(latlng.lat);
      const { n, x, y, bw, bh, placed } = st;
      const turn = uprightOn() ? bearingRad() : 0;
      if (turn) {
        // Fotos de pé num mapa girado se sobrepõem: vale a de cima — a última
        // desenhada. O deslocamento até o centro da foto é levado pro
        // referencial da tela (o mesmo giro do pane).
        const cosT = Math.cos(turn), sinT = Math.sin(turn);
        for (let i = n - 1; i >= 0; i--) {
          if (!placed[i]) continue;
          const dx = u - (x[i] + bw[i] / 2), dy = v - (y[i] + bh[i] / 2);
          if (Math.abs(dx * cosT - dy * sinT) <= bw[i] / 2 && Math.abs(dx * sinT + dy * cosT) <= bh[i] / 2) {
            return { hash: st.hash[i], index: i };
          }
        }
        return null;
      }
      for (let i = 0; i < n; i++) {
        if (placed[i] && u >= x[i] && v >= y[i] && u < x[i] + bw[i] && v < y[i] + bh[i]) {
          return { hash: st.hash[i], index: i };
        }
      }
      return null;
    },
    /** Pra testes e diagnóstico. */
    debug: () => ({ loaded: !!(st && st.x), n: st?.n || 0, sheets: sheets.filter(Boolean).length,
      thumbs: thumbs.size, thumbBytes, pending: pending.size }),
    /** Canto e tamanho do bloco de uma mídia, em células da grade — pros testes. */
    boundsOf(index) {
      if (!st || !st.x || !st.placed[index]) return null;
      return { x: st.x[index], y: st.y[index], w: st.bw[index], h: st.bh[index] };
    },
  };
}
