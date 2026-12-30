// ============================================================================
// collage.js — a colagem 9:16 do fim do envio (/subir e formulário completo).
//
// As fotos ocupam a imagem INTEIRA (1080×1920), de borda a borda: fileiras
// justificadas pela proporção de cada foto, com o corte mais uniforme possível.
// Por cima, dentro da área segura do story do Instagram (que cobre ~250 px no
// topo e ~340 px embaixo), uma etiqueta com o passeio e um QR code que abre as
// fotos do passeio. A parte de cima do arquivo é pura (test/collage.test.mjs).
// ============================================================================
export const COLLAGE_W = 1080, COLLAGE_H = 1920;
export const SAFE_TOP = 270, SAFE_BOTTOM = 1570;
const PAD = 48, GAP = 4;
const MONO = "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace";

// Panorama e tira vertical não mandam na fileira: levam mais corte.
const tame = (v) => Math.min(1.9, Math.max(0.55, Number.isFinite(v) && v > 0 ? v : 1));

// n proporções (largura/altura) → n retângulos que cobrem [0,W]×[0,H] sem
// sobra, na ordem dada. Pra cada número de fileiras plausível, a partição
// (programação dinâmica) que deixa as alturas naturais mais parecidas com
// H/fileiras; vence a que pede menos corte. As alturas são então esticadas
// juntas até somar H — é daí, e só daí, que vem o corte (cover) das fotos.
export function justifiedRows(aspects, W, H, gap = GAP) {
  const n = aspects.length;
  if (!n) return [];
  const a = aspects.map(tame);
  const sum = [0];
  for (const v of a) sum.push(sum[sum.length - 1] + v);
  const ideal = Math.sqrt((sum[n] * H) / W);
  const rMin = Math.max(1, Math.floor(ideal * 0.6)), rMax = Math.min(n, Math.ceil(ideal * 1.5));
  let best = null;
  for (let r = Math.min(rMin, rMax); r <= rMax; r++) {
    const target = H / r;
    const cost = (i, j) => Math.log(W / (sum[j] - sum[i]) / target) ** 2;
    // d[j] = menor custo de pôr as j primeiras fotos em k fileiras
    let d = Array.from({ length: n + 1 }, (_, j) => (j ? cost(0, j) : Infinity));
    const from = [null, new Array(n + 1).fill(0)];
    for (let k = 2; k <= r; k++) {
      const nd = new Array(n + 1).fill(Infinity), nf = new Array(n + 1).fill(0);
      for (let j = k; j <= n; j++) {
        for (let i = k - 1; i < j; i++) {
          const c = d[i] + cost(i, j);
          if (c < nd[j]) { nd[j] = c; nf[j] = i; }
        }
      }
      d = nd; from.push(nf);
    }
    const cuts = [n];
    for (let k = r, j = n; k >= 1; k--) { j = from[k][j]; cuts.unshift(j); }
    const heights = cuts.slice(1).map((j, k) => W / (sum[j] - sum[cuts[k]]));
    const total = heights.reduce((s, h) => s + h, 0);
    const score = Math.abs(Math.log(H / total)) + Math.sqrt(d[n] / r) * 0.5;
    if (!best || score < best.score) best = { score, cuts, heights, total };
  }
  // Bordas arredondadas uma vez só e compartilhadas pelos vizinhos: sem fresta.
  const cells = [];
  const rows = best.heights.length, usableH = H - gap * (rows - 1);
  let acc = 0;
  for (let k = 0; k < rows; k++) {
    const y0 = Math.round((acc / best.total) * usableH) + gap * k;
    acc += best.heights[k];
    const y1 = Math.round((acc / best.total) * usableH) + gap * k;
    const i0 = best.cuts[k], i1 = best.cuts[k + 1];
    const usableW = W - gap * (i1 - i0 - 1), w = sum[i1] - sum[i0];
    for (let i = i0; i < i1; i++) {
      const x0 = Math.round(((sum[i] - sum[i0]) / w) * usableW) + gap * (i - i0);
      const x1 = Math.round(((sum[i + 1] - sum[i0]) / w) * usableW) + gap * (i - i0);
      cells.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
    }
  }
  return cells;
}

