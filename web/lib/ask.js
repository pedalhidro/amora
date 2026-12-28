// Pergunta dentro da página, no lugar do confirm() do navegador (que mostra o
// endereço do site, tem botões "OK/Cancelar" sem contexto e, no iPhone, pode ser
// silenciado). É o confirmSheet do app.js para as páginas fora do mapa: o título
// diz o que vai acontecer e o botão leva o verbo. Esc e toque fora = não.
// Exceção: perguntas síncronas por contrato (fechar um form no meio) seguem no
// confirm(). Arquivo próprio, e não mais um nome no utils.js: assim uma página
// nova nunca encontra uma versão velha dele no cache.
const CSS = `
.ask { box-sizing: border-box; width: min(26rem, calc(100vw - 24px)); margin: auto; padding: 20px;
  border: 0; border-radius: var(--ui-radius-sheet); background: var(--ui-surface-panel);
  color: var(--ui-content-primary); font: 400 var(--ui-text-body)/1.45 var(--ui-font-text);
  box-shadow: var(--ui-shadow-elevated); }
.ask::backdrop { background: var(--ui-surface-scrim); }
.ask h2 { margin: 0; font: 600 var(--ui-text-lead)/1.25 var(--ui-font-display); color: inherit; }
.ask p { margin: 8px 0 0; }
.ask p[hidden], .ask button[hidden] { display: none; }
.ask-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 18px; }
.ask-actions button { min-height: 44px; margin: 0; padding: 8px 18px; cursor: pointer; border-radius: var(--ui-radius-control);
  border: 1px solid var(--ui-accent-default); font: 600 var(--ui-text-body)/1.2 var(--ui-font-text); }
.ask-no { background: transparent; color: var(--ui-accent-default); }
.ask-yes { background: var(--ui-accent-default); color: var(--ui-content-on-color); }
.ask-yes.is-danger { background: var(--ui-status-error); border-color: var(--ui-status-error); }
@media (max-width: 480px) { .ask { margin-bottom: calc(12px + env(safe-area-inset-bottom, 0px)); } .ask-actions button { flex: 1; } }
`;

let box = null;
let answer = null;

function build() {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);
  box = document.createElement('dialog');
  box.className = 'ask';
  box.setAttribute('aria-labelledby', 'ask-title');
  box.innerHTML = '<h2 id="ask-title"></h2><p></p><div class="ask-actions">'
    + '<button type="button" class="ask-no"></button><button type="button" class="ask-yes"></button></div>';
  box.querySelector('.ask-no').addEventListener('click', () => box.close('no'));
  box.querySelector('.ask-yes').addEventListener('click', () => box.close('yes'));
  box.addEventListener('click', (e) => { if (e.target === box) {   // o véu é o próprio <dialog>; o miolo, não
    const r = box.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) box.close('no');
  } });
  box.addEventListener('keydown', (e) => e.stopPropagation());   // Esc e setas são da pergunta, não da página
  // (reaberta antes de o evento chegar = é outra pergunta: ela ainda não tem resposta)
  box.addEventListener('close', () => { if (box.open) return; const done = answer; answer = null; done?.(box.returnValue === 'yes'); });
  document.body.append(box);
}

/** Devolve uma Promise<boolean>. Uma pergunta por vez: a anterior fica com "não".
 *  cancelLabel null = só um aviso, com um botão. */
export function ask({ title, text = '', confirmLabel = 'Confirmar', cancelLabel = 'Cancelar', danger = false }) {
  if (typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) {
    return Promise.resolve(window.confirm(text ? `${title}\n\n${text}` : title));
  }
  if (!box) build();
  if (box.open) { const done = answer; answer = null; box.close('no'); done?.(false); }
  box.returnValue = '';
  box.querySelector('h2').textContent = title;
  const p = box.querySelector('p');
  p.textContent = text;
  p.hidden = !text;
  const no = box.querySelector('.ask-no');
  no.textContent = cancelLabel ?? '';
  no.hidden = cancelLabel === null;
  const yes = box.querySelector('.ask-yes');
  yes.textContent = confirmLabel;
  yes.classList.toggle('is-danger', danger);
  return new Promise((resolve) => {
    answer = resolve;
    box.showModal();   // o foco cai no "Cancelar", o primeiro botão
  });
}
