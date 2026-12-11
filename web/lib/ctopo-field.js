// Relevo colorido NO NAVEGADOR — os "campos" da Câmera Topográfica.
//
// Portado do cameratopo (AGPL-3.0, repo irmão): `field_tile` + `shade` do
// render.py e o decodificador/pintor do web/index.html de lá. O servidor manda
// os CAMPOS de cada tile (GET /field/{z}/{x}/{y}.png — elevação, declividade e
// máscara, sem cor nenhuma) e quem aplica a paleta é o aparelho: mudar a faixa
// de elevação, a declividade máxima, o γ ou os ciclos só REPINTA o que já foi
// baixado.
//
// O PNG do campo é RGB opaco, 256 × 512:
//   linhas 0–255    elevação (Terrarium, passo de 1/16 m):
//                   h = R·256 + G + B/256 − 32768
//   linhas 256–511  declividade em LOG: k = R·256 + G; k = 0 → s = 0, senão
//                   s = S0 · (1 + 2 %)^(k − 1) (m/m); B = máscara (255 = há
//                   dado, 0 = sem dado).
//
// CONTRATO com o render.py do cameratopo (`FIELD_VERSION`, `FIELD_SLOPE_S0`,
// `FIELD_SLOPE_REL`, a paleta `CMO_PHASE` e a conta do `shade`): mudou lá →
// muda aqui, junto com o `fv=` que o app.js manda na URL. Este arquivo não
// toca em DOM nem em rede (é o que deixa o `npm test` conferir a conta).

export const FIELD_VERSION = '1';          // = render.FIELD_VERSION
export const FIELD_SIZE = 256;             // lado do tile; o PNG tem 2× isso de altura
const FIELD_SLOPE_S0 = 1e-6;               // = render.FIELD_SLOPE_S0
const FIELD_SLOPE_LN = Math.log1p(0.02);   // = log1p(render.FIELD_SLOPE_REL)
const N = FIELD_SIZE * FIELD_SIZE;

// cmocean.phase em 17 âncoras RGB (a primeira e a última são iguais: a paleta
// é cíclica, repetir a faixa não deixa emenda). Dado, não cor de interface.
export const CMO_PHASE = [
  [168, 120, 13], [190, 104, 40], [207, 86, 67], [219, 64, 102], [223, 42, 147], [213, 41, 196],
  [192, 65, 229], [162, 92, 243], [125, 115, 240], [82, 133, 220], [44, 144, 188], [25, 149, 156],
  [12, 152, 124], [36, 154, 82], [94, 148, 32], [139, 134, 13], [168, 120, 13],
];
const PAL = new Float64Array(CMO_PHASE.flat());
const PAL_STEPS = CMO_PHASE.length - 1;

// Declividade (m/m) de um código do campo.
export function slopeOfCode(k) {
  return k > 0 ? FIELD_SLOPE_S0 * Math.exp((k - 1) * FIELD_SLOPE_LN) : 0;
}

// Bytes RGBA do PNG (256 × 512, na ordem do getImageData) → o que basta
// guardar pra repintar: elevação (NaN = sem dado) e o código da declividade.
// ~384 KB por tile.
export function decodeField(rgba) {
  if (rgba.length !== N * 2 * 4) throw new Error('campo do relevo com tamanho inesperado');
  const elev = new Float32Array(N), code = new Uint16Array(N);
  for (let i = 0, j = 0, jb = N * 4; i < N; i++, j += 4, jb += 4) {
    elev[i] = rgba[jb + 2] > 127 ? rgba[j] * 256 + rgba[j + 1] + rgba[j + 2] / 256 - 32768 : NaN;
    code[i] = rgba[jb] * 256 + rgba[jb + 1];
  }
  return { elev, code };
}

