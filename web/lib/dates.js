// Pedal Hidrográfico — datas na tela: a família única do app e da galeria.
// Módulo próprio (e não um nome novo no utils.js) porque o .js fica até 4 h no
// cache da Cloudflare: app.js novo + utils.js velho = erro de import, app morto.
// Nome novo aqui: as páginas passam a importar com ?api=N (ver utils.js).

// ── Datas: UMA família ──────────────────────────────────────────────────────
// Curta: "qua, 11 nov 2026 · 20h". Longa (a da Memória): "quarta-feira, 11 de
// novembro de 2026 · 20h00". ISO fica só em exportações e nomes de arquivo.
// A hora é sempre a de São Paulo — os passeios acontecem lá, onde quer que o
// navegador esteja.
const _DATE_WD = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
const _DATE_MO = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
const _SP_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', hourCycle: 'h23', weekday: 'short',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});
const _EN_WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
// Aceita 'YYYY-MM-DD' (só o dia: sem hora), um xsd:dateTime ou ms.
export function dateParts(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'string') {
    const m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      return { y: +m[1], mo: +m[2], d: +m[3], h: null, mi: null,
        wd: new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).getUTCDay() };
    }
  }
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) return null;
  const o = {};
  for (const part of _SP_PARTS.formatToParts(new Date(t))) o[part.type] = part.value;
  return { y: +o.year, mo: +o.month, d: +o.day, wd: _EN_WD[o.weekday] ?? 0, h: +o.hour, mi: +o.minute };
}
export function fmtHour(p) {
  if (!p || p.h == null) return '';
  return p.mi ? `${p.h}h${String(p.mi).padStart(2, '0')}` : `${p.h}h`;
}
export function fmtDateShort(v, { weekday = true, time = true, year = true } = {}) {
  const p = dateParts(v);
  if (!p) return '';
  const day = `${weekday ? `${_DATE_WD[p.wd]}, ` : ''}${p.d} ${_DATE_MO[p.mo - 1]}${year ? ` ${p.y}` : ''}`;
  const hour = time ? fmtHour(p) : '';
  return hour ? `${day} · ${hour}` : day;
}
export const fmtTimeShort = (v) => fmtHour(dateParts(v));