// Um lado da etiqueta: as fotos `aspects` (na ordem, da borda da imagem pra ela)
// em `visible` px de altura, com a última fileira indo mais `behind` px por trás
// da etiqueta. `k` = quantas fotos nessa fileira (null = a que sair): poucas, e
// ela fica alta, com a maior parte pra fora. y conta da borda da imagem. null se
// não cabe.
function sideCells(aspects, k, visible, behind, W, gap) {
  const n = aspects.length;
  if (k == null) {
    const cells = justifiedRows(aspects, W, visible, gap), lastY = Math.max(...cells.map((c) => c.y));
    for (const c of cells) if (c.y === lastY) c.h += behind;
    return cells;
  }
  if (k >= n) return null;
  const near = aspects.slice(n - k).map(tame), sum = near.reduce((s, a) => s + a, 0);
  const h = Math.round(Math.min(W / sum, visible * 0.75 + behind)), rest = visible - (h - behind) - gap;
  if (h <= behind || rest < 60) return null;
  let acc = 0;
  const usable = W - gap * (k - 1);
  return [...justifiedRows(aspects.slice(0, n - k), W, rest, gap), ...near.map((a, i) => {
    const x0 = Math.round((acc / sum) * usable) + gap * i;
    acc += a;
    return { x: x0, y: rest + gap, w: Math.round((acc / sum) * usable) + gap * i - x0, h };
  })];
}
// As fotos divididas em volta da etiqueta, `nBelow` embaixo: todas as
// combinações dos dois lados. O de baixo é o de cima de ponta-cabeça.
function splitOptions(aspects, nBelow, label, W, H, gap) {
  const n = aspects.length, mid = Math.round((label.top + label.bottom) / 2);
  const rows = [null, 1, 2, 3];
  const ups = rows.map((k) => sideCells(aspects.slice(0, n - nBelow), k, label.top, mid - label.top, W, gap));
  const downs = rows.map((k) => sideCells(aspects.slice(n - nBelow).reverse(), k, H - label.bottom, label.bottom - mid - gap, W, gap)
    ?.map((c) => ({ x: W - c.x - c.w, y: H - c.y - c.h, w: c.w, h: c.h })).reverse());
  return ups.flatMap((u) => (u ? downs.filter(Boolean).map((d) => [...u, ...d]) : []));
}
// Quanto de uma foto se vê na célula `c`: o que sobra do corte (cover) vezes a
// parte da célula que a etiqueta não cobre.
export function uncovered(c, label) {
  const ox = Math.max(0, Math.min(c.x + c.w, label.x + label.w) - Math.max(c.x, label.x));
  const oy = Math.max(0, Math.min(c.y + c.h, label.bottom) - Math.max(c.y, label.top));
  return 1 - (ox * oy) / (c.w * c.h);
}
function shown(aspect, c, label) {
  const a = Number.isFinite(aspect) && aspect > 0 ? aspect : 1, r = (c.w / c.h) / a;
  return Math.min(r, 1 / r) * uncovered(c, label);
}
// As células da colagem, sabendo que a etiqueta (x, w, top, bottom) cobre um
// pedaço da imagem. Candidatos: a imagem inteira numa grade só, ou as fotos
// divididas em volta da etiqueta. Vence o que mostra mais — na média e, com o
// mesmo peso, na foto que se sai pior (senão uma fileira some atrás dela).
export function collageCells(aspects, label, W = COLLAGE_W, H = COLLAGE_H, gap = GAP) {
  const n = aspects.length, below = H - label.bottom;
  const options = [justifiedRows(aspects, W, H, gap)];
  const fair = Math.round((n * below) / (label.top + below)), span = n > 30 ? 1 : 3;
  for (let k = Math.max(1, fair - span); k <= Math.min(n - 1, fair + span); k++) {
    options.push(...splitOptions(aspects, k, label, W, H, gap));
  }
  let best = null;
  for (const cells of options) {
    const q = cells.map((c, i) => shown(aspects[i], c, label));
    const score = q.reduce((s, v) => s + v, 0) / n + Math.min(...q);
    if (!best || score > best.score) best = { score, cells };
  }
  return best ? best.cells : [];
}

// Quebra o texto em até `max` linhas; o que não couber vira "…". `measure`
// devolve a largura em px.
export function wrapText(text, maxW, max, measure) {
  const fit = (t) => {
    if (measure(t) <= maxW) return t;
    let s = t;
    while (s.length > 1 && measure(s.trimEnd() + '…') > maxW) s = s.slice(0, -1);
    return s.trimEnd() + '…';
  };
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  const lines = [];
  while (words.length && lines.length < max) {
    if (lines.length === max - 1) { lines.push(fit(words.join(' '))); break; }
    let line = words.shift();
    while (words.length && measure(`${line} ${words[0]}`) <= maxW) line += ` ${words.shift()}`;
    lines.push(fit(line));
  }
  return lines;
}

// ── Daqui pra baixo, navegador ───────────────────────────────────────────────
// qrcode.js é um script clássico (publica a global `qrcode`), carregado só aqui.
let _qrP = null;
function loadQr() {
  return _qrP ||= (window.qrcode ? Promise.resolve() : new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = './lib/qrcode.js'; s.onload = resolve; s.onerror = () => reject(new Error('qrcode.js não carregou'));
    document.head.appendChild(s);
  })).then(() => window.qrcode, (e) => { _qrP = null; throw e; });
}