// Estado da pintura, com os MESMOS limites do servidor (`_resolve_params` +
// `shade`). `slopeMax` em m/m. `lut[k]` = fator de declividade do código k: a
// potência de γ sai do laço por pixel (65 536 entradas, ~2 ms por mudança).
export function makePaint({ elevMin, elevMax, slopeMax, gamma, cycles }) {
  const emax = elevMax > elevMin ? elevMax : elevMin + 1;
  const g = Math.min(16, Math.max(0.0625, gamma || 1.2));
  const inv = 1 / Math.max(0.05, g);
  const smax = Math.max(1e-9, slopeMax);
  const lut = new Float32Array(65536);
  lut[0] = 1;
  for (let k = 1; k < 65536; k++) {
    lut[k] = 1 - Math.pow(Math.min(1, slopeOfCode(k) / smax), inv);
  }
  return {
    emin: elevMin,
    span: emax - elevMin,
    cycles: Math.min(16, Math.max(1, Math.trunc(cycles) || 1)),
    lut,
  };
}

// = render.shade(): paleta cíclica × (1 − (s/smax)^(1/γ)), truncando pra
// inteiro como o astype(uint8) do numpy. `out` = RGBA de 256 × 256 (o `data`
// de um ImageData). Sem dado → transparente.
export function paintField(field, paint, out) {
  const { elev, code } = field;
  const { emin, span, cycles, lut } = paint;
  for (let i = 0, j = 0; i < N; i++, j += 4) {
    const h = elev[i];
    if (h !== h) { out[j] = out[j + 1] = out[j + 2] = out[j + 3] = 0; continue; }
    let t = (h - emin) / span;
    t = (t < 0 ? 0 : t > 1 ? 1 : t) * cycles;
    t -= Math.floor(t);
    const ff = t * PAL_STEPS;
    let k = Math.floor(ff);
    if (k > PAL_STEPS - 1) k = PAL_STEPS - 1;
    const fr = ff - k, a = k * 3, fac = lut[code[i]];
    out[j]     = (PAL[a]     + (PAL[a + 3] - PAL[a])     * fr) * fac | 0;
    out[j + 1] = (PAL[a + 1] + (PAL[a + 4] - PAL[a + 1]) * fr) * fac | 0;
    out[j + 2] = (PAL[a + 2] + (PAL[a + 5] - PAL[a + 2]) * fr) * fac | 0;
    out[j + 3] = 255;
  }
}

// Os números crus da faixa → os que valem, com o arredondamento da página do
// cameratopo (elevação a cada 5 m, declividade a cada 1 %, teto de 120 % — o
// do servidor). `slopeMax` entra e sai em m/m. null se faltar número.
export function roundRange(raw) {
  if (!raw || ![raw.elevMin, raw.elevMax, raw.slopeMax].every(Number.isFinite)) return null;
  const elevMin = Math.round(raw.elevMin / 5) * 5;
  const elevMax = Math.max(elevMin + 5, Math.round(raw.elevMax / 5) * 5);
  const slopePct = Math.max(1, Math.min(120, Math.round(raw.slopeMax * 100)));
  return { elevMin, elevMax, slopeMax: slopePct / 100 };
}

// Reserva pra quando o /stats do servidor não responde (sem rede, com os
// tiles vindos do cache): a faixa sai dos campos que já estão na tela, pelos
// mesmos percentis de lá — elevação p5 e p80, declividade p98. Não é idêntica
// à do servidor (ele mede a declividade na resolução nativa; aqui é a do
// tile), mas segue a tela. `step` = 1 amostra a cada `step` px em cada eixo.
// Devolve os números crus (passe por roundRange), ou null sem dado bastante.
export function estimateRange(fields, step = 4) {
  const elevs = [];
  const hist = new Uint32Array(65536);
  for (const f of fields) {
    for (let y = 0; y < FIELD_SIZE; y += step) {
      for (let i = y * FIELD_SIZE, end = i + FIELD_SIZE; i < end; i += step) {
        const h = f.elev[i];
        if (h !== h) continue;
        elevs.push(h);
        hist[f.code[i]]++;
      }
    }
  }
  const n = elevs.length;
  if (n < 64) return null;
  const sorted = Float32Array.from(elevs).sort();
  const at = (p) => sorted[Math.min(n - 1, Math.floor(p * (n - 1)))];
  let k = 0;
  for (let seen = 0, want = 0.98 * n; k < 65535; k++) {
    seen += hist[k];
    if (seen >= want) break;
  }
  return { elevMin: at(0.05), elevMax: at(0.80), slopeMax: slopeOfCode(k) };
}