// O QR desenhado com módulos de px inteiros (nada de borda borrada: a colagem
// ainda vira JPEG e passa pelo WhatsApp), margem branca de 4 módulos incluída.
function drawQr(ctx, qr, right, cy, maxSide) {
  const n = qr.getModuleCount(), px = Math.max(3, Math.floor(maxSide / (n + 8)));
  const side = px * (n + 8), x = right - side, y = Math.round(cy - side / 2);
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, y, side, side, 14) : ctx.rect(x, y, side, side); ctx.fill();
  ctx.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (qr.isDark(r, c)) ctx.fillRect(x + (c + 4) * px, y + (r + 4) * px, px, px);
  }
  return side;
}
function drawCover(ctx, src, c) {
  const sw = src.naturalWidth || src.width, sh = src.naturalHeight || src.height;
  const k = Math.max(c.w / sw, c.h / sh), w = c.w / k, h = c.h / k;
  ctx.drawImage(src, (sw - w) / 2, (sh - h) / 2, w, h, c.x, c.y, c.w, c.h);
}
// No meio da parte da célula que a etiqueta não cobre.
function drawPlay(ctx, c, label) {
  const above = Math.max(0, label.top - c.y), below = Math.max(0, c.y + c.h - label.bottom);
  const free = c.y + c.h <= label.top || c.y >= label.bottom ? [c.y, c.h]
    : above >= below ? [c.y, above] : [label.bottom, below];
  const r = Math.max(20, Math.min(c.w, free[1]) * 0.1), cx = c.x + c.w / 2, cy = free[0] + free[1] / 2;
  ctx.fillStyle = 'rgba(16,24,32,.75)';
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.beginPath(); ctx.moveTo(cx - r * .35, cy - r * .5); ctx.lineTo(cx + r * .55, cy); ctx.lineTo(cx - r * .35, cy + r * .5); ctx.closePath(); ctx.fill();
}

// photos: [{ aspect, video, load: async (célula) => imagem desenhável | null }]
//   — carregadas UMA por vez e fechadas logo (o iPhone não tem memória pra
//   todas decodificadas juntas).
// title/sub: o passeio e a linha de detalhes. url: pra onde o QR leva;
// urlHint: o que a pessoa encontra lá.
// Devolve o canvas (quem chama encoda e zera width/height).
export async function drawCollage({ photos, title, sub, url, urlHint }) {
  let qr = null;
  try {
    const make = await loadQr();
    qr = make(0, 'M'); qr.addData(url); qr.make();
  } catch (e) { qr = null; console.warn('colagem sem QR:', e); }
  try { await Promise.all([document.fonts.load(`600 44px ${MONO}`), document.fonts.load(`400 26px ${MONO}`)]); } catch (_) {}
  const cv = document.createElement('canvas');
  cv.width = COLLAGE_W; cv.height = COLLAGE_H;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#101820'; ctx.fillRect(0, 0, COLLAGE_W, COLLAGE_H);

  const label = { x: PAD, w: COLLAGE_W - 2 * PAD, h: 336, bottom: SAFE_BOTTOM };
  label.top = label.bottom - label.h;
  const cells = collageCells(photos.map((p) => p.aspect), label);
  for (let i = 0; i < photos.length; i++) {
    const c = cells[i];
    let src = null;
    try { src = await photos[i].load(c); } catch (_) { /* ilegível: fica o fundo */ }
    if (src) {
      try { drawCover(ctx, src, c); } catch (_) {}
      try { src.close?.(); } catch (_) {}
    } else { ctx.fillStyle = '#1f2a36'; ctx.fillRect(c.x, c.y, c.w, c.h); }
    if (photos[i].video) drawPlay(ctx, c, label);
  }

  // Etiqueta
  ctx.fillStyle = 'rgba(16,24,32,.88)';
  ctx.beginPath();
  ctx.roundRect ? ctx.roundRect(label.x, label.top, label.w, label.h, 28) : ctx.rect(label.x, label.top, label.w, label.h);
  ctx.fill();
  const inset = 24;
  const qrSide = qr ? drawQr(ctx, qr, label.x + label.w - inset, label.top + label.h / 2, label.h - 2 * inset) : 0;
  const tx = label.x + 32, tw = label.w - 32 - inset - (qrSide ? qrSide + 28 : 8);
  const font = (w, px) => { ctx.font = `${w} ${px}px ${MONO}`; };
  const measure = (t) => ctx.measureText(t).width;
  ctx.textBaseline = 'top'; ctx.textAlign = 'left';
  let y = label.top + 32;
  ctx.fillStyle = '#ff8c2e'; font(600, 30); ctx.fillText('Pedal Hidrográfico', tx, y); y += 48;
  ctx.fillStyle = '#fafbfc'; font(600, 38);
  for (const line of wrapText(title, tw, 2, measure)) { ctx.fillText(line, tx, y); y += 46; }
  y += 10;
  ctx.fillStyle = '#c6ced6'; font(400, 24);
  ctx.fillText(wrapText(sub, tw, 1, measure)[0] || '', tx, y);
  // Pé da etiqueta: o que o QR abre e o endereço, pra quem prefere digitar.
  const foot = label.bottom - 32;
  ctx.fillStyle = '#ff8c2e'; font(600, 24);
  ctx.fillText(wrapText(urlHint, tw, 1, measure)[0] || '', tx, foot - 52);
  ctx.fillStyle = '#c6ced6';
  const bare = url.replace(/^https?:\/\//, '');
  let px = 22; font(400, px);
  while (px > 17 && measure(bare) > tw) font(400, --px);
  ctx.fillText(wrapText(bare, tw, 1, measure)[0] || '', tx, foot - 22);
  return cv;
}
