// Pedal Hidrográfico — "Rotas" page (standalone)
//
// Reads the pre-baked web/routes.json (produced by `python scripts/build-routes.py`),
// renders every route on a Leaflet map with OSM + the custom hydrography
// overlay, sorts the sidebar by Data descending, and supports:
//   - a date-window slider that filters routes in real time
//   - clicking a route to open a modal embedding the linked Instagram post


const ROUTES_JSON_URL = 'routes.json';
const SP = [-23.5505, -46.6333];
const DAY_MS = 86_400_000;

// First ES-module migration step: pure helpers + toast + storage live in
// lib/utils.js. The rest of app.js still uses module-level let/const to be
// migrated incrementally.
import {
  escapeHtml,
  escapeXml,
  formatHMS,
  mapConcurrent,
  haversineMeters as haversine,
  safeUrl,
  saveFile,
  showToast,
  storage,
} from './lib/utils.js';
import { tokens } from './lib/tokens.js';
import {
  FIELD_SIZE,
  FIELD_VERSION,
  decodeField,
  estimateRange,
  makePaint,
  paintField,
  roundRange,
} from './lib/ctopo-field.js';
import { icon as uiIcon } from './lib/icons.js';

// ─── Créditos públicos da Abirutolândia ──────────────────────────────────────
// A caixa comum que paga a nuvem dos sites (lib/creditos.js e lib/creditos.css,
// cópias de pedalhidro/atencao: mude lá). O widget lê o saldo, mostra o aviso e
// a recarga por Pix, e conta o nível ao applyPool (no fim do arquivo, onde ele é
// ligado). Com o nível "empty" o amora desliga SÓ o que gasta nuvem — cada
// trava é um `if (poolEmpty)` no ponto de entrada:
//   envio de fotos e vídeos, passeio novo ..... openUploadModal / openTourModal
//                                               (editar o que já existe passa)
//   publicar o passeio da Arte de anúncio ..... poolHold → saveCenso (lib/poster.js)
//   vídeo animado e loop de áudio (clipes) .... ghostShouldSuspend / startAudioLoop
//   Relevo Colorido Câmera Topográfica ........ showCameraTopo / fetchCameraTopoStats
//   Morros e Águas, Cicloinfra e Viário (FGB) . refresh() do makeOsmFgbLayer
//   fundo d'água das miniaturas de rota ....... fillThumbHidro
//   altitude pelo FABDEM ...................... sampleFabdemBatch (vale a fonte seguinte)
//   menor energia fora do grafo do viário ..... energyRouteInner (o trecho fica reto)
//   fotos e vídeos à vista (12/2026) .......... photosOnHold: as bolinhas do mapa
//                                               (applyPhotoVisibility), a tira do passeio
//                                               (renderRoutePhotos), "Ver no mapa" e #midia=
//                                               (galleryShowMedia), o mosaico, a Galeria
//                                               (openImagensModal…) e o .zip de tudo
// O catálogo continua carregando (loadPhotos: dele saem também as contas dos
// passeios); o que espera são os arquivos de imagem. A galeria aberta fora do
// app (link de álbum ou de foto) lê a caixa por conta própria (imagens.html).
// Mapa e camadas de base, passeios, páginas de passeio, salvar rota e a
// localização ao vivo NÃO passam por aqui. A escolha da pessoa (o checkbox da camada, a Animação) fica como está
// — nunca desmarque uma camada pra travá-la: o persistLayerState gravaria isso
// por cima do que ela escolheu. Quando o nível sai de "empty" o applyPool religa
// tudo, sem recarregar. `poolEmpty` nasce do último estado que ESTE navegador
// viu (até um dia): a visita que começa sem créditos não busca nada disso antes
// de a rede responder. Sem leitura nenhuma, nada é desligado. Quem toca em algo
// em espera recebe o motivo e a recarga (poolNotice); as linhas do painel
// marcadas `pool` no registro esmaecem (body.pool-empty, style.css).
let poolEmpty = window.Creditos?.cached()?.level === 'empty';
let creditos = null;   // { open, refresh, state }, do Creditos.start (fim do arquivo)
let _poolNoticeTimer = 0;
let _poolElevNoted = false;   // o aviso do relevo do traçado sai uma vez por período sem créditos

// ─── Settings ────────────────────────────────────────────────────────────────
// Tudo aqui é tunável pelo modal de Configurações (gear no topbar). Defaults
// vivem em SETTINGS_DEFAULTS; o objeto `settings` é o estado vivo, persistido
// em localStorage e exportável/importável como JSON-LD.
const SETTINGS_KEY = 'phidro:settings';
const SETTINGS_DEFAULTS = {
  photoSource: 'server',                // 'server' | 'local'
  spotlight: {
    enabled: false,
    boost: 10.0,
    peakSec: 1,
    peakCount: 1,
    pulseShape: 7,
    echoAmp: 0.7,
    echoOffset: 0.7,
    tickMs: 200,
  },
  markerLayout: {
    minScaleFloor: 0.4,
    minScaleCeil: 0.9,
    rampStart: 13,
    rampEnd: 18,
    hoverScale: 3.3,                    // ×40px = tamanho do photo-dot no hover
  },
  mapDefaults: {
    startZoom: 12,                      // aplicado no load inicial
    baseLayer: 'osm',                   // 'osm' | 'satellite'
  },
  welcome: {
    // Tela de início (ver "Tela de boas-vindas" lá embaixo). As duas chaves
    // da tela: "Mostrar esta tela novamente" e "Levar o mapa até onde eu
    // estou" — esta nasce LIGADA desde a v455 (decisão do coletivo). O pedido
    // de permissão de GPS do navegador só sai quando a pessoa escolhe uma
    // intenção, com a chave à vista logo acima; negou → a chave se desliga
    // (welcomeGeoDenied). `gotoLocationChosen` = a pessoa mexeu na chave
    // (ver migrateWelcomeSettings).
    everyVisit: true,
    gotoLocation: true,
    gotoLocationChosen: false,
  },
  cameraTopo: {
    // Câmera Topográfica: relevo do FABDEM (elevação em cmocean.phase ×
    // declividade). cameratopo.pedalhidrografi.co manda os campos de cada tile
    // e a cor é aplicada no aparelho (lib/ctopo-field.js). null = automático:
    // a faixa sai da área visível do mapa (ver "Auto que segue a tela").
    minElev: null,     // m
    maxElev: null,     // m
    maxSlope: null,    // m/m
    slopeGamma: 1.2,   // γ do realce de declividade
    cycles: 1,         // quantas vezes a paleta se repete na faixa de elevação
    opacityPct: 85,
  },
  clipsGhost: {
    enabled: true,                      // tocar vídeo fantasma quando Animação ligada
    segmentSec: 10,                     // duração de cada clipe em laço
    fadeSec: 2,                         // duração do fade-in/out da imagem
    audioFadeSec: 4,                    // fade do áudio — geralmente mais longo que o vídeo
    useHd: false,                       // usar a variante 720p (mais pesada) em vez da 360p
  },
  clipMarker: {
    baseSizePx: 18,                     // diâmetro do anel branco em repouso
    borderPx: 3,                        // espessura da borda
    minScale: 0.1,                      // escala no silêncio
    maxScale: 20,                       // escala no pico de RMS
    intensityGain: 4,                   // multiplicador no RMS pra esticar a faixa visual
  },
  audioLoop: {
    enabled: false,                     // loop ambiente só com o áudio dos clipes
    segmentSec: 12,                     // tempo por trilha antes do crossfade
    crossfadeSec: 5,                    // duração do crossfade entre trilhas
  },
  fovCone: {
    enabled: true,                      // mostra cone de visada quando há EXIF bearing
    sizeScale: 1.0,                     // multiplica o raio do cone (1 = default ~38 SVG units)
    opacity: 0.45,                      // 0..1, aplicado em fill-opacity via custom property
  },
  images: {
    // Markers usam `image-set(thumb 1x, large 2x)` por padrão — em retina
    // o browser baixa a versão `large` (~500 KB) pra nitidez. Com dezenas
    // de markers isso estoura memória em celular. Quando OFF (padrão), o
    // 2x não é declarado e os markers ficam no thumb mesmo em retina.
    // Não afeta o popup de preview (que sempre usa `large`).
    useLarge: false,
  },
  attendees: {
    // Toggle de privacidade pra listagem nominal de participantes /
    // iniciantes nos passeios. OFF por padrão — quando ON, o modal de
    // rota mostra "Participantes" e "Iniciantes" como chips, o censo
    // ganha colunas com a contagem nominal, e o upload_tour expõe os
    // campos pra edição. Os dados nos triples (schema:attendee,
    // ph:hasNewcomer) NÃO são afetados pelo toggle — só a renderização.
    list: false,
  },
  viario: {
    // Camada "Viário OSM" (ajustada no "Configurar" da linha): largura da rua
    // no chão e o piso em px na tela (0 = sem piso, a linha some de longe).
    widthM: 3,
    minPx: 0,
  },
  mosaic: {
    // Camada "Mosaico de fotos": com o mapa girado as fotos ficam DE PÉ (só o
    // lugar delas acompanha o chão). Ligado, giram junto com o mapa.
    rotateWithMap: false,
    // Quantas mídias entram, sorteadas (0 = todas). Cada uma é uma thumb.jpg
    // baixada (~13 kB): 2.500 ≈ 30 MB; o acervo inteiro passa de 130 MB.
    sample: 2500,
    // Lado maior de cada foto, em px com o mapa no zoom 14 (5–100).
    maxDim: 20,
  },
  liveLocation: {
    // Compartilhamento de localização ao vivo (opt-in, pseudônimo, efêmero).
    // `enabled` NUNCA persiste ligado entre sessões (resetado no boot, igual
    // ao spotlight) — transmitir a própria posição exige ação deliberada a
    // cada sessão. `displayName` persiste. As posições só existem em memória
    // no servidor e expiram sozinhas (ver backend LIVE_TTL_S).
    enabled: false,
    view: true,                          // ver pessoas ao vivo no mapa (independe de transmitir)
    displayName: '',
    ttlSec: 10800,                       // por quanto tempo o servidor guarda meu rastro (s) — 03:00
    shareMs: 5000,                       // intervalo mínimo entre POSTs da minha posição
    pollMs: 4000,                        // intervalo de leitura das posições alheias
  },
};
function _deepMerge(base, over) {
  if (!over || typeof over !== 'object') return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const k of Object.keys(over)) {
    const v = over[k];
    if (v && typeof v === 'object' && !Array.isArray(v)
        && base && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = _deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}
// "Levar o mapa até onde eu estou" nascia desligada até a v454, e o
// saveSettings grava o objeto INTEIRO: quem salvou qualquer ajuste ficou com
// `gotoLocation: false` gravado sem nunca ter tocado na chave. Sem a marca de
// escolha (`gotoLocationChosen`, posta por setWelcomeSetting) o valor gravado
// é só o padrão antigo — vale o de agora.
function migrateWelcomeSettings(s) {
  if (s.welcome && !s.welcome.gotoLocationChosen) {
    s.welcome.gotoLocation = SETTINGS_DEFAULTS.welcome.gotoLocation;
  }
  return s;
}
function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return JSON.parse(JSON.stringify(SETTINGS_DEFAULTS));
    return migrateWelcomeSettings(_deepMerge(SETTINGS_DEFAULTS, JSON.parse(raw)));
  } catch {
    return JSON.parse(JSON.stringify(SETTINGS_DEFAULTS));
  }
}
function saveSettings() {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch {}
}
// 'pi' era o nome antigo da fonte same-origin (backend rodava num Raspberry
// Pi), renomeada pra 'server'. 'cdn' (espelho estático legado) e 'auto'
// (servidor→cdn) foram removidos — o backend serve as fotos na mesma
// origem. Usado tanto no boot quanto na importação de settings (JSON-LD
// exportado de uma sessão antiga pode carregar qualquer um destes).
function _migratePhotoSourceValue(v) {
  if (v === 'pi' || v === 'cdn' || v === 'auto') return 'server';
  return v;
}
const settings = loadSettings();
// Migração: fonte de imagens ficava em chave separada — preserva valor antigo.
// Leituras de localStorage no nível do módulo passam pelo `storage` (try/catch):
// com o "Bloquear todos os cookies" do Safari o getter LANÇA SecurityError, e
// um throw aqui abortava o módulo antes do L.map — o app nem subia.
{
  const legacy = storage.get('phidro:photoSource');
  if (legacy && settings.photoSource === SETTINGS_DEFAULTS.photoSource) {
    settings.photoSource = legacy;
  }
  settings.photoSource = _migratePhotoSourceValue(settings.photoSource);
}
// Animação NÃO persiste entre sessões — sempre arranca desligada. Se o
// usuário ligar no Ajustes/botão, vale só pra sessão atual.
if (settings.spotlight) settings.spotlight.enabled = false;
// Compartilhamento ao vivo idem — nunca arranca transmitindo (privacidade).
if (settings.liveLocation) settings.liveLocation.enabled = false;

// ─── Map ─────────────────────────────────────────────────────────────────────
// Rotação pelo leaflet-rotate (lib/leaflet-rotate, GPL-3.0): pinça de dois
// dedos gira, Shift+roda gira no desktop, e um botão do norte aparece quando o
// mapa está girado. Os controles de rotação DO PLUGIN ficam desligados — o
// amora põe os seus (ver setupMapRotation, que explica o porquê de cada um).
// Sem o plugin carregado, as opções extras são ignoradas e o mapa segue fixo.
//
// Pinça na interface: o Safari ignora o user-scalable=no — pinçar uma folha,
// o overlay transparente de um modal ou a barra de cima dava zoom na PÁGINA
// inteira, e com a folha fechada o mapa (touch-action:none) engolia todo gesto:
// a interface ficava ampliada sem volta. gesturestart/gesturechange são os
// eventos de pinça do WebKit; o zoom do MAPA vem dos pointer/touch events do
// Leaflet e segue funcionando. (As páginas embutidas nas folhas — galeria,
// formulários, censo — fazem o mesmo quando estão num iframe.)
for (const t of ['gesturestart', 'gesturechange']) {
  document.addEventListener(t, (e) => e.preventDefault(), { passive: false });
}
// O <article id="tour-article"> que o backend injeta em /passeio/<slug> (pra
// crawlers/no-JS) entra no grid do body como uma 3ª linha implícita e espreme
// o mapa a ~0 px. O Leaflet mede o contêiner UMA vez aqui no L.map: o passeio
// abria sobre um mapa cinza, sem rota, em zoom 19. Com JS ele sai do fluxo
// ANTES de criar o mapa (fica no DOM, oculto): passeio com rota abre no modal
// da rota (_openTourBySlug o remove); sem rota, vira uma folha
// (showSsrTourArticle).
// O backend usa o MESMO bloco pro conteúdo da home (apresentação + passeios,
// séries, álbuns… — data-ssr="home"): esse sai de vez. Só o artigo de um
// passeio (data-ssr="tour") fica pra poder virar folha — e o shell que o
// service worker pré-cacheia é a resposta da home, servida também em
// /passeio/<slug>: o bloco da home não pode passar por artigo do passeio.
{
  const art = document.getElementById('tour-article');
  if (art) {
    art.hidden = true;
    if (art.dataset.ssr !== 'tour') art.remove();
  }
}
const map = L.map('map', {
  zoomControl: true,
  rotate: true,
  touchRotate: true,
  shiftKeyRotate: false,
  rotateControl: false,
}).setView(SP, settings.mapDefaults.startZoom);
// O Leaflet só re-mede o contêiner no resize da JANELA. Qualquer outra mudança
// de tamanho do #map (cabeçalho oculto/visível, sidebar, o artigo SSR acima…)
// deixava o tamanho velho — tiles só na área antiga, fitBounds errado. Um
// ResizeObserver re-mede sempre (invalidateSize é no-op se nada mudou).
if (window.ResizeObserver) {
  new ResizeObserver(() => map.invalidateSize()).observe(map.getContainer());
}

// ─── Créditos do mapa ────────────────────────────────────────────────────────
// A diretriz de atribuição da OSMF (osmfoundation.org/wiki/Licence/
// Attribution_Guidelines) pede o crédito À VISTA quando o mapa aparece, num
// canto dele, sem exigir toque — e deixa recolher: no primeiro gesto no mapa
// (arrastar, zoom, clique) ou depois de cinco segundos. Recolhido, a licença
// tem que seguir achável: Mais › Créditos e licenças e o pé do painel de
// camadas. É o que este bloco faz, em cima do controle de atribuição do
// próprio Leaflet (que já sabe o que está no mapa):
//   • ABERTO ao carregar e sempre que entra uma fonte ainda não mostrada nesta
//     visita — a linha inteira, OpenStreetMap primeiro;
//   • RECOLHIDO: nada no mapa. A exceção são as telhas de tile.openstreetmap.org:
//     a política de uso delas (operations.osmfoundation.org/policies/tiles) é
//     mais dura que a diretriz — crédito no mapa, nunca atrás de um botão.
//     Enquanto essa camada está à vista fica só "OpenStreetMap, ODbL".
// Cada camada declara o crédito em partes separadas por CREDIT_SEP; a mesma
// parte vinda de várias camadas aparece uma vez. Camada com dado do OSM usa
// OSM_CREDIT TAL QUAL (é por igualdade que ele vai pra frente e fica).
//
// NO MAPA o crédito do OSM é o nome e a licença, em texto, na menor letra que
// ainda se lê (decisão do coletivo, 12/2026: o mapa é pra ser mapa): sem "©" e
// sem link. A diretriz pede a atribuição a "OpenStreetMap" e que fique claro
// que o dado está sob a Open Database License; o link pra página de copyright
// é UM jeito de dizer isso, escrever "ODbL" no próprio crédito é outro (é o
// que a ODbL 4.3 pede: saber de onde veio e sob qual licença). O link segue em
// Mais › Créditos e licenças, no pé do painel de camadas e na tela de início
// (OSM_CREDIT_LINK), pra quem quer ler a licença.
// Camada do próprio coletivo (o relevo colorido) não declara crédito no mapa.
const OSM_COPYRIGHT_URL = 'https://www.openstreetmap.org/copyright';
const OSM_CREDIT = 'OpenStreetMap, <abbr title="Open Database License">ODbL</abbr>';
const OSM_CREDIT_LINK = `<a href="${OSM_COPYRIGHT_URL}" target="_blank" rel="noopener">© OpenStreetMap</a>`;
const CREDIT_SEP = ' · ';
// false = recolhe também com as telhas do OSM à vista (a leitura frouxa: a
// política de telhas manda "seguir a diretriz", e a diretriz deixa recolher).
const OSM_TILE_CREDIT_STAYS = true;
// Metrô e trens, ônibus e bicicletários chegam já preparados pelo busão.
const BUSAO_CREDIT = '<a href="https://busao.bicisampa.info/" target="_blank" rel="noopener">Bici Busão Sampa</a>';
const CREDIT_OPEN_MS = 5000;
const mapCredit = (() => {
  const ctl = map.attributionControl;
  const el = ctl.getContainer();
  ctl.setPrefix(false);
  el.classList.add('map-credit');
  el.setAttribute('role', 'note');
  el.setAttribute('aria-label', 'Créditos do mapa');
  const seen = new Set();   // partes (pelo texto) já mostradas nesta visita
  let open = false;
  let shownMs = 0;          // quanto tempo a linha aberta ficou DE FATO à vista
  let timer = null;
  let osmTilesOn = false;
  let partsKey = '';        // as partes da última vez, pra avisar quando mudam
  const textOf = (html) => new DOMParser().parseFromString(html, 'text/html').body.textContent.trim();
  // As partes à vista agora: [{html, text}], OpenStreetMap primeiro, sem repetir.
  function parts() {
    const out = [];
    const texts = new Set();
    for (const [html, n] of Object.entries(ctl._attributions || {})) {
      if (!n) continue;
      for (const part of html.split(CREDIT_SEP)) {
        const text = textOf(part);
        if (!text || texts.has(text)) continue;
        texts.add(text);
        if (part === OSM_CREDIT) out.unshift({ html: part, text });
        else out.push({ html: part, text });
      }
    }
    return out;
  }
  // À vista de verdade: aba visível e nada por cima (folha, modal, véu).
  function onTop() {
    if (document.hidden || el.hidden) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!top && el.contains(top);
  }
  function tick() {
    timer = null;
    if (!open) return;
    if (onTop()) {
      shownMs += 500;
      if (shownMs >= CREDIT_OPEN_MS) { collapse(); return; }
    } else {
      shownMs = 0;   // coberto (tela de início, folha): os 5 s recomeçam
    }
    timer = setTimeout(tick, 500);
  }
  function render() {
    const now = parts();
    if (!open && now.some((p) => !seen.has(p.text))) { open = true; shownMs = 0; }
    if (open && !now.length) open = false;
    if (open && !timer) timer = setTimeout(tick, 500);
    const stays = OSM_TILE_CREDIT_STAYS && osmTilesOn;
    const show = open ? now : now.filter((p) => stays && p.html === OSM_CREDIT);
    const html = show.map((p) => p.html).join(CREDIT_SEP);
    if (el.innerHTML !== html) el.innerHTML = html;
    el.classList.toggle('is-open', open);
    el.hidden = !show.length;
    // Quem desenha o crédito por conta própria (a Arte de anúncio) refaz a linha.
    const key = now.map((p) => p.text).join('|');
    if (key !== partsKey) { partsKey = key; map.fire('creditchange'); }
  }
  function collapse() {
    if (!open) return;
    open = false;
    clearTimeout(timer); timer = null;
    for (const p of parts()) seen.add(p.text);
    render();
  }
  ctl._update = render;   // o Leaflet chama a cada camada que entra ou sai
  // Gesto no mapa (arrastar, clicar, rodinha, tecla) recolhe; no próprio
  // crédito não — é a pessoa indo ler a licença.
  const onGesture = (ev) => { if (open && !el.contains(ev.target)) collapse(); };
  const box = map.getContainer();
  box.addEventListener('pointerdown', onGesture, { capture: true, passive: true });
  box.addEventListener('wheel', onGesture, { capture: true, passive: true });
  box.addEventListener('keydown', onGesture, true);
  // Canto: embaixo à esquerda no desktop (a direita é das folhas e do painel de
  // camadas); no celular embaixo é das folhas, então vai sob o botão de camadas.
  // O nó é MOVIDO entre os cantos; nada de ctl.setPosition(): ele refaz o
  // contêiner e reconta as camadas que já estão no mapa (o crédito nunca mais
  // zerava).
  const place = () => {
    const corner = window.matchMedia('(max-width: 760px)').matches
      ? '.leaflet-top.leaflet-right' : '.leaflet-bottom.leaflet-left';
    const host = box.querySelector(corner);
    if (host && el.parentNode !== host) host.appendChild(el);
  };
  place();
  window.addEventListener('resize', place);
  render();
  return {
    parts,
    // Camadas que não são L.Layer com `attribution` (as de FGB, o editor de
    // traçado) entram e saem por aqui; o Leaflet conta as referências.
    add(html) { ctl.addAttribution(html); },
    remove(html) { ctl.removeAttribution(html); },
    // A camada de telhas cujo crédito FICA enquanto ela está no mapa.
    watchTiles(layer) {
      layer.on('add remove', () => { osmTilesOn = map.hasLayer(layer); render(); });
      osmTilesOn = map.hasLayer(layer);
      render();
    },
  };
})();

// Saldo dos créditos públicos ("restam R$ …"): o botão é do lib/creditos.js,
// que o põe nesta caixa quando lê a caixa comum (ver "Créditos públicos" no
// topo e o Creditos.start no fim). Mora ao lado do crédito do mapa e muda de
// canto com ele: embaixo à esquerda no desktop; no celular, sob o botão de
// camadas — longe da navegação, do "+ Novo" e dos chips do pé do mapa. É um nó
// irmão do crédito, nunca filho: o mapCredit reescreve o innerHTML dele.
const poolBadgeSlot = (() => {
  const el = L.DomUtil.create('div', 'leaflet-control pool-badge');
  L.DomEvent.disableClickPropagation(el);   // o toque no saldo não vira clique no mapa (nem ponto no Traçar)
  const box = map.getContainer();
  const place = () => {
    const phone = window.matchMedia('(max-width: 760px)').matches;
    const host = box.querySelector(phone ? '.leaflet-top.leaflet-right' : '.leaflet-bottom.leaflet-left');
    if (host && el.parentNode !== host) host.appendChild(el);
  };
  place();
  window.addEventListener('resize', place);
  return el;
})();

// ─── Ordem de empilhamento das camadas (z-index por pane) ────────────────────
// Cada camada de mapa reordenável vive no seu próprio pane, numa faixa de
// z-index entre o tilePane (200) e o markerPane (600) do Leaflet — assim
// marcadores (fotos, números de rota) e tooltips ficam SEMPRE por cima. O topo
// da lista do modal "Ordem de empilhamento" é desenhado por cima. A ordem é
// editável ali e persiste no localStorage (por dispositivo). Camadas sem
// presença espacial (loop de áudio, vídeo fantasma) não entram aqui.
const LAYER_PANE = (id) => `phlyr-${id}`;
const DEFAULT_LAYER_ORDER = [
  'osm', 'satellite',          // mapas base (fundo)
  'camera-topo',               // relevo FABDEM (abaixo da topografia colorida)
  'rmsampa',                   // topografia colorida
  'sara1930',                  // SARA 1930 (histórico)
  'mapa1850',                  // Mapa de 1850 (histórico)
  'enchente-1929',             // mancha da enchente (acima dos mapas de relevo/históricos)
  'custom-wms', 'custom-xyz',  // camadas custom do usuário
  'osm-viario',                // todas as vias em branco — sob cicloinfra/águas
  'osm-cicloinfra',
  'osm-overpass',
  // OpenInfraMap — acima da hidrografia, abaixo das rotas do coletivo.
  'oim-water', 'oim-petroleum', 'oim-telecoms', 'oim-power',
  'onibus-bici',               // ônibus que levam bicicleta (Bici Busão Sampa), sob o metrô
  'metro-trens',               // metrô e trens (Bici Busão Sampa), logo abaixo das rotas
  'onde-comer',                // lugares para comer (wiki do Pedal), acima do metrô
  'saved-routes',              // rotas salvas no Traçar, logo abaixo das do censo
  'routes',                    // linhas das rotas, no topo das camadas de mapa
  'route-highlight',           // rota destacada (1,5×), acima das rotas normais
  'mosaic',                    // mosaico de fotos: cobre tudo o que é camada de mapa
];
const LAYER_ORDER_KEY = 'phidro:layerOrder';
let layerOrder = DEFAULT_LAYER_ORDER.slice();
try {
  const saved = JSON.parse(localStorage.getItem(LAYER_ORDER_KEY) || 'null');
  // Reconcilia em vez de descartar: preserva a ordem salva do usuário e só
  // encaixa as camadas novas (ausentes no salvo) na posição padrão delas,
  // descartando ids que não existem mais. Assim adicionar uma camada (ex.:
  // 'route-highlight') NÃO zera o empilhamento personalizado de quem já tinha.
  if (Array.isArray(saved) && saved.length) {
    // filtra ids inválidos E dedupa (indexOf === i) — localStorage corrompido
    // à mão não pode duplicar um pane e atribuir z-index duas vezes.
    const merged = saved.filter((k, i) => DEFAULT_LAYER_ORDER.includes(k) && saved.indexOf(k) === i);
    DEFAULT_LAYER_ORDER.forEach((k, defIdx) => {
      if (!merged.includes(k)) merged.splice(Math.min(defIdx, merged.length), 0, k);
    });
    layerOrder = merged;
  }
} catch { /* ignora JSON inválido */ }
// Cria os panes ANTES de qualquer camada que os referencie. Tiles e vetores
// herdam o pointer-events correto da CSS do Leaflet (tiles não bloqueiam
// clique; paths interativos continuam clicáveis), então não mexemos nisso.
// Com a rotação ligada o plugin divide o mapPane em `rotatePane` (tiles e
// vetores — giram com o mapa) e `norotatePane` (marcadores, tooltips, popups —
// ficam de pé). Um pane criado SEM container cai direto no mapPane e não gira:
// as camadas de mapa têm que nascer no rotatePane, e os panes de marcador no
// norotatePane (o z-index deles só se compara com o dos popups lá dentro — no
// mapPane, clipes e pessoas ao vivo cobririam os popups). Sem o plugin, os
// dois são undefined e o createPane cai no mapPane como antes.
const ROTATE_PANE = map.getPane('rotatePane');
const NOROTATE_PANE = map.getPane('norotatePane');
for (const id of DEFAULT_LAYER_ORDER) map.createPane(LAYER_PANE(id), ROTATE_PANE);
function applyLayerOrder() {
  layerOrder.forEach((id, i) => {
    const pane = map.getPane(LAYER_PANE(id));
    if (pane) pane.style.zIndex = String(360 + i);
  });
  try { localStorage.setItem(LAYER_ORDER_KEY, JSON.stringify(layerOrder)); } catch { /* quota */ }
}
applyLayerOrder();

// Preview de foto/vídeo: popup do Leaflet quando cabe na viewport; senão
// (tipicamente mobile portrait), promovemos pra um modal bottom-sheet
// centralizado. O Leaflet sozinho não dá uma UX boa em mobile — o popup
// fica espremido contra as bordas, hit-area pequena pro fechar, e o
// autoPan acaba escondendo o marker. O modal resolve isso.

function panMapAbovePhotoSheet(latlng, modal) {
  if (!latlng) return;
  const mapEl = map.getContainer();
  const mapRect = mapEl.getBoundingClientRect();
  const sheet = modal && !modal.hidden ? modal.querySelector('.modal-content') : null;
  const modalRect = sheet
    ? sheet.getBoundingClientRect()
    : { top: window.innerHeight };
  const visTop = Math.max(0, mapRect.top);
  const visBottom = Math.min(modalRect.top, mapRect.bottom);
  const desiredY = (visTop + visBottom) / 2 - mapRect.top;
  const desiredX = mapEl.clientWidth / 2;
  const pt = map.latLngToContainerPoint(latlng);
  const dx = pt.x - desiredX;
  const dy = pt.y - desiredY;
  if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
    map.panBy([dx, dy], { animate: true, duration: 0.25 });
  }
}
// Pausa qualquer <video>/<audio> dentro do container — usado tanto no
// fechamento do popup do Leaflet quanto do fallback modal pra evitar
// áudio tocando em background depois que o dialog fecha.
function pauseMediaIn(root) {
  if (!root) return;
  for (const el of root.querySelectorAll?.('video, audio') || []) {
    try { el.pause(); } catch (_) {}
  }
}

// Leaflet só fecha o popup detachando o DOM; em alguns browsers o <video>
// Destaque do marcador de foto cujo popup está aberto (o clicado) — análogo ao
// anel dos vídeos, pra ficar fácil achar qual marcador foi aberto num cluster.
let _activePhotoDot = null;
function clearPhotoMarkerHighlight() {
  if (_activePhotoDot) { _activePhotoDot.classList.remove('photo-dot-active'); _activePhotoDot = null; }
}
function highlightPhotoMarker(marker) {
  clearPhotoMarkerHighlight();
  const dot = marker?.getElement?.()?.querySelector('.photo-dot');
  if (dot) { dot.classList.add('photo-dot-active'); _activePhotoDot = dot; }
}

// continua tocando antes do GC. Pausa explícita no popupclose.
// `_photoPopupPromoting`: o popup está sendo fechado só porque virou o sheet
// (promoteIfNeeded) — aí o destaque do marcador FICA (no iPhone todo preview é
// promovido, e o anel sumia antes de aparecer); quem limpa é o fechamento real
// do sheet (clearPhotoPreview).
let _photoPopupPromoting = false;
map.on('popupclose', (e) => {
  const el = e.popup?.getElement?.();
  if (el) pauseMediaIn(el);
  if (!_photoPopupPromoting) clearPhotoMarkerHighlight();
});

function showPhotoFallbackModal(innerHtml) {
  let modal = document.getElementById('photo-fallback-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'photo-fallback-modal';
    modal.className = 'modal photo-fallback-modal';
    modal.hidden = true;
    modal.addEventListener('click', (ev) => {
      if (ev.target === modal) {
        pauseMediaIn(modal);
        modal.hidden = true;
        clearPhotoPreview();
      }
    });
    document.body.appendChild(modal);
  }
  modal.innerHTML =
    '<div class="modal-content photo-fallback-content">' +
      innerHtml +
    '</div>';
  syncRouteToRows(modal);   // a cópia do popup herda o estado de quando foi montado
  // 1º filho (prepend): gruda no topo quando a ficha rola (ver "Folhas que
  // ROLAM" no CSS) e é o 1º controle pro VoiceOver.
  modal.querySelector('.photo-fallback-content').prepend(makeCloseDot(() => {
    pauseMediaIn(modal);
    modal.hidden = true;
    clearPhotoPreview();
  }));
  // Nome do diálogo (a ficha não tem <h2> pro aria-labelledby do controlador
  // de modais).
  modal.setAttribute('aria-label', /video-popup/.test(innerHtml) ? 'Vídeo' : 'Foto');
  modal.hidden = false;
  // Navegação também no modal promovido: arrastar ↔ + manter as setas visíveis.
  attachPhotoSwipe(modal.querySelector('.photo-fallback-content'));
  updatePhotoNavArrows();
}
// Fecha o preview de foto/vídeo QUALQUER que seja sua forma atual: popup real
// do Leaflet OU o modal promovido (`photo-fallback-modal`, usado quando o
// popup não cabe no viewport — ver promoteIfNeeded). `map.closePopup()`
// sozinho não basta: se o popup já foi promovido, ele nem existe mais como
// popup Leaflet, e o modal clonado ficava aberto por trás da ação (ex.: dava
// pra abrir a galeria via "Ver grande" e o preview antigo continuava na tela).
function closePhotoPreview() {
  map.closePopup();
  const modal = document.getElementById('photo-fallback-modal');
  if (modal && !modal.hidden) {
    pauseMediaIn(modal);
    modal.hidden = true;
  }
  clearPhotoPreview();
}
function popupFitsViewport(el) {
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const margin = 16;
  return (
    rect.left >= margin &&
    rect.top >= margin &&
    rect.right <= vw - margin &&
    rect.bottom <= vh - margin
  );
}
map.on('popupopen', (e) => {
  const popup = e.popup;
  const el = popup.getElement?.();
  if (!el || !el.classList.contains('photo-popup-wrap')) return;
  // Destaca o marcador de foto clicado (vídeos já se distinguem pela borda).
  const srcMarker = popup._source;
  if (srcMarker && srcMarker._photo) highlightPhotoMarker(srcMarker);
  // Preview ativo → habilita a navegação por tempo (setas / ← → / arrastar).
  photoPreviewMarker = srcMarker || null;
  updatePhotoNavArrows();
  attachPhotoSwipe(el);
  // Se já tem um modal aberto (de outro marker), fecha — evita dois previews visíveis.
  const existingModal = document.getElementById('photo-fallback-modal');
  if (existingModal && !existingModal.hidden) {
    pauseMediaIn(existingModal);
    existingModal.hidden = true;
  }
  const promoteIfNeeded = () => {
    if (!el.isConnected || el.style.visibility === 'hidden') return;
    if (popupFitsViewport(el)) return;
    const inner = el.querySelector('.photo-popup');
    if (!inner) return;
    el.style.visibility = 'hidden';
    showPhotoFallbackModal(inner.outerHTML);
    setTimeout(() => {
      _photoPopupPromoting = true;
      try { map.closePopup(popup); } finally { _photoPopupPromoting = false; }
    }, 0);
    const latlng = popup.getLatLng?.();
    const modal = document.getElementById('photo-fallback-modal');
    requestAnimationFrame(() => panMapAbovePhotoSheet(latlng, modal));
  };
  // Espera o layout assentar, e re-checa quando a img/video terminar de
  // baixar (sem dimensões a primeira medição erra).
  requestAnimationFrame(promoteIfNeeded);
  const media = el.querySelector('.photo-popup img, .photo-popup video');
  if (media) {
    const evt = media.tagName === 'VIDEO' ? 'loadedmetadata' : 'load';
    if (!media.complete && !(media.duration > 0)) {
      media.addEventListener(evt, () => requestAnimationFrame(promoteIfNeeded), { once: true });
    }
  }
});

// ─── Navegação entre fotos no preview (ordenação por TEMPO) ───────────────────
// Com um preview aberto: ← (ou seta ‹, ou arrastar →) vai pra foto ANTERIOR no
// tempo; → (ou seta ›, ou arrastar ←) vai pra PRÓXIMA. Só entre as fotos
// visíveis no momento (respeita o filtro de listas/SPARQL, a janela de data e o
// filtro de pedal). Fotos sem data-hora ficam de fora.
let photoPreviewMarker = null;
let _photoNavigating = false;

// Marcadores de foto visíveis com data válida, ordenados por tempo (asc).
function visiblePhotoMarkersByTime() {
  return photoMarkers
    .filter((m) => map.hasLayer(m) && m._photo && Number.isFinite(Date.parse(m._photo.datetime)))
    .map((m) => ({ m, t: Date.parse(m._photo.datetime) }))
    .sort((a, b) => a.t - b.t
      || String(a.m._photo.phash || '').localeCompare(String(b.m._photo.phash || '')))
    .map((x) => x.m);
}
// forward=true → próxima no tempo; forward=false → anterior. Sem wrap.
function findTimeNeighbor(fromMarker, forward) {
  if (!fromMarker?._photo) return null;
  const list = visiblePhotoMarkersByTime();
  const idx = list.indexOf(fromMarker);
  if (idx === -1) return null;
  const j = forward ? idx + 1 : idx - 1;
  return (j >= 0 && j < list.length) ? list[j] : null;
}
function navigatePhoto(forward) {
  const from = photoPreviewMarker;
  if (!from || !from._photo) return;
  const target = findTimeNeighbor(from, forward);
  if (!target) return;
  _photoNavigating = true;
  map.setView(target.getLatLng(), map.getZoom(), { animate: false });
  target.openPopup();          // dispara popupopen → seta photoPreviewMarker + promove se preciso
  photoPreviewMarker = target;
  _photoNavigating = false;
}

// Setas fixas nos cantos (‹ ›), visíveis com um preview aberto.
const photoNavPrev = document.createElement('button');
photoNavPrev.type = 'button';
photoNavPrev.className = 'photo-nav-arrow photo-nav-prev';
photoNavPrev.innerHTML = '‹';
photoNavPrev.title = 'Foto anterior no tempo (←)';
photoNavPrev.setAttribute('aria-label', photoNavPrev.title);
photoNavPrev.hidden = true;
const photoNavNext = document.createElement('button');
photoNavNext.type = 'button';
photoNavNext.className = 'photo-nav-arrow photo-nav-next';
photoNavNext.innerHTML = '›';
photoNavNext.title = 'Próxima foto no tempo (→)';
photoNavNext.setAttribute('aria-label', photoNavNext.title);
photoNavNext.hidden = true;
photoNavPrev.addEventListener('click', (e) => { e.stopPropagation(); navigatePhoto(false); });
photoNavNext.addEventListener('click', (e) => { e.stopPropagation(); navigatePhoto(true); });
document.body.append(photoNavPrev, photoNavNext);

function updatePhotoNavArrows() {
  const on = !!photoPreviewMarker;
  photoNavPrev.hidden = !(on && findTimeNeighbor(photoPreviewMarker, false));
  photoNavNext.hidden = !(on && findTimeNeighbor(photoPreviewMarker, true));
}
function clearPhotoPreview() {
  photoPreviewMarker = null;
  clearPhotoMarkerHighlight();   // o sheet promovido fechou (o popup já tinha ido)
  updatePhotoNavArrows();
}
// Arrasta ↔ pra navegar (toque): arrastar pra ESQUERDA → próxima; pra DIREITA → anterior.
function attachPhotoSwipe(el) {
  if (!el || el._swipeBound) return;
  el._swipeBound = true;
  let x0 = null, y0 = null;
  el.addEventListener('touchstart', (e) => {
    const t = e.changedTouches[0]; x0 = t.clientX; y0 = t.clientY;
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    if (x0 == null) return;
    const t = e.changedTouches[0], dx = t.clientX - x0, dy = t.clientY - y0;
    x0 = null;
    if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.5) navigatePhoto(dx < 0);
  }, { passive: true });
}
// ← / → navegam quando há preview (e o foco não está num campo de texto).
document.addEventListener('keydown', (e) => {
  if (!photoPreviewMarker) return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
  if (e.key === 'ArrowRight') { e.preventDefault(); navigatePhoto(true); }
  else if (e.key === 'ArrowLeft') { e.preventDefault(); navigatePhoto(false); }
});
// Fechamento REAL do popup (não promoção pro modal nem navegação) limpa o preview.
map.on('popupclose', (e) => {
  const el = e.popup?.getElement?.();
  if (!el || !el.classList.contains('photo-popup-wrap')) return;
  if (_photoNavigating) return;
  setTimeout(() => {
    if (_photoNavigating) return;
    const modal = document.getElementById('photo-fallback-modal');
    if (modal && !modal.hidden) return;                              // promovido pro modal
    if (document.querySelector('.leaflet-popup .photo-popup')) return; // outro popup abriu
    clearPhotoPreview();
  }, 0);
});

// crossOrigin: '' (CORS anônimo) nas camadas cujo host manda
// Access-Control-Allow-Origin: * em TODA resposta — conferido com curl
// (com/sem Origin, cache HIT/MISS) em OSM a/b/c, arcgisonline e telhas
// (rmsampa-v2, 1850). Resposta CORS é legível: o SW guarda os tiles
// (TILE_CACHE) pro mapa offline; <img> no-cors dava resposta OPACA, que o SW
// não guarda. NÃO ligar num host sem ACAO — o tile deixaria de carregar
// (o WMS do GeoSampa só manda ACAO quando há Origin e sem Vary: Origin — fica
// sem). Os preconnects do index.html levam crossorigin pelo mesmo motivo.
const TILE_CORS = '';
const osm = L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  crossOrigin: TILE_CORS,
  pane: LAYER_PANE('osm'),
  attribution: OSM_CREDIT,
});
mapCredit.watchTiles(osm);
const satellite = L.tileLayer(
  'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  {
    maxZoom: 19,
    crossOrigin: TILE_CORS,
    pane: LAYER_PANE('satellite'),
    attribution:
      'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  },
);
// Camada base inicial vem do settings.mapDefaults.baseLayer.
(settings.mapDefaults.baseLayer === 'satellite' ? satellite : osm).addTo(map);

// Em telas retina (devicePixelRatio ≥ 2) os tiles de 256px eram ampliados 2×
// pra preencher a caixa de 256px de CSS = 512px físicos → borrados. Só ficavam
// nítidos com o zoom do navegador em 50% (o que derruba o dpr pra 1). A correção
// é o padrão "retina tiles" do Leaflet: pedir o tile do zoom SEGUINTE e desenhá-lo
// em meia caixa (tileSize 128 + zoomOffset 1), pra 256px de imagem caírem em 256px
// físicos = nítido. (É o que detectRetina faz por dentro — mas ele também derruba
// maxZoom 19→18, sumindo a camada nos zooms mais fechados, e deixa maxNativeZoom em
// 16, fazendo o caminho retina pedir z17 inexistente e 404ar; por isso é manual.)
const rmsampaRetina = L.Browser.retina;
const rmsampa = L.tileLayer('https://telhas.pedalhidrografi.co/rmsampa-v2/{z}/{x}/{y}.png', {
  maxZoom: 19,
  // O servidor só tem tiles até z=16; acima disso o Leaflet escala o tile do
  // z=16 (interpolado) em vez de pedir z≥17 e levar 404. No caminho retina o
  // zoom pedido é nativo+1, então limitamos a 15 pra nunca passar de 16.
  maxNativeZoom: rmsampaRetina ? 15 : 16,
  tileSize: rmsampaRetina ? 128 : 256,
  zoomOffset: rmsampaRetina ? 1 : 0,
  opacity: 0.85,
  crossOrigin: TILE_CORS,
  pane: LAYER_PANE('rmsampa'),
  // Sem `attribution`: é camada do próprio coletivo (as fontes do relevo estão
  // em Mais › Créditos e licenças).
}).addTo(map);

// Historical aerial photo mosaic of São Paulo (SARA Brasil, 1930), served
// from GeoSampa's GeoServer. Leaflet's L.tileLayer.wms requests one tile at
// a time. To browse other historical mosaics on the same workspace see:
//   https://raster.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wms?service=WMS&request=GetCapabilities
const sara1930 = L.tileLayer.wms(
  'https://raster.geosampa.prefeitura.sp.gov.br/geoserver/geoportal/wms',
  {
    layers: 'SaraBrasil_1930',
    format: 'image/png',
    transparent: true,
    version: '1.3.0',
    opacity: 0.85,
    maxZoom: 19,
    pane: LAYER_PANE('sara1930'),
    attribution: 'SARA Brasil 1930 · GeoSampa / Prefeitura de São Paulo',
  },
);

// Mapa histórico georreferenciado de São Paulo (1850), tiles XYZ em
// telhas.pedalhidrografi.co. Tiles nativos até z18; maxNativeZoom escala acima.
const mapa1850 = L.tileLayer('https://telhas.pedalhidrografi.co/1850/{z}/{x}/{y}.png', {
  maxZoom: 19,
  maxNativeZoom: 18,
  opacity: 0.85,
  crossOrigin: TILE_CORS,
  pane: LAYER_PANE('mapa1850'),
  attribution: 'Mapa de 1850 · Pedal Hidrográfico',
});

// ─── Cor da água ─────────────────────────────────────────────────────────────
// Cor-PADRÃO de tudo o que é água no app (reservatórios, adutoras, poços,
// usina hidrelétrica, a mancha da enchente…): o oliva-terroso dos rios do
// interior carregados de sedimento — amarelo/marrom/preto —, NÃO o azul, que
// lê como oceano. Decisão do coletivo; use estas constantes em vez de um azul
// numa camada nova de água. (A "Morros e Águas" fica de fora: o verde/ocre
// dela espelha de propósito a folha de estilo JOSM homônima.)
const WATER_COLOR = tokens.map.water.fill;
const WATER_COLOR_DARK = tokens.map.water.outline;      // contornos sobre o WATER_COLOR

// ─── OpenInfraMap: energia, água, telecom, petróleo e gás ────────────────────
// Infraestrutura do OSM como o openinframap.org a recorta e serve. O site NÃO
// tem mais tiles raster (o tiles-*.openinframap.org sumiu e o /map.json está
// marcado DEPRECATED) — só vetoriais (MVT), um tileset por tema em
// /map/<tema>/{z}/{x}/{y}.pbf, CORS aberto. Então decodificamos o MVT aqui e
// desenhamos num <canvas> por tile (L.GridLayer), com as paletas do próprio
// OpenInfraMap (cores por tensão, por substância) — exceto a ÁGUA, que segue a
// WATER_COLOR do app em vez do azul/lilás do OIM. Sem dependência nova: o
// decodificador de protobuf abaixo cobre só o que o formato MVT usa.
//
// Os tiles do OIM são de 512 px (padrão do MapLibre): o tile z cobre o que o
// Leaflet chama de zoom z+1. Por isso a GridLayer usa tileSize 512 e pede o
// tile (zoom − 1) — 4× menos requisições que em 256, e a generalização bate
// com a que o OIM desenhou. Nas regras de estilo, `z` é o zoom do OIM (o do
// MapLibre), pra os limiares poderem ser copiados de lá. Acima do z17 (o máximo
// do OIM) o tile-pai é reaproveitado e redesenhado em escala — vetor, nítido.
//
// O OIM é um projeto voluntário: o SW guarda os tiles (sw.js, RUNTIME_HOSTS),
// a camada só busca no fim do gesto (updateWhenIdle/updateWhenZooming) e um
// LRU em memória serve os tiles-pai do overzoom e o clique-pra-inspecionar.
const OIM_TILE_BASE = 'https://openinframap.org/map';
const OIM_MAX_ZOOM = 17;
const OIM_ATTRIBUTION = OSM_CREDIT + CREDIT_SEP
  + '<a href="https://openinframap.org/copyright" target="_blank" rel="noopener">OpenInfraMap</a>';

// MVT (Mapbox Vector Tile, protobuf) → { [camada]: { extent, features:
// [{ type, props, rings }] } }. type: 1 ponto, 2 linha, 3 polígono. `rings` é
// uma lista de arrays planos [x0,y0,x1,y1,…] em unidades do tile (0..extent);
// um ponto é um anel de 1 vértice.
const _mvtText = new TextDecoder();
function decodeMvt(buf) {
  const bytes = new Uint8Array(buf);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  // Varint em aritmética de Number (sem bitwise): coordenadas e índices cabem
  // folgados em 2^53. Byte além do fim é undefined → (undefined & 0x80) = 0
  // encerra o laço, então um buffer truncado não trava.
  const varint = () => {
    let r = 0, mul = 1, b;
    do { b = bytes[pos++]; r += (b & 0x7f) * mul; mul *= 128; } while (b & 0x80);
    return r;
  };
  // Inteiros de 64 bits dos VALORES (osm_id de relation é negativo — int64
  // negativo ocupa 10 bytes e não sobrevive à conta em Number).
  const varintBig = () => {
    let r = 0n, s = 0n, b;
    do { b = bytes[pos++]; r |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80);
    return r;
  };
  // ATENÇÃO: o comprimento de um campo length-delimited é lido ANTES de somar
  // ao `pos` (`const n = varint(); end = pos + n`) — `pos + varint()` lê o
  // `pos` velho e erra o fim pelo tamanho do próprio prefixo.
  const str = (len) => { const s = _mvtText.decode(bytes.subarray(pos, pos + len)); pos += len; return s; };
  const skip = (wt) => {
    if (wt === 0) varint();
    else if (wt === 1) pos += 8;
    else if (wt === 2) { const n = varint(); pos += n; }
    else if (wt === 5) pos += 4;
    else throw new Error(`MVT: wire type ${wt}`);
  };
  const packed = () => {
    const len = varint(), end = pos + len, out = [];
    while (pos < end) out.push(varint());
    return out;
  };
  const value = (end) => {
    let v = null;
    while (pos < end) {
      const tag = varint(), f = tag >>> 3, wt = tag & 7;
      if (f === 1 && wt === 2) v = str(varint());
      else if (f === 2 && wt === 5) { v = view.getFloat32(pos, true); pos += 4; }
      else if (f === 3 && wt === 1) { v = view.getFloat64(pos, true); pos += 8; }
      else if (f === 4 && wt === 0) v = Number(BigInt.asIntN(64, varintBig()));
      else if (f === 5 && wt === 0) v = Number(varintBig());
      else if (f === 6 && wt === 0) { const z = varintBig(); v = Number((z >> 1n) ^ -(z & 1n)); }
      else if (f === 7 && wt === 0) v = varint() !== 0;
      else skip(wt);
    }
    return v;
  };
  const geometry = (cmds) => {
    const rings = [];
    let ring = null, x = 0, y = 0, i = 0;
    while (i < cmds.length) {
      const ci = cmds[i++], id = ci & 7, count = ci >>> 3;
      if (id === 1 || id === 2) {
        for (let k = 0; k < count && i + 1 < cmds.length; k++) {
          const dx = cmds[i++], dy = cmds[i++];
          x += (dx >>> 1) ^ -(dx & 1);
          y += (dy >>> 1) ^ -(dy & 1);
          if (id === 1 || !ring) { ring = [x, y]; rings.push(ring); }
          else ring.push(x, y);
        }
      } else if (id === 7 && ring) {
        ring.push(ring[0], ring[1]);
      }
    }
    return rings;
  };
  const out = {};
  while (pos < bytes.length) {
    const tag = varint(), f = tag >>> 3, wt = tag & 7;
    if (f !== 3 || wt !== 2) { skip(wt); continue; }
    const len = varint(), end = pos + len;
    const layer = { name: '', extent: 4096, keys: [], values: [], raw: [] };
    while (pos < end) {
      const lt = varint(), lf = lt >>> 3, lwt = lt & 7;
      if (lf === 1 && lwt === 2) layer.name = str(varint());
      else if (lf === 3 && lwt === 2) layer.keys.push(str(varint()));
      else if (lf === 4 && lwt === 2) { const n = varint(), ve = pos + n; layer.values.push(value(ve)); pos = ve; }
      else if (lf === 5 && lwt === 0) layer.extent = varint();
      else if (lf === 2 && lwt === 2) {
        const n = varint(), fe = pos + n;
        const feat = { type: 0, tags: [], cmds: [] };
        while (pos < fe) {
          const ft = varint(), ff = ft >>> 3, fwt = ft & 7;
          if (ff === 2 && fwt === 2) feat.tags = packed();
          else if (ff === 3 && fwt === 0) feat.type = varint();
          else if (ff === 4 && fwt === 2) feat.cmds = packed();
          else skip(fwt);
        }
        pos = fe;
        layer.raw.push(feat);
      } else skip(lwt);
    }
    pos = end;
    // Chaves/valores podem vir DEPOIS das feições no stream — resolve no fim.
    out[layer.name] = {
      extent: layer.extent,
      features: layer.raw.map(({ type, tags, cmds }) => {
        const props = {};
        for (let t = 0; t + 1 < tags.length; t += 2) props[layer.keys[tags[t]]] = layer.values[tags[t + 1]];
        return { type, props, rings: geometry(cmds) };
      }),
    };
  }
  return out;
}

// LRU de tiles decodificados (promise por URL). Compartilhado pelos 4 temas.
const _oimTiles = new Map();
const OIM_TILE_LRU = 128;
function fetchOimTile(theme, z, x, y) {
  const url = `${OIM_TILE_BASE}/${theme}/${z}/${x}/${y}.pbf`;
  let p = _oimTiles.get(url);
  if (p) { _oimTiles.delete(url); _oimTiles.set(url, p); return p; }
  p = fetch(url).then((r) => {
    // Tile sem nada é 200 com corpo vazio; 204/404 tratamos igual.
    if (r.status === 204 || r.status === 404) return new ArrayBuffer(0);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.arrayBuffer();
  }).then(decodeMvt);
  _oimTiles.set(url, p);
  p.catch(() => _oimTiles.delete(url));   // erro não gruda: o próximo pedido refaz
  while (_oimTiles.size > OIM_TILE_LRU) _oimTiles.delete(_oimTiles.keys().next().value);
  return p;
}

// Interpolação linear da largura/raio entre dois zooms (fora deles, satura).
const oimLerp = (z, z0, v0, z1, v1) => v0 + (v1 - v0) * Math.min(1, Math.max(0, (z - z0) / (z1 - z0)));
const oimNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
// Maior tensão (kV) entre voltage, voltage_2…; 0 se nenhuma.
const oimMaxVoltage = (p) => Math.max(0, ...[p.voltage, p.voltage_2, p.voltage_3, p.voltage_4]
  .map(oimNum).filter((n) => n != null));
// cores-de-dados: início — as paletas do próprio OpenInfraMap são dados de
// terceiros, não papéis do amora (docs/DESIGN-VISUAL.md).
// Paleta de tensões do OpenInfraMap (kV → cor; sem tensão = cinza).
const OIM_VOLTAGE_COLORS = [[0, '#7A7A85'], [10, '#6E97B8'], [25, '#55B555'], [52, '#B59F10'],
  [132, '#B55D00'], [220, '#C73030'], [310, '#B54EB2'], [550, '#00C1CF']];
function oimVoltageColor(p) {
  if (String(p.frequency) === '0') return '#4E01B5';     // HVDC
  if (p.line === 'traction' || p.type === 'traction') return '#A8B596';
  const v = oimMaxVoltage(p);
  let c = OIM_VOLTAGE_COLORS[0][1];
  for (const [kv, col] of OIM_VOLTAGE_COLORS) if (v >= kv && kv > 0) c = col;
  return c;
}
const oimUnderground = (p) => p.location === 'underground' || p.location === 'underwater'
  || p.type === 'cable' || p.tunnel === true;
// Em construção: tracejado; desativado: esmaecido.
const oimState = (p, s) => {
  if (!s) return s;
  if (p.construction) s.dash = [2, 4];
  if (p.disused) s.alpha = 0.4;
  return s;
};
// Cor de duto de água (substance) e de óleo/gás (substance + porte).
function oimWaterColor(p) {
  switch (p.substance) {
    case 'hot_water': return '#AD4C4C';
    case 'wastewater': case 'sewage': case 'waterwaste': return '#BAA87B';
    case 'steam': return '#7BBAAC';
    default: return WATER_COLOR;          // água, pluvial ou sem substância
  }
}
function oimPetroleumColor(p) {
  switch (p.substance || p.type || '') {
    case 'gas': case 'natural_gas': case 'cng': case 'lpg': case 'lng': {
      if (p.usage !== 'transmission') return '#BFBC6B';
      const d = oimNum(p.diameter) || 0;
      return d >= 700 ? '#8A3976' : d >= 300 ? '#E65757' : '#EA972D';
    }
    case 'oil': return '#6B6B6B';
    case 'fuel': return '#CC9F83';
    case 'ngl': case 'y-grade': case 'hydrocarbons': case 'condensate': case 'naphtha': return '#78CC9E';
    case 'hydrogen': return '#CC78AB';
    default: return '#BABABA';
  }
}

// Regras por tema, na ordem de desenho (a última fica por cima). `style(p, z)`
// devolve null pra pular a feição; o que desenha sai do TIPO da geometria —
// ponto: círculo {fill, radius, color?, width?}; linha: traço {color, width,
// dash?}; polígono: {fill, fillAlpha, color?, width?}. `alpha` vale pra tudo.
const OIM_THEMES = {
  power: [
    { layer: 'power_plant', minZoom: 9,
      style: (p) => oimState(p, { fill: '#b2b2b2', fillAlpha: 0.3, color: '#666', width: 1 }) },
    { layer: 'power_substation', minZoom: 12,
      style: (p) => oimState(p, { fill: oimVoltageColor(p), fillAlpha: 0.3, color: oimVoltageColor(p), width: 1 }) },
    { layer: 'power_line',
      style: (p, z) => {
        const v = oimMaxVoltage(p);
        // Distribuição (minor_line, < 25 kV) só de perto — é a renda que
        // cobre a cidade inteira.
        const minor = p.type === 'minor_line' || (v > 0 && v < 25);
        if (minor && z < 10) return null;
        const width = v >= 132 ? oimLerp(z, 3, 0.6, 16, 4)
          : v >= 25 ? oimLerp(z, 5, 0.5, 16, 2.5)
          : oimLerp(z, 10, 0.5, 16, 1.5);
        return oimState(p, { color: oimVoltageColor(p), width,
          dash: oimUnderground(p) ? [5, 3] : null });
      } },
    { layer: 'power_tower', minZoom: 13,
      style: (p, z) => ({ fill: '#7A7A85', radius: oimLerp(z, 13, 1, 17, 3) }) },
    { layer: 'power_transformer', minZoom: 14,
      style: () => ({ fill: '#7A7A85', radius: 2.5 }) },
    { layer: 'power_substation_point', minZoom: 7,
      style: (p, z) => oimState(p, { fill: oimVoltageColor(p), radius: oimLerp(z, 7, 1.5, 14, 4),
        color: '#fff', width: 1 }) },
    { layer: 'power_plant_point', minZoom: 5,
      style: (p, z) => oimState(p, {
        fill: { solar: '#FCB512', wind: '#78CC9E', hydro: WATER_COLOR, nuclear: '#863BED',
          coal: '#7C4544', gas: '#BFBC6B', oil: '#6B6B6B', diesel: '#6B6B6B',
          biomass: '#9fb84a', biogas: '#9fb84a', waste: '#9fb84a' }[p.source] || '#999',
        radius: oimLerp(z, 5, 2, 14, 5), color: '#333', width: 1 }) },
  ],
  water: [
    { layer: 'water_reservoir', minZoom: 4,
      style: (p) => ({ fill: p.type === 'reservoir_covered' ? '#8e8e9a' : WATER_COLOR, fillAlpha: 0.8,
        color: WATER_COLOR_DARK, width: 0.5 }) },
    { layer: 'water_treatment_plant_polygon', minZoom: 10,
      style: () => ({ fill: WATER_COLOR, fillAlpha: 0.3, color: '#00001e', width: 1 }) },
    { layer: 'wastewater_plant_polygon', minZoom: 10,
      style: () => ({ fill: '#BAA87B', fillAlpha: 0.3, color: '#00001e', width: 1 }) },
    { layer: 'pumping_station_polygon', minZoom: 10,
      style: () => ({ fill: WATER_COLOR, fillAlpha: 0.3, color: '#00001e', width: 1 }) },
    { layer: 'pressurised_waterway', minZoom: 3,
      style: (p, z) => ({ color: oimWaterColor(p), width: oimLerp(z, 3, 0.3, 16, 4) }) },
    { layer: 'water_pipeline', minZoom: 3,
      style: (p, z) => ({ color: oimWaterColor(p),
        width: oimLerp(z, 3, 1, 18, p.usage === 'transmission' ? 10 : 3) }) },
    { layer: 'water_well', minZoom: 8,
      style: (p, z) => ({ fill: WATER_COLOR, radius: oimLerp(z, 8, 1, 18, 6), color: '#000', width: 1 }) },
    { layer: 'water_tower', minZoom: 10,
      style: (p, z) => ({ fill: WATER_COLOR, radius: oimLerp(z, 10, 1.5, 17, 5), color: '#fff', width: 1 }) },
    { layer: 'water_treatment_plant_point', minZoom: 5,
      style: (p, z) => ({ fill: WATER_COLOR, radius: oimLerp(z, 5, 2, 14, 5), color: '#00001e', width: 1 }) },
    { layer: 'wastewater_plant_point', minZoom: 5,
      style: (p, z) => ({ fill: '#BAA87B', radius: oimLerp(z, 5, 2, 14, 5), color: '#00001e', width: 1 }) },
    { layer: 'pumping_station_point', minZoom: 7,
      style: (p, z) => ({ fill: WATER_COLOR, radius: oimLerp(z, 7, 1.5, 14, 4), color: '#00001e', width: 1 }) },
  ],
  telecoms: [
    { layer: 'telecoms_communication_line',
      style: (p, z) => oimState(p, { color: '#61637A', width: oimLerp(z, 3, 0.3, 11, 2), dash: [3, 2] }) },
    // O data center vem como polígono OU ponto em `telecoms_data_center` dos
    // zooms médios em diante; antes disso, só os centróides em `_point`.
    { layer: 'telecoms_data_center_point', maxZoom: 9,
      style: (p, z) => ({ fill: '#7D59AB', radius: oimLerp(z, 4, 1.5, 9, 3), color: '#fff', width: 1 }) },
    { layer: 'telecoms_data_center', minZoom: 10,
      style: () => ({ fill: '#7D59AB', fillAlpha: 0.3, radius: 4, color: '#000', width: 1 }) },
    { layer: 'telecoms_exchange', minZoom: 10,
      style: () => ({ fill: '#7D59AB', fillAlpha: 0.3, radius: 3.5, color: '#000', width: 1 }) },
    { layer: 'telecoms_cabinet', minZoom: 14,
      style: () => ({ fill: '#61637A', radius: 2 }) },
    { layer: 'telecoms_antenna', minZoom: 13,
      style: (p) => oimState(p, { fill: '#9a8bc0', radius: 2, color: '#fff', width: 0.5 }) },
    { layer: 'telecoms_mast', minZoom: 10,
      style: (p, z) => oimState(p, { fill: '#61637A', radius: oimLerp(z, 10, 1.5, 16, 4), color: '#fff', width: 1 }) },
  ],
  petroleum: [
    { layer: 'petroleum_site', minZoom: 7,
      style: () => ({ fill: '#CC9F83', fillAlpha: 0.25, color: '#8c6d5a', width: 1 }) },
    // Contorno escuro por baixo do duto (o "case" do OIM).
    { layer: 'petroleum_pipeline', minZoom: 7,
      style: (p, z) => ({ color: '#666', width: oimLerp(z, 8, 1.5, 16, p.usage === 'transmission' ? 5.5 : 3) }) },
    { layer: 'petroleum_pipeline',
      style: (p, z) => ({ color: oimPetroleumColor(p),
        width: oimLerp(z, 3, 1, 16, p.usage === 'transmission' ? 4 : 1.5),
        dash: p.location === 'underwater' ? [4, 2] : null }) },
    { layer: 'petroleum_well', minZoom: 10,
      style: (p, z) => ({ fill: '#6B6B6B', radius: oimLerp(z, 10, 1, 16, 3.5) }) },
  ],
};
// cores-de-dados: fim

// Pinta um tile. `scale` = px CSS por unidade do tile; (dx, dy) = deslocamento
// em px CSS do canto (≠ 0 só no overzoom, quando o tile é um pedaço do pai).
function drawOimTile(ctx, data, rules, z, scale, dx, dy) {
  for (const rule of rules) {
    if (z < (rule.minZoom ?? 0) || z > (rule.maxZoom ?? 99)) continue;
    const layer = data[rule.layer];
    if (!layer) continue;
    const k = scale * 4096 / layer.extent;
    const X = (v) => v * k + dx, Y = (v) => v * k + dy;
    for (const f of layer.features) {
      const s = rule.style(f.props, z);
      if (!s) continue;
      ctx.globalAlpha = s.alpha ?? 1;
      ctx.setLineDash(s.dash || []);
      ctx.beginPath();
      if (f.type === 1) {
        for (const r of f.rings) {
          ctx.moveTo(X(r[0]) + s.radius, Y(r[1]));
          ctx.arc(X(r[0]), Y(r[1]), s.radius, 0, 2 * Math.PI);
        }
        ctx.fillStyle = s.fill;
        ctx.fill();
        if (s.color && s.width) { ctx.strokeStyle = s.color; ctx.lineWidth = s.width; ctx.stroke(); }
        continue;
      }
      for (const r of f.rings) {
        ctx.moveTo(X(r[0]), Y(r[1]));
        for (let i = 2; i < r.length; i += 2) ctx.lineTo(X(r[i]), Y(r[i + 1]));
      }
      if (f.type === 3 && s.fill) {
        ctx.globalAlpha = (s.alpha ?? 1) * (s.fillAlpha ?? 1);
        ctx.fillStyle = s.fill;
        ctx.fill('evenodd');
        ctx.globalAlpha = s.alpha ?? 1;
      }
      if (s.color && s.width) {
        ctx.strokeStyle = s.color;
        ctx.lineWidth = s.width;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    }
  }
  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
}

let _oimErrorToastShown = false;
const OimLayer = L.GridLayer.extend({
  options: {
    tileSize: 512,
    maxZoom: 19,
    minZoom: 2,
    updateWhenIdle: true,
    updateWhenZooming: false,
    attribution: OIM_ATTRIBUTION,
  },
  initialize(theme, options) {
    this._theme = theme;
    this._rules = OIM_THEMES[theme];
    L.GridLayer.prototype.initialize.call(this, options);
    this.on('tileerror', () => {
      if (_oimErrorToastShown) return;
      _oimErrorToastShown = true;
      showToast('OpenInfraMap indisponível agora — tente de novo mais tarde');
    });
  },
  createTile(coords, done) {
    const tile = L.DomUtil.create('canvas', 'leaflet-tile');
    const size = this.getTileSize().x;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    tile.width = tile.height = size * dpr;
    // Tile 512 do Leaflet no zoom Z == tile do OIM no zoom Z−1.
    const oz = coords.z - 1;
    const d = Math.max(0, oz - OIM_MAX_ZOOM);           // níveis de overzoom
    const sub = 2 ** d;
    const px = Math.floor(coords.x / sub), py = Math.floor(coords.y / sub);
    fetchOimTile(this._theme, oz - d, px, py).then((data) => {
      const ctx = tile.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawOimTile(ctx, data, this._rules, oz, size * sub / 4096,
        -(coords.x - px * sub) * size, -(coords.y - py * sub) * size);
      done(null, tile);
    }, (err) => done(err, tile));
    return tile;
  },
});
const oimPower     = new OimLayer('power',     { pane: LAYER_PANE('oim-power') });
const oimWater     = new OimLayer('water',     { pane: LAYER_PANE('oim-water') });
const oimTelecoms  = new OimLayer('telecoms',  { pane: LAYER_PANE('oim-telecoms') });
const oimPetroleum = new OimLayer('petroleum', { pane: LAYER_PANE('oim-petroleum') });

// Clique-pra-inspecionar: o canvas não tem eventos por feição, então no clique
// do mapa refazemos o teste de acerto contra o tile decodificado (já no LRU) de
// cada tema visível, da regra de cima pra baixo. A tolerância é em px de tela.
const OIM_KIND_PT = {
  power_line: 'Linha de energia', power_tower: 'Torre de energia', power_transformer: 'Transformador',
  power_substation: 'Subestação', power_substation_point: 'Subestação',
  power_plant: 'Usina', power_plant_point: 'Usina',
  water_pipeline: 'Adutora / tubulação', pressurised_waterway: 'Conduto forçado',
  water_reservoir: 'Reservatório', water_tower: 'Reservatório elevado', water_well: 'Poço',
  water_treatment_plant_polygon: 'Estação de tratamento de água', water_treatment_plant_point: 'Estação de tratamento de água',
  wastewater_plant_polygon: 'Estação de tratamento de esgoto', wastewater_plant_point: 'Estação de tratamento de esgoto',
  pumping_station_polygon: 'Estação elevatória', pumping_station_point: 'Estação elevatória',
  telecoms_communication_line: 'Cabo de telecomunicação', telecoms_mast: 'Torre de telecom',
  telecoms_antenna: 'Antena', telecoms_cabinet: 'Armário de telecom', telecoms_exchange: 'Central telefônica',
  telecoms_data_center: 'Data center', telecoms_data_center_point: 'Data center',
  petroleum_pipeline: 'Duto', petroleum_site: 'Instalação de petróleo/gás', petroleum_well: 'Poço de petróleo/gás',
};
const OIM_SUBSTANCE_PT = {
  water: 'água', rainwater: 'água pluvial', hot_water: 'água quente', wastewater: 'esgoto', sewage: 'esgoto',
  steam: 'vapor', gas: 'gás', natural_gas: 'gás natural', lpg: 'GLP', lng: 'GNL', cng: 'GNV', oil: 'petróleo',
  fuel: 'combustível', hydrogen: 'hidrogênio', ngl: 'líquidos de gás natural', condensate: 'condensado',
};
const OIM_SOURCE_PT = {
  solar: 'solar', wind: 'eólica', hydro: 'hidrelétrica', nuclear: 'nuclear', coal: 'carvão', gas: 'gás',
  oil: 'óleo', diesel: 'diesel', biomass: 'biomassa', biogas: 'biogás', waste: 'resíduos',
};
const OIM_LOCATION_PT = { underground: 'subterrâneo', underwater: 'submerso', overground: 'aéreo', overhead: 'aéreo', indoor: 'interno' };

function oimPopupHtml(layerName, p) {
  let kind = OIM_KIND_PT[layerName] || layerName;
  if (layerName === 'power_line') {
    kind = p.type === 'cable' ? 'Cabo de energia'
      : p.type === 'minor_line' ? 'Linha de distribuição' : 'Linha de transmissão';
  }
  const rows = [];
  const row = (k, v) => { if (v != null && v !== '') rows.push(`<tr><th>${k}</th><td>${escapeHtml(String(v))}</td></tr>`); };
  row('Operadora', p.operator);
  const kv = [p.voltage, p.voltage_2, p.voltage_3, p.voltage_4].map(oimNum).filter((n) => n)
    .map((n) => `${+n.toFixed(1)}`.replace('.', ','));
  if (kv.length) row('Tensão', `${[...new Set(kv)].join(' / ')} kV`);
  row('Circuitos', p.circuits);
  if (layerName === 'power_line' || layerName.startsWith('power_substation')) {
    row('Frequência', String(p.frequency) === '0' ? 'corrente contínua (HVDC)' : (p.frequency ? `${p.frequency} Hz` : ''));
  }
  if (p.substation) row('Tipo', p.substation);
  if (p.source) row('Fonte', OIM_SOURCE_PT[p.source] || p.source);
  row('Potência', p.output);
  if (p.substance) row('Substância', OIM_SUBSTANCE_PT[p.substance] || p.substance);
  if (oimNum(p.diameter)) row('Diâmetro', `${p.diameter} mm`);
  if (p.usage === 'transmission') row('Uso', 'transmissão');
  if (p.location) row('Local', OIM_LOCATION_PT[p.location] || p.location);
  row('Ref.', p.ref);
  row('Início de operação', p.start_date);
  const flags = [p.construction && 'em construção', p.disused && 'desativado'].filter(Boolean);
  // osm_id negativo = relation (convenção do imposm, que alimenta o OIM).
  let osm = '';
  const id = oimNum(p.osm_id);
  if (id) {
    const type = id < 0 ? 'relation' : p.is_node ? 'node' : 'way';
    osm = `<a href="https://www.openstreetmap.org/${type}/${Math.abs(id)}" target="_blank" rel="noopener">ver no OSM ↗</a>`;
  }
  return `<div class="oim-popup"><strong>${escapeHtml(p.name || kind)}</strong>`
    + (p.name ? `<div class="oim-kind">${escapeHtml(kind)}</div>` : '')
    + (flags.length ? `<div class="oim-kind">${flags.join(', ')}</div>` : '')
    + (rows.length ? `<table>${rows.join('')}</table>` : '')
    + (osm ? `<div class="oim-osm">${osm}</div>` : '')
    + '</div>';
}

// Distância² de (px,py) ao segmento (ax,ay)–(bx,by).
function _segDist2(px, py, ax, ay, bx, by) {
  const vx = bx - ax, vy = by - ay;
  const L2 = vx * vx + vy * vy;
  let t = L2 ? ((px - ax) * vx + (py - ay) * vy) / L2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = ax + t * vx - px, qy = ay + t * vy - py;
  return qx * qx + qy * qy;
}
function _ringContains(r, x, y) {
  let inside = false;
  for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
    const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
// Feição sob (x, y) em unidades do tile; `unitPx` = px de tela por unidade.
function oimHitTest(data, rules, z, x, y, unitPx) {
  const TOL_PX = 6;
  for (let ri = rules.length - 1; ri >= 0; ri--) {
    const rule = rules[ri];
    if (z < (rule.minZoom ?? 0) || z > (rule.maxZoom ?? 99)) continue;
    const layer = data[rule.layer];
    if (!layer) continue;
    const u = unitPx * 4096 / layer.extent;            // px por unidade DESTA camada
    const lx = x * layer.extent / 4096, ly = y * layer.extent / 4096;
    for (let fi = layer.features.length - 1; fi >= 0; fi--) {
      const f = layer.features[fi];
      const s = rule.style(f.props, z);
      if (!s) continue;
      if (f.type === 1) {
        const tol = ((s.radius || 2) + TOL_PX) / u;
        if (f.rings.some((r) => (r[0] - lx) ** 2 + (r[1] - ly) ** 2 <= tol * tol)) return { layer: rule.layer, f };
      } else if (f.type === 3 && s.fill) {
        let inside = false;
        for (const r of f.rings) if (_ringContains(r, lx, ly)) inside = !inside;
        if (inside) return { layer: rule.layer, f };
      } else {
        const tol = ((s.width || 1) / 2 + TOL_PX) / u;
        for (const r of f.rings) {
          for (let i = 2; i < r.length; i += 2) {
            if (_segDist2(lx, ly, r[i - 2], r[i - 1], r[i], r[i + 1]) <= tol * tol) return { layer: rule.layer, f };
          }
        }
      }
    }
  }
  return null;
}

map.on('click', async (e) => {
  if (drawingMode) return;                 // o editor de traçado é dono do clique
  // Clique num marcador/rota/popup é deles — o evento ainda borbulha até o mapa.
  if (e.originalEvent?.target?.closest?.('.leaflet-interactive, .leaflet-marker-icon, .leaflet-popup')) return;
  // Ordem: o tema mais alto no empilhamento ganha.
  const themes = [['oim-power', oimPower], ['oim-water', oimWater],
    ['oim-telecoms', oimTelecoms], ['oim-petroleum', oimPetroleum]]
    .filter(([, l]) => map.hasLayer(l))
    .sort(([a], [b]) => layerOrder.indexOf(b) - layerOrder.indexOf(a));
  if (!themes.length) return;
  const zoom = map.getZoom();
  const Z = Math.min(Math.round(zoom), OIM_MAX_ZOOM + 1);  // zoom do tile 512 no Leaflet
  const zStyle = Math.round(zoom) - 1;                    // o mesmo `z` do desenho
  const pt = map.project(e.latlng, Z);
  const n = 2 ** (Z - 1);
  const tx = Math.floor(pt.x / 512), ty = Math.floor(pt.y / 512);
  const x = (pt.x / 512 - tx) * 4096, y = (pt.y / 512 - ty) * 4096;
  const unitPx = 512 / 4096 * 2 ** (zoom - Z);
  for (const [, l] of themes) {
    let data;
    try { data = await fetchOimTile(l._theme, Z - 1, ((tx % n) + n) % n, ty); } catch { continue; }
    const hit = oimHitTest(data, l._rules, zStyle, x, y, unitPx);
    if (hit) {
      L.popup({ maxWidth: 280, className: 'oim-popup-wrap' })
        .setLatLng(e.latlng).setContent(oimPopupHtml(hit.layer, hit.f.props)).openOn(map);
      return;
    }
  }
});

// ─── Enchente de 1929 (cota 724 m) ───────────────────────────────────────────
// Mancha de "banheira": todo o relevo ATUAL até 724 m ligado às calhas do
// Tietê, Pinheiros e Tamanduateí. Assada por scripts/build-enchente.py (DEM de
// SP + FABDEM) — ver lá as hipóteses e o corte a jusante de Barueri. É um
// GeoJSON pequeno (~225 kB, gzip no transporte), baixado só quando a camada é
// ligada pela primeira vez. Não-interativa: cobre a várzea inteira e não pode
// roubar o clique das rotas nem do editor de traçado. A opacidade vai no PANE
// (não no estilo), pra contorno e preenchimento esmaecerem juntos.
const ENCHENTE_1929_URL = './geo/enchente-1929.geojson';
const ENCHENTE_1929_DEFAULT_PCT = 70;
// O slider só reaplica opacidade no `input`, e o restore só toca no que difere
// do default — então o pane já nasce no default.
map.getPane(LAYER_PANE('enchente-1929')).style.opacity = String(ENCHENTE_1929_DEFAULT_PCT / 100);
const enchente1929 = L.geoJSON(null, {
  pane: LAYER_PANE('enchente-1929'),
  interactive: false,
  style: { color: WATER_COLOR_DARK, weight: 1, fillColor: WATER_COLOR, fillOpacity: 0.85 },
  attribution: 'Enchente de 1929 (cota 724 m): modelo Pedal Hidrográfico sobre DEM de SP + FABDEM',
});
let _enchenteLoad = null;
enchente1929.on('add', () => {
  if (_enchenteLoad) return;
  _enchenteLoad = fetch(ENCHENTE_1929_URL)
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((fc) => enchente1929.addData(fc))
    .catch((err) => {
      _enchenteLoad = null;   // deixa o próximo liga/desliga tentar de novo
      console.warn('[enchente-1929]', err);
      failToast('a enchente de 1929', err);
    });
});

// ─── Metrô e trens (dados do Bici Busão Sampa) ───────────────────────────────
// Linhas 1–15 e 17 do Metrô, ViaQuatro, ViaMobilidade, LinhaUni, CPTM e TIC
// Trens, com as estações. NÃO há cópia no amora: os dados são lidos de
// busao.bicisampa.info (repo danlessa/bicibusaosampa), que os regenera do OSM
// toda semana — rail.geojson (trilhos `kind: track` por `ref` + estações
// `kind: station` com `refs`) e rail-lines.json (nome, operadora, cor oficial,
// modo, horários e a regra da bicicleta). CORS aberto nos dois; o status AO
// VIVO de lá (/api/rail-status) não tem CORS, então aqui vai só a regra
// escrita, com link pro busão. Baixados só quando a camada é ligada.
//
// Estações: círculo branco com anel na cor da linha (anel escuro na
// integração entre linhas), só do zoom 12 em diante — abaixo disso viram
// confete. Sem os símbolos do Metrô/CPTM de propósito (licença não conferida).
// Tudo é vetor no pane da camada (gira com o mapa); a opacidade vai no pane.
const BUSAO_BASE = 'https://busao.bicisampa.info/';
const RAIL_STATIONS_MIN_ZOOM = 12;
const RAIL_DEFAULT_PCT = 100;
const railTracks = L.featureGroup();
const railStations = L.featureGroup();
const railLayer = L.layerGroup([railTracks], {
  attribution: [OSM_CREDIT, BUSAO_CREDIT].join(CREDIT_SEP),
});
// Cor vinda de outro site entra num atributo style: só aceita hex.
const railColor = (c) => (/^#[0-9a-f]{3,8}$/i.test(c || '') ? c : tokens.map.rail.unknown);
let _railLoad = null, _railLines = null, _railBikeSummary = '';

function railLineRow(line) {
  return `<div class="rail-row"><span class="rail-chip" style="background:${railColor(line.color)}">${escapeHtml(line.ref)}</span>`
    + `${escapeHtml(line.name)} <span class="rail-op">· ${escapeHtml(line.operator || '')}</span></div>`;
}
function railPopupHtml(title, lines) {
  return `<div class="rail-popup">${title ? `<strong>${escapeHtml(title)}</strong>` : ''}`
    + lines.map(railLineRow).join('')
    + (_railBikeSummary ? `<p class="rail-bike">🚲 ${escapeHtml(_railBikeSummary)}</p>` : '')
    + '<a href="https://busao.bicisampa.info/" target="_blank" rel="noopener">bici liberada agora? busao.bicisampa.info ↗</a>'
    + '</div>';
}
// Estação: o popup de linhas + "Traçar até aqui" (ver routeToRowHtml).
function railStationPopupHtml(name, lines, lat, lon) {
  return railPopupHtml(name, lines).replace(/<\/div>$/, `${routeToRowHtml(lat, lon, name)}</div>`);
}
// Clique abre o popup — menos no editor de traçado, que é dono do clique.
function railOnClick(layer, html) {
  layer.on('click', (e) => {
    if (drawingMode) return;
    L.popup({ maxWidth: 300 }).setLatLng(e.latlng).setContent(html()).openOn(map);
  });
}
function railSyncStations() {
  const want = map.hasLayer(railLayer) && map.getZoom() >= RAIL_STATIONS_MIN_ZOOM;
  if (want && !railLayer.hasLayer(railStations)) railLayer.addLayer(railStations);
  else if (!want && railLayer.hasLayer(railStations)) railLayer.removeLayer(railStations);
}
map.on('zoomend', railSyncStations);

function loadRail() {
  if (_railLoad) return _railLoad;
  const get = (f) => fetch(BUSAO_BASE + f).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
  _railLoad = Promise.all([get('data/rail-lines.json'), get('data/rail.geojson')]).then(([cfg, geo]) => {
    _railLines = new Map((cfg.lines || []).map((l) => [String(l.ref), l]));
    _railBikeSummary = cfg.bikeRules?.summary || '';
    const pane = LAYER_PANE('metro-trens');
    for (const f of geo.features || []) {
      const p = f.properties || {}, g = f.geometry;
      if (p.kind === 'track' && g) {
        const line = _railLines.get(String(p.ref));
        if (!line) continue;
        const parts = g.type === 'MultiLineString' ? g.coordinates : g.type === 'LineString' ? [g.coordinates] : [];
        const latlngs = parts.map((part) => part.map(([lon, lat]) => [lat, lon]));
        // Contorno branco por baixo: a cor oficial some no relevo colorido sem ele.
        L.polyline(latlngs, { pane, color: tokens.map.line.casing, weight: 6, opacity: 0.9, interactive: false }).addTo(railTracks);
        const track = L.polyline(latlngs, { pane, color: railColor(line.color), weight: 3.5, opacity: 1 });
        track.bindTooltip(escapeHtml(line.name), { sticky: true, className: 'osm-tip' });
        railOnClick(track, () => railPopupHtml('', [line]));
        track.addTo(railTracks);
      } else if (p.kind === 'station' && g?.type === 'Point') {
        const lines = (p.refs || []).map((r) => _railLines.get(String(r))).filter(Boolean);
        const [lon, lat] = g.coordinates;
        const ring = lines.length === 1 ? railColor(lines[0].color) : tokens.map.rail.interchange;
        const st = L.circleMarker([lat, lon], {
          pane, radius: 5, color: ring, weight: 2.5, fillColor: tokens.map.rail.station, fillOpacity: 1,
        });
        st.bindTooltip(escapeHtml(p.name || ''), { direction: 'top', offset: [0, -6] });
        railOnClick(st, () => railStationPopupHtml(p.name, lines, lat, lon));
        st.addTo(railStations);
      }
    }
    railSyncStations();
  }).catch((err) => {
    _railLoad = null;             // o próximo liga/desliga tenta de novo
    console.warn('[metro-trens]', err);
    failToast('metrô e trens', err);
  });
  return _railLoad;
}
railLayer.on('add', () => { loadRail(); railSyncStations(); });
map.getPane(LAYER_PANE('metro-trens')).style.opacity = String(RAIL_DEFAULT_PCT / 100);

// ─── Ônibus com bicicleta (dados do Bici Busão Sampa) ────────────────────────
// Itinerários das linhas que levam bici: SPTrans (superarticulados de 23 m) e
// seletivos da EMTU. Como no metrô, NÃO há cópia no amora: bike-buses.json e
// emtu-seletivo.json dão as linhas e a regra escrita (`lines[].code`,
// `rules.summary`); bus-routes.geojson e emtu-routes.geojson, os traçados
// (LineString por sentido — `code`, `sentido`, `headsign`, `name`). Mudou o
// formato lá, mude aqui. A posição ao vivo dos ônibus fica no próprio busão.
// Baixados só quando a camada liga; opacidade no pane.
const BUS_BIKE_DEFAULT_PCT = 100;
const BUS_BIKE_COLOR = { sptrans: tokens.map.bus.sptrans, emtu: tokens.map.bus.emtu };
const busBikeLayer = L.featureGroup([], {
  attribution: [OSM_CREDIT, 'SPTrans', 'EMTU', BUSAO_CREDIT].join(CREDIT_SEP),
});
let _busBikeLoad = null;

function busBikePopupHtml(p, color, summary) {
  return `<div class="rail-popup"><div class="rail-row"><span class="rail-chip" style="background:${color}">${escapeHtml(p.code)}</span>`
    + `${escapeHtml(p.name || '')}</div>`
    + (p.headsign ? `<div class="rail-row"><span class="rail-op">sentido ${escapeHtml(p.headsign)}</span></div>` : '')
    + (summary ? `<p class="rail-bike">🚲 ${escapeHtml(summary)}</p>` : '')
    + '<a href="https://busao.bicisampa.info/" target="_blank" rel="noopener">bici liberada agora? busao.bicisampa.info ↗</a>'
    + '</div>';
}
function loadBusBike() {
  if (_busBikeLoad) return _busBikeLoad;
  const get = (f) => fetch(BUSAO_BASE + f).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
  const none = { lines: [], rules: {}, features: [] };
  _busBikeLoad = Promise.all([
    get('data/bike-buses.json'), get('data/bus-routes.geojson'),
    // EMTU é o complemento: se falhar, a SPTrans ainda aparece.
    get('data/emtu-seletivo.json').catch(() => none), get('data/emtu-routes.geojson').catch(() => none),
  ]).then(([spCfg, spGeo, emtuCfg, emtuGeo]) => {
    const pane = LAYER_PANE('onibus-bici');
    const lines = [];
    for (const [cfg, geo, color] of [[spCfg, spGeo, BUS_BIKE_COLOR.sptrans], [emtuCfg, emtuGeo, BUS_BIKE_COLOR.emtu]]) {
      const codes = new Set((cfg.lines || []).map((l) => l.code));
      for (const f of geo.features || []) {
        const p = f.properties || {};
        if (f.geometry?.type !== 'LineString' || !codes.has(p.code)) continue;
        lines.push({ p, color, summary: cfg.rules?.summary || '', latlngs: f.geometry.coordinates.map(([lon, lat]) => [lat, lon]) });
      }
    }
    // Contornos ANTES de todas as linhas: várias linhas dividem a mesma rua, e
    // o contorno de uma não pode cobrir a cor da vizinha.
    for (const l of lines) L.polyline(l.latlngs, { pane, color: tokens.map.line.casing, weight: 5, opacity: 0.8, interactive: false }).addTo(busBikeLayer);
    for (const l of lines) {
      const route = L.polyline(l.latlngs, { pane, color: l.color, weight: 3, opacity: 1 });
      route.bindTooltip(`${escapeHtml(l.p.code)}${l.p.headsign ? ` → ${escapeHtml(l.p.headsign)}` : ''}`, { sticky: true, className: 'osm-tip' });
      railOnClick(route, () => busBikePopupHtml(l.p, l.color, l.summary));
      route.addTo(busBikeLayer);
    }
  }).catch((err) => {
    _busBikeLoad = null;          // o próximo liga/desliga tenta de novo
    console.warn('[onibus-bici]', err);
    failToast('os ônibus com bicicleta', err);
  });
  return _busBikeLoad;
}
busBikeLayer.on('add', () => { loadBusBike(); });
map.getPane(LAYER_PANE('onibus-bici')).style.opacity = String(BUS_BIKE_DEFAULT_PCT / 100);

// ─── Rotas salvas no Amora (biblioteca do Traçar) ────────────────────────────
// As rotas do GET /saved-routes?detail=1 — a mesma listagem do modal Carregar,
// com o traçado menos reamostrado (a miniatura de 80 pontos corta esquina
// demais no mapa). Sem backend same-origin a camada fica vazia, com aviso.
// O clique abre o resumo; "Abrir no Traçar" carrega a rota no editor.
const SAVED_ROUTES_DEFAULT_PCT = 100;
const SAVED_ROUTE_COLOR = tokens.map.route.saved;
const savedRoutesLayer = L.featureGroup();
let _savedRoutesLoad = null, _savedRoutesLayerGen = 0;

function savedRoutePopupNode(r) {
  const box = document.createElement('div');
  box.className = 'rail-popup';
  const nf = new Intl.NumberFormat('pt-BR', { maximumFractionDigits: 1 });
  const facts = [
    Number.isFinite(r.distMeters) ? `${nf.format(r.distMeters / 1000)} km` : null,
    Number.isFinite(r.stats?.ascentM) ? `↑ ${Math.round(r.stats.ascentM)} m` : null,
    Number.isFinite(r.stats?.energyKj) ? `${Math.round(r.stats.energyKj)} kJ` : null,
  ].filter(Boolean).join(' · ');
  box.innerHTML = `<strong>${escapeHtml(r.name || r.slug || 'Rota salva')}</strong>`
    + (facts ? `<div class="rail-row"><span class="rail-op">${facts}</span></div>` : '')
    + '<p class="rail-bike"><button type="button" class="secondary-btn saved-route-open">Abrir no Traçar</button></p>'
    + (r.slug ? `<a href="${escapeHtml(savedRouteShareUrl(r.slug))}" target="_blank" rel="noopener">link da rota ↗</a>` : '');
  box.querySelector('.saved-route-open').addEventListener('click', () => {
    map.closePopup();
    loadSavedRoute(r.id, r.name);
  });
  return box;
}
function loadSavedRoutesLayer() {
  if (_savedRoutesLoad) return _savedRoutesLoad;
  const gen = ++_savedRoutesLayerGen;
  _savedRoutesLoad = fetch('./saved-routes?detail=1', { cache: 'no-store' }).then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }).then((data) => {
    if (gen !== _savedRoutesLayerGen) return;
    savedRoutesLayer.clearLayers();
    const pane = LAYER_PANE('saved-routes');
    const routes = (data.routes || []).filter((r) => r.preview?.length >= 2);
    for (const r of routes) L.polyline(r.preview, { pane, color: tokens.map.line.casing, weight: 6, opacity: 0.8, interactive: false }).addTo(savedRoutesLayer);
    for (const r of routes) {
      const line = L.polyline(r.preview, { pane, color: SAVED_ROUTE_COLOR, weight: 3.5, opacity: 1 });
      line.bindTooltip(escapeHtml(r.name || r.slug || ''), { sticky: true, className: 'osm-tip' });
      line.on('click', (e) => {
        if (drawingMode) return;
        L.popup({ maxWidth: 300 }).setLatLng(e.latlng).setContent(savedRoutePopupNode(r)).openOn(map);
      });
      line.addTo(savedRoutesLayer);
    }
  }).catch((err) => {
    if (gen !== _savedRoutesLayerGen) return;
    _savedRoutesLoad = null;      // o próximo liga/desliga tenta de novo
    console.warn('[saved-routes]', err);
    failToast('as rotas salvas', err);
  });
  return _savedRoutesLoad;
}
// Depois de salvar/excluir: a próxima ligada rebusca; ligada agora, rebusca já.
function refreshSavedRoutesLayer() {
  _savedRoutesLoad = null;
  if (map.hasLayer(savedRoutesLayer)) loadSavedRoutesLayer();
}
savedRoutesLayer.on('add', () => { loadSavedRoutesLayer(); });
map.getPane(LAYER_PANE('saved-routes')).style.opacity = String(SAVED_ROUTES_DEFAULT_PCT / 100);

// ─── Onde comer (wiki do Pedal) ──────────────────────────────────────────────
// Lugares para comer indicados por quem pedala, lidos AO VIVO da página "Onde
// comer" do wiki (pedalhidrografi.co/wiki/Onde_comer) — a página é a fonte, não
// há cópia no amora. Lá cada lugar é um {{Lugar para comer}}; o Módulo:Onde
// comer monta as feições e o Kartographer as publica na API (prop=mapdata, CORS
// aberto com origin=*). O contrato das propriedades (id, nome, regiao,
// endereco, metro, tipo, bicicleta, instagram, site, aproximado) e as fontes do
// módulo/predefinições estão em docs/wiki/onde-comer/ — mudou lá, mude aqui.
// Cada lugar vem em dois grupos (o <maplink> da ficha e o <mapframe> do topo,
// o único que traz a região): junta por id. Baixado só quando a camada liga.
// Deep link: /#comer=<id> (o "no amora" de cada ficha do wiki).
const WIKI_BASE = 'https://pedalhidrografi.co/';
const COMER_PAGE = 'Onde_comer';
const COMER_COLOR = tokens.map.food.marker;
const COMER_DEFAULT_PCT = 100;
const comerLayer = L.featureGroup([], {
  attribution: `Onde comer: <a href="${WIKI_BASE}wiki/${COMER_PAGE}" target="_blank" rel="noopener">wiki do Pedal Hidrográfico</a>`,
});
const comerMarkers = new Map();   // id → circleMarker
let _comerLoad = null;

// mapdata = { query: { pages: [{ mapdata: ['<JSON {grupo: [feição | {features}]}>'] }] } }
function comerPlaces(resp) {
  const byId = new Map();
  for (const pg of resp?.query?.pages || []) {
    for (const raw of pg.mapdata || []) {
      let groups;
      try { groups = JSON.parse(raw); } catch { continue; }
      for (const g of Object.values(groups || {})) {
        for (const item of Array.isArray(g) ? g : [g]) {
          for (const f of item?.features || [item]) {
            const p = f?.properties, c = f?.geometry?.coordinates;
            if (f?.geometry?.type !== 'Point' || !p?.id || !Array.isArray(c)) continue;
            const lat = Number(c[1]), lon = Number(c[0]);
            if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
            byId.set(p.id, { ...byId.get(p.id), ...p, lat, lon });
          }
        }
      }
    }
  }
  return [...byId.values()];
}

function comerPopupHtml(p) {
  const wikiUrl = `${WIKI_BASE}wiki/${COMER_PAGE}#${encodeURIComponent(p.id)}`;
  const where = [p.endereco, p.metro ? `metrô ${p.metro}` : ''].filter(Boolean).join(' · ');
  const links = [];
  if (/^[\w.]+$/.test(p.instagram || '')) {
    links.push(`<a href="https://www.instagram.com/${p.instagram}/" target="_blank" rel="noopener">@${escapeHtml(p.instagram)}</a>`);
  }
  if (/^https?:\/\//.test(p.site || '')) {
    links.push(`<a href="${escapeHtml(p.site)}" target="_blank" rel="noopener">site</a>`);
  }
  links.push(`<a href="${wikiUrl}" target="_blank" rel="noopener">ver/editar no wiki ↗</a>`);
  return `<div class="comer-popup"><strong>${escapeHtml(p.nome || p.id)}</strong>`
    + (p.regiao ? ` <span class="comer-reg">· ${escapeHtml(p.regiao)}</span>` : '')
    + (p.tipo ? `<p>${escapeHtml(p.tipo)}</p>` : '')
    + `<p class="comer-bike">🚲 ${p.bicicleta ? escapeHtml(p.bicicleta) : '<em>sem info da bicicleta ainda</em>'}</p>`
    + (where ? `<p class="comer-where">${escapeHtml(where)}${p.aproximado ? ' <em>(posição aproximada)</em>' : ''}</p>` : '')
    + `<p class="comer-links">${links.join(' · ')}</p>`
    + '<p class="comer-note">Horários mudam: confira antes de sair.</p>'
    + routeToRowHtml(p.lat, p.lon, p.nome || p.id) + '</div>';
}

function loadComer() {
  if (_comerLoad) return _comerLoad;
  const qs = new URLSearchParams({
    action: 'query', prop: 'mapdata', titles: COMER_PAGE, mpdlimit: 'max',
    format: 'json', formatversion: '2', origin: '*',
  });
  _comerLoad = fetch(`${WIKI_BASE}w/api.php?${qs}`)
    .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
    .then((resp) => {
      const pane = LAYER_PANE('onde-comer');
      comerLayer.clearLayers();
      comerMarkers.clear();
      const places = comerPlaces(resp);
      if (!places.length) showToast('Onde comer: nenhum lugar com coordenadas no wiki ainda.');
      for (const p of places) {
        const m = L.circleMarker([p.lat, p.lon], {
          pane, radius: 7, color: tokens.map.marker.outline, weight: 2, fillColor: COMER_COLOR, fillOpacity: 1,
        });
        m.bindTooltip(escapeHtml(p.nome || p.id), { direction: 'top', offset: [0, -7] });
        // No editor de traçado o popup também abre: é por ele que o lugar
        // entra na rota ("Traçar até aqui" — ver routeToRowHtml).
        m.bindPopup(() => comerPopupHtml(p), { maxWidth: 280 });
        m.addTo(comerLayer);
        comerMarkers.set(p.id, m);
      }
    })
    .catch((err) => {
      _comerLoad = null;            // o próximo liga/desliga tenta de novo
      console.warn('[onde-comer]', err);
      failToast('os lugares para comer', err);
    });
  return _comerLoad;
}
comerLayer.on('add', () => { loadComer(); });
map.getPane(LAYER_PANE('onde-comer')).style.opacity = String(COMER_DEFAULT_PCT / 100);

// /#comer=<id>: liga a camada (pelo checkbox, que persiste como um clique) e
// voa até o lugar com o popup aberto.
function tryOpenComerFromHash() {
  const id = new URLSearchParams(location.hash.replace(/^#/, '')).get('comer');
  if (!id) return false;
  window.history.replaceState(null, '', location.pathname + location.search);
  const cb = document.querySelector('.layer-panel .layer-row[data-id="onde-comer"] input[type="checkbox"]');
  if (cb && !cb.checked) {
    cb.checked = true;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
  } else if (!map.hasLayer(comerLayer)) {
    comerLayer.addTo(map);
  }
  loadComer().then(() => {
    const m = comerMarkers.get(id.trim());
    if (!m) { showToast('Esse lugar não está mais no Onde comer do wiki.'); return; }
    map.once('moveend', () => m.openPopup());
    map.flyTo(m.getLatLng(), Math.max(map.getZoom(), 16));
  });
  return true;
}

// ─── Bicicletários e paraciclos (dados do Bici Busão Sampa) ──────────────────
// Onde deixar a bike, como no busao.bicisampa.info: lido AO VIVO de lá
// (data/bike-parking.geojson, gerado de OSM + GeoSampa pelo scripts/parking.mjs
// do repo danlessa/bicibusaosampa; CORS aberto) — sem cópia no amora, como o
// metrô. Propriedades: kind (bicicletario|paraciclo), access (livre|cadastro|
// pago|clientes), name, operator, capacity, covered, hours ("24h" ou agenda
// semanal), biometric, osm ("node/123"). Aberto/fechado, os rótulos de acesso
// e os feriados de SP vêm dos módulos do PRÓPRIO busão, vendorados VERBATIM em
// lib/busao/ (parking.js, schedule.js, time.js — GPL-3.0): re-sincronizar
// copiando os três de public/js/ de lá, sem editar. Ícones = os de lá
// (círculo = paraciclo, casinha = bicicletário, cor = acesso agora, barra =
// fechado). Marcadores em panes que NÃO giram, logo abaixo das fotos; só os da
// vista e só de perto, como lá: bicicletários do zoom 12, paraciclos do 14.
const PARKING_URL = BUSAO_BASE + 'data/bike-parking.geojson';
const PARKING_MIN_ZOOM = { bicicletario: 12, paraciclo: 14 };
const PARKING_COLORS = { livre: tokens.map.parking.livre, cadastro: tokens.map.parking.cadastro, pago: tokens.map.parking.pago, clientes: tokens.map.parking.clientes, closed: tokens.map.parking.closed };
const PARKING_SHAPES = {
  paraciclo: { size: 20, outline: '<circle cx="12" cy="12" r="10"/>', stand: 0 },
  bicicletario: { size: 25, outline: '<path d="M12 1.6 22.6 10.2V21a1.4 1.4 0 0 1-1.4 1.4H2.8A1.4 1.4 0 0 1 1.4 21V10.2Z"/>', stand: 1.6 },
};
const PARKING_LABEL = { bicicletario: 'Bicicletário', paraciclo: 'Paraciclo' };
const parkingSvg = (kind, fill, closed = false) => {
  const { size, outline, stand } = PARKING_SHAPES[kind];
  return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">`
    + `<g fill="${fill}" stroke="${tokens.map.parking.ink}" stroke-width="1.6">${outline}</g>`
    + `<path d="M8.6 16.4V11.4a3.4 3.4 0 0 1 6.8 0v5M6.6 16.6h10.8" transform="translate(0 ${stand})" fill="none" stroke="${tokens.map.parking.symbol}" stroke-width="2.2" stroke-linecap="round"/>`
    + (closed ? `<path d="M4.5 19.5 19.5 4.5" stroke="${tokens.map.parking.ink}" stroke-width="4.2" stroke-linecap="round"/><path d="M4.5 19.5 19.5 4.5" stroke="${tokens.map.parking.symbol}" stroke-width="2" stroke-linecap="round"/>` : '')
    + '</svg>';
};
const PARKING_PANE = { paraciclo: 'bikeParkingPara', bicicletario: 'bikeParkingBici' };
map.createPane(PARKING_PANE.paraciclo, NOROTATE_PANE).style.zIndex = '590';
map.createPane(PARKING_PANE.bicicletario, NOROTATE_PANE).style.zIndex = '591';
const PARKING_ATTRIBUTION = [OSM_CREDIT, 'GeoSampa', BUSAO_CREDIT].join(CREDIT_SEP);
const parkingLayers = {
  bicicletario: L.layerGroup([], { attribution: PARKING_ATTRIBUTION }),
  paraciclo: L.layerGroup([], { attribution: PARKING_ATTRIBUTION }),
};
const parkingMarkers = [];   // { marker, props }
const parkingIcons = new Map();
let _parkingLoad = null, _parkingMod = null, _parkingTimer = null;

function parkingIcon(kind, colorKey) {
  const key = `${kind}|${colorKey}`;
  if (!parkingIcons.has(key)) {
    parkingIcons.set(key, L.divIcon({
      className: 'parking-icon',
      html: parkingSvg(kind, PARKING_COLORS[colorKey] || PARKING_COLORS.clientes, colorKey === 'closed'),
      iconSize: [36, 36],   // alvo de toque em volta do ícone
      iconAnchor: [18, 18],
    }));
  }
  return parkingIcons.get(key);
}

function parkingPopupHtml(p, latlng) {
  const s = _parkingMod.parkingStatus(p);
  const acc = _parkingMod.ACCESS[p.access];
  const facts = [p.operator, p.capacity && `${p.capacity} vagas`, p.covered && 'coberto'].filter(Boolean);
  const source = /^(node|way|relation)\/\d+$/.test(p.osm || '')
    ? `<a href="https://www.openstreetmap.org/${p.osm}" target="_blank" rel="noopener">OpenStreetMap</a>`
    : 'GeoSampa (Prefeitura de SP)';
  return `<div class="parking-popup"><strong>${escapeHtml(p.name || PARKING_LABEL[p.kind])}</strong>`
    + (facts.length ? `<p class="parking-facts">${escapeHtml(facts.join(' · '))}</p>` : '')
    + (acc ? `<p><span class="parking-dot" style="background:${PARKING_COLORS[p.access]}"></span><b>${escapeHtml(acc.label)}</b><br>${escapeHtml(acc.detail)}${p.biometric ? ' Entrada com biometria.' : ''}</p>` : '')
    + (s.detail ? `<p>${s.open === false ? `<span class="parking-dot" style="background:${PARKING_COLORS.closed}"></span>` : ''}${escapeHtml(s.detail)}</p>` : '')
    + `<p class="parking-src">Fonte: ${source} · <a href="https://busao.bicisampa.info/" target="_blank" rel="noopener">busao.bicisampa.info ↗</a></p>`
    + (latlng ? routeToRowHtml(latlng.lat, latlng.lng, p.name || PARKING_LABEL[p.kind]) : '') + '</div>';
}

// Recolore só os que abriram/fecharam desde a última chamada.
function renderParking() {
  if (!_parkingMod) return;
  const now = new Date();
  for (const { marker, props } of parkingMarkers) {
    const icon = parkingIcon(props.kind, _parkingMod.parkingStatus(props, now).colorKey);
    if (marker.options.icon !== icon) marker.setIcon(icon);
  }
}

// Só os da vista (com folga) e acima do zoom mínimo de cada tipo.
function syncParking() {
  if (!parkingMarkers.length) return;
  const view = map.getBounds().pad(0.25), z = map.getZoom();
  for (const { marker, props } of parkingMarkers) {
    const group = parkingLayers[props.kind];
    const want = map.hasLayer(group) && z >= PARKING_MIN_ZOOM[props.kind] && view.contains(marker.getLatLng());
    if (want && !group.hasLayer(marker)) group.addLayer(marker);
    else if (!want && group.hasLayer(marker)) group.removeLayer(marker);
  }
}
map.on('moveend zoomend rotateend', syncParking);

function loadParking() {
  if (_parkingLoad) return _parkingLoad;
  _parkingLoad = Promise.all([
    import('./lib/busao/parking.js'),
    fetch(PARKING_URL).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); }),
  ]).then(([mod, geo]) => {
    _parkingMod = mod;
    for (const f of geo.features || []) {
      const p = f.properties || {}, c = f.geometry?.coordinates;
      if (!PARKING_SHAPES[p.kind] || f.geometry?.type !== 'Point' || !Array.isArray(c)) continue;
      const marker = L.marker([c[1], c[0]], {
        pane: PARKING_PANE[p.kind], keyboard: false, icon: parkingIcon(p.kind, p.access),
      });
      marker.bindTooltip(escapeHtml(p.name || PARKING_LABEL[p.kind]), { direction: 'top', offset: [0, -10] });
      // No editor de traçado o popup também abre: é por ele que o
      // bicicletário entra na rota ("Traçar até aqui" — ver routeToRowHtml).
      marker.bindPopup(() => parkingPopupHtml(p, marker.getLatLng()), { maxWidth: 280 });
      parkingMarkers.push({ marker, props: p });
    }
    renderParking();
    syncParking();
  }).catch((err) => {
    _parkingLoad = null;          // o próximo liga/desliga tenta de novo
    console.warn('[bike-parking]', err);
    failToast('bicicletários e paraciclos', err);
  });
  return _parkingLoad;
}

for (const kind of Object.keys(parkingLayers)) {
  parkingLayers[kind].on('add', () => {
    loadParking();
    syncParking();
    // Só pra quem acabou de ligar (não a cada boot com a camada já ligada).
    if (!_restoringLayers && map.getZoom() < PARKING_MIN_ZOOM[kind]) {
      showToast(`${PARKING_LABEL[kind]}s aparecem a partir do zoom ${PARKING_MIN_ZOOM[kind]} — aproxime o mapa.`);
    }
    // A cor diz "aberto agora": recalcula a cada minuto enquanto alguma camada está ligada.
    _parkingTimer ??= setInterval(renderParking, 60_000);
  });
  parkingLayers[kind].on('remove', () => {
    if (!Object.values(parkingLayers).some((g) => map.hasLayer(g))) {
      clearInterval(_parkingTimer);
      _parkingTimer = null;
    }
  });
}

// ─── Câmera Topográfica: relevo colorido NO NAVEGADOR ────────────────────────
// Elevação na paleta cmocean.phase (cíclica, perceptual) multiplicada por um
// realce de declividade (branco→preto, γ-corrigido) — o relevo do cameratopo.
// Desde a v457 a COR é aplicada aqui, como na página de lá: o servidor manda
// os CAMPOS de cada tile (cameratopo.pedalhidrografi.co/field/{z}/{x}/{y}.png
// — elevação + declividade + máscara do FABDEM, sem cor nenhuma) e cada tile é
// um <canvas> pintado por lib/ctopo-field.js. Mudar a faixa de elevação, a
// declividade máxima, o γ ou os ciclos — inclusive o automático, a cada
// arrasto — só REPINTA o que já foi baixado: nenhum pedido ao servidor, e o
// mesmo tile serve qualquer pessoa (cache longo na borda e no service worker).
// Até a v455 a camada pedia o PNG já colorido (fonte `ee`) e cada troca de
// faixa baixava a grade inteira de novo.
//
// MORA AQUI EM CIMA, antes do registro de camadas, de propósito: o
// restoreLayerState() do boot chama show()/setOpacity() no meio da avaliação
// do módulo. Enquanto este bloco ficava lá embaixo, os `let` dele ainda estavam
// na zona morta: a camada lembrada LIGADA voltava marcada no painel e sem
// nenhum tile no mapa (o ReferenceError morria no dispatchEvent) — e a tela de
// início, que só liga o que está desmarcado, não a religava. Pelo mesmo
// motivo nada aqui lê `const`/`let` declarado mais abaixo.
//
// ── Auto que segue a tela ──
// Campo em branco (null) = automático, e automático é pela ÁREA VISÍVEL, como
// no próprio cameratopo: GET /stats?bbox=… devolve os percentis da vista
// (elevação p5 e p80, declividade p98), arredondados como lá (5 m, 1 %). A
// cada vista nova a faixa é medida e os tiles são repintados — sem tolerância
// nem troca de camada: repintar não custa nada ao servidor.
//   • Ao ligar, os tiles baixam JÁ (não dependem da faixa) e esperam por ela
//     pra ganhar cor, até CTOPO_AUTO_WAIT_MS.
//   • Sem resposta do /stats (sem rede e com os tiles no cache, servidor
//     mudo, área sem cobertura), a faixa sai dos próprios campos à vista
//     (estimateRange, mesmos percentis) e é refeita a cada leva de tiles até o
//     servidor voltar a responder.
const CAMERATOPO_TILE_BASE = 'https://cameratopo.pedalhidrografi.co';
// Os parâmetros da URL do campo são os da página do cameratopo, na MESMA
// ordem: o endereço sai igual e a borda (Cloudflare) entrega o tile que
// alguém de lá já pediu. `v` = TILE_VERSION da página (RENDER_VERSION do
// render.py — bumpar junto, senão CDN/navegador seguram tiles velhos por até
// 7 dias); `fv` = FIELD_VERSION (lib/ctopo-field.js); `ss` = a superamostragem
// padrão de lá.
const CAMERATOPO_TILE_VERSION = '13';
const CTOPO_FIELD_SS = 512;
const CTOPO_MAX_NATIVE_ZOOM = 17;     // = RELIEF_MAX_NATIVE de lá; acima disso o Leaflet amplia o tile
const CTOPO_AUTO_DEBOUNCE_MS = 600;   // depois do moveend, como no cameratopo
const CTOPO_AUTO_WAIT_MS = 3000;      // ao ligar: quanto os tiles esperam a faixa do /stats
const CTOPO_STATS_TIMEOUT_MS = 8000;
let cameraTopoOn = false;
// A pessoa ligou a camada (o checkbox do painel). Sem créditos públicos ela não
// vai pro mapa (`cameraTopoOn` fica false) e volta sozinha quando eles voltam.
let cameraTopoWanted = false;
let ctopoLayer = null;                // a CtopoFieldLayer no mapa (só enquanto ligada)
let cameraTopoOpacity = settings.cameraTopo.opacityPct / 100;
// A faixa do automático: { elevMin, elevMax, slopeMax, key }. `key` = a vista
// pra qual ela foi medida (ver cameraTopoViewKey). null = sem medida.
let ctopoAuto = null;
let ctopoAutoKey = '';                // a vista da última consulta ao /stats
let ctopoAutoSeq = 0;
let ctopoAutoTimer = null;
let ctopoFromTiles = false;           // o /stats não respondeu: a faixa sai dos tiles à vista
let ctopoShowSeq = 0;
let ctopoPaint = null;                // estado da pintura; null = ainda sem faixa (os tiles esperam)
let ctopoPaintKey = '';
let ctopoPaintGen = 0;                // tile com _gen diferente está com a cor de antes
let ctopoRepaintRaf = 0;
let ctopoStale = [];                  // tiles fora da vista esperando a cor nova
let ctopoStaleTimer = 0;
let ctopoScratch = null;              // contexto 2D de 256 × 512: lê os bytes do PNG do campo
let ctopoImage = null;                // ImageData de 256 × 256, o mesmo em toda pintura

function cameraTopoIsAuto() {
  const c = settings.cameraTopo;
  return c.minElev == null || c.maxElev == null || c.maxSlope == null;
}

// Os três números da pintura: o que a pessoa fixou vale; o que está em branco
// vem da faixa da vista (null = ainda não há).
function cameraTopoRange() {
  const c = settings.cameraTopo, a = ctopoAuto;
  let elevMin = c.minElev ?? a?.elevMin ?? null;
  let elevMax = c.maxElev ?? a?.elevMax ?? null;
  // Um extremo fixo e o outro medido podem se cruzar (mínimo fixo em 700 m
  // numa vista de litoral): cede o medido.
  if (elevMin != null && elevMax != null && elevMax <= elevMin) {
    if (c.maxElev == null) elevMax = elevMin + 5;
    else if (c.minElev == null) elevMin = elevMax - 5;
  }
  return { elevMin, elevMax, slopeMax: c.maxSlope ?? a?.slopeMax ?? null };
}

function cameraTopoFieldUrl() {
  const qs = new URLSearchParams();
  qs.set('dem', 'fabdem');
  qs.set('ss', String(CTOPO_FIELD_SS));
  qs.set('v', CAMERATOPO_TILE_VERSION);
  qs.set('fv', FIELD_VERSION);
  return `${CAMERATOPO_TILE_BASE}/field/{z}/{x}/{y}.png?${qs.toString()}`;
}

// PNG do campo → elevação + código da declividade. Os bytes são lidos por um
// canvas: o PNG é opaco de propósito (o canvas pré-multiplica alfa e perderia
// bits) e o bitmap vem sem conversão de cor.
function ctopoDecodeBitmap(bmp) {
  if (bmp.width !== FIELD_SIZE || bmp.height !== 2 * FIELD_SIZE) {
    throw new Error('campo do relevo com tamanho inesperado');
  }
  if (!ctopoScratch) {
    const cv = document.createElement('canvas');
    cv.width = FIELD_SIZE;
    cv.height = 2 * FIELD_SIZE;
    ctopoScratch = cv.getContext('2d', { willReadFrequently: true });
  }
  ctopoScratch.clearRect(0, 0, FIELD_SIZE, 2 * FIELD_SIZE);
  ctopoScratch.drawImage(bmp, 0, 0);
  return decodeField(ctopoScratch.getImageData(0, 0, FIELD_SIZE, 2 * FIELD_SIZE).data);
}
function ctopoPaintTile(c) {
  if (!c._field || !ctopoPaint || !c.width) return;
  if (!ctopoImage) ctopoImage = new ImageData(FIELD_SIZE, FIELD_SIZE);
  paintField(c._field, ctopoPaint, ctopoImage.data);
  c.getContext('2d').putImageData(ctopoImage, 0, 0);
  c._gen = ctopoPaintGen;
}

// Tile de <canvas> em vez de <img>; o L.TileLayer segue cuidando de URL e
// poda. Portado do FieldLayer/LeanTileLayer da página do cameratopo.
const CtopoFieldLayer = L.TileLayer.extend({
  createTile(coords, done) {
    const c = document.createElement('canvas');
    c.width = c.height = FIELD_SIZE;
    c.setAttribute('role', 'presentation');
    // `complete`, como no <img>: no zoom, o _abortLoading do Leaflet remove
    // todo tile de outro nível com !complete — num canvas isso é undefined, e
    // ele jogava fora os tiles PRONTOS (o zoom não reaproveitava pai/filhos).
    c.complete = false;
    const ctrl = new AbortController();
    c._abort = () => ctrl.abort();
    fetch(this.getTileUrl(coords), { signal: ctrl.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.blob();
      })
      .then((b) => createImageBitmap(b, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' }))
      .then((bmp) => {
        try {
          if (ctrl.signal.aborted) return;
          c._field = ctopoDecodeBitmap(bmp);
        } finally {
          bmp.close?.();
        }
        ctopoPaintTile(c);
        c.complete = true;
        done(null, c);
      })
      .catch((err) => { if (err.name !== 'AbortError') done(err, c); });
    return c;
  },
  // Com updateWhenIdle o leaflet-rotate não liga a camada ao `rotate`, e os
  // cantos que o giro põe à vista ficavam sem tile até o próximo arrasto.
  // `rotateend` é o do setupMapRotation (o giro assentou).
  getEvents() {
    const events = L.TileLayer.prototype.getEvents.call(this);
    events.rotateend = this._onMoveEnd;
    return events;
  },
  // Depois de cada _update, CANCELA o tile ainda carregando que saiu da vista
  // (ou é de outro nível). O keepBuffer do Leaflet poupa também o que nem
  // chegou: arrastar o mapa enfileirava tile fora da tela, renderizado à toa
  // no servidor. Tile PRONTO no buffer fica — é o que faz o arrasto de volta
  // ser instantâneo.
  _update(center) {
    L.TileLayer.prototype._update.call(this, center);
    const range = this._viewRange(center);
    if (!range) return;
    let cancelled = false;
    for (const key of Object.keys(this._tiles)) {
      const t = this._tiles[key];
      if (t.loaded) continue;
      if (t.coords.z !== this._tileZoom || !range.contains(L.point(t.coords.x, t.coords.y))) {
        this._removeTile(key);
        cancelled = true;
      }
    }
    // Os cancelados eram os últimos da leva: o Leaflet só fecha a leva
    // (`load`) quando um tile CHEGA, e ela ficaria aberta pra sempre — a faixa
    // tirada dos tiles espera esse `load`.
    if (cancelled && this._loading && this._noTilesToLoad()) {
      this._loading = false;
      this.fire('load');
    }
  },
  // A grade de tiles que está à vista agora — a mesma conta do _update.
  _viewRange(center) {
    const m = this._map;
    if (!m || this._tileZoom === undefined) return null;
    return this._pxBoundsToTileRange(this._getTiledPixelBounds(center || m.getCenter()));
  },
  _inView(tile, range) {
    return !!range && tile.coords.z === this._tileZoom && range.contains(L.point(tile.coords.x, tile.coords.y));
  },
  // Pinta JÁ só o que está à vista; o resto (keepBuffer, outro nível) vai pra
  // `stale`, a fila de fundo. Repintar tudo de uma vez travava o celular.
  repaint(stale) {
    const range = this._viewRange();
    for (const key in this._tiles) {
      const t = this._tiles[key], c = t.el;
      if (!c._field || c._gen === ctopoPaintGen) continue;
      if (this._inView(t, range)) ctopoPaintTile(c);
      else stale.push(c);
    }
  },
  visibleFields() {
    const range = this._viewRange(), out = [];
    for (const key in this._tiles) {
      const t = this._tiles[key];
      if (t.el._field && this._inView(t, range)) out.push(t.el._field);
    }
    return out;
  },
});
CtopoFieldLayer.addInitHook(function () {
  // Tile removido antes de chegar → aborta o fetch (o <img> fazia isso
  // sozinho, trocando o src).
  this.on('tileunload tileabort', (e) => { e.tile._abort?.(); });
  // E solta a memória do tile removido JÁ: no iOS o canvas fora do DOM segue
  // contando no teto de memória de canvas do WebKit até o GC passar.
  this.on('tileunload', (e) => {
    e.tile._field = null;
    e.tile.width = e.tile.height = 0;
  });
});

// Repintura: num quadro só (arrastar um controle não empilha repinturas), o
// que está à vista primeiro; o resto em fatias de ~8 ms (o Safari não tem
// requestIdleCallback).
function scheduleCtopoRepaint() {
  if (ctopoRepaintRaf || !ctopoLayer) return;
  ctopoRepaintRaf = requestAnimationFrame(() => {
    ctopoRepaintRaf = 0;
    if (!ctopoLayer) return;
    ctopoPaintGen++;
    ctopoStale = [];
    ctopoLayer.repaint(ctopoStale);
    clearTimeout(ctopoStaleTimer);
    if (ctopoStale.length) ctopoStaleTimer = setTimeout(drainCtopoStale, 120);
  });
}
function drainCtopoStale() {
  const t0 = performance.now();
  while (ctopoStale.length && performance.now() - t0 < 8) {
    const c = ctopoStale.pop();
    if (c._gen !== ctopoPaintGen) ctopoPaintTile(c);
  }
  if (ctopoStale.length) ctopoStaleTimer = setTimeout(drainCtopoStale, 16);
}

// Refaz o estado da pintura com a faixa vigente e, se algo mudou, repinta.
// Sem faixa ainda, o que já está pintado fica como está.
function updateCtopoPaint() {
  const c = settings.cameraTopo, r = cameraTopoRange();
  const ready = r.elevMin != null && r.elevMax != null && r.slopeMax != null;
  const gamma = c.slopeGamma ?? 1.2, cycles = c.cycles ?? 1;
  const key = ready ? [r.elevMin, r.elevMax, r.slopeMax, gamma, cycles].join('|') : '';
  if (key === ctopoPaintKey) return;
  ctopoPaintKey = key;
  if (!ready) return;
  ctopoPaint = makePaint({ ...r, gamma, cycles });
  scheduleCtopoRepaint();
}

// A vista como bbox [oeste, sul, leste, norte] pro /stats — o getBounds do
// leaflet-rotate cobre os quatro cantos. Numa cópia do mundo (lng fora de
// ±180) volta pra principal; cruzando o antimeridiano, o mundo inteiro.
function cameraTopoViewBbox() {
  const b = map.getBounds();
  let w = b.getWest(), e = b.getEast();
  const s = Math.max(-85, b.getSouth()), n = Math.min(85, b.getNorth());
  if (![w, s, e, n].every(Number.isFinite) || !(n > s) || !(e > w)) return null;
  if (e - w >= 360) { w = -180; e = 180; }
  else {
    const shift = Math.floor((w + 180) / 360) * 360;
    w -= shift; e -= shift;
    if (e > 180) { w = -180; e = 180; }
  }
  return [w, s, e, n];
}
// A vista em 3 casas (~100 m): a mesma vista não é medida duas vezes.
function cameraTopoViewKey(bbox = cameraTopoViewBbox()) {
  return bbox ? bbox.map((v) => v.toFixed(3)).join(',') : '';
}

// Percentis da área, já arredondados como no cameratopo. null = sem cobertura
// de DEM ali; erro de rede LANÇA.
async function fetchCameraTopoStats(bbox) {
  if (poolEmpty) return null;   // créditos públicos esgotados: nada de pedir ao cameratopo
  const res = await fetch(
    `${CAMERATOPO_TILE_BASE}/stats?bbox=${bbox.map((v) => v.toFixed(5)).join(',')}&dem=fabdem`,
    { signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(CTOPO_STATS_TIMEOUT_MS) : undefined },
  );
  const j = await res.json();
  return j && j.ok ? roundRange(j) : null;
}

// A faixa tirada dos campos que estão à vista (a reserva do /stats). null =
// nada baixado ainda, ou nenhum dado ali.
function cameraTopoRangeFromTiles() {
  return ctopoLayer ? roundRange(estimateRange(ctopoLayer.visibleFields())) : null;
}
function useCtopoRangeFromTiles() {
  const r = cameraTopoRangeFromTiles();
  if (!r) return;
  ctopoAuto = { ...r, key: cameraTopoViewKey() };
  updateCtopoPaint();
  syncCameraTopoPlaceholders();
}
// O /stats não respondeu: a faixa passa a sair dos tiles — da leva INTEIRA.
// Com meia dúzia deles a faixa sai torta (só o fundo de vale, só a serra) e a
// cor pularia de novo; quem ainda está carregando espera o `load` da camada.
function fallBackToCtopoTiles() {
  ctopoFromTiles = true;
  if (ctopoLayer && !ctopoLayer.isLoading()) useCtopoRangeFromTiles();
}

// Mede a vista e repinta ao chegar. Uma consulta por vista; a resposta de uma
// vista que já ficou pra trás é descartada.
async function estimateCameraTopoAuto() {
  if (!cameraTopoOn || !cameraTopoIsAuto()) return;
  const bbox = cameraTopoViewBbox();
  const key = cameraTopoViewKey(bbox);
  if (key === ctopoAutoKey) return;      // já medida, ou a consulta dela está em voo
  ctopoAutoKey = key;
  const seq = ++ctopoAutoSeq;
  let got = null;
  let failed = false;
  try {
    if (bbox) got = await fetchCameraTopoStats(bbox);
  } catch (err) {
    failed = true;
    console.warn('[camera] a faixa da área visível não veio:', err);
  }
  if (seq !== ctopoAutoSeq || !cameraTopoOn) return;   // a vista já é outra, ou a camada saiu
  if (failed) ctopoAutoKey = '';         // rede: o próximo movimento tenta de novo
  if (got) {
    ctopoFromTiles = false;
    ctopoAuto = { ...got, key };
  } else {
    fallBackToCtopoTiles();
  }
  updateCtopoPaint();
  syncCameraTopoPlaceholders();
}
function scheduleCameraTopoAuto() {
  if (!cameraTopoOn || !cameraTopoIsAuto()) return;
  clearTimeout(ctopoAutoTimer);
  ctopoAutoTimer = setTimeout(estimateCameraTopoAuto, CTOPO_AUTO_DEBOUNCE_MS);
}
function onCameraTopoMove() {
  // O arrasto pôs à vista um tile que ainda esperava a cor nova na fila.
  if (ctopoStale.length && ctopoLayer) ctopoLayer.repaint([]);
  scheduleCameraTopoAuto();
}
// Chegou a leva de tiles e o /stats segue sem responder: refaz a faixa com ela.
function onCtopoTilesLoaded() {
  if (ctopoFromTiles && cameraTopoIsAuto()) useCtopoRangeFromTiles();
}

function showCameraTopo() {
  cameraTopoWanted = true;
  // Créditos públicos esgotados: os campos (/field/) e o /stats são renderizados
  // na nuvem. A camada fica só marcada; o applyPool a liga quando eles voltam.
  if (cameraTopoOn || poolEmpty) return;
  cameraTopoOn = true;
  // Uma faixa medida noutra vista (a camada ficou desligada enquanto o mapa
  // andava) não serve: os tiles esperam a desta.
  if (ctopoAuto && ctopoAuto.key !== cameraTopoViewKey()) ctopoAuto = null;
  updateCtopoPaint();
  ctopoLayer = new CtopoFieldLayer(cameraTopoFieldUrl(), {
    opacity: cameraTopoOpacity,
    pane: LAYER_PANE('camera-topo'),
    // 19 como os mapas de fundo: com o padrão do Leaflet (18) o relevo sumia
    // no último nível de zoom.
    maxZoom: 19,
    maxNativeZoom: CTOPO_MAX_NATIVE_ZOOM,
    // Cada tile guarda os campos além do canvas (~640 KB): margem de 1 tile.
    keepBuffer: 1,
    updateWhenZooming: false,
    // Só pede tile quando o arrasto PARA: pedir cada tile varrido no caminho
    // punha o servidor pra renderizar o que ninguém ia ver.
    updateWhenIdle: true,
    attribution: 'Câmera Topográfica · FABDEM',
  });
  ctopoLayer.on('load', onCtopoTilesLoaded);
  ctopoLayer.addTo(map);
  // `rotateend`: girar muda os cantos da vista.
  map.on('moveend rotateend', onCameraTopoMove);
  syncCameraTopoPlaceholders();
  if (!cameraTopoIsAuto()) return;
  const seq = ++ctopoShowSeq;
  estimateCameraTopoAuto();
  // O /stats não respondeu a tempo: a cor entra com a faixa dos próprios
  // tiles, e a do servidor a corrige quando (e se) chegar.
  setTimeout(() => {
    if (cameraTopoOn && seq === ctopoShowSeq && !ctopoAuto) fallBackToCtopoTiles();
  }, CTOPO_AUTO_WAIT_MS);
}
function hideCameraTopo() {
  cameraTopoWanted = false;
  dropCameraTopo();
}
// Tira a camada do mapa sem mexer na escolha da pessoa (créditos esgotados).
function dropCameraTopo() {
  cameraTopoOn = false;
  ctopoShowSeq++;
  ctopoAutoSeq++;                        // resposta do /stats em voo: descartada
  ctopoAutoKey = '';
  ctopoFromTiles = false;
  clearTimeout(ctopoAutoTimer);
  ctopoAutoTimer = null;
  clearTimeout(ctopoStaleTimer);
  ctopoStale = [];
  if (ctopoRepaintRaf) { cancelAnimationFrame(ctopoRepaintRaf); ctopoRepaintRaf = 0; }
  map.off('moveend rotateend', onCameraTopoMove);
  // Sair do mapa descarrega cada tile (tileunload) — campos e canvas vão junto.
  if (ctopoLayer) { map.removeLayer(ctopoLayer); ctopoLayer = null; }
  ctopoPaint = null;
  ctopoPaintKey = '';
  syncCameraTopoPlaceholders();
}
function setCameraTopoOpacity(frac) {
  cameraTopoOpacity = frac;
  settings.cameraTopo.opacityPct = Math.round(frac * 100);
  saveSettings();
  if (ctopoLayer) ctopoLayer.setOpacity(frac);
}
// Um parâmetro mudou: repinta com o que há e, com campo em automático, confere
// a faixa da vista (não pede nada se ela já foi medida).
function refreshCameraTopo() {
  if (!cameraTopoOn) return;
  if (cameraTopoIsAuto() && ctopoAuto && ctopoAuto.key !== cameraTopoViewKey()) ctopoAuto = null;
  updateCtopoPaint();
  estimateCameraTopoAuto();
  syncCameraTopoPlaceholders();
}
// Nos campos em branco do modal, o número que o automático está usando agora.
function syncCameraTopoPlaceholders() {
  const r = cameraTopoOn ? cameraTopoRange() : {};
  const set = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.placeholder = v != null ? `auto · ${v}` : 'auto';
  };
  set('ctopo-min-elev', r.elevMin);
  set('ctopo-max-elev', r.elevMax);
  set('ctopo-max-slope', r.slopeMax != null ? Math.round(r.slopeMax * 100) : null);
}

// ─── Combined layer panel ────────────────────────────────────────────────────
// A single flat list of layers — each an independent visibility checkbox plus
// an opacity slider. There is deliberately NO "base vs overlay" distinction:
// the basemaps are just two layers like any other (both can be on at once),
// and their stacking — like everyone else's — is controlled by the "Ordem de
// empilhamento" modal.
const baseDefault = settings.mapDefaults.baseLayer === 'satellite' ? 'satellite' : 'osm';
const BASE_LAYERS = [
  { id: 'osm',       label: 'OpenStreetMap', layer: osm,       defaultVisible: baseDefault === 'osm',       defaultPct: 100 },
  { id: 'satellite', label: 'Satélite',      layer: satellite, defaultVisible: baseDefault === 'satellite', defaultPct: 100 },
];
// FeatureGroup das rotas destacadas (botão "Destacar rota" no modal de rota).
// Guarda cópias 1,5× mais grossas das rotas escolhidas; a linha "Rota destacada"
// no painel de camadas (só aparece quando há destaque) tem 🗑 pra limpar.
const routeHighlightGroup = L.featureGroup();

// ─── Mosaico de fotos ────────────────────────────────────────────────────────
// Uma amostra das mídias do acervo (com ou sem coordenada), pequenas e presas
// ao chão, cada uma na vaga livre mais perto do lugar dela — o desenho, o
// encaixe e a carga moram em lib/mosaic.js (+ mosaic-layout.js /
// mosaic-worker.js), que só entra quando a camada é ligada. É tudo no
// navegador: lê o catálogo (data/images.ttl) e a thumb.jpg de cada mídia da
// amostra — nada assado, nada no servidor. Quantas mídias e o tamanho delas
// são ajustes (settings.mosaic). O bloco mora ANTES do registro de camadas e
// não lê const/let declarado abaixo dele fora de callbacks: o
// restoreLayerState() do boot chama show() no meio da avaliação do módulo.
const mosaicCtl = (() => {
  let on = false, opacity = 1, inst = null, loading = null, paramsTimer = 0;
  const load = () => (loading ??= import('./lib/mosaic.js').then((m) => {
    inst = m.createMosaic({
      map,
      pane: LAYER_PANE('mosaic'),
      coarse: isCoarsePointer(),
      upright: () => settings.mosaic?.rotateWithMap !== true,
      params: () => ({ count: settings.mosaic?.sample, longPx: settings.mosaic?.maxDim }),
      // Mídia sem coordenada vai pra rota do passeio dela: o encaixe espera as
      // rotas (routes.json) — sem elas o mosaico sairia todo errado.
      routes: async () => {
        await routesReady;
        const out = new Map();
        for (const [iri, r] of routes) if (r.entry?.latlngs?.length >= 2) out.set(iri, r.entry.latlngs);
        return out;
      },
      onProblem: (what, err) => failToast(what, err),
    });
    inst.layer.setOpacity(opacity);
    return inst;
  }).catch((err) => { loading = null; throw err; }));
  return {
    isOn: () => on,
    show() {
      on = true;
      if (poolEmpty) return;   // sem créditos públicos: ligado, em espera (applyPool religa)
      // A 1ª vez lê o catálogo inteiro antes de aparecer a primeira foto.
      if (!inst) showToast('Montando o mosaico de fotos…', 4000, 'working');
      load().then((m) => { if (on && !poolEmpty && !map.hasLayer(m.layer)) m.layer.addTo(map); },
        (err) => failToast('o mosaico de fotos', err));
    },
    hide() {
      on = false;
      if (inst && map.hasLayer(inst.layer)) map.removeLayer(inst.layer);
    },
    // Os créditos acabaram ou voltaram (poolEmpty já mudou): a escolha fica.
    applyPool() {
      if (!on) return;
      if (!poolEmpty) this.show();
      else if (inst && map.hasLayer(inst.layer)) map.removeLayer(inst.layer);
    },
    setOpacity(frac) {
      opacity = frac;
      inst?.layer.setOpacity(frac);
    },
    hitTest: (latlng) => (on && inst && map.hasLayer(inst.layer) ? inst.hitTest(latlng) : null),
    // Ajustes mudaram. O giro é lido a cada desenho; amostra e tamanho refazem
    // o encaixe — com espera, porque o controle deslizante dispara a cada passo.
    applySettings() {
      if (!inst) return;
      inst.redraw();
      clearTimeout(paramsTimer);
      paramsTimer = setTimeout(() => inst.applyParams(), 350);
    },
    debug: () => inst?.debug() || null,
  };
})();
// Toque numa foto do mosaico abre a mídia na galeria (vale pra quem não tem
// coordenada — não há marcador pra onde voar). O canvas não recebe eventos,
// então o clique é lido na CAPTURA do contêiner, antes do Leaflet: assim a
// foto ganha das linhas que ela cobre (rotas, cicloinfra). Quem está POR CIMA
// do mosaico segue com o clique — marcadores, popups e as camadas que a pessoa
// empilhou acima dele.
const MOSAIC_OPEN_DELAY_MS = 280;
let _mosaicOpenTimer = 0;
map.getContainer().addEventListener('click', (ev) => {
  if (!mosaicCtl.isOn() || drawingMode || document.body.classList.contains('poster-mode')) return;
  if (map.dragging?.moved?.() || map.boxZoom?.moved?.()) return;   // fim de arraste não é toque
  // Com as camadas sem eventos de ponteiro, o alvo é o próprio contêiner;
  // controles e o que mais mora nele fora do mapPane ficam de fora.
  const t = ev.target;
  if (!(t instanceof Element) || (t !== ev.currentTarget && !t.closest('.leaflet-map-pane'))) return;
  if (t.closest('.leaflet-marker-icon, .leaflet-popup, .leaflet-tooltip')) return;
  const above = /leaflet-phlyr-([a-z0-9-]+)-pane/.exec(t.closest('.leaflet-pane')?.className || '');
  if (above && layerOrder.indexOf(above[1]) > layerOrder.indexOf('mosaic')) return;
  const hit = mosaicCtl.hitTest(map.mouseEventToLatLng(ev));
  if (!hit) { clearTimeout(_mosaicOpenTimer); _mosaicOpenTimer = 0; return; }
  ev.stopPropagation();
  ev.preventDefault();
  // Duplo clique / duplo toque é zoom (o `dblclick` segue pro Leaflet): a
  // foto só abre se não vier um segundo clique logo em seguida.
  const second = !!_mosaicOpenTimer;
  clearTimeout(_mosaicOpenTimer);
  _mosaicOpenTimer = second ? 0 : setTimeout(() => {
    _mosaicOpenTimer = 0;
    openImagensModalToMedia(hit.hash);
  }, MOSAIC_OPEN_DELAY_MS);
}, true);

const OVERLAY_LAYERS = [
  {
    id: 'route-highlight',
    label: 'Rota destacada',
    defaultVisible: false,
    defaultPct: 100,
    noOpacity: true,
    layer: routeHighlightGroup,
    trash: true,
    trashAction: () => clearRouteHighlight(),
  },
  { id: 'rmsampa',  label: 'Topografia Colorida Grande Sampa', layer: rmsampa,  defaultVisible: true,  defaultPct: 85 },
  // Câmera Topográfica: relevo do FABDEM (cmocean.phase × declividade), com os
  // campos vindos do cameratopo e a cor aplicada aqui. O "Configurar" da linha
  // abre o modal de parâmetros (min/max de elevação, declividade máx., γ,
  // ciclos; em branco = pela área visível).
  {
    id: 'camera-topo',
    label: 'Relevo Colorido Câmera Topográfica',
    defaultVisible: false,
    defaultPct: settings.cameraTopo.opacityPct,
    gear: true,
    // `pool`: a camada gasta créditos públicos e fica em espera quando eles
    // acabam; o texto completa o aviso ("Créditos … esgotados: <isto> quando
    // alguém recarregar."). A trava em si mora em cada show/refresh.
    pool: 'o Relevo Colorido Câmera Topográfica volta',
    show: () => showCameraTopo(),
    hide: () => hideCameraTopo(),
    setOpacity: (frac) => setCameraTopoOpacity(frac),
    edit: () => openCameraTopoModal(),
  },
  { id: 'sara1930', label: 'SARA 1930',           layer: sara1930, defaultVisible: false, defaultPct: 85 },
  { id: 'mapa1850', label: 'Mapa 1850',           layer: mapa1850, defaultVisible: false, defaultPct: 85 },
  // Mancha da enchente de 1929: relevo atual até 724 m ligado às calhas (ver
  // ENCHENTE_1929_URL). Opacidade no pane — contorno e preenchimento juntos.
  {
    id: 'enchente-1929',
    label: 'Enchente 1929',
    layer: enchente1929,
    defaultVisible: false,
    defaultPct: ENCHENTE_1929_DEFAULT_PCT,
    setOpacity: (frac) => { map.getPane(LAYER_PANE('enchente-1929')).style.opacity = String(frac); },
  },
  // Pseudo-layer for the loaded sidebar routes. Custom show/hide/setOpacity
  // because routes are a Map of polylines + markers, not a single tileLayer.
  {
    id: 'routes',
    label: 'Rotas do Censo Hidrográfico',
    defaultVisible: true,
    defaultPct: 100,
    show: () => setRoutesGloballyVisible(true),
    hide: () => setRoutesGloballyVisible(false),
    setOpacity: (frac) => applyRoutesOpacity(frac * 100),
  },
  // Hidrografia + cristas do OSM, do FGB por range request. Reconsulta no
  // pan/zoom. O id continua 'osm-overpass' embora o Overpass tenha saído:
  // é a CHAVE da visibilidade/opacidade persistidas em localStorage —
  // renomear órfanaria a preferência de quem já usa a camada.
  {
    id: 'osm-overpass',
    label: 'Morros e Águas',
    defaultVisible: false,
    defaultPct: 100,
    pool: 'a camada Morros e Águas volta',
    show: () => hidroLayer.show(),
    hide: () => hidroLayer.hide(),
    setOpacity: (frac) => hidroLayer.setOpacity(frac),
  },
  // Cicloinfra do OSM (ciclovias, ciclofaixas, caminhos compartilhados).
  {
    id: 'osm-cicloinfra',
    label: 'Cicloinfra OSM',
    defaultVisible: false,
    defaultPct: 100,
    pool: 'a camada Cicloinfra OSM volta',
    show: () => cicloinfraLayer.show(),
    hide: () => cicloinfraLayer.hide(),
    setOpacity: (frac) => cicloinfraLayer.setOpacity(frac),
  },
  // OpenInfraMap — tiles vetoriais desenhados em canvas (ver OimLayer).
  // Clique numa feição abre o popup com operadora/tensão/substância.
  { id: 'oim-power',     label: 'Energia (OpenInfraMap)',         layer: oimPower,     defaultVisible: false, defaultPct: 100 },
  { id: 'oim-water',     label: 'Água e esgoto (OpenInfraMap)',   layer: oimWater,     defaultVisible: false, defaultPct: 100 },
  { id: 'oim-telecoms',  label: 'Telecom (OpenInfraMap)',         layer: oimTelecoms,  defaultVisible: false, defaultPct: 100 },
  { id: 'oim-petroleum', label: 'Petróleo e gás (OpenInfraMap)',  layer: oimPetroleum, defaultVisible: false, defaultPct: 100 },
  // Metrô e trens — linhas nas cores oficiais + estações (zoom ≥ 12), lidos do
  // busao.bicisampa.info (ver BUSAO_BASE). Opacidade no pane.
  {
    id: 'metro-trens',
    label: 'Metrô e trens',
    layer: railLayer,
    defaultVisible: false,
    defaultPct: RAIL_DEFAULT_PCT,
    setOpacity: (frac) => { map.getPane(LAYER_PANE('metro-trens')).style.opacity = String(frac); },
  },
  // Ônibus que levam bicicleta (busao.bicisampa.info — ver loadBusBike).
  {
    id: 'onibus-bici',
    label: 'Ônibus com bicicleta',
    layer: busBikeLayer,
    defaultVisible: false,
    defaultPct: BUS_BIKE_DEFAULT_PCT,
    setOpacity: (frac) => { map.getPane(LAYER_PANE('onibus-bici')).style.opacity = String(frac); },
  },
  // Biblioteca do editor de traçado (GET /saved-routes — ver loadSavedRoutesLayer).
  {
    id: 'saved-routes',
    label: 'Rotas salvas no Amora',
    layer: savedRoutesLayer,
    defaultVisible: false,
    defaultPct: SAVED_ROUTES_DEFAULT_PCT,
    setOpacity: (frac) => { map.getPane(LAYER_PANE('saved-routes')).style.opacity = String(frac); },
  },
  // Onde comer — lugares da página do wiki (ver WIKI_BASE/COMER_PAGE), lidos
  // ao vivo pela API do Kartographer. Opacidade no pane.
  {
    id: 'onde-comer',
    label: 'Onde comer (wiki)',
    layer: comerLayer,
    defaultVisible: false,
    defaultPct: COMER_DEFAULT_PCT,
    setOpacity: (frac) => { map.getPane(LAYER_PANE('onde-comer')).style.opacity = String(frac); },
  },
  // Onde deixar a bike (busao.bicisampa.info — ver PARKING_URL). Marcadores
  // em panes que não giram (fora do empilhamento); opacidade no pane.
  {
    id: 'bicicletarios',
    label: 'Bicicletários',
    layer: parkingLayers.bicicletario,
    defaultVisible: false,
    defaultPct: 100,
    setOpacity: (frac) => { map.getPane(PARKING_PANE.bicicletario).style.opacity = String(frac); },
  },
  {
    id: 'paraciclos',
    label: 'Paraciclos',
    layer: parkingLayers.paraciclo,
    defaultVisible: false,
    defaultPct: 100,
    setOpacity: (frac) => { map.getPane(PARKING_PANE.paraciclo).style.opacity = String(frac); },
  },
  // Viário do OSM (todo highway=*), branco; largura ajustável (padrão 3 m).
  {
    id: 'osm-viario',
    label: 'Viário OSM',
    defaultVisible: false,
    defaultPct: 100,
    gear: true,
    edit: () => openViarioModal(),
    pool: 'a camada Viário OSM volta',
    show: () => viarioLayer.show(),
    hide: () => viarioLayer.hide(),
    setOpacity: (frac) => viarioLayer.setOpacity(frac),
  },
  // Fotos geotaggeadas (lidas do manifesto web/data/data_graphs.ttl, que
  // aponta pra uploads.ttl entre outros dumps). Pequenos círculos que abrem
  // o thumbnail num popup ao clicar.
  {
    id: 'photos',
    label: 'Imagens contribuídas',
    defaultVisible: true,
    defaultPct: 100,
    pool: 'as fotos e os vídeos voltam',
    show: () => showPhotos(),
    hide: () => hidePhotos(),
    setOpacity: (frac) => setPhotosOpacity(frac),
  },
  // Mosaico de fotos: o acervo inteiro em blocos pequenos sobre o mapa (ver
  // mosaicCtl acima). Desligado por padrão — cobre o mapa onde há muita foto.
  {
    id: 'mosaic',
    label: 'Mosaico de fotos',
    defaultVisible: false,
    defaultPct: 100,
    pool: 'o mosaico de fotos volta',
    show: () => mosaicCtl.show(),
    hide: () => mosaicCtl.hide(),
    setOpacity: (frac) => mosaicCtl.setOpacity(frac),
  },
  // Vídeo animado — o checkbox espelha `settings.clipsGhost.enabled`
  // (start/stop da reprodução); o slider controla a opacidade visual do
  // <video> sobreposto. Animação (botão da topbar) é o switch global.
  {
    id: 'clips-ghost',
    label: 'Vídeo animado',
    defaultVisible: true,
    defaultPct: 70,
    pool: 'o vídeo animado volta',
    show: () => {
      if (settings.clipsGhost) settings.clipsGhost.enabled = true;
      saveSettings();
      applyClipsGhostSettings();
      setClipsGhostOpacity(clipsGhostUserOpacity);
    },
    hide: () => {
      if (settings.clipsGhost) settings.clipsGhost.enabled = false;
      saveSettings();
      applyClipsGhostSettings();
    },
    setOpacity: (frac) => { clipsGhostUserOpacity = frac; setClipsGhostOpacity(frac); },
  },
  // Pessoas ao vivo — exibe quem está compartilhando localização + a
  // trajetória das últimas 3h. O checkbox espelha `settings.liveLocation.view`
  // (ver pessoas é independente de transmitir a própria posição). Sem slider
  // de opacidade (noOpacity). defaultVisible vem do valor persistido pra que o
  // checkbox reflita a escolha anterior já no boot.
  {
    id: 'live-people',
    label: 'Pessoas ao vivo',
    defaultVisible: settings.liveLocation?.view !== false,
    defaultPct: 70,                       // opacidade inicial dos pontos do rastro (%)
    show: () => setLiveViewEnabled(true),
    hide: () => setLiveViewEnabled(false),
    setOpacity: (frac) => setLiveBandOpacity(frac),
  },
  // Loop de áudio — o checkbox espelha `settings.audioLoop.enabled`; o
  // slider controla o volume máximo das trilhas durante o crossfade.
  {
    id: 'audio-loop',
    label: 'Loop de áudio',
    defaultVisible: false,
    defaultPct: 80,
    pool: 'o loop de áudio volta',
    show: () => {
      if (settings.audioLoop) settings.audioLoop.enabled = true;
      saveSettings();
      applyAudioLoopSettings();
    },
    hide: () => {
      if (settings.audioLoop) settings.audioLoop.enabled = false;
      saveSettings();
      applyAudioLoopSettings();
    },
    setOpacity: (frac) => setAudioLoopUserVolume(frac),
  },
  // User-defined tile sources. The URL is prompted on demand and persisted
  // in localStorage so the layer is restored on reload.
  {
    id: 'custom-xyz',
    label: 'Custom XYZ',
    defaultVisible: false,
    defaultPct: 80,
    editable: true,
    show: () => showCustomXyz(),
    hide: () => hideCustomXyz(),
    setOpacity: (frac) => { if (customXyzLayer) customXyzLayer.setOpacity(frac); },
    edit: () => promptCustomXyzUrl(),
  },
  {
    id: 'custom-wms',
    label: 'Custom WMS',
    defaultVisible: false,
    defaultPct: 80,
    editable: true,
    show: () => showCustomWms(),
    hide: () => hideCustomWms(),
    setOpacity: (frac) => { if (customWmsLayer) customWmsLayer.setOpacity(frac); },
    edit: () => promptCustomWmsConfig(),
  },
];

// Grupos do painel de camadas, na ordem em que aparecem. É só apresentação: o
// empilhamento no mapa continua sendo `layerOrder` (o modo "↕ Ordenar camadas"
// mostra a pilha inteira). Camada nova entra num grupo, senão não aparece — o
// aviso no console logo abaixo pega o esquecimento.
const LAYER_GROUPS = [
  { id: 'amora', label: 'Amora', open: true,
    ids: ['photos', 'mosaic', 'clips-ghost', 'live-people', 'audio-loop'] },
  { id: 'pedal', label: 'Pedal Hidrográfico', open: true,
    ids: ['osm-overpass', 'rmsampa', 'camera-topo', 'routes', 'route-highlight', 'saved-routes', 'onde-comer'] },
  { id: 'infra-material', label: 'Infraestrutura material',
    ids: ['oim-power', 'oim-water', 'oim-telecoms', 'oim-petroleum'] },
  { id: 'infra-bici', label: 'Infraestrutura bicicletável',
    ids: ['bicicletarios', 'paraciclos', 'onibus-bici', 'metro-trens', 'osm-cicloinfra', 'osm-viario'] },
  { id: 'historicos', label: 'Mapas históricos e especiais',
    ids: ['mapa1850', 'sara1930', 'enchente-1929'] },
  { id: 'bases', label: 'Mapas base', ids: ['satellite', 'osm'] },
  { id: 'custom', label: 'Personalizado', ids: ['custom-xyz', 'custom-wms'] },
];
{
  const grouped = LAYER_GROUPS.flatMap((g) => g.ids);
  for (const l of [...BASE_LAYERS, ...OVERLAY_LAYERS]) {
    const n = grouped.filter((id) => id === l.id).length;
    if (n !== 1) console.error(`[camadas] "${l.id}" está em ${n} grupos — tem que estar em exatamente 1`);
  }
}

// ─── Camadas OSM servidas por FlatGeobuf ─────────────────────────────────────
// "Morros e Águas" e "Cicloinfra OSM" consultavam o Overpass a cada pan/zoom.
// Agora saem dos mesmos FGBs hospedados junto do viário e dos DEMs: o índice
// espacial (packed Hilbert R-tree) deixa o navegador buscar SÓ OS BYTES da
// bbox visível por HTTP Range — sem servidor de consulta no caminho, então
// sem rate limit do OSM, sem timeout de 60 s e com o disco do navegador
// cacheando as faixas já baixadas.
//
// Assados por `scripts/build-viario.py --layers`, semanalmente pelo workflow
// .github/workflows/build-fgb.yml. COBERTURA: AMÉRICA DO SUL — o mesmo extrato
// Geofabrik que o resto do pipeline já usa. Fora dela as camadas ficam vazias
// (com o Overpass funcionavam no mundo inteiro; ver o changelog da Ajuda).
// Os .fgb saem do R2 (bucket `fabdem`, domínio fabdem.pedalhidrografi.co), NÃO
// do GCS/telhas: o R2 não cobra download, e o navegador lê esses arquivos de
// GBs por range request direto — pelo telhas (Cloudflare → GCS, arquivos acima
// do limite de 512 MB do cache) cada byte virava egress pago do GCS. O CI
// (build-fgb.yml) publica nos dois; o backend segue lendo do GCS (mesma região).
// (O .bin do grafo, pequeno, segue no telhas — a Cloudflare o cacheia.)
const HIDRO_FGB_URL      = 'https://fabdem.pedalhidrografi.co/viario/south-america-hidro.fgb';
const CICLOINFRA_FGB_URL = 'https://fabdem.pedalhidrografi.co/viario/south-america-cicloinfra.fgb';

// O Overpass exigia zoom ≥ 13 porque cada consulta pesava num servidor
// compartilhado — esse motivo MORREU com o FGB. O que sobra é custo do lado do
// cliente, e ele não escala com o zoom: escala com a ÁREA DA BBOX (uma tela de
// notebook em zoom 11 pede muito mais bytes que um celular no mesmo zoom).
// Então o limite é por área, não por nível de zoom.
//
// Ordem de grandeza medida no extrato do Uruguai (28.577 linhas de água em
// 176.000 km² → ~0,2 kB/km²); em área urbana bem mapeada dá pra contar com
// 1–5 kB/km². Daí:
//   até ~1.200 km²  (≈ zoom 12 num notebook)  → tudo
//   até ~8.000 km²  (≈ zoom 10)               → só o principal (ver DETAIL_MAIN)
//   acima disso                                → não consulta: seriam dezenas
//                                                de MB pra desenhar um borrão
const OSM_FGB_MAX_BBOX_KM2  = 8000;
const OSM_FGB_FULL_BBOX_KM2 = 1200;
// Teto de feições desenhadas por camada — a rede de proteção final, caso a
// densidade local desminta a estimativa acima.
const OSM_FGB_MAX_FEATURES = 20000;

// Aparelho de toque (celular/tablet): tela pequena, DPR alto, pouca memória
// por aba (o iOS recarrega a aba perto de ~1 GB) e dados móveis — as camadas
// e caches pesados (viário OSM, tiles de DEM, feições FGB) usam orçamentos
// menores nele — isCoarsePointer(), avaliado a cada uso: um tablet pode
// ganhar mouse no meio da sessão.

// Nível de detalhe derivado da área: em bbox grande desenha só o que ainda
// significa alguma coisa naquela escala (rios e cristas; ciclovias
// segregadas), em vez de recusar a camada ou travar a aba.
const DETAIL_FULL = 'full';
const DETAIL_MAIN = 'main';

// Área aproximada da bbox em km² (equiretangular, com o cosseno da latitude
// média — a mesma aproximação do resto do app).
function bboxAreaKm2(bb) {
  const midLat = (bb.south + bb.north) / 2;
  const kmPerDeg = 111.32;
  const h = (bb.north - bb.south) * kmPerDeg;
  const w = (bb.east - bb.west) * kmPerDeg * Math.cos(midLat * Math.PI / 180);
  return Math.abs(h * w);
}

// Metros no chão → px de tela no zoom atual (Web Mercator, na latitude do
// centro — dentro de uma viewport de cidade a variação é desprezível).
function metersToPixels(m) {
  const lat = map.getCenter().lat * Math.PI / 180;
  return m * 256 * 2 ** map.getZoom() / (40075016.686 * Math.cos(lat));
}

// Web Mercator normalizado em [0,1]² — × 256·2^zoom dá o pixel global do
// Leaflet (é a conta do EPSG3857 dele, com o raio já cancelado).
const MERC_MAX_LAT = 85.0511287798;
const mercX = (lng) => (lng + 180) / 360;
function mercY(lat) {
  const s = Math.sin(Math.max(-MERC_MAX_LAT, Math.min(MERC_MAX_LAT, lat)) * Math.PI / 180);
  return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
}

// Linhas EMPACOTADAS num <canvas> próprio — pras camadas densas demais pra
// L.polyline. No Leaflet cada vértice vira um LatLng + um Point (medido: as
// 164 mil vias de um zoom 12 em SP custavam ~400 MB de heap). Aqui os vértices
// já chegam projetados em Float64Arrays (`streamFgbPackedLines`) e o desenho é
// um laço de lineTo e UM stroke — com opacidade < 1, os cruzamentos não
// acumulam alfa. Os vértices vêm em pedaços com a caixa das suas linhas: o
// desenho pula os pedaços fora do canvas (a bbox carregada tem folga — ver
// makeOsmFgbLayer). Redesenha no moveend/resize; na animação de zoom e na
// PINÇA (evento `zoom`: o leaflet-rotate move o mapa a cada toque com
// `_move(…, {pinch})`, que não dispara zoomanim) só reposiciona/escala via CSS,
// como os renderers do Leaflet. No GIRO não redesenha: o canvas está no
// rotatePane e gira junto; com o mapa girado ele cobre o quadrado da DIAGONAL
// da tela (qualquer rumo cabe), então só o primeiro passo de um giro a partir
// do norte redesenha — antes era um desenho completo + realocação do canvas a
// cada quadro do gesto. A largura é em METROS (`widthM`), com piso opcional em
// px de tela (`minPx`, e `farMinPx` só de longe): o lineWidth sai do zoom a cada
// desenho. DPR limitado a PACKED_MAX_DPR: é um véu fino, e em DPR 3
// o backing store custava 9× a área da tela.
const PACKED_MAX_DPR = 2;
const PACKED_FAR_ZOOM = 12;   // abaixo disto vale o `farMinPx`
const PackedLinesLayer = L.Layer.extend({
  initialize(lines, { pane, color = tokens.map.road.viario, widthM = 1, minPx = 0, farMinPx = 0, opacity = 1 } = {}) {
    this._lines = lines;
    L.setOptions(this, { pane, color, widthM, minPx, farMinPx, opacity });
  },
  onAdd() {
    // leaflet-zoom-animated: pega a transição de transform do CSS do Leaflet.
    this._canvas = L.DomUtil.create('canvas', 'leaflet-zoom-animated');
    // Nada aqui é clicável, mas o canvas cobre a tela: sem isto engoliria
    // clique/hover das camadas empilhadas abaixo dele.
    this._canvas.style.pointerEvents = 'none';
    this._canvas.style.opacity = this.options.opacity;
    this.getPane().appendChild(this._canvas);
    this._draw();
  },
  onRemove() {
    cancelAnimationFrame(this._raf);
    L.DomUtil.remove(this._canvas);
    this._canvas = null;
    this._box = null;
  },
  getEvents() {
    const ev = { moveend: this._draw, resize: this._draw, rotate: this._onRotate, zoom: this._onZoom };
    if (this._map.options.zoomAnimation && L.Browser.any3d) ev.zoomanim = this._animateZoom;
    return ev;
  },
  // Giro: só redesenha se algum canto da tela saiu do canvas (no máximo um
  // desenho por quadro).
  _onRotate() {
    if (this._covers()) return;
    cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame(() => this._draw());
  },
  _covers() {
    const map = this._map, box = this._box;
    if (!map || !box) return false;
    const size = map.getSize();
    for (const p of [[0, 0], [size.x, 0], [0, size.y], [size.x, size.y]]) {
      const lp = map.containerPointToLayerPoint(p);
      if (lp.x < box.min.x || lp.y < box.min.y || lp.x > box.max.x || lp.y > box.max.y) return false;
    }
    return true;
  },
  setOpacity(frac) {
    this.options.opacity = frac;
    if (this._canvas) this._canvas.style.opacity = frac;
  },
  setWidth({ widthM, minPx }) {
    Object.assign(this.options, { widthM, minPx });
    this._draw();
  },
  // Mesmo padrão dos overlays do Leaflet: o canto do canvas é um latlng fixo;
  // durante a animação ele vai pro ponto novo e o canvas escala a partir dali.
  _animateZoom(e) { this._transform(e.center, e.zoom); },
  _onZoom() {
    // Na animação normal quem posiciona é o _animateZoom (e o moveend redesenha).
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
    const size = map.getSize(), dpr = Math.min(PACKED_MAX_DPR, window.devicePixelRatio || 1);
    // O canvas vive no referencial das CAMADAS. Sem giro, é exatamente a tela.
    // Girado, a tela vira um losango nesse referencial: o canvas cobre o
    // quadrado da diagonal centrado nela, que contém a tela em QUALQUER rumo.
    let box;
    if (map.getBearing && map.getBearing() % 360) {
      const half = Math.ceil(Math.hypot(size.x, size.y) / 2) + 1;
      const mid = map.containerPointToLayerPoint(size.divideBy(2));
      box = L.bounds(mid.subtract([half, half]), mid.add([half, half]));
    } else {
      box = L.bounds([[0, 0], [size.x, 0], [0, size.y], [size.x, size.y]]
        .map((p) => map.containerPointToLayerPoint(p)));
    }
    const topLeft = box.min.floor();
    const cssW = Math.ceil(box.max.x) - topLeft.x, cssH = Math.ceil(box.max.y) - topLeft.y;
    L.DomUtil.setPosition(c, topLeft);           // e zera a escala da animação
    this._topLeft = map.layerPointToLatLng(topLeft);
    this._zoom = map.getZoom();
    this._box = L.bounds(topLeft, topLeft.add([cssW, cssH]));
    const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
    if (c.width !== w || c.height !== h) {
      c.width = w; c.height = h;
      c.style.width = `${cssW}px`; c.style.height = `${cssH}px`;
    }
    const ctx = c.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const { chunks } = this._lines;
    if (!chunks || !chunks.length) return;
    // Pixel global do canto do canvas; vértice → xy·scale − origem.
    const scale = 256 * 2 ** this._zoom;
    const o = topLeft.add(map.getPixelOrigin());
    // Caixa do canvas em Mercator normalizado (a unidade dos vértices).
    const mx0 = o.x / scale, my0 = o.y / scale;
    const mx1 = (o.x + cssW) / scale, my1 = (o.y + cssH) / scale;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.beginPath();
    for (const ch of chunks) {
      const b = ch.box;
      if (b[2] < mx0 || b[0] > mx1 || b[3] < my0 || b[1] > my1) continue;
      const { xy, starts, parts } = ch;
      for (let p = 0; p < parts; p++) {
        let i = starts[p] * 2;
        const end = starts[p + 1] * 2;
        ctx.moveTo(xy[i] * scale - o.x, xy[i + 1] * scale - o.y);
        for (i += 2; i < end; i += 2) ctx.lineTo(xy[i] * scale - o.x, xy[i + 1] * scale - o.y);
      }
    }
    ctx.strokeStyle = this.options.color;
    ctx.lineWidth = Math.max(metersToPixels(this.options.widthM), this.options.minPx,
      this._zoom < PACKED_FAR_ZOOM ? this.options.farMinPx : 0);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
  },
});

// Driver compartilhado das camadas. Cada `source` sabe buscar suas feições na
// bbox e como estilizar/rotular — é só isso que distingue Morros e Águas de
// Cicloinfra. A ordem das sources é a ordem de desenho (a última fica por cima).
// Os limites de área/feições têm default nas constantes acima; o viário, muito
// mais denso, passa os seus — número OU função (avaliada a cada consulta: o
// viário usa tetos menores em aparelho de toque, ver isCoarsePointer).
//
// Uma source `packed: true` (o viário) troca styleFor/tipFor por um `style`
// único ({color, widthM, minPx}, objeto ou função) e o seu `load` devolve linhas empacotadas
// ({chunks, parts, capped} — ver streamFgbPackedLines), desenhadas por uma
// PackedLinesLayer em vez de um L.polyline por feição. O `load` recebe
// {maxParts, isStale, keep} pra parar o download no teto ou quando um pan mais
// novo (ou esconder a camada) já saiu na frente, e pra descartar na hora o que
// o nível de detalhe não desenha.
//
// REUSO: guarda a bbox da última carga COMPLETA (sem teto, sem fonte falhando).
// Enquanto a viewport couber nela no mesmo nível de detalhe — aproximar o
// zoom, pan curto, ir pra uma foto perto, girar pouco — nada é rebaixado nem
// reparseado (as camadas se redesenham sozinhas). `padFrac` > 0 carrega com
// essa folga de cada lado, limitada pelo teto de área e pela densidade (a da
// carga anterior; antes da primeira, `density0` — a folga não pode empurrar a
// carga pro teto de feições).
//
// `minZoom` troca o teto de área por um zoom mínimo. `coarsePx`: acima de
// `fullKm2` não há nível "só o principal" — vem tudo, sem folga e com os
// vértices afinados a essa fração de px (`load` recebe `tol`, em Mercator
// normalizado); como a afinação vale pro zoom da carga, aproximar mais de um
// nível recarrega.
function makeOsmFgbLayer({ id, label, sources,
                           maxKm2 = OSM_FGB_MAX_BBOX_KM2,
                           fullKm2 = OSM_FGB_FULL_BBOX_KM2,
                           maxFeatures = OSM_FGB_MAX_FEATURES,
                           padFrac = 0, density0 = 0, minZoom = 0, coarsePx = 0 }) {
  const drawn = [];
  const lim = (v) => (typeof v === 'function' ? v() : v);
  let active = false, opacity = 1, debounce = null, seq = 0, nDrawn = 0;
  let loaded = null;      // { bb, detail, zoom, complete }
  let waiting = false, inflight = 0;   // ver busy()
  let held = false;                    // ver hold()
  let density = density0; // feições/km² da última carga completa (0 = desconhecida)

  function clear() {
    for (const l of drawn) map.removeLayer(l);
    drawn.length = 0;
    nDrawn = 0;
  }

  const contains = (o, i) => i.west >= o.west && i.east <= o.east && i.south >= o.south && i.north <= o.north;

  // Folga f de cada lado: (1+2f)² × área ≤ teto de área e, com a densidade
  // conhecida, ≤ 80% do teto de feições.
  function padded(view, areaKm2, maxA, maxF) {
    if (!(padFrac > 0) || !(areaKm2 > 0) || !(density > 0)) return view;
    const cap = Math.min(maxA, 0.8 * maxF / density);
    const f = Math.max(0, Math.min(padFrac, (Math.sqrt(cap / areaKm2) - 1) / 2));
    if (!f) return view;
    const dx = (view.east - view.west) * f, dy = (view.north - view.south) * f;
    return {
      west: view.west - dx, east: view.east + dx,
      south: Math.max(-MERC_MAX_LAT, view.south - dy), north: Math.min(MERC_MAX_LAT, view.north + dy),
    };
  }

  function render(perSource, detail, maxF) {
    clear();
    const pane = LAYER_PANE(id);
    let capped = false;
    for (let s = 0; s < sources.length; s++) {
      const { styleFor, tipFor, packed, style: packedStyle } = sources[s];
      if (capped) break;                        // teto batido: o resto não desenha
      if (packed) {
        const lines = perSource[s];
        if (!lines || !lines.parts) continue;   // falhou (virou []) ou vazio
        nDrawn += lines.parts;
        if (lines.capped) capped = true;        // o teto já foi aplicado no load
        const layer = new PackedLinesLayer(lines, { ...lim(packedStyle), opacity, pane });
        layer.addTo(map);
        drawn.push(layer);
        continue;
      }
      const feats = perSource[s] || [];
      if (feats.capped) capped = true;
      for (const f of feats) {
        const g = f && f.geometry; if (!g) continue;
        const props = f.properties || {};
        // styleFor devolve null pro que não vale a pena nesta escala.
        const style = styleFor(props, detail);
        if (!style) continue;
        const parts = g.type === 'LineString' ? [g.coordinates]
          : g.type === 'MultiLineString' ? g.coordinates : [];
        for (const coords of parts) {
          if (!Array.isArray(coords) || coords.length < 2) continue;
          if (nDrawn >= maxF) { capped = true; break; }
          nDrawn++;
          // O FGB guarda [lng,lat]; o Leaflet quer [lat,lng].
          const layer = L.polyline(coords.map((c) => [c[1], c[0]]),
            { ...style, opacity, pane });
          const tip = tipFor(props);
          if (tip) layer.bindTooltip(tip, { sticky: true, className: 'osm-tip' });
          layer.addTo(map);
          drawn.push(layer);
        }
        if (capped) break;
      }
    }
    return capped;
  }

  async function refresh() {
    inflight++;
    try { await load(); } finally { inflight--; }
  }

  async function load() {
    if (!active || held) return;
    // Créditos públicos esgotados: a camada segue ligada (a escolha é da
    // pessoa), mas não lê o FGB — cada bloco é uma leitura paga do armazém.
    // O ++seq aposenta a carga em voo; o applyPool chama de novo na volta.
    if (poolEmpty) {
      ++seq;
      clear();
      loaded = null;
      return;
    }
    const b = map.getBounds();
    const view = {
      west: b.getWest(), south: b.getSouth(),
      east: b.getEast(), north: b.getNorth(),
    };
    const areaKm2 = bboxAreaKm2(view);
    const maxA = lim(maxKm2), fullA = lim(fullKm2), maxF = lim(maxFeatures);
    const zoom = map.getZoom();
    if (areaKm2 > maxA || zoom < minZoom) {
      ++seq;   // uma carga em voo (de uma área menor) fica obsoleta
      clear();
      loaded = null;
      showToast(`Área grande demais para carregar ${label} — aproxime o mapa`);
      return;
    }
    const detail = areaKm2 > fullA ? DETAIL_MAIN : DETAIL_FULL;
    const coarse = coarsePx > 0 && detail === DETAIL_MAIN;
    if (loaded && loaded.complete && loaded.detail === detail && contains(loaded.bb, view) &&
        !(coarse && zoom > loaded.zoom + 1)) {
      ++seq;   // idem: já temos esta área desenhada
      return;
    }
    const bb = coarse ? view : padded(view, areaKm2, Math.min(maxA, fullA), maxF);
    const mySeq = ++seq;
    showToast(`Buscando ${label}…`, 1500);
    try {
      // Uma source que falha vira lista vazia — a camada desenha o que veio.
      // `failed` separa "não tem nada aqui" de "não consegui buscar": são
      // conselhos opostos (aproximar vs tentar de novo), e sem isso um 404 no
      // FGB aparecia pro usuário como área vazia.
      let failed = 0;
      const isStale = () => mySeq !== seq || !active;
      const perSource = await Promise.all(sources.map((s) => s.load(bb, {
        maxParts: maxF,
        isStale,
        tol: coarse ? coarsePx / (256 * 2 ** zoom) : 0,
        keep: s.styleFor ? (p) => s.styleFor(p, detail) != null : null,
      }).catch((e) => {
        if (!(e && e.name === 'AbortError')) {
          failed++;
          console.warn(`[${id}] fonte indisponível:`, e.message);
        }
        return [];
      })));
      if (isStale()) return;   // um pan mais novo já saiu na frente
      const total = perSource.reduce((n, r) => n + (r.parts ?? r.length), 0);
      if (!total) {
        clear();
        loaded = { bb, detail, zoom, complete: !failed };
        if (failed === sources.length) {
          showToast(`${label}: não deu para carregar agora. Tente de novo daqui a pouco.`, 4000, 'problem');
        } else {
          showToast(`${label}: nada mapeado nesta área.`, 2200);
        }
        return;
      }
      const capped = render(perSource, detail, maxF);
      loaded = { bb, detail, zoom, complete: !failed && !capped };
      if (loaded.complete) density = total / Math.max(1e-6, bboxAreaKm2(bb));
      // `failed` PRECISA aparecer também no caminho de sucesso: numa camada
      // de várias sources, uma que respondeu mantém `total > 0` com outra fora
      // do ar — sem o aviso, o toast triunfante fazia o usuário concluir que a
      // área não tem nada mapeado.
      // Carregou e está tudo na tela: o mapa já diz isso, sem aviso. Só fala
      // quando a pessoa pode fazer algo (aproximar, tentar de novo).
      if (failed) showToast(`${label}: uma parte não carregou. Tente de novo daqui a pouco.`, 4000, 'problem');
      else if (capped) showToast(`${label}: tem mais do que cabe na tela. Aproxime para ver o resto.`, 3200);
      else if (detail === DETAIL_MAIN && !coarse) showToast(`${label}: mostrando só o principal. Aproxime para ver tudo.`, 3200);
    } catch (err) {
      if (mySeq !== seq) return;
      console.warn(`[${id}] falhou:`, err);
      showToast(`${label}: não deu para carregar agora. Tente de novo daqui a pouco.`, 4000, 'problem');
    }
  }

  function onMoveEnd() {
    clearTimeout(debounce);
    waiting = true;
    debounce = setTimeout(() => { waiting = false; refresh(); }, 700);
  }

  return {
    show() {
      if (!active) mapCredit.add(OSM_CREDIT);   // extrato do OSM, desenho nosso
      active = true;
      // `rotate`: girar muda a bbox (o getBounds do leaflet-rotate cobre os
      // quatro cantos) — o mesmo debounce espera o giro assentar.
      map.on('moveend rotate', onMoveEnd);
      // Microtask, não direto: o restoreLayerState() do boot chama show()
      // antes de o resto do app.js avaliar, e o caminho do FGB
      // (`_flatgeobufPromise`, VIARIO_FGB_URL) ainda estava em TDZ — a
      // hidrografia lembrada ligada abria só com a rede do coletivo.
      waiting = true;
      queueMicrotask(() => { waiting = false; refresh(); });
    },
    hide() {
      if (active) mapCredit.remove(OSM_CREDIT);
      active = false;   // isStale() → a carga em voo para de baixar
      map.off('moveend rotate', onMoveEnd);
      clearTimeout(debounce);
      waiting = false;
      clear();
      loaded = null;
    },
    setOpacity(frac) {
      opacity = frac;
      for (const l of drawn) {
        if (l instanceof PackedLinesLayer) l.setOpacity(frac);
        else l.setStyle({ opacity: frac });
      }
    },
    // Carregando (ou prestes a) — quem fotografa o mapa espera.
    busy: () => active && !held && (waiting || inflight > 0),
    // Segurada: os movimentos do mapa não carregam nada (e o que já está
    // carregado fica como está).
    hold(v) { held = !!v; },
    // Ajustes de largura (camada packed): redesenha sem rebaixar nada.
    restyle() {
      for (let i = 0; i < drawn.length; i++) {
        if (drawn[i] instanceof PackedLinesLayer) drawn[i].setWidth(lim(sources[i].style));
      }
    },
    // Os créditos públicos acabaram ou voltaram (applyPool): limpa ou recarrega.
    refresh,
  };
}

// Estilo da "Morros e Águas" — espelha a folha de estilo JOSM homônima:
//   waterway=river                verde  w5  (tracejado se em túnel)
//   waterway=stream/canal/vala/…  ocre   w3  (tracejado se em túnel)
//   natural=ridge                 laranja w3   (cores: papéis map.hidro)
// Numa bbox grande (DETAIL_MAIN) só rio, canal e crista sobrevivem: vala,
// dreno e córrego viram renda ilegível nessa escala e respondem pela maior
// parte das feições (no extrato do Uruguai, 8.365 de 28.577 linhas eram
// ditch/drain). Filtrar aqui é o que deixa a camada abrir sem trava.
function hidroStyleFor(p, detail) {
  // `tunnel=culvert` (córrego canalizado) e `tunnel=yes` tracejam; `no` não.
  // Com o Overpass bastava a chave existir — `tunnel=no` tracejava à toa.
  const tunnel = !!p.tunnel && p.tunnel !== 'no';
  if (p.natural === 'ridge') return { color: tokens.map.hidro.ridge, weight: 3 };
  if (p.waterway === 'river') {
    return { color: tokens.map.hidro.river, weight: 5, dashArray: tunnel ? '4 6' : null };
  }
  const main = p.waterway === 'canal' || p.waterway === 'riverbank';
  if (detail === DETAIL_MAIN && !main) return null;
  if (p.waterway) {
    return { color: tokens.map.hidro.stream, weight: 3, dashArray: tunnel ? '4 4' : null };
  }
  return detail === DETAIL_MAIN ? null : { color: tokens.map.hidro.other, weight: 2 };
}

function hidroTipFor(p) {
  const parts = [];
  if (p.name) parts.push(`<strong>${escapeHtml(p.name)}</strong>`);
  const kind = p.waterway || p.natural || '';
  if (kind) parts.push(`<em>${escapeHtml(kind)}</em>`);
  if (p.tunnel && p.tunnel !== 'no') parts.push('(túnel)');
  return parts.join(' · ') || 'OSM';
}

const hidroLayer = makeOsmFgbLayer({
  id: 'osm-overpass',            // id histórico — ver OVERLAY_LAYERS
  label: 'hidrografia OSM',
  sources: [
    {
      // `false` = fora do LRU do viário: a camada reconsulta a cada pan e
      // encheria o cache com viewports inteiras de feições. `opts` (teto,
      // isStale, filtro do nível de detalhe) corta o download de um pan
      // superado ou da camada escondida.
      load: (bb, opts) => streamFgbFeatures(HIDRO_FGB_URL, bb, false, opts),
      styleFor: hidroStyleFor,
      tipFor: hidroTipFor,
    },
  ],
});

// Estacionada aqui junto da irmã, e NÃO lá embaixo na seção de cicloinfra: o
// painel de camadas pode restaurar a visibilidade persistida antes daquele
// ponto do arquivo, e um `const` em TDZ viraria ReferenceError no boot.
// As funções de estilo/rótulo seguem lá (declarações `function`, içadas).
const cicloinfraLayer = makeOsmFgbLayer({
  id: 'osm-cicloinfra',
  label: 'cicloinfra OSM',
  sources: [{
    load: (bb, opts) => streamFgbFeatures(CICLOINFRA_FGB_URL, bb, false, opts),
    styleFor: styleForCycloinfra,
    tipFor: cicloinfraTipFor,
  }],
});

// Viário OSM: TODO highway=* — o mesmo FGB do "Menor energia pelo viário" e do
// modo terreno (VIARIO_FGB_URL, na seção do viário; só é lido no refresh, que
// sai depois do boot) — em branco sobre fundo transparente. Por padrão com 3 m
// de largura REAL, sem piso em px (decisão do coletivo): em SP dá ~0,09 px no
// zoom 12, ~0,7 no 15 e ~5,5 no 18 — de longe é um véu que só aparece onde o
// arruamento é denso, de perto ganha corpo de rua. Largura e piso em px são
// ajustáveis (settings.viario, "Configurar" na linha da camada). Só nos zooms
// 10–11 há um piso fixo (VIARIO_FAR_MIN_PX): 3 m ali são ~0,02 px, que o
// canvas não desenha — a camada baixaria tudo e não mostraria nada. O FGB só traz
// bridge/tunnel/layer (o pré-filtro do osmium já garante que toda linha é
// via), então não há o que diferenciar por tipo: um estilo só, um traço.
//
// Densidade medida no centro de SP (Sé): ~300 vias e ~80 kB por km², ~50× a
// hidrografia. O zoom 12 de um notebook (876 km²) são 164 mil vias e 37 MB; o
// de uma tela full HD (2.545 km²), 287 mil e 62 MB. Por isso: linhas
// empacotadas (PackedLinesLayer, não L.polyline) e o cache de blocos do SW
// (sw.js) — a primeira visita a uma área paga o download, as seguintes (pan de
// volta, zoom pra dentro, outra sessão) saem do disco.
//
// Abre a partir do zoom 10. Até 3.200 km² (800 no toque) vem inteiro, com 20%
// de folga de cada lado (pan curto e zoom pra dentro não rebaixam nada). Acima
// disso (zoom 10–11) os vértices são afinados a meio px, sem folga. Medido em
// SP no zoom 10: celular 347 mil vias / 87 MB, notebook 561 mil / 143 MB, full
// HD 668 mil / 175 MB — daí os tetos de vias.
const VIARIO_LAYER_MIN_ZOOM = 10;
const VIARIO_FAR_MIN_PX = 0.2;
const viarioLayer = makeOsmFgbLayer({
  id: 'osm-viario',
  label: 'viário OSM',
  maxKm2: Infinity,          // quem limita é o zoom mínimo
  minZoom: VIARIO_LAYER_MIN_ZOOM,
  fullKm2: () => (isCoarsePointer() ? 800 : 3200),
  coarsePx: 0.5,
  maxFeatures: () => (isCoarsePointer() ? 700000 : 1200000),
  padFrac: 0.2,
  density0: 300,         // vias/km² no centro de SP — estimativa da 1ª carga
  sources: [{
    packed: true,
    load: (bb, opts) => streamFgbPackedLines(VIARIO_FGB_URL, bb, opts),
    style: () => ({ color: tokens.map.road.viario, widthM: settings.viario.widthM,
      minPx: settings.viario.minPx, farMinPx: VIARIO_FAR_MIN_PX }),
  }],
});

// ─── Fotos geotaggeadas (manifesto → dumps em web/data/*.ttl) ─────────────
// Cada foto com GPS vira um pequeno círculo no mapa; clicar abre um popup
// com o thumbnail. O acervo é descrito em RDF/Turtle conforme
// `data/shapes.ttl` (ph:ImageShape). O app lê `data/data_graphs.ttl` (um
// void:Dataset) pra descobrir quais dumps carregar — atualmente
// `uploads.ttl` (imagens) e `tours.ttl` (passeios). N3.js parseia tudo
// no browser; a fonte pode ser o servidor (mesma origem) ou um kit local (.zip).
const PHOTOS_DIR_REL    = 'photos/';                       // <phash>/{original,large,thumb}.jpg

// Origem: 'server' | 'local'. Default 'server' (mesma origem — o backend
// serve/redireciona as fotos). 'local' usa um kit .zip importado e vale só na
// sessão: o kit mora em memória, então um 'local' salvo por versões antigas
// abria o app sem nenhuma foto — no boot volta pro servidor.
if (settings.photoSource === 'local') {
  settings.photoSource = 'server';
  try { localStorage.removeItem('phidro:photoSource'); } catch {}
  saveSettings();
}
let photoSource = settings.photoSource;
// Quando local: kit ZIP descompactado em memória, com blob URLs por arquivo.
let localKit = null;   // { ttlText, files: Map<path,blob URL> }

let photoMarkers   = [];
// Declarado cedo (não na seção de clipes) porque relaxPhotoMarkers o lê,
// e essa função pode rodar via applyPhotoAnim/zoomend antes da seção de
// clipes inicializar — let na TDZ jogava ReferenceError.
let clipsMarkers   = [];
let photosLoaded   = false;
let photosLoading  = null;
// Mesmo padrão do `seq` das camadas OSM por FGB: cada carga captura o
// contador no início e abandona o resultado se outro reload começou depois —
// senão uma carga lenta em voo sobrescreveria dados mais novos ao terminar.
let photosFetchSeq = 0;
let photosVisible  = false;
let photosOpacity  = 1;
// Quando setado ({date, label}), só as fotos daquele pedal ficam visíveis.
let photoRideFilter = null;
// Janela de data herdada do filtro da sidebar — {from, to} em ms, ou null.
// Quando setada, fotos cujo datetime cai fora da janela ficam ocultas.
let photoDateWindow = null;
// Filtro por listas (álbuns) / SPARQL das mídias visíveis no mapa. Persiste em
// localStorage. Default: só as mídias da lista "Padrão". Modos:
//   'all'    → todas as mídias (escape "Todas")
//   'picker' → união das listas marcadas (mediaFilter.lists)
//   'sparql' → resultado de uma consulta SPARQL (mediaFilterResultSet)
// Literal inline (LST_NS é declarado bem mais abaixo — usar aqui cairia na TDZ
// do const, já que este bloco roda na inicialização do módulo).
const PADRAO_LIST_IRI = 'https://id.pedalhidrografi.co/listas/padrao';
let mediaFilter = loadMediaFilter();
let mediaFilterResultSet = null;   // Set<iri> quando mode==='sparql'
function loadMediaFilter() {
  try {
    const raw = JSON.parse(localStorage.getItem('phidro:mediaFilter') || 'null');
    if (raw && raw.mode) {
      return { mode: raw.mode, lists: new Set(raw.lists || [PADRAO_LIST_IRI]),
               query: raw.query || '' };
    }
  } catch (e) { /* ignore */ }
  return { mode: 'picker', lists: new Set([PADRAO_LIST_IRI]), query: '' };
}
function saveMediaFilter() {
  try {
    localStorage.setItem('phidro:mediaFilter', JSON.stringify({
      mode: mediaFilter.mode, lists: [...mediaFilter.lists], query: mediaFilter.query || '',
    }));
  } catch (e) { /* ignore */ }
}
// Alguma lista selecionada existe de fato no catálogo? (Pré-migração a lista
// Padrão ainda não existe — nesse caso o picker se comporta como "Todas" pra
// não deixar o mapa vazio.)
function pickerHasKnownList() {
  for (const l of (mediaFilter.lists || [])) if (listCatalog.has(l)) return true;
  return false;
}
// O filtro é o "padrão" (não-customizado) quando: mostra Todas, OU é o picker
// só com a lista Padrão, OU o picker aponta pra listas inexistentes (→ mostra
// tudo). Nesses casos o botão de funil NÃO acende de azul-ciano.
function mediaFilterIsDefault() {
  if (mediaFilter.mode === 'all') return true;
  if (mediaFilter.mode === 'sparql') return false;
  if (!pickerHasKnownList()) return true;
  const ls = mediaFilter.lists;
  return ls.size === 1 && ls.has(PADRAO_LIST_IRI);
}
function mediaMatchesFilter(iri, lists) {
  if (mediaFilter.mode === 'all') return true;
  if (mediaFilter.mode === 'sparql') {
    return mediaFilterResultSet ? mediaFilterResultSet.has(iri) : true;
  }
  // picker
  if (!mediaFilter.lists || mediaFilter.lists.size === 0) return true;
  if (!pickerHasKnownList()) return true;   // listas inexistentes → todas
  for (const l of (lists || [])) if (mediaFilter.lists.has(l)) return true;
  return false;
}
// Conteúdo bruto da última .ttl carregada (para o "Baixar .ttl").
let lastTtlText  = '';
let lastTtlOrigin = '';   // URL / nome de arquivo de origem (para debug + status)
// Catálogos derivados do TTL: tours[iri]={title,date}, persons[iri]={name},
// lists[iri]={name} (álbuns schema:Collection).
let tourCatalog   = new Map();
let personCatalog = new Map();
let listCatalog   = new Map();
// Store N3 em memória (fotos+clipes+tours) pro filtro SPARQL avançado do mapa;
// (re)construído em buildPhotoMarkers a partir dos quads já parseados.
let mediaStore    = null;

// Delegação de clique nos popups de foto: link no Passeio abre o modal da
// rota correspondente (mesma janela que a barra lateral usa).
document.addEventListener('click', (ev) => {
  const a = ev.target.closest?.('.photo-popup a.ride-link[data-route-id]');
  if (a) {
    ev.preventDefault();
    const id = a.getAttribute('data-route-id');
    if (id && typeof openRouteModal === 'function') openRouteModal(id);
    return;
  }
  // "⋯ Gerenciar" no popup: listas, edição e exclusão num menu com nome — o
  // que pouca gente usa sai da fila da frente, e Excluir deixa de ser o botão
  // mais chamativo do popup.
  const mg = ev.target.closest?.('.photo-popup button.media-manage[data-hash]');
  if (mg) {
    ev.preventDefault();
    const kind = mg.getAttribute('data-kind') === 'video' ? 'video' : 'image';
    const hash = mg.getAttribute('data-hash');
    const isVideo = kind === 'video';
    openActionMenu(mg, [
      { icon: 'list', label: 'Organizar em listas', onSelect: () => openMediaLists(kind, hash) },
      isVideo ? null : { icon: 'edit', label: 'Editar os dados', hint: 'data, lugar, autoria, passeio', onSelect: () => openMediaEditor(hash) },
      null,
      { icon: 'trash', label: isVideo ? 'Apagar este vídeo' : 'Apagar esta foto', danger: true, onSelect: () => deleteMediaFlow(kind, hash) },
    ].filter((it, i, arr) => it !== null || (i > 0 && arr[i - 1] !== null)));
    return;
  }
  // Botão "🔍 Ver grande" no popup: fecha o popup e abre a MESMA mídia na
  // galeria (que já é maximizável e mostra a foto/vídeo bem maior, com
  // painel de metadados) — em vez de tentar caber o popup do Leaflet na
  // tela inteira.
  const vf = ev.target.closest?.('.photo-popup button.media-view-full[data-hash]');
  if (vf) {
    ev.preventDefault();
    closePhotoPreview();
    openImagensModalToMedia(vf.getAttribute('data-hash'));
    return;
  }
  // Botão "🔗 Compartilhar" no popup: copia o link direto (abre a galeria já
  // filtrada nesta mídia pra quem receber).
  const sh = ev.target.closest?.('.photo-popup button.media-share[data-hash]');
  if (sh) {
    ev.preventDefault();
    shareLink(
      `https://amora.pedalhidrografi.co/imagens.html?pick=${encodeURIComponent(sh.getAttribute('data-hash'))}`,
      'Link da mídia',
    );
    return;
  }
});

function openMediaLists(kind, hash) {
  let cur = [];
  if (kind === 'image') {
    cur = photoMarkers.find((m) => m._photo && m._photo.phash === hash)?._photo.lists || [];
  } else {
    const e = clipsMarkers.find((x) => x && x.clip && x.clip.vhash === hash);
    cur = e ? (e.clip.lists || []) : [];
  }
  openMediaListsEditor(kind, hash, cur);
}
// Abre upload_images.html?edit=<iri> no modal. openUploadModal navega o iframe
// pro editor — e PERGUNTA antes se o form que está lá (ex.: um lote do /subir
// ainda enviando) avisou pendência.
function openMediaEditor(hash) {
  const iri = MED_NS + hash;   // IRI opaco (tipo é a classe, não o prefixo)
  if (typeof openUploadModal === 'function') {
    openUploadModal('upload_images.html?edit=' + encodeURIComponent(iri));
  }
}
// Apagar foto/vídeo: pergunta numa folha do app (em palavras — o que acontece
// e pra quem), chama o backend e recarrega a camada.
async function deleteMediaFlow(kind, hash) {
  if (!hash) return;
  const isVideo = kind === 'video';
  const ok = await confirmSheet({
    title: isVideo ? 'Apagar este vídeo para todo mundo?' : 'Apagar esta foto para todo mundo?',
    text: 'Não dá para desfazer.',
    confirmLabel: 'Apagar',
    danger: true,
  });
  if (!ok) return;
  showToast('Apagando…');
  try {
    const r = await fetch(`./delete-${isVideo ? 'video' : 'image'}/${encodeURIComponent(hash)}`, { method: 'POST' });
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      throw new Error(`HTTP ${r.status}${body ? ` — ${body.slice(0, 200)}` : ''}`);
    }
    showToast(isVideo ? 'Vídeo apagado.' : 'Foto apagada.', 3500, 'done');
    closePhotoPreview();
    if (isVideo) {
      // Recarrega o catálogo do zero (setClipsFromModel recria os marcadores).
      clipsCatalog = null;
      loadClipsCatalog();
    } else {
      reloadPhotos();
    }
  } catch (err) {
    problemToast(isVideo ? 'apagar o vídeo' : 'apagar a foto', err);
  }
}

// ─── Confirmação dentro do app ───────────────────────────────────────────────
// No lugar do confirm() do navegador (que mostra o endereço do site, tem
// botões "OK/Cancelar" sem contexto e, no iPhone, pode ser silenciado): uma
// folha do app, com o que vai acontecer no título e o verbo no botão.
// Devolve uma Promise<boolean>. Esc, ✕ e toque fora = não.
let _confirmDone = null;
function confirmSheet({ title, text = '', confirmLabel = 'Confirmar', cancelLabel = 'Cancelar', danger = false } = {}) {
  let modal = document.getElementById('confirm-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'confirm-modal';
    modal.className = 'modal confirm-modal';
    modal.hidden = true;
    modal.innerHTML =
      '<div class="modal-content confirm-content">' +
        '<h2 class="confirm-title"></h2>' +
        '<p class="confirm-text"></p>' +
        '<div class="confirm-actions">' +
          '<button type="button" class="secondary-btn confirm-cancel"></button>' +
          '<button type="button" class="primary-btn confirm-ok"></button>' +
        '</div>' +
      '</div>';
    const finish = (v) => {
      modal.hidden = true;
      const done = _confirmDone;
      _confirmDone = null;
      done?.(v);
    };
    modal.querySelector('.confirm-cancel').addEventListener('click', () => finish(false));
    modal.querySelector('.confirm-ok').addEventListener('click', () => finish(true));
    modal.addEventListener('click', (e) => { if (e.target === modal) finish(false); });
    _modalClosers.set(modal, () => finish(false));
    document.body.appendChild(modal);
  }
  _confirmDone?.(false);   // uma pergunta por vez: a anterior fica com "não"
  modal.querySelector('.confirm-title').textContent = title || 'Tem certeza?';
  const p = modal.querySelector('.confirm-text');
  p.textContent = text;
  p.hidden = !text;
  modal.querySelector('.confirm-cancel').textContent = cancelLabel;
  const okBtn = modal.querySelector('.confirm-ok');
  okBtn.textContent = confirmLabel;
  okBtn.classList.toggle('is-danger', !!danger);
  return new Promise((resolve) => {
    _confirmDone = resolve;
    modal.hidden = false;
  });
}

// Marcadores de foto de um pedal específico (data ISO AAAA-MM-DD).
function ridePhotos(date) {
  return photoMarkers.filter(
    (m) => m._photo.ride && m._photo.ride.date === date,
  );
}

// Clipes do mesmo passeio — match por:
//  (a) tourIri direto se o TTL declara ph:capturedDuring (uploads via form), OU
//  (b) fallback: dcterms:date do clipe igual à data do passeio (clipes
//      importados de raw/ via build-clips.py não têm ph:capturedDuring).
function rideClips(date, tourIri) {
  if (!clipsMarkers.length) return [];
  return clipsMarkers.filter(({ clip }) => {
    if (tourIri && clip.tourIri === tourIri) return true;
    return Boolean(clip.date && clip.date === date);
  });
}

// ── Marcador de foto: círculo, ou cone de visada quando há bússola ───────
const CARDINALS = ['N', 'NE', 'L', 'SE', 'S', 'SO', 'O', 'NO'];
function cardinal(deg) {
  return CARDINALS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}

// Caminho SVG de um setor (cone) com vértice em (cx,cy), abrindo `fov` graus
// em torno do rumo `bearing` (0 = norte = para cima).
function conePath(cx, cy, r, bearing, fov) {
  const a1 = ((bearing - fov / 2) * Math.PI) / 180;
  const a2 = ((bearing + fov / 2) * Math.PI) / 180;
  const x1 = (cx + r * Math.sin(a1)).toFixed(1);
  const y1 = (cy - r * Math.cos(a1)).toFixed(1);
  const x2 = (cx + r * Math.sin(a2)).toFixed(1);
  const y2 = (cy - r * Math.cos(a2)).toFixed(1);
  const largeArc = fov > 180 ? 1 : 0;
  return `M${cx},${cy} L${x1},${y1} A${r},${r} 0 ${largeArc} 1 ${x2},${y2} Z`;
}

// divIcon da foto. Com bússola → cone translúcido + thumbnail no vértice;
// sem bússola → o círculo simples.
function photoDivIcon(thumbUrl, bearing, fov, extraClass, largeUrl) {
  const dotClass = 'photo-dot' + (extraClass ? ' ' + extraClass : '');
  // image-set: navegadores em telas HiDPI (devicePixelRatio >= 2) pegam o
  // large (~2400px) em vez do thumb (~256px), eliminando o borrão de
  // upscaling durante a animação (peak ~150px CSS = 300 device-pixels em 2x).
  // Em telas 1x a banda fica preservada (só thumb baixa).
  // escapeHtml: url1x/url2x acabam derivados de RDF (phash de subject IRI,
  // ou schema:thumbnail em dados legado/editados à mão) — evita quebrar o
  // atributo `style="…"` se algum caractere de aspas colar no valor.
  const url1x = escapeHtml(thumbUrl);
  const url2x = escapeHtml(largeUrl || thumbUrl);
  // Ordem: fallback primeiro, image-set depois — navegadores aceitam o
  // último declaração válida; quem não entende image-set fica com url() simples.
  const bg =
    `background-image: url('${url1x}'); ` +
    `background-image: -webkit-image-set(url('${url1x}') 1x, url('${url2x}') 2x); ` +
    `background-image: image-set(url('${url1x}') 1x, url('${url2x}') 2x);`;
  const dot = `<div class="${dotClass}" style="${bg}"></div>`;
  // Cone só aparece quando: EXIF traz `bearing` E o usuário não desligou
  // em Ajustes. Sem cone, cai pro ícone redondo padrão.
  const wantCone = Number.isFinite(bearing) && settings.fovCone?.enabled !== false;
  if (!wantCone) {
    return L.divIcon({
      className: 'photo-dot-wrap',
      html: dot,
      iconSize: [40, 40],
      iconAnchor: [20, 20],
      popupAnchor: [0, -20],
    });
  }
  const SZ = 120;
  const C = SZ / 2;
  const f = Number.isFinite(fov) ? Math.max(10, Math.min(170, fov)) : 70;
  const scale = Number.isFinite(settings.fovCone?.sizeScale)
    ? Math.max(0.25, Math.min(2, settings.fovCone.sizeScale)) : 1;
  const r = 38 * scale;
  return L.divIcon({
    className: 'photo-dot-wrap',
    html:
      `<div class="photo-aim" style="width:${SZ}px;height:${SZ}px">` +
      `<svg width="${SZ}" height="${SZ}" viewBox="0 0 ${SZ} ${SZ}">` +
      `<path d="${conePath(C, C, r, bearing, f)}" class="photo-cone"/>` +
      `</svg>${dot}</div>`,
    iconSize: [SZ, SZ],
    iconAnchor: [C, C],
    popupAnchor: [0, -C],
  });
}

// Encolhe os círculos/cones de foto fora do zoom 16+ via custom property
// CSS (--photo-scale). 2/3 a cada tick a partir do 15.
// A variável mora no CONTAINER do mapa, não no <body>: mudar uma custom
// property no body invalida o estilo do documento inteiro (sidebar, modais…),
// e só os marcadores a leem. E só escreve quando o valor muda.
let photoZoomScale = 1;
function updatePhotoScale() {
  const reductions = Math.max(0, 12 - map.getZoom());
  const scale = +Math.pow(2 / 3, reductions).toFixed(3);
  if (scale === photoZoomScale && map.getContainer().style.getPropertyValue('--photo-scale')) return;
  photoZoomScale = scale;
  map.getContainer().style.setProperty('--photo-scale', scale.toFixed(3));
}

// Encolhe + nudge por densidade local: marcadores em vizinhanças com muitas
// fotos ficam menores (1/sqrt(1+n), piso 0.4) e se afastam uns dos outros
// (deslocamento em px, capado em ~1 raio do dot). Custom properties por ícone:
//   --photo-density-scale  multiplica --photo-scale
//   --photo-dx / --photo-dy  translação CSS sem mexer no LatLng real
const PHOTO_BASE_RADIUS = 20;   // metade do diâmetro nominal do .photo-dot (40px)
const PHOTO_RELAX_ITERS = 8;

// Piso da escala por densidade dependente do zoom — todos os parâmetros
// vêm de settings.markerLayout (configuráveis no modal de Configurações).
function photoMinScaleForZoom(z) {
  const { minScaleFloor, minScaleCeil, rampStart, rampEnd } = settings.markerLayout;
  const span = Math.max(0.0001, rampEnd - rampStart);
  const t = (z - rampStart) / span;
  const ramp = minScaleFloor + (minScaleCeil - minScaleFloor) * t;
  return Math.max(minScaleFloor, Math.min(minScaleCeil, ramp));
}

// O layout tem duas partes com custos e gatilhos diferentes:
//  • a BASE — posições de tela, escala por densidade e pré-dispersão dos
//    co-localizados — só muda com pan/zoom/giro ou com o conjunto de
//    marcadores no mapa; é refeita nesses momentos (_relaxBase = null);
//  • a RELAXAÇÃO — depende também do boost da Animação, que muda 5×/s; os
//    ticks reusam a base e refazem só esta parte.
// Vizinhança por grade (hash espacial) em vez de todas as duplas: antes eram
// n² comparações × 8 passadas (~30 ms por chamada com ~600 fotos, e a Animação
// chamava 5×/s; o zoom, 2× por passo). E só escreve no ícone o que mudou —
// cada setProperty invalida o estilo do marcador e reinicia a transição.
let _relaxBase = null;
let _relaxRaf = 0;
function relaxGridKey(cx, cy) { return cx * 1e6 + cy; }
function buildRelaxGrid(items, cell, displaced) {
  const grid = new Map();
  for (const it of items) {
    const x = displaced ? it.x + it.dx : it.x;
    const y = displaced ? it.y + it.dy : it.y;
    const k = relaxGridKey(Math.floor(x / cell), Math.floor(y / cell));
    const bucket = grid.get(k);
    if (bucket) bucket.push(it); else grid.set(k, [it]);
  }
  return grid;
}
function forEachGridNeighbor(grid, x, y, cell, fn) {
  const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
  for (let gx = cx - 1; gx <= cx + 1; gx++) {
    for (let gy = cy - 1; gy <= cy + 1; gy++) {
      const bucket = grid.get(relaxGridKey(gx, gy));
      if (bucket) for (const b of bucket) fn(b);
    }
  }
}

function computeRelaxBase() {
  const bounds = map.getBounds();
  const items = [];
  // Combina fotos + clipes na mesma relaxação: vídeos clusterizam com
  // imagens (encolhem + se afastam por densidade local). NÃO ganham
  // `_spotIntensity`, então o boost da animação não os afeta.
  const allMarkers = [];
  for (const m of photoMarkers) allMarkers.push(m);
  for (const e of clipsMarkers) { if (e) allMarkers.push(e.marker); }
  for (const m of allMarkers) {
    const el = m._icon;
    if (!el) continue;                          // ainda não adicionado ao mapa
    if (!bounds.contains(m.getLatLng())) {
      // Limpa override em quem caiu da viewport, evita herdar valor stale.
      if (el._relaxS !== undefined) {
        el.style.removeProperty('--photo-density-scale');
        el.style.removeProperty('--photo-dx');
        el.style.removeProperty('--photo-dy');
        el._relaxS = el._relaxDx = el._relaxDy = undefined;
      }
      continue;
    }
    const pt = map.latLngToContainerPoint(m.getLatLng());
    items.push({ marker: m, idx: items.length, x: pt.x, y: pt.y,
                 dx0: 0, dy0: 0, dx: 0, dy: 0, base: 1, scale: 1 });
  }

  const baseR = PHOTO_BASE_RADIUS * photoZoomScale;
  const cell = Math.max(1e-3, 2 * baseR);   // janela de vizinhança = 2 raios
  const neighborWindow2 = cell * cell;
  const minScale = photoMinScaleForZoom(map.getZoom());

  // 1) escala por densidade local (vizinhos a menos de 2 raios)
  const grid = buildRelaxGrid(items, cell, false);
  for (const a of items) {
    let n = 0;
    forEachGridNeighbor(grid, a.x, a.y, cell, (b) => {
      if (b === a) return;
      const dx = a.x - b.x, dy = a.y - b.y;
      if (dx * dx + dy * dy < neighborWindow2) n++;
    });
    a.base = Math.max(minScale, 1 / Math.sqrt(1 + n));
  }

  // 1.5) pré-dispersão de fotos exatamente co-localizadas (mesmo GPS).
  // Sem isto, dist=0 entre pares "duplicados" zera a força de repulsão e elas
  // ficam empilhadas — só a de cima recebe clique, as de baixo ficam inacessíveis.
  const groups = new Map();
  for (const item of items) {
    const key = Math.round(item.x) + ',' + Math.round(item.y);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (let k = 0; k < group.length; k++) {
      const angle = (k / group.length) * Math.PI * 2;
      group[k].dx0 = Math.cos(angle) * baseR;
      group[k].dy0 = Math.sin(angle) * baseR;
    }
  }
  return { items, baseR };
}

function relaxFromBase({ items, baseR }) {
  // 1.1) spotlight contínuo: intensidade por marcador (0..1, atualizada
  // pelo loop em photoSpotlightTick) modula um boost no scale. Raio
  // efetivo cresce junto, então a relaxação empurra vizinhos suavemente.
  const boost = settings.spotlight.boost;
  const big = [];   // escala > 1 (só quem está no pico da Animação)
  for (const a of items) {
    a.scale = a.base * (1 + (boost - 1) * (a.marker._spotIntensity || 0));
    a.dx = a.dx0; a.dy = a.dy0;
    if (a.scale > 1) big.push(a);
  }

  // 2) relaxação iterativa: empurra pares que ainda colidem; cap maior para
  //    grupos co-localizados (até 2 raios) para deixar espaço para espalhar.
  //    Dois dots de escala ≤ 1 só colidem a menos de 2 raios → células
  //    vizinhas da grade (refeita a cada passada, com as posições deslocadas);
  //    os poucos "grandes" testam contra todos.
  //    (Laço quente — ~5×/s na Animação: distância ao quadrado antes da raiz e
  //    nada de closure por vizinho.)
  const maxJitter = baseR * 2;
  const clampJ = (v) => (v > maxJitter ? maxJitter : (v < -maxJitter ? -maxJitter : v));
  const cell = Math.max(1e-3, 2 * baseR);
  let moved = false;
  const push = (a, b) => {
    const minDist = baseR * (a.scale + b.scale);
    const dx = (b.x + b.dx) - (a.x + a.dx);
    const dy = (b.y + b.dy) - (a.y + a.dy);
    const d2 = dx * dx + dy * dy;
    if (d2 >= minDist * minDist || d2 <= 1e-6) return;
    const dist = Math.sqrt(d2);
    const p = (minDist - dist) / 2;
    const nx = dx / dist, ny = dy / dist;
    a.dx = clampJ(a.dx - nx * p); a.dy = clampJ(a.dy - ny * p);
    b.dx = clampJ(b.dx + nx * p); b.dy = clampJ(b.dy + ny * p);
    moved = true;
  };
  for (let iter = 0; iter < PHOTO_RELAX_ITERS; iter++) {
    moved = false;
    const grid = buildRelaxGrid(items, cell, true);
    for (const a of items) {
      if (a.scale > 1) continue;
      const cx = Math.floor((a.x + a.dx) / cell), cy = Math.floor((a.y + a.dy) / cell);
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const bucket = grid.get(relaxGridKey(gx, gy));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k++) {
            const b = bucket[k];
            if (b.idx > a.idx && b.scale <= 1) push(a, b);
          }
        }
      }
    }
    for (const a of big) {
      for (const b of items) {
        if (b !== a && !(b.scale > 1 && b.idx < a.idx)) push(a, b);
      }
    }
    if (!moved) break;
  }
}

// 3) commit nas custom properties do ícone — só o que mudou. Quantizado (px
//    inteiro, escala em 1 %): na Animação o empurrão num vizinho distante é de
//    frações de pixel a cada tick, e cada escrita dessas reestilizava o
//    marcador à toa (as transições CSS suavizam o resto).
function commitRelax(items) {
  for (const a of items) {
    const el = a.marker._icon;
    if (!el) continue;
    const s = a.scale.toFixed(2);
    const dx = Math.round(a.dx) + 'px';
    const dy = Math.round(a.dy) + 'px';
    if (el._relaxS !== s)   { el.style.setProperty('--photo-density-scale', s); el._relaxS = s; }
    if (el._relaxDx !== dx) { el.style.setProperty('--photo-dx', dx); el._relaxDx = dx; }
    if (el._relaxDy !== dy) { el.style.setProperty('--photo-dy', dy); el._relaxDy = dy; }
  }
}

// Síncrono e com base nova — pra quem mudou parâmetros do layout (Ajustes).
function relaxPhotoMarkers() {
  if (_relaxRaf) { cancelAnimationFrame(_relaxRaf); _relaxRaf = 0; }
  _relaxBase = computeRelaxBase();
  relaxFromBase(_relaxBase);
  commitRelax(_relaxBase.items);
}
// Coalescido num rAF: zoomend+moveend do mesmo zoom, rajadas de visibilidade e
// os ticks da Animação viram UMA relaxação por quadro. `rebuild` = a base
// mudou (pan/zoom/giro, marcadores entraram/saíram); os ticks passam false.
function scheduleRelax(rebuild = true) {
  if (rebuild) _relaxBase = null;
  if (_relaxRaf) return;
  _relaxRaf = requestAnimationFrame(() => {
    _relaxRaf = 0;
    if (!_relaxBase) _relaxBase = computeRelaxBase();
    relaxFromBase(_relaxBase);
    commitRelax(_relaxBase.items);
  });
}

function refreshPhotoLayout() {
  updatePhotoScale();
  scheduleRelax(true);
}
// rotateend: disparado por setupMapRotation quando o giro assenta — girar
// muda as posições na TELA, e a relaxação é em pixels de tela.
map.on('zoomend moveend rotateend', refreshPhotoLayout);
updatePhotoScale();

// ── Toque perto de um dot (celular) ──────────────────────────────────────────
// Os dots encolhem a 16–23 px em áreas densas e o dedo cobre ~44 pt. Um toque
// que erra o dot por pouco (caiu no mapa, ou na faixa de toque de uma rota)
// abre o marcador mais próximo num raio de PHOTO_TAP_SLOP_PX além da borda.
// Não usamos uma área de toque maior no próprio dot: num cluster ela cobriria
// o vizinho, e o toque no vizinho abriria o de cima.
const COARSE_POINTER = !!window.matchMedia?.('(pointer: coarse)').matches;
const PHOTO_TAP_SLOP_PX = 16;
function nearestMediaMarkerAt(pt, slop = PHOTO_TAP_SLOP_PX) {
  if (!COARSE_POINTER || !pt) return null;
  let best = null, bestD = slop;
  const test = (m) => {
    const el = m?._icon;
    if (!el || !m._map || el.classList.contains('clip-dot-hidden')) return;
    const p = map.latLngToContainerPoint(m.getLatLng());
    const dx = parseFloat(el._relaxDx) || 0, dy = parseFloat(el._relaxDy) || 0;
    const s = Math.min(1, parseFloat(el._relaxS) || 1);
    const d = Math.hypot(p.x + dx - pt.x, p.y + dy - pt.y) - PHOTO_BASE_RADIUS * photoZoomScale * s;
    if (d < bestD) { bestD = d; best = m; }
  };
  for (const m of photoMarkers) test(m);
  for (const e of clipsMarkers) if (e) test(e.marker);
  return best;
}
// Mesmo caminho de um clique no marcador (popup; clipe na Animação toca).
function openMediaMarker(m) {
  m.fire('click', { latlng: m.getLatLng() });
}
// Um toque no mapa pra FECHAR um popup não pode abrir o vizinho — nem, pelas
// faixas de toque das rotas, um passeio (onRouteHitClick). O 'preclick' do
// mapa corre antes do close do próprio popup.
let _popupOpenAtPreclick = false;
map.on('preclick', () => { _popupOpenAtPreclick = !!(map._popup && map.hasLayer(map._popup)); });
{
  map.on('click', (e) => {
    if (!COARSE_POINTER || _popupOpenAtPreclick || drawingMode) return;
    const t = e.originalEvent?.target;
    if (t?.closest?.('.leaflet-marker-icon, .leaflet-popup, .leaflet-control')) return;
    const m = nearestMediaMarkerAt(e.containerPoint);
    if (m) openMediaMarker(m);
  });
}

// ── Spotlight contínuo ───────────────────────────────────────────────────
// Cada marcador tem uma fase φ ∈ [0,1) constante; ao longo do tempo, sua
// intensidade segue um pulso gaussiano periódico. As fases são distribuídas
// aleatoriamente, então em qualquer instante alguns marcadores estão perto
// do pico (boost ~ settings.spotlight.boost) e outros em repouso. O loop atualiza
// _spotIntensity e re-chama relaxPhotoMarkers, que ajusta tamanhos e nudges
// — as transições CSS suavizam tudo. Pausa durante pan pra não brigar com
// o gesto.
// Todos os tunables vivem em settings.spotlight (modal de Configurações).

let photoSpotlightPaused = false;
map.on('movestart', () => { photoSpotlightPaused = true; });
map.on('moveend',   () => { photoSpotlightPaused = false; });
// Modais em iframe (galeria, censo, envio, passeio) cobrem o mapa e dividem a
// thread principal com ele — enquanto um está aberto a Animação espera.
const MEDIA_MODAL_IDS = ['imagens-modal', 'censo-modal', 'upload-modal', 'tour-modal'];
function mapCoveredByModal() {
  for (const id of MEDIA_MODAL_IDS) {
    const el = document.getElementById(id);
    if (el && !el.hidden) return true;
  }
  return false;
}

function photoSpotlightTick() {
  if (photoSpotlightPaused || document.hidden || mapCoveredByModal()) return;
  const bounds = map.getBounds();
  const visible = [];
  for (const m of photoMarkers) {
    if (!m._icon) continue;
    if (!bounds.contains(m.getLatLng())) {
      m._spotIntensity = 0;
      continue;
    }
    // Atribui fase preguiçosa na primeira visita.
    if (m._spotPhase === undefined) m._spotPhase = Math.random();
    visible.push(m);
  }
  if (visible.length === 0) return;

  const sp = settings.spotlight;
  // Período derivado: cada pico dura ≈peakSec, e queremos ~peakCount ativos.
  const period = Math.max(
    sp.peakSec,
    visible.length * sp.peakSec / Math.max(0.001, sp.peakCount));
  const peakFrac = Math.min(0.5, sp.peakSec / period);
  const halfWidth = peakFrac / 2;

  const t = performance.now() / 1000 / period;
  for (const m of visible) {
    const x = ((t + m._spotPhase) % 1 + 1) % 1;     // posição na onda [0,1)
    const d = Math.min(x, 1 - x);                    // distância circular ao pico
    const main = Math.exp(-Math.pow(d / halfWidth, sp.pulseShape));
    const xEcho = ((x - sp.echoOffset) % 1 + 1) % 1;
    const dEcho = Math.min(xEcho, 1 - xEcho);
    const echo = sp.echoAmp *
      Math.exp(-Math.pow(dEcho / halfWidth, sp.pulseShape));
    m._spotIntensity = Math.max(main, echo);
  }
  scheduleRelax(false);   // posições não mudaram — só o boost
}

// Toggle persistente no topbar ✨ + interruptor pro modal de Configurações.
// Quando desliga: para o timer, zera intensidades e re-relaxa pra que os
// marcadores voltem ao tamanho/posição que a relaxação por densidade definiria.
let photoSpotlightTimer = null;

function applyPhotoAnim() {
  if (settings.spotlight.enabled) {
    if (!photoSpotlightTimer) {
      photoSpotlightTimer = setInterval(photoSpotlightTick, settings.spotlight.tickMs);
    }
  } else {
    if (photoSpotlightTimer) {
      clearInterval(photoSpotlightTimer);
      photoSpotlightTimer = null;
    }
    for (const m of photoMarkers) m._spotIntensity = 0;
    scheduleRelax(false);
  }
  // Mantém os ícones ✨ (linhas "Imagens contribuídas" / "Vídeo animado" do
  // painel de camadas) em sincronia.
  for (const b of document.querySelectorAll('.layer-anim-toggle')) {
    b.setAttribute('aria-pressed', String(settings.spotlight.enabled));
  }
}

// Animação liga/desliga TUDO: o spotlight (animação dos marcadores) e o ghost
// video (clipes em loop como pano de fundo translúcido sobre o mapa). Acionada
// pelos ícones ✨ no painel de camadas (ver makeRow).
async function toggleAnimation() {
  const enabling = !settings.spotlight.enabled;
  // AINDA dentro do toque, antes de qualquer await: o iOS só libera áudio de
  // mídia (e o AudioContext) num gesto — o play() de verdade roda depois, no
  // loadedmetadata do 1º clipe, e podia perder a janela e falhar calado.
  if (enabling) unlockClipsAudio();
  settings.spotlight.enabled = enabling;
  saveSettings();
  applyPhotoAnim();
  if (enabling && poolEmpty && settings.clipsGhost?.enabled !== false) poolNotice('o vídeo animado volta');
  if (enabling) await startClipsGhost();
  else stopClipsGhost();
}
applyPhotoAnim();

// ── Clips: ghost backdrop ─────────────────────────────────────────────────
// Catálogo de clipes vive em `web/data/images.ttl` (ph:MotionImage). Os arquivos
// transcodados ficam em `web/clips/`. Quando Animação está ligada, um
// `<video>` sobre o mapa toca segmentos aleatórios de 5s de cada clipe em
// laço, com áudio. O mapa não move; só os marcadores de cada clipe acendem
// quando seu vídeo está no ar.
const CLIPS_DIR = './clips/';
// Duração do segmento e do fade são lidos do `settings.clipsGhost` em tempo
// real — assim mudanças nos sliders de Ajustes pegam efeito no próximo clipe.
function clipSegmentS()   { return Math.max(2, settings.clipsGhost?.segmentSec ?? 10); }
function clipFadeS()      { return Math.max(0.1, Math.min(settings.clipsGhost?.fadeSec ?? 2, clipSegmentS() / 2)); }
function clipAudioFadeS() {
  // Áudio pode ser MAIOR que vídeo (até metade do segmento), mas nunca
  // menor — pra dar a impressão de fade sonoro mais suave que o visual.
  const desired = settings.clipsGhost?.audioFadeSec ?? 4;
  return Math.max(clipFadeS(), Math.min(desired, clipSegmentS() / 2));
}
let clipsCatalog = null;          // [{file, lat, lng, duration, ...}]
// clipsMarkers declarado cedo, perto de photoMarkers — ver comentário lá.
let clipsAdvanceTimer = null;
let clipsAudioOutTimer = null;
let clipsCurrentIndex = -1;
let clipsGhostVideo  = null;      // <video> element, criado preguiçosamente
// Token de sessão de playback: incrementado a cada playClipAt/stopClipsGhost.
// Um `loadedmetadata` atrasado (clipe anterior ainda carregando quando o
// usuário parou/pulou) compara seu token e vira no-op em vez de tocar áudio
// de um vídeo escondido e agendar timers órfãos.
let clipsPlaySession = 0;
// Listener `loadedmetadata` pendente ({el, handler}) — removido explicitamente
// no próximo playClipAt / stopClipsGhost pra não acumular handlers órfãos.
let clipsPendingMeta = null;
// Erros consecutivos de mídia sem nenhum playback bem-sucedido — quando um
// ciclo inteiro da playlist falha, paramos em vez de loopar requests 404.
let clipsErrorStreak = 0;
// Valor inicial vem do `defaultPct` da entrada `clips-ghost` no OVERLAY_LAYERS
// — uma única fonte de verdade pro fade-in do primeiro clipe e pra posição
// inicial do slider do painel Camadas.
let clipsGhostUserOpacity = (
  (OVERLAY_LAYERS.find((l) => l.id === 'clips-ghost')?.defaultPct ?? 70) / 100
);

function setClipsGhostOpacity(frac) {
  if (clipsGhostVideo) clipsGhostVideo.style.opacity = String(frac);
}

function ensureClipsGhostVideo() {
  if (clipsGhostVideo) return clipsGhostVideo;
  const v = document.createElement('video');
  v.id = 'clips-ghost-video';
  v.className = 'clips-ghost-video';
  v.playsInline = true;
  v.preload = 'auto';
  v.loop = false;   // o avanço é controlado por advanceClip(), não loop nativo
  v.hidden = true;
  v.style.opacity = '0';
  v.volume = 0;
  // CORS: o backend redireciona /clips/<x> pra gs://phidro-state/clips/<x>
  // (different-origin). Sem `crossOrigin=anonymous`, o browser não faz
  // CORS request, e quando `createMediaElementSource` engata o vídeo
  // no Web Audio graph (pro pulse de RMS), o áudio fica TAINTED e o
  // graph emite silêncio — embora a tag <video> sozinha tocaria normal.
  // Bucket já tem CORS Access-Control-Allow-Origin:* configurado no
  // deploy-cloudrun.sh, então a request CORS passa limpa.
  v.crossOrigin = 'anonymous';
  // No `.leaflet-container` (sibling do `.leaflet-map-pane`). Não tentamos
  // mais empilhar com z-index entre tiles e markers porque o map-pane do
  // Leaflet cria seu próprio stacking context (transform), o que torna
  // impossível inserir um irmão entre suas panes internas. Trade-off
  // aceito: vídeo fica por cima de tudo, mas os marcadores (anel branco
  // grosso pulsando até 20×) atravessam visualmente o vídeo translúcido.
  map.getContainer().appendChild(v);
  // Salva-vidas pro loop infinito: se o clipe terminar antes do timer
  // (mais curto que o segmento), avança na hora. Se der erro de mídia,
  // também avança em vez de parar.
  // Só avança se Animação E o vídeo fantasma ainda estiverem ligados —
  // evita que um `ended`/`error` atrasado relance um clipe depois que o
  // usuário desativou o ghost via Camadas/Ajustes.
  const wantAdvance = () => settings.spotlight?.enabled && settings.clipsGhost?.enabled !== false;
  v.addEventListener('ended', () => { if (wantAdvance()) advanceClip(); });
  v.addEventListener('error', () => {
    if (!wantAdvance()) return;
    // Backoff pro caso degenerado: se TODOS os clipes da playlist falharem
    // em sequência (ex.: URLs 404 num host sem os arquivos), avançar pra
    // sempre viraria um loop infinito de requests. Após um ciclo completo
    // de erros sem nenhum playback bem-sucedido, desligamos a Animação
    // limpa (mesmo caminho do clique no botão).
    clipsErrorStreak++;
    const playable = (clipsCatalog || []).filter((c) => c.audioOnly !== true).length;
    if (playable > 0 && clipsErrorStreak >= playable) {
      console.warn('[clips] nenhum clipe pôde ser carregado — desligando a Animação.');
      settings.spotlight.enabled = false;
      saveSettings();
      applyPhotoAnim();   // re-sincroniza o botão Animação (aria-pressed)
      stopClipsGhost();
      return;
    }
    advanceClip();
  });
  // Qualquer playback que realmente começa zera a contagem de falhas.
  v.addEventListener('playing', () => { clipsErrorStreak = 0; });
  clipsGhostVideo = v;
  return v;
}

// ── Audio intensity → pulso do marker do clipe ────────────────────────────
// Plugamos o <video> num AudioContext via MediaElementSource e medimos o
// RMS do sinal a cada frame. O valor (0..1) vira CSS custom property no
// marker ativo (`--clip-intensity`), que escala o círculo laranja.
// UM AudioContext pro app (fantasma + loop de áudio). O volume/fade mora num
// GainNode: no iPhone `HTMLMediaElement.volume` é travado em 1 (o WebKit
// reverte a escrita), então os fades por `.volume` não aconteciam — o clipe
// entrava e saía no talo e as trilhas do loop se sobrepunham no máximo.
let clipsAudioCtx = null;
let clipsAnalyser = null;
let clipsGain = null;          // ganho do vídeo fantasma (ver fadeClipVolume)
let clipsAudioBuf = null;
let clipsAudioRaf = null;
// iOS/iPadOS: vídeo com som não toca junto de outra mídia com som (o WebKit
// pausa a outra). Usado pra silenciar o fantasma enquanto o loop de áudio toca.
const IS_IOS = /iP(hone|od|ad)/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function getClipsAudioCtx() {
  if (clipsAudioCtx) return clipsAudioCtx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  try { clipsAudioCtx = new AC(); } catch (_) { return null; }
  return clipsAudioCtx;
}
// Chamado DENTRO de um gesto (toque/clique/tecla). No iOS o AudioContext só
// roda se retomado num gesto, e a trava de áudio é POR ELEMENTO: só cai com um
// play() dentro do gesto. Os play() de verdade vêm depois, de timers (o loop
// alterna dois <audio>; o fantasma troca de clipe) — sem destravar os três
// aqui, o 2º elemento do loop ficava mudo em slots alternados.
function unlockClipsAudio() {
  const ctx = getClipsAudioCtx();
  if (ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
  for (const el of [ensureClipsGhostVideo(), audioLoopA, audioLoopB]) {
    if (!el || !el.paused) continue;
    try { const p = el.play(); if (p && p.catch) p.catch(() => {}); } catch (_) {}
    try { el.pause(); } catch (_) {}
  }
}
// Categoria da sessão de áudio (Safari 16.4+): 'ambient' MISTURA com a música
// / o podcast / a navegação de quem pedala (o padrão interrompia) e respeita a
// chave de silêncio. Só enquanto fantasma ou loop tocam — vídeo aberto pela
// pessoa (galeria, popup) volta pro padrão.
function updateAudioSessionType() {
  const s = navigator.audioSession;
  if (!s) return;
  const want = (clipsGhostActive || audioLoopActive) ? 'ambient' : 'auto';
  try { if (s.type !== want) s.type = want; } catch (_) {}
}

function ensureClipsAudioGraph(video) {
  if (clipsAnalyser) return clipsAnalyser;
  const ctx = getClipsAudioCtx();
  if (!ctx) return null;
  try {
    const src = ctx.createMediaElementSource(video);
    clipsAnalyser = ctx.createAnalyser();
    clipsAnalyser.fftSize = 256;
    clipsAnalyser.smoothingTimeConstant = 0.5;
    clipsAudioBuf = new Uint8Array(clipsAnalyser.fftSize);
    clipsGain = ctx.createGain();
    clipsGain.gain.value = 0;
    // Em série: source → analyser → ganho → destination. O analyser fica ANTES
    // do ganho (o anel pulsa com o som do clipe mesmo durante o fade). Sem o
    // destination o vídeo ficaria mudo (MediaElementSource desconecta o
    // output direto do elemento). Com o grafo no ar, o volume do elemento
    // fica em 1 e só o ganho manda.
    src.connect(clipsAnalyser);
    clipsAnalyser.connect(clipsGain);
    clipsGain.connect(ctx.destination);
    video.volume = 1;
  } catch (err) {
    console.warn('[clips audio] init falhou:', err.message);
    clipsAnalyser = clipsGain = null;
    return null;
  }
  return clipsAnalyser;
}
// Rampa de um GainNode a partir do valor atual (cancela a rampa anterior).
function rampGain(gainNode, target, durationMs) {
  const ctx = clipsAudioCtx;
  const g = gainNode.gain;
  const now = ctx.currentTime;
  g.cancelScheduledValues(now);
  g.setValueAtTime(g.value, now);
  g.linearRampToValueAtTime(Math.max(0, Math.min(1, target)), now + Math.max(0.01, durationMs / 1000));
}
function setGainNow(gainNode, value) {
  const g = gainNode.gain;
  g.cancelScheduledValues(clipsAudioCtx.currentTime);
  g.setValueAtTime(value, clipsAudioCtx.currentTime);
}

function setActiveMarkerIntensity(level) {
  if (clipsCurrentIndex < 0) return;
  const m = clipsMarkers[clipsCurrentIndex];
  if (!m) return;
  const dot = m.marker.getElement()?.querySelector('.clip-marker');
  if (dot) dot.style.setProperty('--clip-intensity', level.toFixed(3));
}

function startClipsIntensityLoop() {
  if (clipsAudioRaf || !clipsAnalyser) return;
  const tick = () => {
    if (!clipsAnalyser) { clipsAudioRaf = null; return; }
    clipsAnalyser.getByteTimeDomainData(clipsAudioBuf);
    // RMS amplitude do sinal (centrado em 128).
    let sum = 0;
    for (let i = 0; i < clipsAudioBuf.length; i++) {
      const x = (clipsAudioBuf[i] - 128) / 128;
      sum += x * x;
    }
    const rms = Math.sqrt(sum / clipsAudioBuf.length);
    // Voz típica fica ~0.1-0.3 RMS; multiplica pra esticar a faixa visual.
    const gain = settings.clipMarker?.intensityGain ?? 4;
    // Fantasma mudo (iOS com o loop de áudio no ar): o analyser só ouve
    // silêncio — o anel fica num tamanho fixo em vez de sumir.
    const level = clipsGhostVideo?.muted ? 0.3 : Math.min(1, rms * gain);
    setActiveMarkerIntensity(level);
    clipsAudioRaf = requestAnimationFrame(tick);
  };
  clipsAudioRaf = requestAnimationFrame(tick);
}

function stopClipsIntensityLoop() {
  if (clipsAudioRaf) cancelAnimationFrame(clipsAudioRaf);
  clipsAudioRaf = null;
  setActiveMarkerIntensity(0);
}

// Rampas independentes pra opacidade do vídeo e pro volume do áudio.
// Separar permite que o fade sonoro seja mais longo que o visual (a
// transição auditiva fica perceptualmente mais suave). Cada uma cancela
// a anterior do mesmo tipo se chamada de novo (_opacitySlot/_volumeSlot).
function fadeProp(v, prop, target, durationMs, rafSlot) {
  if (rafSlot.id) cancelAnimationFrame(rafSlot.id);
  return new Promise((resolve) => {
    const startVal = prop === 'opacity'
      ? (parseFloat(v.style.opacity) || 0)
      : v.volume;
    const t0 = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - t0) / durationMs);
      const val = startVal + (target - startVal) * t;
      if (prop === 'opacity') v.style.opacity = String(val);
      else v.volume = Math.max(0, Math.min(1, val));
      if (t < 1) rafSlot.id = requestAnimationFrame(step);
      else { rafSlot.id = null; resolve(); }
    };
    rafSlot.id = requestAnimationFrame(step);
  });
}
const _opacitySlot = { id: null };
const _volumeSlot  = { id: null };
function fadeClipOpacity(v, target, durationMs) { return fadeProp(v, 'opacity', target, durationMs, _opacitySlot); }
// Com o grafo de áudio no ar o fade é no GainNode (funciona no iPhone); sem
// Web Audio, cai no `.volume` do elemento como antes.
function fadeClipVolume(v, target, durationMs) {
  if (clipsGain && clipsAudioCtx) {
    if (_volumeSlot.id) { cancelAnimationFrame(_volumeSlot.id); _volumeSlot.id = null; }
    rampGain(clipsGain, target, durationMs);
    return Promise.resolve();
  }
  return fadeProp(v, 'volume', target, durationMs, _volumeSlot);
}

// Os clipes (ph:MotionImage) saem do MESMO parse que monta as fotos
// (buildModelFromQuads, a partir do images-geo.ttl que o loadAllGraphs já
// baixou) — antes o catálogo de clipes baixava e parseava o images-geo.ttl de
// novo (2–3× por boot, ~700 KB cada no main thread) e guardava uma falha como
// lista vazia pro resto da sessão. Aqui só espera a carga das fotos; falhou,
// a próxima chamada tenta de novo (loadPhotos não memoiza erro).
async function loadClipsCatalog() {
  try {
    // `clipsCatalog = null` com as fotos já carregadas = quem chamou quer
    // RELER (excluiu um vídeo, mexeu nas listas dele, a galeria avisou):
    // recarrega o catálogo inteiro, que traz fotos e clipes juntos.
    if (clipsCatalog === null && photosLoaded) await reloadPhotos();
    else await loadPhotos();
  } catch (_) { /* loadPhotos já avisa */ }
  return clipsCatalog || [];
}

// Render do popup de clipe — chamado lazy no popupopen pra ver `tourCatalog`
// (que é populado pelo loadPhotos, em paralelo com loadClipsCatalog no boot).
function renderClipPopupHtml(c) {
  const dur = Number.isFinite(c.duration) ? `${c.duration.toFixed(1)} s` : '—';
  const whenHuman = fmtMediaWhen(c) || '—';
  // Mesmo render do Passeio do popup de foto: "CODE: Title" (ex.: "PH 92:
  // Crista do Lauzane…"), com link `.ride-link` que abre o modal da rota
  // na sidebar (delegação já existe pra .photo-popup a.ride-link).
  let tourHtml = '—';
  if (c.tourIri) {
    const t = tourCatalog?.get(c.tourIri);
    const label = t
      ? ((t.code && t.title) ? `${t.code}: ${t.title}`
         : (t.code || t.title || t.date || c.tourIri))
      : c.tourIri;
    tourHtml = `<a href="#" class="ride-link" data-route-id="${escapeHtml(c.tourIri)}">${escapeHtml(label)}</a>`;
  }
  const licShort = c.license
    ? (c.license.match(/licenses\/([a-z-]+)\/(\d+\.\d+)/i)?.slice(1).join(' ').toUpperCase()
       || c.license.match(/zero\/(\d+\.\d+)/i)?.[1]?.replace(/^/, 'CC0 ')
       || c.license)
    : null;
  const license = c.license
    ? `<a href="${escapeHtml(c.license)}" target="_blank" rel="noopener">${escapeHtml(licShort)}</a>`
    : '—';
  // Mesma fila do popup de foto: ver grande e compartilhar na frente; listas
  // e exclusão no "⋯ Gerenciar".
  const lead = c.vhash
    ? `<button type="button" class="media-view-full is-primary" data-hash="${escapeHtml(c.vhash)}">${uiIcon('expand')} Ver grande</button>` +
      `<button type="button" class="media-share" data-hash="${escapeHtml(c.vhash)}">${uiIcon('share')} Compartilhar</button>`
    : '';
  const manageBtn = c.vhash
    ? `<button type="button" class="media-manage" data-kind="video" data-hash="${escapeHtml(c.vhash)}">${uiIcon('more')} Gerenciar</button>`
    : '';
  const listNames = (c.lists && c.lists.length)
    ? c.lists.map((l) => escapeHtml(listCatalog.get(l)?.name || l.split(/[/#]/).pop())).join(', ')
    : null;
  const enc = (p) => p.split('/').map(encodeURIComponent).join('/');
  const videoSrc = c.file  ? CLIPS_DIR + enc(c.file)  : '';
  const v720Src  = c.file720 && c.file720 !== c.file ? CLIPS_DIR + enc(c.file720) : '';
  const audioSrc = c.audio ? CLIPS_DIR + enc(c.audio) : '';
  // `playsinline` é essencial em iOS Safari — sem ele, tap em ▶ tenta
  // entrar em fullscreen e dentro de popup falha silenciosamente. O
  // `webkit-playsinline` cobre iOS antigos pra garantia.
  const playerHtml = c.audioOnly
    ? (audioSrc ? `<audio controls preload="metadata" src="${audioSrc}"></audio>` : '')
    : (videoSrc ? `<video controls playsinline webkit-playsinline preload="metadata" src="${videoSrc}"></video>` : '');
  // dlLinkAttrs: no shell nativo sai sem `download` (ver lá o porquê).
  const dlChips = [];
  if (videoSrc) dlChips.push(`<a class="photo-dl" href="${videoSrc}" ${dlLinkAttrs(c.file)}>${uiIcon('download')} Vídeo</a>`);
  if (v720Src)  dlChips.push(`<a class="photo-dl" href="${v720Src}" ${dlLinkAttrs(c.file720)}>${uiIcon('download')} Vídeo em HD</a>`);
  if (audioSrc) dlChips.push(`<a class="photo-dl" href="${audioSrc}" ${dlLinkAttrs((c.audio || '').split('/').pop())}>${uiIcon('download')} Só o áudio</a>`);
  const quiet = [...dlChips, manageBtn].filter(Boolean).join('');
  return (
    `<div class="photo-popup video-popup">` +
      playerHtml +
      (lead ? `<div class="photo-actions photo-actions-lead">${lead}</div>` : '') +
      `<dl class="photo-details">` +
        `<dt>Quando</dt><dd>${whenHuman}</dd>` +
        (c.geoSource ? `<dt>Posição</dt><dd>${escapeHtml(geoSourceLabel(c.geoSource))}</dd>` : '') +
        `<dt>Duração</dt><dd>${dur}</dd>` +
        `<dt>Passeio</dt><dd>${tourHtml}</dd>` +
        (listNames ? `<dt>Listas</dt><dd>${listNames}</dd>` : '') +
        `<dt>Licença</dt><dd>${license}</dd>` +
      `</dl>` +
      (c.vhash
        ? `<details class="photo-tech"><summary>Detalhes técnicos</summary><dl class="photo-details">` +
          `<dt>Coordenadas</dt><dd>${Number.isFinite(c.lat) ? `${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}` : '—'}</dd>` +
          `<dt>vHash</dt><dd><code>${escapeHtml(c.vhash)}</code></dd></dl></details>`
        : '') +
      (quiet ? `<div class="photo-actions photo-actions-quiet">${quiet}</div>` : '') +
      routeToRowHtml(c.lat, c.lng, '') +
    `</div>`
  );
}

function makeClipMarkers(clips) {
  // Pane dedicado pra clipes — z-index acima do markerPane (600) faz com
  // que os anéis pulsando fiquem ACIMA das fotos quando se sobrepõem.
  if (!map.getPane('clipMarkers')) {
    const pane = map.createPane('clipMarkers', NOROTATE_PANE);
    pane.style.zIndex = '650';
  }
  for (const e of clipsMarkers) { if (e) map.removeLayer(e.marker); }
  clipsMarkers = [];
  for (let i = 0; i < clips.length; i++) {
    const c = clips[i];
    if (!Number.isFinite(c.lat) || !Number.isFinite(c.lng)) continue;
    // Marker: círculo estilo foto com o thumb do clipe + borda red-orange.
    // O `.clip-marker` overlay continua escondido até a animação ativar,
    // quando ganha `.active` e pulsa em cima do dot. `c.thumb` vem de
    // schema:thumbnail (literal RDF livre) — encodeURIComponent por segmento
    // como em renderClipPopupHtml, pra não quebrar o `style="…url('…')"`.
    const thumbUrl = c.thumb ? CLIPS_DIR + c.thumb.split('/').map(encodeURIComponent).join('/') : '';
    const bg = thumbUrl
      ? `background-image: url('${thumbUrl}'); background-size: cover; background-position: center;`
      : `background-color: ${tokens.map.video.placeholder};`;
    const icon = L.divIcon({
      className: 'photo-dot-wrap',
      html:
        `<div class="photo-dot photo-dot-video" style="${bg}"></div>` +
        `<div class="clip-marker"></div>`,
      iconSize: [40, 40],
      iconAnchor: [20, 20],
      popupAnchor: [0, -20],
    });
    const m = L.marker([c.lat, c.lng], { icon, interactive: true, pane: 'clipMarkers' });
    m._clip = c;
    m.on('add', () => m.getElement()?.setAttribute('aria-label', mediaA11yLabel('video', c)));
    // Popup gerado lazy via callback — `tourCatalog` pode ainda não ter
    // sido populado pelo loadPhotos() quando o marker é criado (boot race
    // entre loadClipsCatalog e loadPhotos). Adiando até o popupopen, o
    // lookup do tour title vê dados frescos.
    m.bindPopup(() => renderClipPopupHtml(c),
      { maxWidth: 440, className: 'photo-popup-wrap', autoPan: false });
    // Durante a Animação, o clique no marker dispara o ghost-video player
    // (mesma UX antiga). Fora da Animação, abre o popup normal.
    // bindPopup() acima já registrou seu próprio listener de 'click' que abre
    // o popup automaticamente — como foi registrado primeiro, ele dispara
    // ANTES deste handler. No ramo da Animação, fecha o popup que acabou de
    // abrir (síncrono, antes de qualquer repaint — sem flash visível) pra não
    // abrir o popup E tocar o clipe ao mesmo tempo.
    m.on('click', (e) => {
      if (settings.spotlight?.enabled && !c.audioOnly) {
        L.DomEvent.stopPropagation(e);
        m.closePopup();
        playClipAt(i);
      } else {
        m.openPopup();
      }
    });
    // Visibilidade efetiva (dot estático vs. anel pulsante) é resolvida por
    // applyClipMarkersVisibility logo abaixo, depois que o array está pronto.
    // Indexado pelo índice de `clipsCatalog` (não `push`) pra manter
    // clipsMarkers[i] alinhado com clipsCatalog[i] — setActiveMarkerIntensity
    // e getMarkerEl indexam por índice de catálogo. Hoje nenhum clipe é
    // pulado (buildModelFromQuads já filtra geo-less/audio-less), mas se
    // o `continue` acima disparar, a entrada vira um buraco e os consumidores
    // tratam com guarda em vez de desalinhar silenciosamente.
    clipsMarkers[i] = { clip: c, marker: m };
  }
  applyClipMarkersVisibility();
}

function highlightClipMarker(index) {
  for (let i = 0; i < clipsMarkers.length; i++) {
    if (!clipsMarkers[i]) continue;
    const dot = clipsMarkers[i].marker.getElement()?.querySelector('.clip-marker');
    if (!dot) continue;
    dot.classList.toggle('active', i === index);
  }
}

function pickNextClipIndex() {
  if (!clipsCatalog || clipsCatalog.length === 0) return -1;
  // O ghost-video player só toca clipes com trilha de vídeo de fato.
  // Clipes `audioOnly` (sem ph:video360p/ph:video720p) vão pro audio loop, não
  // pra ele — ver buildModelFromQuads. Filtro idempotente: se nenhum
  // clipe tiver vídeo, devolve -1 (animação simplesmente não roda).
  const videoIndices = [];
  for (let i = 0; i < clipsCatalog.length; i++) {
    if (clipsCatalog[i].audioOnly !== true) videoIndices.push(i);
  }
  if (videoIndices.length === 0) return -1;
  if (videoIndices.length === 1) return videoIndices[0];
  let next;
  let tries = 0;
  do {
    next = videoIndices[Math.floor(Math.random() * videoIndices.length)];
    tries++;
  } while (next === clipsCurrentIndex && tries < 10);
  return next;
}

// Timers dos estados do marker. A cada `playClipAt` limpamos tudo e
// reagendamos: o marker novo entra em intro (verde, 1s), depois branco; o
// marker antigo fica branco por 1s de overlap, vira outro (laranja) por
// mais 1s, e some. Resultado visual:
//   [t=0]    new=intro(verde) + old=white     (2 visíveis, 1 branco)
//   [t=1s]   new=white         + old=outro(laranja) (2 visíveis, 1 branco)
//   [t=2s]   new=white                                 (1 branco)
let clipsIntroTimer = null;
let clipsOldOutroTimer = null;
let clipsOldRemoveTimer = null;
const CLIP_INTRO_OUTRO_MS = 1000;
function clearMarkerStateTimers() {
  if (clipsIntroTimer)     { clearTimeout(clipsIntroTimer);     clipsIntroTimer = null; }
  if (clipsOldOutroTimer)  { clearTimeout(clipsOldOutroTimer);  clipsOldOutroTimer = null; }
  if (clipsOldRemoveTimer) { clearTimeout(clipsOldRemoveTimer); clipsOldRemoveTimer = null; }
}
function getMarkerEl(index) {
  const m = clipsMarkers[index];
  return m ? m.marker.getElement()?.querySelector('.clip-marker') : null;
}

function playClipAt(index) {
  if (!clipsCatalog || index < 0 || index >= clipsCatalog.length) return;
  // Guarda defensiva: marker de clipe audio-only não deve disparar o
  // ghost-video player (que assume trilha de vídeo). O audio loop é
  // quem cuida desses — ver audioLoop* abaixo. Se um audio-only foi
  // clicado durante a Animação, simplesmente avança pro próximo vídeo.
  if (clipsCatalog[index].audioOnly === true) { advanceClip(); return; }
  const v = ensureClipsGhostVideo();
  // Nova sessão de playback: invalida qualquer `startAt` pendente do clipe
  // anterior (ver guarda no início de startAt) e remove o listener órfão.
  const session = ++clipsPlaySession;
  if (clipsPendingMeta) {
    clipsPendingMeta.el.removeEventListener('loadedmetadata', clipsPendingMeta.handler);
    clipsPendingMeta = null;
  }
  const c = clipsCatalog[index];
  const prevIndex = clipsCurrentIndex;
  clipsCurrentIndex = index;

  // Handoff dos marcadores: NÃO removemos `.active` do anterior na hora —
  // ele continua branco por mais 1s (sobreposição com o intro do novo),
  // depois vira laranja (outro) por mais 1s, e só então some.
  clearMarkerStateTimers();
  const newDot = getMarkerEl(index);
  if (newDot) {
    newDot.classList.remove('outro');
    newDot.classList.add('active');
    newDot.classList.add('intro');
    clipsIntroTimer = setTimeout(() => {
      const el = getMarkerEl(clipsCurrentIndex);
      if (el) el.classList.remove('intro');
      clipsIntroTimer = null;
    }, CLIP_INTRO_OUTRO_MS);
  }
  if (prevIndex >= 0 && prevIndex !== index) {
    const prevDot = getMarkerEl(prevIndex);
    if (prevDot) {
      // 1s de overlap como branco — depois bolinha laranja por mais 1s.
      clipsOldOutroTimer = setTimeout(() => {
        prevDot.classList.remove('intro');
        prevDot.classList.add('outro');
        clipsOldOutroTimer = null;
      }, CLIP_INTRO_OUTRO_MS);
      clipsOldRemoveTimer = setTimeout(() => {
        prevDot.classList.remove('outro');
        prevDot.classList.remove('active');
        clipsOldRemoveTimer = null;
      }, CLIP_INTRO_OUTRO_MS * 2);
    }
  }

  if (clipsAdvanceTimer)  { clearTimeout(clipsAdvanceTimer);  clipsAdvanceTimer = null; }
  if (clipsAudioOutTimer) { clearTimeout(clipsAudioOutTimer); clipsAudioOutTimer = null; }

  // Escolhe variante 720p se o usuário pediu E o catálogo tem essa versão.
  const wantHd = settings.clipsGhost?.useHd === true;
  const fileName = wantHd && c.file720 ? c.file720 : c.file;
  const src = CLIPS_DIR + encodeURIComponent(fileName);
  if (v.src !== new URL(src, document.baseURI).href) {   // baseURI: o <base href="/">, como o v.src
    v.src = src;
  }
  v.hidden = false;
  // Começa silencioso/invisível pra encadear o fade-in junto do início do
  // segmento. Se o usuário desligou o painel Camadas → opacity 0, o
  // efeito segue invisível mesmo após o fade.
  v.style.opacity = '0';
  if (clipsGain && clipsAudioCtx) setGainNow(clipsGain, 0);
  else v.volume = 0;
  // iOS: com o loop de áudio tocando, o fantasma vai MUDO — vídeo com som
  // pausaria as trilhas do loop a cada clipe novo (o WebKit não deixa duas
  // mídias com som tocarem juntas); mudo, os dois convivem.
  v.muted = IS_IOS && audioLoopActive;
  updateAudioSessionType();

  const startAt = () => {
    // O listener foi consumido (once) — solta a referência pendente.
    if (clipsPendingMeta?.handler === startAt) clipsPendingMeta = null;
    // Guarda anti-stale: se o usuário parou o ghost ou pulou de clipe
    // enquanto os metadados carregavam, este startAt atrasado não pode
    // tocar áudio de um vídeo escondido nem agendar timers.
    if (session !== clipsPlaySession) return;
    const segS = clipSegmentS();
    const fadeS = clipFadeS();
    const audioFadeS = clipAudioFadeS();
    const dur = v.duration;
    const maxStart = Math.max(0, (Number.isFinite(dur) ? dur : c.duration || 0) - segS);
    const start = maxStart > 0 ? Math.random() * maxStart : 0;
    try { v.currentTime = start; } catch {}
    v.play().catch(() => {});
    ensureClipsAudioGraph(v);
    if (clipsAudioCtx && clipsAudioCtx.state === 'suspended') {
      clipsAudioCtx.resume().catch(() => {});
    }
    startClipsIntensityLoop();
    // Fade-in: opacidade no `fadeS`; áudio no `audioFadeS` (mais longo).
    fadeClipOpacity(v, clipsGhostUserOpacity, fadeS * 1000);
    fadeClipVolume(v, 1, audioFadeS * 1000);
    // Fade-out de áudio começa MAIS CEDO que o vídeo (porque é mais longo),
    // mas ambos chegam a zero ~ao mesmo tempo (advance). Rastreamos o timer
    // pra cancelar quando o usuário pula pro próximo clipe — senão ele
    // dispara em cima do `fadeClipVolume(v, 1, ...)` do próximo e mata o
    // fade-in.
    const audioOutDelay = Math.max(0, (segS - audioFadeS) * 1000);
    clipsAudioOutTimer = setTimeout(
      () => fadeClipVolume(v, 0, audioFadeS * 1000),
      audioOutDelay,
    );
    clipsAdvanceTimer = setTimeout(() => {
      fadeClipOpacity(v, 0, fadeS * 1000).then(() => advanceClip());
    }, (segS - fadeS) * 1000);
    // O "outro" do marker é agora agendado pelo PRÓXIMO playClipAt
    // (overlap entre marker antigo e novo), não pelo próprio clipe.
  };
  if (v.readyState >= 1) startAt();
  else {
    clipsPendingMeta = { el: v, handler: startAt };
    v.addEventListener('loadedmetadata', startAt, { once: true });
  }
}

function advanceClip() {
  if (!settings.spotlight.enabled) return;
  const next = pickNextClipIndex();
  if (next >= 0) playClipAt(next);
}

// Fantasma rodando (ou carregando pra rodar) — vale pra sessão de áudio e pra
// suspensão por outra mídia.
let clipsGhostActive = false;
async function startClipsGhost() {
  if (!settings.clipsGhost?.enabled) return;
  if (ghostShouldSuspend()) { ghostSuspended = true; return; }   // volta quando liberar
  await loadClipsCatalog();
  // A carga é assíncrona: a Animação pode ter desligado (ou outra mídia
  // começado) no meio — não liga o fantasma à revelia.
  if (!settings.spotlight?.enabled || settings.clipsGhost?.enabled === false) return;
  if (ghostShouldSuspend()) { ghostSuspended = true; return; }
  if (!clipsCatalog || clipsCatalog.length === 0) return;
  if (clipsMarkers.length === 0) makeClipMarkers(clipsCatalog);
  // Animação acabou de ligar: traz os markers pro mapa mesmo se "Imagens
  // contribuídas" estiver desligada, pra que o anel pulsante apareça.
  applyClipMarkersVisibility();
  const start = pickNextClipIndex();
  if (start >= 0) { clipsGhostActive = true; playClipAt(start); }
}

// ── Fantasma cede a vez pra outra mídia ─────────────────────────────────────
// No iOS um vídeo com som não toca junto de outro: cada clipe novo do fantasma
// pausava o vídeo que a pessoa tinha dado play (popup, galeria, form de envio),
// e o timer do fantasma voltava em ≤10 s. Enquanto um modal em iframe cobre o
// mapa ou outra mídia da página toca, o fantasma PARA (timers inclusive) e
// volta sozinho depois, se a Animação seguir ligada.
let ghostSuspended = false;
const _otherMediaPlaying = new Set();
function ghostShouldSuspend() {
  for (const el of _otherMediaPlaying) {
    if (!el.isConnected || el.paused) _otherMediaPlaying.delete(el);
  }
  // Créditos públicos esgotados: os clipes saem do bucket, e cada troca de
  // clipe é download pago. O fantasma fica suspenso e o applyPool o reconcilia
  // quando o nível muda (a Animação dos marcadores, local, segue).
  return poolEmpty || _otherMediaPlaying.size > 0 || mapCoveredByModal();
}
function reconcileGhostSuspension() {
  const want = ghostShouldSuspend();
  if (want === ghostSuspended) return;
  ghostSuspended = want;
  if (want) {
    if (clipsGhostActive) stopClipsGhost();
    ghostSuspended = true;   // stopClipsGhost não mexe nisto; explícito por clareza
  } else if (settings.spotlight?.enabled && settings.clipsGhost?.enabled !== false) {
    startClipsGhost();
  }
}
document.addEventListener('play', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLMediaElement) || el === clipsGhostVideo) return;
  _otherMediaPlaying.add(el);
  reconcileGhostSuspension();
}, true);
for (const type of ['pause', 'ended', 'emptied']) {
  document.addEventListener(type, (e) => {
    if (_otherMediaPlaying.delete(e.target)) reconcileGhostSuspension();
  }, true);
}
// Abrir/fechar modal é `hidden` num elemento — observa o atributo em vez de
// mexer em cada open/close (o preview de vídeo promovido some do mesmo jeito).
new MutationObserver(() => reconcileGhostSuspension())
  .observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });

function stopClipsGhost() {
  clipsGhostActive = false;
  // Invalida sessões de playback em voo e remove o `loadedmetadata` pendente
  // — sem isto um startAt atrasado tocaria áudio com o vídeo já escondido.
  clipsPlaySession++;
  if (clipsPendingMeta) {
    clipsPendingMeta.el.removeEventListener('loadedmetadata', clipsPendingMeta.handler);
    clipsPendingMeta = null;
  }
  if (clipsAdvanceTimer)  { clearTimeout(clipsAdvanceTimer);  clipsAdvanceTimer = null; }
  if (clipsAudioOutTimer) { clearTimeout(clipsAudioOutTimer); clipsAudioOutTimer = null; }
  clearMarkerStateTimers();
  if (clipsGhostVideo) {
    try { clipsGhostVideo.pause(); } catch {}
    clipsGhostVideo.hidden = true;
  }
  stopClipsIntensityLoop();
  // Limpa as classes residuais antes de soltar o `.active`.
  for (const e of clipsMarkers) {
    if (!e) continue;
    const dot = e.marker.getElement()?.querySelector('.clip-marker');
    if (dot) { dot.classList.remove('intro'); dot.classList.remove('outro'); }
  }
  highlightClipMarker(-1);
  // Animação desligou: se "Imagens contribuídas" também estiver off, retira
  // os markers do mapa (não há mais nada pra mostrar).
  applyClipMarkersVisibility();
  updateAudioSessionType();
}

// Os marcadores de clipe nascem junto com os de foto (loadPhotos →
// makeClipMarkers), da mesma carga do catálogo — não há mais uma carga
// própria no boot. (`spotlight.enabled` é forçado pra false no boot, então o
// fantasma nunca auto-inicia — fica só na ação do usuário.)


// ─── Carregamento do TTL + parsing ────────────────────────────────────────
// N3.js servido localmente em web/lib/n3.min.js (UMD; expõe window.N3).
// Bundled offline para não depender de CDN — alinha com o "local-first".
const N3_URL = './lib/n3.min.js';
let _n3Promise = null;
async function ensureN3() {
  if (!_n3Promise) {
    _n3Promise = (async () => {
      if (!window.N3) await loadScript(N3_URL);
      return window.N3.Parser;
    })();
    _n3Promise.catch(() => { _n3Promise = null; });
  }
  return _n3Promise;
}

const PH_NS  = 'https://id.pedalhidrografi.co/terms#';
const MED_NS = 'https://id.pedalhidrografi.co/midia/';    // mídia (image_/video_ + hash)
const LST_NS = 'https://id.pedalhidrografi.co/listas/';   // listas/álbuns (schema:Collection)
const PAS_NS = 'https://id.pedalhidrografi.co/passeio/';  // passeios (e edições: <ES>/<seq>)
const SCHEMA = 'https://schema.org/';
const DCT    = 'http://purl.org/dc/terms/';
const PROV   = 'http://www.w3.org/ns/prov#';
const EXIF   = 'http://www.w3.org/2003/12/exif/ns#';
const RDFT   = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

// Mapeia o MIME de `schema:encodingFormat` do original pra extensão do blob
// armazenado (`photos/<phash>/original.<ext>`). Só os três valores não-jpg
// aparecem no catálogo; ausência/qualquer-outro cai em 'jpg' (retrocompatível).
function origMimeToExt(mime) {
  switch (mime) {
    case 'image/heic': return 'heic';
    case 'image/heif': return 'heif';
    case 'image/png':  return 'png';
    default:           return 'jpg';
  }
}

// Resolve a URL de uma variante de imagem com base na fonte ativa. Pro
// original, `origExt` é a extensão real do blob guardado (default 'jpg');
// `large`/`thumb` são sempre .jpg.
function resolvePhotoUrl(phash, variant /* 'large' | 'thumb' | 'original' */, origExt = 'jpg') {
  if (!phash) return '';
  if (localKit) {
    const candidates = variant === 'original'
      ? [`photos/${phash}/original.jpg`, `photos/${phash}/original.png`,
         `photos/${phash}/original.heic`, `photos/${phash}/original.heif`,
         `photos/${phash}/original.jpeg`]
      : [`photos/${phash}/${variant}.jpg`];
    for (const p of candidates) {
      const u = localKit.files.get(p);
      if (u) return u;
    }
    return '';
  }
  const ext = variant === 'original' ? origExt : 'jpg';
  // Same-origin de propósito (funciona em qualquer backend, local ou bucket):
  // em modo GCS o backend 302a pro bucket com Cache-Control longo (o destino
  // só depende da chave), e o SW guarda a MINIATURA sob esta URL (MEDIA_CACHE,
  // buscada em CORS) — marcadores e galeria com foto também offline.
  return `./${PHOTOS_DIR_REL}${phash}/${variant}.${ext}`;
}

// Parse de um texto TTL em quads (lista de triples N3.js).
async function parseTtlToQuads(text) {
  const Parser = await ensureN3();
  return new Parser().parse(text);
}

// Constrói o modelo (tours, persons, photos) a partir de uma lista de quads.
// Data EFETIVA de uma mídia — { datetime, dateOnly } (ver effectiveDate em
// lib/media-query.js, que é quem define a regra: xsd:date ou mídia sem data
// herdando o dia do passeio valem 23:59 daquele dia e NÃO têm hora pra
// mostrar). media-query.js é script clássico carregado antes do app.js; se
// faltar (cache misto), a mídia fica com o literal cru, como era.
function mediaEffectiveDate(raw, tourDate, estimated) {
  const fn = window.PhidroMediaQuery && window.PhidroMediaQuery.effectiveDate;
  return fn ? fn(raw, tourDate, estimated)
    : { datetime: raw || null, dateOnly: false, estimated: false, raw: raw || null };
}
// "Quando" legível de uma mídia: dia + hora, ou só o dia quando a hora não é
// conhecida (o dia sai do texto, ao meio-dia local — não do instante).
function fmtMediaWhen(m) {
  if (!m || !m.datetime) return '';
  // Só o dia: sai do TEXTO da data (não do instante, que cairia no dia
  // anterior num fuso a oeste).
  if (m.dateOnly) return fmtDateShort(String(m.datetime).slice(0, 10));
  // Hora ESTIMADA (pela posição, sobre a gravação do passeio): vai com ≈.
  const txt = fmtDateShort(m.datetime);
  return txt ? (m.dateEstimated ? '≈ ' : '') + txt : '';
}

// De onde veio a coordenada da mídia (ph:coordinateSource no nó _geo). Sem o
// predicado ela foi lida do arquivo (GPS do EXIF/moov) — é exata. Com ele é
// APROXIMADA: alguém colocou no mapa, ou foi calculada pela hora sobre o
// rastro do passeio. Os popups dizem isso.
function geoSourceKind(iri) {
  if (!iri) return null;
  if (iri.endsWith('placedManually')) return 'manual';
  if (iri.endsWith('interpolatedFromTrack')) return 'track';
  return null;
}
function geoSourceLabel(kind) {
  return kind === 'manual' ? 'aproximada — colocada à mão no mapa'
    : kind === 'track' ? 'aproximada — calculada pela hora, sobre o rastro do passeio'
    : '';
}

function buildModelFromQuads(quads) {
  const types = new Map(), titles = new Map(), dates = new Map();
  const names = new Map(), elev = new Map();
  const bearings = new Map(), focals = new Map();
  const tours = new Map();
  // Filiação a séries (PH, BP, BT, S...) por meio de Associações:
  //   Tour --ph:inSeriesEdition--> Association --ph:inEventSeries--> EventSeries
  //                                            --ph:sequenceInSeries--> N
  const tourAssocs    = new Map();   // tourIri → Set(assocIri)
  const assocSeries   = new Map();   // assocIri → seriesIri
  const assocSequence = new Map();   // assocIri → integer
  // ph:linkRoute → RouteReference (bn) → schema:url (RWGPS URL).
  const tourRouteRef  = new Map();   // tourIri → bn IRI
  const subjectUrl    = new Map();   // subject IRI/bn → URL string
  const authors = new Map(), provs = new Map();
  const licenses = new Map();
  const origFmts = new Map();   // imageIri → MIME do original (schema:encodingFormat)
  const locOf = new Map(), locLat = new Map(), locLng = new Map();
  const locSrc = new Map();   // nó _geo → ph:coordinateSource (ausente = veio do arquivo)
  const estTimes = new Map(); // mídia → ph:estimatedCaptureTime (hora estimada pela posição)
  // Pertencimento a listas (álbuns): mídia --schema:isPartOf--> schema:Collection.
  const listsOf = new Map();   // mediaIri → Set(listIri)
  // Activity (ph:Upload) → { startedAt, generated: imageIri }
  const uploadProps    = new Map();
  const uploadByImage  = new Map();   // image IRI → activity props
  // Vídeos (ph:MotionImage): arquivos das variantes, duração e miniatura.
  const clipV360 = new Map(), clipV720 = new Map(), clipAudio = new Map();
  const clipDur = new Map(), clipThumb = new Map();

  for (const q of quads) {
    const s = q.subject.value, p = q.predicate.value, ov = q.object.value;
    if      (p === RDFT) { if (!types.has(s)) types.set(s, new Set()); types.get(s).add(ov); }
    else if (p === PH_NS + 'video360p')     clipV360.set(s, ov);
    else if (p === PH_NS + 'video720p')     clipV720.set(s, ov);
    else if (p === PH_NS + 'audio')         clipAudio.set(s, ov);
    else if (p === SCHEMA + 'duration')     clipDur.set(s, ov);
    else if (p === SCHEMA + 'thumbnail')    clipThumb.set(s, ov);
    else if (p === DCT + 'title')           titles.set(s, ov);
    else if (p === DCT + 'date')            dates.set(s, ov);
    else if (p === DCT + 'license')         licenses.set(s, ov);
    else if (p === SCHEMA + 'encodingFormat') origFmts.set(s, ov);
    else if (p === SCHEMA + 'name') names.set(s, ov);   // nome real vence sobre apelido
    else if (p === SCHEMA + 'alternateName') { if (!names.has(s)) names.set(s, ov); }
    else if (p === SCHEMA + 'latitude')     locLat.set(s, parseFloat(ov));
    else if (p === SCHEMA + 'longitude')    locLng.set(s, parseFloat(ov));
    else if (p === SCHEMA + 'elevation')    elev.set(s, parseFloat(ov));
    else if (p === SCHEMA + 'locationCreated') locOf.set(s, ov);
    else if (p === PH_NS + 'coordinateSource') locSrc.set(s, ov);
    else if (p === PH_NS + 'estimatedCaptureTime') estTimes.set(s, ov);
    else if (p === SCHEMA + 'isPartOf') {
      if (!listsOf.has(s)) listsOf.set(s, new Set()); listsOf.get(s).add(ov);
    }
    else if (p === EXIF + 'gpsImgDirection')   bearings.set(s, parseFloat(ov));
    else if (p === EXIF + 'focalLengthIn35mmFilm') focals.set(s, parseFloat(ov));
    else if (p === PH_NS + 'capturedDuring')   tours.set(s, ov);
    else if (p === PH_NS + 'inSeriesEdition') {
      if (!tourAssocs.has(s)) tourAssocs.set(s, new Set());
      tourAssocs.get(s).add(ov);
    }
    else if (p === PH_NS + 'inEventSeries')    assocSeries.set(s, ov);
    else if (p === PH_NS + 'sequenceInSeries') assocSequence.set(s, parseInt(ov, 10));
    else if (p === PH_NS + 'linkRoute')        tourRouteRef.set(s, ov);
    else if (p === SCHEMA + 'url')             subjectUrl.set(s, ov);
    else if (p === PROV + 'wasAttributedTo') {
      if (!authors.has(s)) authors.set(s, new Set()); authors.get(s).add(ov);
    }
    else if (p === 'http://purl.org/pav/providedBy') {
      if (!provs.has(s)) provs.set(s, new Set()); provs.get(s).add(ov);
    }
    // ph:Upload activity (adicionado pelo backend em cada /upload-image).
    else if (p === PROV + 'startedAtTime') {
      const a = uploadProps.get(s) || {}; a.startedAt = ov; uploadProps.set(s, a);
    }
    else if (p === PROV + 'generated') {
      const a = uploadProps.get(s) || {}; a.generated = ov; uploadProps.set(s, a);
    }
  }
  // Indexa activities pelas imagens que geraram.
  for (const [_aIri, a] of uploadProps) {
    if (a.generated) uploadByImage.set(a.generated, a);
  }

  // Mapeia IRI de série pra sigla de exibição. Slug do IRI por padrão;
  // exceção: a série S (Suado) historicamente é grafada "PH-S".
  const SERIES_LABEL_OVERRIDE = { S: 'PH-S' };
  const seriesLabel = (iri) => {
    const slug = iri.split(/[/#]/).pop();
    return SERIES_LABEL_OVERRIDE[slug] || slug;
  };
  // Concatena as siglas de filiação de um passeio, ex.: "PH 92" ou
  // "PH 92 & PH-S 6". Ordena por sigla pra estabilidade.
  const buildTourCode = (tourIri) => {
    const assocs = tourAssocs.get(tourIri);
    if (!assocs || !assocs.size) return null;
    const parts = [];
    for (const a of assocs) {
      const sIri = assocSeries.get(a);
      const seq  = assocSequence.get(a);
      if (!sIri || !Number.isFinite(seq)) continue;
      parts.push(`${seriesLabel(sIri)} ${seq}`);
    }
    if (!parts.length) return null;
    parts.sort();
    return parts.join(' & ');
  };

  // Extrai o id da rota da URL referenciada por ph:linkRoute — o numérico do
  // RideWithGPS ou o slug de uma rota salva do amora (/route/<slug>). É o
  // mesmo id que o backend usa nas entradas de routes.json.
  const tourRouteId = (tourIri) => {
    const bn = tourRouteRef.get(tourIri);
    if (!bn) return null;
    const url = subjectUrl.get(bn);
    if (!url) return null;
    const m = /ridewithgps\.com\/routes\/(\d+)/i.exec(url);
    if (m) return m[1];
    const a = /\/route\/([a-z0-9][a-z0-9-]*)\/?$/i.exec(url);
    return a ? a[1].toLowerCase() : null;
  };

  tourCatalog = new Map();
  personCatalog = new Map();
  listCatalog = new Map();
  for (const [s, ts] of types) {
    if (ts.has(PH_NS + 'Tour')) {
      tourCatalog.set(s, {
        title:   titles.get(s) || s,
        date:    (dates.get(s) || '').slice(0, 10),
        code:    buildTourCode(s),
        routeId: tourRouteId(s),
      });
    }
    if (ts.has(SCHEMA + 'Person')) {
      personCatalog.set(s, { name: names.get(s) || s });
    }
    if (ts.has(SCHEMA + 'Collection')) {
      listCatalog.set(s, { name: names.get(s) || s.split(/[/#]/).pop() });
    }
  }

  const photos = [];
  for (const [s, ts] of types) {
    if (!ts.has(PH_NS + 'StillImage')) continue;
    const locNode = locOf.get(s);
    const lat = locNode != null ? locLat.get(locNode) : undefined;
    const lng = locNode != null ? locLng.get(locNode) : undefined;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const phash = s.startsWith(MED_NS) ? s.slice(MED_NS.length) : null;
    const tourIri = tours.get(s);
    const t = tourIri ? tourCatalog.get(tourIri) : null;
    const ride = t
      ? { date: t.date, name: t.title, code: t.code || null, tourIri: tourIri || null, routeId: t.routeId || null }
      : null;
    const personName = (iri) => personCatalog.get(iri)?.name || iri.split(/[/#]/).pop();
    const authorIris = [...(authors.get(s) || [])];
    const authorNames = authorIris.map(personName);
    const providerIris = [...(provs.get(s) || [])];
    const providerNames = providerIris.map(personName);
    const when = mediaEffectiveDate(dates.get(s), t ? t.date : null, estTimes.get(s));
    const datetime = when.datetime;
    let fov = null;
    const f35 = focals.get(s);
    if (Number.isFinite(f35) && f35 > 0) {
      fov = (2 * Math.atan(36 / (2 * f35)) * 180) / Math.PI;
    }
    // Activity (`ph:Upload`) que gerou esta imagem, se houver — o servidor a
    // adiciona junto do upload, com ip / user-agent / timestamp de envio.
    const upload = uploadByImage.get(s) || null;
    // Extensão real do original guardado (heic/heif/png; jpg por padrão).
    const origExt = origMimeToExt(origFmts.get(s));
    photos.push({
      id: s,
      phash,
      lat, lng,
      alt:       elev.get(s) ?? null,
      bearing:   Number.isFinite(bearings.get(s)) ? bearings.get(s) : null,
      fov,
      orig:      titles.get(s) || (phash ? `image_${phash}` : s),
      datetime,
      dateOnly:  when.dateOnly,   // só o dia é conhecido: não mostrar hora
      dateEstimated: !!when.estimated,   // hora estimada pela posição: mostrar com ≈
      geoSource: geoSourceKind(locSrc.get(locNode)),   // 'manual' | 'track' | null (= GPS do arquivo)
      ride,
      authors:     authorNames,
      authorIris:  authorIris,
      providers:   providerNames,
      providerIris: providerIris,
      lists:     [...(listsOf.get(s) || [])],
      license:   licenses.get(s) || null,
      upload,    // { startedAt } | null
      origExt,
      file:      resolvePhotoUrl(phash, 'large'),
      thumb:     resolvePhotoUrl(phash, 'thumb'),
      full:      resolvePhotoUrl(phash, 'original', origExt),
    });
  }

  // Vídeos → {file, file720, audio, thumb, lat, lng, duration, datetime, vhash, …}.
  // Arquivos vivem em `web/clips/<id>.{360p,720p,audio}.webm|thumb.jpg` (clipes
  // de build-clips.py usam o stem original; uploads do form, o vhash). Sem
  // ph:video360p/720p = audio-only: só toca no loop de áudio, nunca como
  // fantasma. Paths relativos a ./clips/ — quem usa prepende CLIPS_DIR.
  const clips = [];
  for (const [s, ts] of types) {
    if (!ts.has(PH_NS + 'MotionImage')) continue;
    const locNode = locOf.get(s);
    const lat = locNode != null ? locLat.get(locNode) : undefined;
    const lng = locNode != null ? locLng.get(locNode) : undefined;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const audio = clipAudio.get(s);
    if (!audio) continue;                 // sem áudio = não tem o que tocar
    const file360 = clipV360.get(s);
    const file720 = clipV720.get(s);
    let duration = null;
    const m = /^PT([\d.]+)S$/.exec(clipDur.get(s) || '');
    if (m) duration = parseFloat(m[1]);
    // `date` (AAAA-MM-DD) casa com o `ride.date` das fotos na tira do passeio;
    // `datetime` guarda o instante pro popup ("Quando") — a data EFETIVA
    // (clipe só com o dia, ou sem data, herda o dia do passeio).
    const clipWhen = mediaEffectiveDate(dates.get(s), tourCatalog.get(tours.get(s))?.date, estTimes.get(s));
    const dateXsd = clipWhen.datetime;
    clips.push({
      iri: s,
      vhash: s.startsWith(MED_NS) ? s.slice(MED_NS.length) : null,
      file: file360 || file720 || audio,
      file720: file720 || file360 || audio,
      audio,
      thumb: clipThumb.get(s) || null,
      lat, lng,
      duration,
      date: dateXsd ? dateXsd.slice(0, 10) : null,
      datetime: dateXsd,
      dateOnly: clipWhen.dateOnly,
      dateEstimated: !!clipWhen.estimated,
      geoSource: geoSourceKind(locSrc.get(locNode)),
      tourIri: tours.get(s),
      license: licenses.get(s),
      lists: [...(listsOf.get(s) || [])],
      audioOnly: !file360 && !file720,
    });
  }
  lastModelClips = clips;
  // O store N3 do filtro SPARQL avançado NÃO é montado aqui: custava ~95 ms e
  // ~40 MB de heap a cada carga pra um modo que quase ninguém usa — agora sai
  // sob demanda (ensureMediaStore), do mesmo texto.
  invalidateMediaStore();
  return photos;
}
// Clipes do último buildModelFromQuads — loadPhotos os promove a clipsCatalog.
let lastModelClips = [];

// Store N3 (fotos+vídeos+tours+listas) pro filtro SPARQL avançado do mapa,
// montado na 1ª consulta a partir do texto já baixado (lastTtlText).
let _mediaStorePromise = null;
let _mediaStoreGen = 0;
function invalidateMediaStore() {
  mediaStore = null;
  _mediaStorePromise = null;
  _mediaStoreGen++;
}
function ensureMediaStore() {
  if (mediaStore) return Promise.resolve(mediaStore);
  if (!_mediaStorePromise) {
    const gen = _mediaStoreGen;
    const text = lastTtlText;
    _mediaStorePromise = (async () => {
      if (!text) return null;
      const quads = await parseTtlToQuads(text);
      if (window.PhidroMediaQuery) return window.PhidroMediaQuery.makeStore(quads);
      if (window.N3 && window.N3.Store) return new window.N3.Store(quads);
      return null;
    })().then((store) => {
      if (gen === _mediaStoreGen) mediaStore = store;
      return store;
    }, (err) => {
      if (gen === _mediaStoreGen) _mediaStorePromise = null;
      throw err;
    });
  }
  return _mediaStorePromise;
}

// Store N3 SÓ de tours.ttl + identities.ttl (alguns milhares de quads, ms pra
// montar) pro resumo do modal do passeio — os quads já vieram parseados no
// boot. Não usar o ensureMediaStore aqui: todo link /passeio/ abre o modal, e
// o store completo (~95 ms, ~40 MB com a mídia) voltaria em quase toda visita.
let lastTourQuads = null;
let _tourStore = null;
function ensureTourStore() {
  if (!_tourStore && lastTourQuads?.length && window.N3?.Store) _tourStore = new window.N3.Store(lastTourQuads);
  return _tourStore;
}

// kJ e gente de cada passeio, lidos uma vez dos quads do catálogo: alimentam a
// etiqueta de faixa nas linhas da lista de passeios e a linha de totais do
// coletivo na tela de início (as mesmas contas do Censo: participações = Σ
// ph:countAttendee; kJ juntos = Σ participantes × ph:energyEstimate).
let rideStats = new Map();   // tourIri → { kj, attendees }
let rideTotals = null;       // { tours, attendances, kj }
function refreshRideStats() {
  const stats = new Map();
  const tours = new Set();
  const at = (s) => { let o = stats.get(s); if (!o) stats.set(s, (o = {})); return o; };
  for (const q of lastTourQuads || []) {
    const p = q.predicate.value;
    if (p === RDFT && q.object.value === PH_NS + 'Tour') tours.add(q.subject.value);
    else if (p === PH_NS + 'energyEstimate') at(q.subject.value).est = parseFloat(q.object.value);
    else if (p === PH_NS + 'measuredEnergy') at(q.subject.value).meas = parseFloat(q.object.value);
    else if (p === PH_NS + 'countAttendee') at(q.subject.value).attendees = parseInt(q.object.value, 10);
  }
  let attendances = 0, kj = 0;
  for (const iri of tours) {
    const o = stats.get(iri);
    if (!o) continue;
    o.kj = Number.isFinite(o.est) ? o.est : (Number.isFinite(o.meas) ? o.meas : null);
    if (Number.isFinite(o.attendees)) {
      attendances += o.attendees;
      if (Number.isFinite(o.est)) kj += o.attendees * o.est;
    }
  }
  rideStats = stats;
  rideTotals = tours.size ? { tours: tours.size, attendances, kj } : null;
  // Etiquetas de faixa nas linhas já montadas da lista.
  for (const r of routes.values()) fillRideRowKj(r);
  document.dispatchEvent(new CustomEvent('phidro:ride-stats'));
}
function fillRideRowKj(r) {
  const slot = r.listEl?.querySelector('.ride-row-kj');
  if (!slot) return;
  const kj = rideStats.get(r.entry.tourIri)?.kj;
  slot.innerHTML = Number.isFinite(kj) ? bandChipHtml(kj, { label: false }) : '';
}

// Tenta carregar o manifesto `data/data_graphs.ttl` de uma fonte; devolve
// a lista de URLs absolutas dos arquivos a fundir.
const VOID  = 'http://rdfs.org/ns/void#';
const MANIFEST_REL = 'data/data_graphs.ttl';

async function fetchManifest(originBase, originLabel) {
  // Resolve para URL absoluta — `new URL(rel, base)` exige base absoluta,
  // então `./data/data_graphs.ttl` (modo servidor) precisa virar
  // `http://host/.../data/data_graphs.ttl` primeiro. Contra document.baseURI
  // (o <base href="/">), NÃO location.href: em /passeio/<slug> (link
  // compartilhado, ou a barra depois de abrir um passeio) a URL relativa virava
  // /passeio/data/data_graphs.ttl → 404, e o mapa ficava sem nenhuma foto.
  const url = new URL(originBase + MANIFEST_REL, document.baseURI).href;
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`${originLabel}: HTTP ${res.status}`);
  const text = await res.text();
  const quads = await parseTtlToQuads(text);
  const urls = [];
  for (const q of quads) {
    if (q.predicate.value === VOID + 'dataDump') {
      urls.push(new URL(q.object.value, url).href);
    }
  }
  return { url, urls };
}

// Carrega todos os grafos listados no manifesto e devolve {quads, text}.
// Para modo local, ignora manifesto e usa o TTL do kit direto.
async function loadAllGraphs() {
  if (photoSource === 'local') {
    if (!localKit) throw new Error('sem kit local importado');
    return {
      quads:   await parseTtlToQuads(localKit.ttlText),
      text:    localKit.ttlText,
      origin:  'local',
      sources: ['(kit local)'],
    };
  }
  // Servidor (mesma origem): o backend serve/redireciona o manifesto + as fotos.
  const bases = [{ base: './', label: 'server' }];
  let lastErr = '';
  for (const b of bases) {
    let m;
    try { m = await fetchManifest(b.base, b.label); }
    catch (e) { lastErr = e.message; continue; }
    // Manifesto vivo — baixa TODOS os arquivos listados em PARALELO (eram N
    // round trips em série, cada um um request no Cloud Run: ~0,25 s a mais
    // por carga/reload em produção) e parseia na ordem do manifesto.
    // O manifesto lista o images.ttl COMPLETO (é o que a galeria, o censo e
    // os agentes querem); o mapa só usa mídia georreferenciada, então troca
    // pela view derivada images-geo.ttl (backend) — o dump inteiro cresce
    // ~10× com o acervo do WhatsApp e tudo isso seria parseado e descartado.
    m.urls = m.urls.map((u) => u.replace(/\/data\/images\.ttl$/, '/data/images-geo.ttl'));
    const allQuads = [];
    const tourQuads = [];   // tours.ttl + identities.ttl — o resumo do passeio (ensureTourStore)
    const parts    = [];
    const texts = await Promise.all(m.urls.map((u) =>
      fetch(u, { cache: 'no-cache' })
        .then((r) => { if (!r.ok) { console.warn(`[manifest] ${u}: ${r.status}`); return null; } return r.text(); })
        .catch((e) => { console.warn(`[manifest] ${u}: ${e.message}`); return null; })));
    for (const [i, t] of texts.entries()) {
      if (t == null) continue;
      const u = m.urls[i];
      try {
        parts.push(`# ─── ${u} ───\n${t}`);
        const q = await parseTtlToQuads(t);
        allQuads.push(...q);
        if (/\/data\/(tours|identities)\.ttl$/.test(u)) tourQuads.push(...q);
      } catch (e) { console.warn(`[manifest] ${u}: ${e.message}`); }
    }
    return {
      quads:   allQuads,
      tourQuads,
      text:    parts.join('\n\n'),
      origin:  b.label,
      sources: m.urls,
    };
  }
  throw new Error(lastErr || 'nenhuma fonte respondeu');
}

async function loadPhotos() {
  if (photosLoaded) return;
  if (photosLoading) { await photosLoading; return; }
  photosLoading = (async () => {
    const seq = ++photosFetchSeq;
    try {
      const r = await loadAllGraphs();
      // Outro reload começou enquanto este carregava — descarta o resultado
      // obsoleto sem tocar em nenhum estado.
      if (seq !== photosFetchSeq) return;
      lastTtlText  = r.text;
      lastTtlOrigin = `${r.origin} · ${r.sources.length} conjunto(s) de dados`;
      lastTourQuads = r.tourQuads || null;
      refreshRideStats();
      _tourStore = null;
      const photos = buildModelFromQuads(r.quads);
      buildPhotoMarkers(photos);
      setClipsFromModel();
      photosLoaded = true;
      updatePhotoSourceStatus(`${mediaCountText(photos.length, lastModelClips.length)} no mapa. Tudo certo, carregado ${photoSource === 'local' ? 'do arquivo' : 'do servidor'}.`);
    } catch (err) {
      if (seq !== photosFetchSeq) return;
      console.warn('[photos] falha:', err);
      failToast('as fotos', err);
      updatePhotoSourceStatus('Não deu para carregar as fotos. Confira a conexão e toque em "Carregar de novo".');
      photosLoading = null;  // permite que a próxima chamada tente de novo
    }
  })();
  await photosLoading;
}
// Promove os clipes do último modelo a catálogo e (re)cria os marcadores —
// fotos e vídeos saem da mesma carga (ver loadClipsCatalog).
function setClipsFromModel() {
  clipsCatalog = lastModelClips;
  makeClipMarkers(clipsCatalog);
}

// Dado curto: { rótulo, conteúdo HTML }. Vira <dl>.
function _photoDetailRows(ph) {
  const rows = [];
  const whenTxt = fmtMediaWhen(ph);
  if (whenTxt) rows.push(['Quando', escapeHtml(whenTxt)]);
  if (ph.dateEstimated) rows.push(['Hora', 'estimada — pela posição, sobre o rastro do passeio']);
  if (ph.geoSource) rows.push(['Posição', escapeHtml(geoSourceLabel(ph.geoSource))]);
  if (ph.ride) {
    // Ex.: "PH 92: Crista do Lauzane…" ou "PH 92 & PH-S 6: O Trem e o Meteoro".
    const label = ph.ride.code && ph.ride.name
      ? `${ph.ride.code}: ${ph.ride.name}`
      : (ph.ride.code || ph.ride.name || ph.ride.date);
    // Se o passeio bate com uma entrada do catálogo (routes está chaveado
    // por tourIri), vira link que abre o modal correspondente na sidebar.
    const html = ph.ride.tourIri
      ? `<a href="#" class="ride-link" data-route-id="${escapeHtml(ph.ride.tourIri)}">${escapeHtml(label)}</a>`
      : escapeHtml(label);
    rows.push(['Passeio', html]);
  }
  const coords =
    `${ph.lat.toFixed(5)}, ${ph.lng.toFixed(5)}` +
    (Number.isFinite(ph.alt) ? ` · ${Math.round(ph.alt)} m` : '') +
    (Number.isFinite(ph.bearing) ? ` · ${Math.round(ph.bearing)}° ${cardinal(ph.bearing)}` : '');
  rows.push(['Coordenadas', escapeHtml(coords), 'tech']);
  const personLinks = (names, iris) => names.map((name, i) => {
    const iri = iris[i];
    return iri
      ? `<a href="${escapeHtml(iri)}" target="_blank" rel="noopener">${escapeHtml(name)}</a>`
      : escapeHtml(name);
  }).join(', ');
  if (ph.authors && ph.authors.length) {
    rows.push(['Autoria', personLinks(ph.authors, ph.authorIris || [])]);
  }
  if (ph.providers && ph.providers.length) {
    rows.push(['Quem subiu', personLinks(ph.providers, ph.providerIris || [])]);
  }
  if (ph.lists && ph.lists.length) {
    const names = ph.lists.map((l) => escapeHtml(listCatalog.get(l)?.name || l.split(/[/#]/).pop()));
    rows.push(['Listas', names.join(', ')]);
  }
  if (ph.license) {
    // Texto compacto para CC; fallback pra URL inteira.
    let label = ph.license;
    const m = /licenses\/([a-z-]+)\/(\d+\.\d+)/.exec(ph.license);
    if (m) label = `CC ${m[1].toUpperCase()} ${m[2]}`;
    else if (/publicdomain\/zero\/1\.0/.test(ph.license)) label = 'CC0 1.0';
    rows.push(['Licença', `<a href="${escapeHtml(ph.license)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`]);
  }
  if (ph.upload && ph.upload.startedAt) {
    const dt = new Date(ph.upload.startedAt);
    const when = !isNaN(dt) ? dt.toLocaleString('pt-BR') : ph.upload.startedAt;
    rows.push(['Envio', escapeHtml(when), 'tech']);
  }
  if (ph.phash) {
    rows.push(['pHash', `<code>${escapeHtml(ph.phash)}</code>`, 'tech']);
  }
  return rows;
}

function buildPhotoMarkers(photos) {
  for (const m of photoMarkers) {
    if (map.hasLayer(m)) map.removeLayer(m);
  }
  photoMarkers = [];
  for (const ph of photos) {
    if (!Number.isFinite(ph.lat) || !Number.isFinite(ph.lng)) continue;
    // O `largeUrl` é usado como variante 2x no `image-set` do marker —
    // em telas HiDPI (todos os celulares), o browser baixa essa versão
    // grande SÓ pra renderizar o dot mais nítido. Com dezenas de markers,
    // isso estoura memória em mobile. Quando o toggle de Ajustes está
    // desligado (padrão), passamos `null` e o image-set fica em thumb 1x.
    const useLargeFor2x = settings.images?.useLarge === true;
    const icon = photoDivIcon(
      ph.thumb || ph.file,
      ph.bearing,
      ph.fov,
      '',
      useLargeFor2x ? ph.file : null,
    );
    const m = L.marker([ph.lat, ph.lng], { icon, opacity: photosOpacity });
    m._photo = ph;
    // O Leaflet faz do ícone um role=button SEM nome — o VoiceOver lia "botão"
    // ~65 vezes. O elemento é recriado a cada add (filtros), daí o 'add'.
    m.on('add', () => m.getElement()?.setAttribute('aria-label', mediaA11yLabel('photo', ph)));
    const allRows = _photoDetailRows(ph);
    const dl = (list) => list.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join('');
    const rows = dl(allRows.filter((r) => r[2] !== 'tech'));
    const techRows = dl(allRows.filter((r) => r[2] === 'tech'));
    // Baixar original: usa `download` no <a> — o backend é same-origin então
    // o browser respeita o atributo e abre o save-as direto. O nome do
    // arquivo herda o `orig` (título dcterms) quando disponível. No shell
    // nativo o link sai sem `download` (ver dlLinkAttrs).
    const dlName = (ph.orig || (ph.phash ? `image_${ph.phash}` : 'image')).replace(/[\s/]+/g, '_');
    const dlBtn = ph.full
      ? `<a class="photo-dl" href="${escapeHtml(ph.full)}" ${dlLinkAttrs(dlName)}>${uiIcon('download')} Baixar original</a>`
      : '';
    const onServer = !!ph.phash && photoSource === 'server';
    // A fila da frente: o que quase todo mundo quer — ver grande e mandar pra
    // alguém. "Ver grande" abre a MESMA foto na galeria (que já é maximizável
    // e tem painel de metadados) em vez de tentar caber um popup do Leaflet na
    // tela inteira. Listas, edição e exclusão ficam no "⋯ Gerenciar"
    // (precisa do backend: em modo local só sobra "Baixar").
    const lead = onServer
      ? `<button type="button" class="media-view-full is-primary" data-hash="${escapeHtml(ph.phash)}">${uiIcon('expand')} Ver grande</button>` +
        `<button type="button" class="media-share" data-hash="${escapeHtml(ph.phash)}">${uiIcon('share')} Compartilhar</button>`
      : '';
    const manageBtn = onServer
      ? `<button type="button" class="media-manage" data-kind="image" data-hash="${escapeHtml(ph.phash)}">${uiIcon('more')} Gerenciar</button>`
      : '';
    const quiet = dlBtn + manageBtn;
    m.bindPopup(
      `<div class="photo-popup">` +
        `<img src="${escapeHtml(ph.file)}" loading="lazy" alt="${escapeHtml(mediaA11yLabel('photo', ph))}" />` +
        (lead ? `<div class="photo-actions photo-actions-lead">${lead}</div>` : '') +
        `<dl class="photo-details">${rows}</dl>` +
        (techRows ? `<details class="photo-tech"><summary>Detalhes técnicos</summary><dl class="photo-details">${techRows}</dl></details>` : '') +
        (quiet ? `<div class="photo-actions photo-actions-quiet">${quiet}</div>` : '') +
        // Popup estático (montado uma vez): o estado do botão "do fim do
        // traçado" é acertado a cada abertura (syncRouteToRows).
        routeToRowHtml(ph.lat, ph.lng, '', { fixed: true }) +
      `</div>`,
      { maxWidth: 440, className: 'photo-popup-wrap', autoPan: false },
    );
    photoMarkers.push(m);
  }
  console.log(`[photos] ${photoMarkers.length} marcador(es)`);
}

// Atributos do link de download das mídias (chips "Baixar …" dos popups). No
// shell nativo (Capacitor) um <a download> same-origin vira navegação do frame
// principal no WKWebView (o `download` faz o WebKit ignorar o target), e o
// Capacitor zera as chamadas guardadas dos plugins nessa navegação — a
// transmissão ao vivo morria calada. Lá o link abre fora (target _blank, sem
// download), e o frame do app fica intacto.
function dlLinkAttrs(fileName) {
  if (window.Capacitor?.isNativePlatform?.()) return 'target="_blank" rel="noopener"';
  return `download="${escapeHtml(fileName)}" target="_blank" rel="noopener"`;
}

async function reloadPhotos() {
  photosLoaded = false;
  photosLoading = null;
  await loadPhotos();
  applyPhotoVisibility();
}

// ─── Fonte (Servidor / Local) ─────────────────────────────────────────────
// 'local' NUNCA persiste: o kit vive só em memória, então um 'local' salvo
// deixava a camada de fotos vazia em todo boot seguinte ("sem kit local
// importado"). A fonte Local vale da importação do kit até o fim da sessão.
function setPhotoSource(src) {
  if (!['server', 'local'].includes(src)) return;
  if (src === 'local' && !localKit) {
    // Sem kit: não troca (ficaria sem fotos) — abre o seletor; a troca
    // acontece quando o kit chega (importPhotosLocal).
    syncPhotoSourceRadios();
    updatePhotoSourceStatus('Escolha o arquivo .zip que você baixou do amora.');
    document.getElementById('photos-import-input')?.click();
    return;
  }
  // Saindo do modo `local`: revoga as blob URLs do kit pra não vazar memória
  // (só eram revogadas ao importar um novo kit).
  if (src !== 'local' && localKit) {
    for (const u of localKit.files.values()) try { URL.revokeObjectURL(u); } catch {}
    localKit = null;
  }
  photoSource = src;
  try { localStorage.removeItem('phidro:photoSource'); } catch {}   // chave legada
  settings.photoSource = 'server';
  saveSettings();
  syncPhotoSourceRadios();
  updatePhotoSourceStatus('Carregando…');
  reloadPhotos();
}
function syncPhotoSourceRadios() {
  for (const r of document.querySelectorAll('input[name="photos-source"]')) {
    r.checked = (r.value === photoSource);
  }
}

// A frase é pra quem usa; de onde os dados vieram (servidor, arquivo, quantos
// conjuntos) fica no `title`, pra quem for diagnosticar.
let _photoStatusText = '';
function updatePhotoSourceStatus(msg) {
  _photoStatusText = msg;
  const el = document.getElementById('photos-source-status');
  if (!el) return;
  el.textContent = msg;
  el.title = lastTtlOrigin ? `origem: ${lastTtlOrigin}` : '';
}
// Contagem em palavras: "1 foto", "3.084 fotos e vídeos".
function mediaCountText(nPhotos, nClips = 0) {
  const n = nPhotos + nClips;
  const num = n.toLocaleString('pt-BR');
  if (!nClips) return `${num} ${n === 1 ? 'foto' : 'fotos'}`;
  return `${num} fotos e vídeos`;
}
// Aviso de falha em palavras de gente: o que não carregou e o que fazer. O
// detalhe técnico (status HTTP, mensagem do erro) vai pro console.
function failToast(what, err, hint) {
  console.warn(`[amora] não carregou ${what}:`, err);
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  showToast(`Não deu para carregar ${what}. `
    + (offline ? 'Você está sem conexão.' : (hint || 'Tente de novo daqui a pouco.')), 5000, 'problem');
}

// Falha de AÇÃO (apagar, abrir, gerar um arquivo): a mesma regra do failToast —
// na tela, o que não deu e o que fazer; o erro técnico fica no console.
function problemToast(doing, err, hint) {
  console.warn(`[amora] não deu para ${doing}:`, err);
  const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
  showToast(`Não deu para ${doing}. `
    + (offline ? 'Você está sem conexão.' : (hint || 'Tente de novo daqui a pouco.')), 6000, 'problem');
}

async function importPhotosLocal(file) {
  if (!file) return;
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.ttl') || file.type === 'text/turtle') {
    lastTtlText = await file.text();
    lastTtlOrigin = `local: ${file.name}`;
    const photos = buildModelFromQuads(await parseTtlToQuads(lastTtlText));
    photosFetchSeq++; // invalida qualquer loadPhotos em voo — o import vence
    buildPhotoMarkers(photos);
    setClipsFromModel();
    photosLoaded = true;
    applyPhotoVisibility();
    updatePhotoSourceStatus(`${mediaCountText(photos.length, lastModelClips.length)} no mapa, do arquivo ${file.name}.`);
    return;
  }
  if (name.endsWith('.zip') || file.type === 'application/zip') {
    const JSZip = await ensureJSZip();
    const zip = await JSZip.loadAsync(file);
    let ttlEntry = zip.file('update.ttl');
    if (!ttlEntry) {
      for (const entry of Object.values(zip.files)) {
        if (!entry.dir && entry.name.endsWith('.ttl')) { ttlEntry = entry; break; }
      }
    }
    if (!ttlEntry) throw new Error('kit sem .ttl');
    if (localKit) {
      for (const u of localKit.files.values()) try { URL.revokeObjectURL(u); } catch {}
    }
    const files = new Map();
    for (const entry of Object.values(zip.files)) {
      if (entry.dir || !entry.name.startsWith('photos/')) continue;
      files.set(entry.name, URL.createObjectURL(await entry.async('blob')));
    }
    const ttlText = await ttlEntry.async('string');
    localKit = { ttlText, files };
    lastTtlText = ttlText;
    lastTtlOrigin = `local kit: ${file.name}`;
    // Só nesta sessão — 'local' não persiste (ver setPhotoSource).
    photoSource = 'local';
    syncPhotoSourceRadios();
    const photos = buildModelFromQuads(await parseTtlToQuads(ttlText));
    photosFetchSeq++; // invalida qualquer loadPhotos em voo — o import vence
    buildPhotoMarkers(photos);
    setClipsFromModel();
    photosLoaded = true;
    applyPhotoVisibility();
    updatePhotoSourceStatus(`${mediaCountText(photos.length, lastModelClips.length)} no mapa, do arquivo neste aparelho.`);
    return;
  }
  throw new Error('o arquivo precisa ser um .zip baixado do amora (ou um .ttl)');
}

function downloadTtl() {
  if (!lastTtlText) { showToast('Carregue um catálogo primeiro.'); return; }
  const blob = new Blob([lastTtlText], { type: 'text/turtle;charset=utf-8' });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  // Dentro do toque: no celular abre a folha de compartilhar (lib/utils.js).
  saveFile(blob, `photos-${stamp}.ttl`);
}

// O kit leva as 3 variantes de TODAS as fotos com GPS (~600 × ~3,5 MB ≈ 2 GB),
// montado inteiro na memória pelo JSZip: num celular a aba morre bem antes do
// fim (e depois de minutos de 4G). No toque o botão some; no desktop pede
// confirmação com a estimativa antes de começar.
if (COARSE_POINTER) document.getElementById('photos-export-kit-btn')?.setAttribute('hidden', '');
async function downloadKit() {
  if (poolBlocksPhotos()) return;
  if (!photoMarkers.length) { showToast('Carregue um catálogo primeiro.'); return; }
  if (!lastTtlText) { showToast('TTL não disponível para o kit.'); return; }
  const n = photoMarkers.filter((m) => m._photo?.phash).length;
  if (!await confirmSheet({
    title: 'Baixar tudo para usar sem internet?',
    text: `São ${n.toLocaleString('pt-BR')} fotos em três tamanhos (cerca de ${fmtMB(n * 3.5 * 1048576)}). Demora e gasta bastante dados.`,
    confirmLabel: 'Baixar',
  })) return;
  const JSZip = await ensureJSZip();
  const zip = new JSZip();
  zip.file('update.ttl', lastTtlText);
  const photosFolder = zip.folder('photos');
  let added = 0, missing = 0;
  for (const m of photoMarkers) {
    const ph = m._photo;
    if (!ph.phash) continue;
    const folder = photosFolder.folder(ph.phash);
    // O original conserva sua extensão real (heic/heif/png; jpg por padrão);
    // large/thumb são sempre .jpg.
    for (const [variant, url, ext] of [['large', ph.file, 'jpg'], ['thumb', ph.thumb, 'jpg'], ['original', ph.full, ph.origExt || 'jpg']]) {
      if (!url) { missing++; continue; }
      try {
        const res = await fetch(url);
        if (!res.ok) { missing++; continue; }
        folder.file(`${variant}.${ext}`, await res.blob());
        added++;
      } catch { missing++; }
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
  await saveFile(blob, `phidro-kit-${stamp}.zip`);
  showToast(`Kit pronto: ${added} arquivo(s)${missing ? `, ${missing} indisponível(is)` : ''}.`);
}

// Visibilidade efetiva: camada ligada E (sem filtro OU foto do pedal filtrado).
// O filtro de PEDAL ("Filtrar imagens para esta rota") é o pedido mais
// específico e passa por cima do filtro de listas e da janela de datas: o chip
// diz "Fotos: PH 113 (87)" e o mapa tem que mostrar as 87 — com a lista Padrão
// (default) sobravam 0 no mapa. O marcador com preview aberto (aberto pela tira
// do passeio ou pela galeria mesmo fora do filtro) fica enquanto o preview durar.
// Sem créditos públicos nenhuma foto do servidor aparece (as de um .zip deste
// aparelho não gastam nuvem). Só leitura de estado: o checkbox não muda.
function photosOnHold() { return poolEmpty && photoSource !== 'local'; }
// Pra quem pede uma foto enquanto isso: o motivo e a recarga.
function poolBlocksPhotos(what = 'as fotos e os vídeos voltam') {
  if (!photosOnHold()) return false;
  poolNotice(what);
  return true;
}
function applyPhotoVisibility() {
  const hold = photosOnHold();
  for (const m of photoMarkers) {
    const ph = m._photo;
    let shouldShow;
    if (photoRideFilter) {
      shouldShow = photosVisible && !!ph.ride && ph.ride.date === photoRideFilter.date;
    } else {
      // Foto com datetime ausente é tratada como "sempre visível" (mesma
      // política que routes sem dateMs), pra não esconder fotos antigas
      // sem metadado por causa do filtro.
      let matchesDate = true;
      if (photoDateWindow && ph.datetime) {
        if (ph._t === undefined) ph._t = Date.parse(ph.datetime);
        if (Number.isFinite(ph._t)) {
          matchesDate = ph._t >= photoDateWindow.from && ph._t <= photoDateWindow.to;
        }
      }
      shouldShow = photosVisible && matchesDate && mediaMatchesFilter(ph.id, ph.lists);
    }
    if (hold) shouldShow = false;
    else if (!shouldShow && m === photoPreviewMarker) continue;
    if (shouldShow && !map.hasLayer(m)) m.addTo(map);
    else if (!shouldShow && map.hasLayer(m)) map.removeLayer(m);
  }
  applyClipMarkersVisibility();
  renderPhotoFilterChip();
  renderMediaFilterChip();
  scheduleRelax(true);
}

// Põe o marcador NO MAPA antes de abrir o popup — o Leaflet ignora calado o
// openPopup de marcador fora do mapa, e o filtro de listas (Padrão, o default),
// a janela de datas ou o filtro de pedal escondem a maioria das fotos de um
// passeio: tocar numa miniatura da tira não abria nada em ~90% dos casos.
function revealMediaMarker(marker) {
  if (!marker) return;
  if (!photosVisible) {
    photosVisible = true;
    syncLayerCheckbox('photos', true);
    applyPhotoVisibility();
  }
  if (!map.hasLayer(marker)) {
    marker.addTo(map);
    scheduleRelax(true);
  }
}

// Cada marcador de clipe carrega DUAS camadas visuais no mesmo Leaflet
// marker: o dot estático (`.photo-dot-video`) e o anel pulsante
// (`.clip-marker`, branco/verde/laranja durante a animação). Cada uma segue
// um controle diferente:
//   • dot estático  → camada "Imagens contribuídas" (photosVisible)
//   • anel pulsante → "Vídeo animado" / Animação (clipsAnimationActive)
// Por isso o Leaflet marker fica no mapa quando QUALQUER um dos dois está
// ligado; quando só a animação está ligada, escondemos o dot estático via
// CSS (`.clip-dot-hidden`) e deixamos só o anel pulsar.
function clipsAnimationActive() {
  return !!(settings.spotlight?.enabled && settings.clipsGhost?.enabled);
}
function applyClipMarkersVisibility() {
  const hold = photosOnHold();
  const animOn = clipsAnimationActive() && !poolEmpty;   // sem créditos o vídeo animado está suspenso
  for (const e of clipsMarkers) {
    if (!e) continue;
    const m = e.marker;
    // O dot estático respeita o filtro de listas; a animação (ghost-video)
    // ignora o filtro e toca todos os clipes.
    const matchesList = mediaMatchesFilter(e.clip.iri, e.clip.lists);
    const showStatic = !hold && photosVisible && (matchesList || m === photoPreviewMarker);
    const onMap = showStatic || animOn;
    if (onMap && !map.hasLayer(m)) m.addTo(map);
    else if (!onMap && map.hasLayer(m)) map.removeLayer(m);
    if (!map.hasLayer(m)) continue;
    const el = m.getElement();
    if (el) el.classList.toggle('clip-dot-hidden', !showStatic);
    // Com fotos ligadas o dot acompanha a opacidade do slider; com só a
    // animação no ar, o anel pulsa em opacidade cheia.
    m.setOpacity(showStatic ? photosOpacity : 1);
  }
  scheduleRelax(true);   // clipes entram na mesma relaxação das fotos
}

function showPhotos() {
  photosVisible = true;
  loadPhotos().then(() => {
    if (!photosVisible) return;
    applyPhotoVisibility();
    recomputeSparqlFilterIfNeeded();
    if (photoMarkers.length === 0) {
      showToast('Nenhuma imagem carregada (suba via upload_images.html)');
    }
  });
}
function hidePhotos() {
  photosVisible = false;
  applyPhotoVisibility();
}
function setPhotosOpacity(frac) {
  photosOpacity = frac;
  for (const m of photoMarkers) m.setOpacity(frac);
  // Só atenua o clipe quando o dot estático está no ar; com fotos desligadas
  // o marker existe apenas pra animação e o anel deve pulsar em opacidade cheia.
  if (photosVisible) {
    for (const e of clipsMarkers) { if (e && map.hasLayer(e.marker)) e.marker.setOpacity(frac); }
  }
}

// Liga a camada já filtrada para um pedal (usado pelo modal de rota).
function showPhotosForRide(date, label) {
  if (poolBlocksPhotos()) return;
  photoRideFilter = { date, label: label || date };
  photosVisible = true;
  const cb = document.querySelector(
    '.layer-panel .layer-row[data-id="photos"] input[type="checkbox"]',
  );
  if (cb) cb.checked = true;
  loadPhotos().then(() => applyPhotoVisibility());
}
function clearPhotoRideFilter() {
  photoRideFilter = null;
  applyPhotoVisibility();
}

// Chip flutuante mostrando o filtro de pedal ativo (✕ limpa o filtro).
function renderPhotoFilterChip() {
  let chip = document.getElementById('photo-filter-chip');
  if (!photoRideFilter || !photosVisible) {
    if (chip) chip.remove();
    return;
  }
  if (!chip) {
    chip = document.createElement('div');
    chip.id = 'photo-filter-chip';
    chip.className = 'map-chip';
    document.getElementById('map').appendChild(chip);
  }
  const n = ridePhotos(photoRideFilter.date).length;
  chip.innerHTML =
    `<span>Fotos: ${escapeHtml(photoRideFilter.label)} (${n})</span>` +
    `<button type="button" title="Ver todas as imagens">✕</button>`;
  chip.querySelector('button').onclick = clearPhotoRideFilter;
}

// ── Filtro de mídias por listas (álbuns) / SPARQL ──────────────────────────
function mediaFilterSummary() {
  if (mediaFilter.mode === 'all') return 'Todas';
  if (mediaFilter.mode === 'sparql') return 'SPARQL';
  const names = [...mediaFilter.lists].map(
    (l) => listCatalog.get(l)?.name || l.split(/[/#]/).pop());
  if (!names.length) return 'nenhuma lista';
  if (!pickerHasKnownList()) return 'Todas';
  if (names.length <= 2) return names.join(', ');
  return `${names.length} listas`;
}

// O gatilho do filtro é o botão de funil na linha "Imagens contribuídas" do
// painel de camadas (não há mais chip flutuante no mapa). Estados do botão:
//   • popover aberto            → laranja (accent), via aria-expanded
//   • filtro customizado fechado → azul-ciano (.is-custom)  (≠ Padrão/Todas)
//   • Padrão / Todas / fechado   → sem destaque
function updateMediaFilterButton() {
  const btn = document.querySelector('.layer-filter-toggle');
  if (!btn) return;
  const open = !!document.getElementById('media-filter-pop');
  const custom = photosVisible && !mediaFilterIsDefault();
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.classList.toggle('is-custom', !open && custom);
  btn.title = (open || custom)
    ? `Filtro de imagens: ${mediaFilterSummary()} — clique pra ajustar`
    : 'Filtrar imagens/vídeos por lista ou SPARQL';
}
// Chamado em mudanças de filtro/visibilidade (mantém o nome pros callers).
function renderMediaFilterChip() {
  if (!photosVisible) closeMediaFilterPopover();
  updateMediaFilterButton();
}

function toggleMediaFilterPopover() {
  const pop = document.getElementById('media-filter-pop');
  if (pop) closeMediaFilterPopover();
  else openMediaFilterPopover();
}
function closeMediaFilterPopover() {
  const pop = document.getElementById('media-filter-pop');
  if (!pop) return;
  if (pop._cleanup) pop._cleanup();
  pop.remove();
  updateMediaFilterButton();   // tira o laranja de "aberto"
}

function openMediaFilterPopover() {
  closeMediaFilterPopover();
  const pop = document.createElement('div');
  pop.id = 'media-filter-pop';
  pop.className = 'media-filter-pop';
  const isAll = mediaFilter.mode === 'all';
  const isSparql = mediaFilter.mode === 'sparql';
  const lists = [...listCatalog.entries()]
    .sort((a, b) => (a[1].name || '').localeCompare(b[1].name || '', 'pt'));
  const rows = lists.length
    ? lists.map(([iri, o]) =>
        `<label class="mf-row"><input type="checkbox" class="mf-list" value="${escapeHtml(iri)}"` +
        `${mediaFilter.lists.has(iri) ? ' checked' : ''}${isAll || isSparql ? ' disabled' : ''}>` +
        `<span>${escapeHtml(o.name || iri.split(/[/#]/).pop())}</span></label>`).join('')
    : '<div class="mf-empty">Nenhuma lista ainda. Suba imagens com listas ou rode a migração da Padrão.</div>';
  // Rascunho da consulta (ainda não aplicada) sobrevive a fechar e reabrir.
  const defaultQuery = _sparqlDraft ?? (mediaFilter.query
    || (window.PhidroMediaQuery
        ? window.PhidroMediaQuery.listMembershipQuery(PADRAO_LIST_IRI)
        : `SELECT ?m WHERE { ?m <${SCHEMA}isPartOf> <${PADRAO_LIST_IRI}> }`));
  // autocapitalize/autocorrect off: o iOS capitalizava o começo de cada linha
  // (`schema:` → `Schema:`, prefixo inexistente) e "corrigia" os termos.
  pop.innerHTML =
    `<div class="mf-head">Filtro de imagens<button type="button" class="mf-close" title="Fechar">✕</button></div>` +
    `<label class="mf-row mf-todas"><input type="checkbox" id="mf-all"${isAll ? ' checked' : ''}>` +
    `<span><b>Todas</b> (ignora listas)</span></label>` +
    `<div class="mf-lists">${rows}</div>` +
    `<details class="mf-adv"${isSparql || _sparqlDraft != null ? ' open' : ''}><summary>Avançado (SPARQL)</summary>` +
    `<textarea id="mf-sparql" rows="6" spellcheck="false" autocapitalize="off" autocorrect="off" autocomplete="off">${escapeHtml(defaultQuery)}</textarea>` +
    `<div class="mf-adv-actions"><button type="button" id="mf-run" class="mf-btn">Aplicar consulta</button></div>` +
    `<div id="mf-err" class="mf-err"></div></details>`;
  document.body.appendChild(pop);
  L.DomEvent.disableClickPropagation(pop);
  L.DomEvent.disableScrollPropagation(pop);
  const sparqlBox = pop.querySelector('#mf-sparql');
  sparqlBox.addEventListener('input', () => { _sparqlDraft = sparqlBox.value; });

  // Fecha ao clicar fora (captura no pointerdown → pega mesmo com o
  // disableClickPropagation) ou com Esc. O setTimeout evita fechar no próprio
  // clique de abertura. Com a consulta em edição, o 1º toque fora só baixa o
  // teclado (no iPhone o textarea não tem outro jeito de sair) — fechar ali
  // jogava fora o que foi digitado.
  const onDocPointer = (e) => {
    if (pop.contains(e.target) || e.target.closest?.('.layer-filter-toggle')) return;
    if (COARSE_POINTER && document.activeElement === sparqlBox) { sparqlBox.blur(); return; }
    closeMediaFilterPopover();
  };
  const onKey = (e) => { if (e.key === 'Escape') closeMediaFilterPopover(); };
  pop._cleanup = () => {
    document.removeEventListener('pointerdown', onDocPointer, true);
    document.removeEventListener('keydown', onKey);
  };
  setTimeout(() => document.addEventListener('pointerdown', onDocPointer, true), 0);
  document.addEventListener('keydown', onKey);

  pop.querySelector('.mf-close').onclick = closeMediaFilterPopover;
  pop.querySelector('#mf-all').onchange = (e) => {
    if (e.target.checked) applyMediaFilter({ mode: 'all' });
    else applyMediaFilter({ mode: 'picker' });
    openMediaFilterPopover();   // re-render (habilita/desabilita rows)
  };
  pop.querySelectorAll('.mf-list').forEach((cb) => {
    cb.onchange = () => {
      const sel = new Set([...pop.querySelectorAll('.mf-list:checked')].map((c) => c.value));
      applyMediaFilter({ mode: 'picker', lists: sel });
    };
  });
  pop.querySelector('#mf-run').onclick = () => {
    const q = sparqlBox.value.trim();
    _sparqlDraft = null;   // aplicada: vira o mediaFilter.query
    applyMediaFilter({ mode: 'sparql', query: q });
  };
  updateMediaFilterButton();   // acende o laranja de "aberto"
}
let _sparqlDraft = null;   // texto do SPARQL digitado e ainda não aplicado

// Aplica uma mudança de estado do filtro: persiste, recomputa (async no modo
// SPARQL) e reprojeta a visibilidade das mídias.
function applyMediaFilter(patch) {
  if (patch.mode) mediaFilter.mode = patch.mode;
  if (patch.lists) mediaFilter.lists = patch.lists;
  if (patch.query != null) mediaFilter.query = patch.query;
  saveMediaFilter();
  const errBox = document.getElementById('mf-err');
  if (errBox) errBox.textContent = '';
  if (mediaFilter.mode === 'sparql') {
    if (!window.PhidroMediaQuery || !lastTtlText) {
      if (errBox) errBox.textContent = 'Carregue as imagens primeiro (ligue a camada).';
      return;
    }
    if (errBox) errBox.textContent = 'Consultando…';
    ensureMediaStore()
      .then((store) => {
        if (!store) throw new Error('catálogo indisponível');
        return window.PhidroMediaQuery.queryMediaIris(store, mediaFilter.query);
      })
      .then((set) => {
        mediaFilterResultSet = set;
        if (errBox) errBox.textContent = `${set.size} mídia(s) no mapa.`;
        applyPhotoVisibility();
        renderMediaFilterChip();
      })
      .catch((e) => {
        mediaFilterResultSet = new Set();
        if (errBox) errBox.textContent = 'Erro na consulta: ' + (e.message || e);
        applyPhotoVisibility();
      });
    return;
  }
  mediaFilterResultSet = null;
  applyPhotoVisibility();
  renderMediaFilterChip();
}

// Recomputa o result-set do modo SPARQL depois que as mídias carregam (boot com
// filtro SPARQL persistido, ou reload após mutação). No-op nos outros modos.
function recomputeSparqlFilterIfNeeded() {
  if (mediaFilter.mode !== 'sparql') return;
  if (!window.PhidroMediaQuery || !lastTtlText) return;
  ensureMediaStore()
    .then((store) => {
      if (!store) throw new Error('catálogo indisponível');
      return window.PhidroMediaQuery.queryMediaIris(store, mediaFilter.query);
    })
    .then((set) => { mediaFilterResultSet = set; applyPhotoVisibility(); })
    .catch((e) => {
      console.warn('[media-filter] SPARQL:', e.message || e);
      mediaFilterResultSet = new Set(); applyPhotoVisibility();
    });
}

// ── Editor de listas por mídia (popup do mapa) ─────────────────────────────
function slugifyList(name) {
  return (name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'lista';
}
function ttlEscapeStr(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

// Persiste a nova lista de listas de UMA mídia via /update-image|/update-video
// (mode=patch, remove=schema:isPartOf → substitui o pertencimento inteiro).
async function saveMediaLists(kind, hash, listIris, pendingNew) {
  let ttl = '@prefix schema: <https://schema.org/> .\n';
  const mediaIri = MED_NS + hash;   // IRI opaco (tipo é a classe)
  if (listIris.length) {
    ttl += `<${mediaIri}> schema:isPartOf ${listIris.map((i) => '<' + i + '>').join(', ')} .\n`;
  }
  for (const nl of (pendingNew || [])) {
    if (listIris.includes(nl.iri)) {
      ttl += `<${nl.iri}> a schema:Collection ; schema:name "${ttlEscapeStr(nl.name)}" .\n`;
    }
  }
  const fd = new FormData();
  fd.append('ttl', ttl);
  fd.append('remove', 'schema:isPartOf');
  const url = (kind === 'image' ? './update-image/' : './update-video/') + encodeURIComponent(hash);
  const res = await fetch(url, { method: 'POST', body: fd });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = await res.json(); msg = (j.details && j.details.join('; ')) || j.error || msg; } catch (e) {}
    throw new Error(msg);
  }
  return res.json();
}

// Fecha o editor ESCONDENDO antes de remover: o controlador de acessibilidade
// dos modais reage ao atributo `hidden` — um remove() direto deixava o modal
// na pilha dele e o fundo (mapa, barra, popups) inerte até recarregar a página.
function closeMediaListsEditor() {
  const modal = document.getElementById('media-lists-editor');
  if (!modal) return;
  modal.hidden = true;
  modal.remove();
}

function openMediaListsEditor(kind, hash, currentLists) {
  closeMediaListsEditor();
  const modal = document.createElement('div');
  modal.id = 'media-lists-editor';
  modal.className = 'modal media-lists-modal';
  const cur = new Set(currentLists || []);
  const lists = [...listCatalog.entries()]
    .sort((a, b) => (a[1].name || '').localeCompare(b[1].name || '', 'pt'));
  const rows = lists.length
    ? lists.map(([li, o]) =>
        `<label class="mle-row"><input type="checkbox" class="mle-list" value="${escapeHtml(li)}"` +
        `${cur.has(li) ? ' checked' : ''}><span>${escapeHtml(o.name || li.split(/[/#]/).pop())}</span></label>`).join('')
    : '<div class="mle-empty">Nenhuma lista ainda — crie uma abaixo.</div>';
  modal.innerHTML =
    `<div class="modal-content media-lists-content">` +
    `<header><h3>Listas da mídia</h3><button class="close" title="Fechar" aria-label="Fechar">✕</button></header>` +
    `<div class="mle-lists">${rows}</div>` +
    `<div class="mle-new"><input type="text" id="mle-newname" placeholder="Nova lista (álbum)…" maxlength="60" enterkeyhint="done" autocomplete="off">` +
    `<button type="button" id="mle-add" class="mle-btn">+ criar</button></div>` +
    `<div class="mle-actions"><button type="button" id="mle-save" class="mle-save">Salvar</button></div>` +
    `<div id="mle-err" class="mle-err"></div></div>`;
  const close = closeMediaListsEditor;
  // Bolinha de fechar visível (o ✕ do cabeçalho é display:none como nos outros
  // modais) — antes o único jeito de sair era tocar fora.
  modal.querySelector('.media-lists-content').prepend(makeCloseDot(close));
  document.body.appendChild(modal);
  modal.hidden = false;
  modal.querySelector('.close').onclick = close;
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  const pendingNew = [];
  const inp = modal.querySelector('#mle-newname');
  // Cria (ou marca, se já existe) a lista digitada. Usado pelo "+ criar", pelo
  // Enter do campo e pelo Salvar — antes o Salvar ignorava o nome digitado sem
  // "+ criar" e ainda mostrava "Listas atualizadas".
  const addTyped = () => {
    const nm = inp.value.trim();
    if (!nm) return;
    const li = LST_NS + slugifyList(nm);
    const existing = [...modal.querySelectorAll('.mle-list')].find((c) => c.value === li);
    if (existing) {
      existing.checked = true;
    } else {
      pendingNew.push({ iri: li, name: nm });
      const lab = document.createElement('label');
      lab.className = 'mle-row';
      lab.innerHTML = `<input type="checkbox" class="mle-list" value="${escapeHtml(li)}" checked>` +
        `<span>${escapeHtml(nm)} <em>(nova)</em></span>`;
      modal.querySelector('.mle-empty')?.remove();
      modal.querySelector('.mle-lists').appendChild(lab);
    }
    inp.value = '';
  };
  modal.querySelector('#mle-add').onclick = addTyped;
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); addTyped(); }
  });
  const saveBtn = modal.querySelector('#mle-save');
  saveBtn.onclick = async () => {
    addTyped();
    const chosen = [...modal.querySelectorAll('.mle-list:checked')].map((c) => c.value);
    const errBox = modal.querySelector('#mle-err');
    errBox.textContent = 'Salvando…';
    saveBtn.disabled = true;
    try {
      await saveMediaLists(kind, hash, chosen, pendingNew);
      close();
      showToast('Listas atualizadas.');
      if (kind === 'image') reloadPhotos();
      else { clipsCatalog = null; loadClipsCatalog(); }
    } catch (e) {
      errBox.textContent = 'Erro: ' + (e.message || e);
      saveBtn.disabled = false;
    }
  };
}

// Miniatura da tira do passeio: SEMPRE o thumb (256 px) com decode assíncrono e
// caixa explícita. Era o large.jpg (2400×1800): o WebKit decodifica em tamanho
// cheio o que está visível (sem subamostrar abaixo de 5 MP, ~17 MB cada) e o
// sheet mostra 28–40 tiles de uma vez — um passeio grande (PH 113, 87 fotos)
// passava de meio GB e o Safari do iPhone matava a aba. O large fica pro
// popup/visualizador. Mesma regra da galeria (imagens.html, wantLargeTiles).
// Nome acessível (VoiceOver) de uma mídia: "Foto · PH 113: Jurubatuba… ·
// 25/09/2026 · por Dandan". Sem ele as ~65 bolinhas do mapa eram lidas como
// "botão" (sem nome) antes de qualquer controle, e as miniaturas pelo hash.
// `ride: false` omite o passeio (na tira do próprio passeio ele é redundante).
function mediaA11yLabel(kind, m, { ride = true } = {}) {
  const parts = [kind === 'video' ? 'Vídeo' : 'Foto'];
  if (ride) {
    const r = m.ride || (m.tourIri ? tourCatalog.get(m.tourIri) : null);
    const code = r?.code || null;
    const name = r?.name || r?.title || null;
    if (code || name) parts.push(code && name ? `${code}: ${name}` : (code || name));
  }
  if (m.datetime) {
    const d = new Date(m.datetime);
    if (!isNaN(d)) parts.push(m.dateOnly ? fmtMediaWhen(m)
      : ride ? fmtDateShort(m.datetime, { time: false })
      : fmtDateShort(m.datetime));
  }
  if (m.authors?.length) parts.push(`por ${m.authors.join(', ')}`);
  return parts.join(' · ');
}
function makeStripThumb(src, alt) {
  const img = document.createElement('img');
  img.width = 72;
  img.height = 72;
  img.decoding = 'async';
  img.loading = 'lazy';
  img.src = src;
  img.alt = alt;
  img.title = 'Ver no mapa';
  return img;
}
// Fecha o modal, põe o marcador no mapa (o filtro pode tê-lo escondido) e
// abre o preview nele.
function openStripMarker(marker) {
  if (poolBlocksPhotos()) return;
  closeRouteModal();
  revealMediaMarker(marker);
  map.setView(marker.getLatLng(), Math.max(map.getZoom(), 15));
  marker.openPopup();
}

// Tira de miniaturas das fotos do pedal, exibida no modal da rota.
// `_routePhotosReq`: com o catálogo ainda carregando (boot lento no 4G), fechar
// um passeio e abrir outro despejava a tira do ANTERIOR no modal do novo.
let _routePhotosReq = 0;
let _routePhotosEntry = null;   // o passeio da folha aberta: o applyPool refaz a tira dele
function renderRoutePhotos(entry) {
  const box = document.getElementById('route-modal-photos');
  box.innerHTML = '';
  const req = ++_routePhotosReq;
  _routePhotosEntry = entry;
  if (!entry.date) return;
  if (photosOnHold()) {
    const wait = document.createElement('p');
    wait.className = 'ride-photos-empty';
    wait.innerHTML = 'Fotos e vídeos em pausa: falta verba na Abirutolândia. ' +
      '<button type="button" class="linkbtn">Recarregar com Pix</button>';
    window.Creditos?.link?.(wait);
    wait.querySelector('button').addEventListener('click', () => creditos?.open());
    box.appendChild(wait);
    return;
  }
  const label = entry.number?.value
    ? `${entry.number.source} ${entry.number.value}`
    : buildLabel(entry);
  // Fotos e clipes saem da mesma carga do catálogo (loadPhotos): primeiro a
  // tira de fotos, depois a de vídeos (se houver).
  loadPhotos().then(() => {
    if (req !== _routePhotosReq) return;   // outro passeio abriu (ou o modal fechou)
    const nPhotos = renderRoutePhotoStrip(box, entry, label);
    const nClips = renderRouteClipStrip(box, entry);
    if (!nPhotos && !nClips) {
      // Estado vazio com convite — a folha sem fotos era só um buraco.
      const empty = document.createElement('p');
      empty.className = 'ride-photos-empty';
      empty.innerHTML = 'Nenhuma foto deste passeio ainda. ' +
        '<button type="button" class="linkbtn">Manda a sua?</button>';
      empty.querySelector('button').addEventListener('click', () => openUploadModal('subir'));
      box.appendChild(empty);
    }
  });
}
function renderRouteClipStrip(box, entry) {
  const cms = rideClips(entry.date, entry.tourIri);
  if (!cms.length) return 0;
  const head = document.createElement('div');
  head.className = 'route-photos-head';
  const count = document.createElement('span');
  count.textContent = `${cms.length} ${cms.length > 1 ? 'vídeos' : 'vídeo'}`;
  head.appendChild(count);
  const strip = document.createElement('div');
  strip.className = 'route-photos-strip';
  for (const { clip, marker } of cms) {
    const wrap = document.createElement('div');
    wrap.className = 'route-clip';
    const img = makeStripThumb(
      clip.thumb ? CLIPS_DIR + clip.thumb.split('/').map(encodeURIComponent).join('/') : '',
      mediaA11yLabel('video', clip, { ride: false }));
    img.addEventListener('click', () => openStripMarker(marker));
    wrap.appendChild(img);
    strip.appendChild(wrap);
  }
  box.appendChild(head);
  box.appendChild(strip);
  return cms.length;
}
function renderRoutePhotoStrip(box, entry, label) {
  const ms = ridePhotos(entry.date);
  if (ms.length === 0) return 0;
  const head = document.createElement('div');
  head.className = 'route-photos-head';
  const count = document.createElement('span');
  count.textContent = `${ms.length} ${ms.length > 1 ? 'fotos' : 'foto'}`;
  head.appendChild(count);
  // Download em lote (todas as fotos do passeio num .zip): um botão só, que
  // pergunta o tamanho num menu — eram dois links disputando o cabeçalho.
  const dlBtn = document.createElement('button');
  dlBtn.type = 'button'; dlBtn.className = 'linkbtn route-photos-dl';
  dlBtn.textContent = 'Baixar todas';
  dlBtn.addEventListener('click', () => {
    if (_bulkDl?.btn === dlBtn) { _bulkDl.ctrl.abort(); return; }   // 2º toque = cancelar
    openActionMenu(dlBtn, [
      { icon: 'download', label: 'Tamanho de tela', hint: 'Mais leve — bom pra compartilhar',
        onSelect: () => bulkDownloadPhotos(ms.map((m) => m._photo), 'large', label, dlBtn) },
      { icon: 'download', label: 'Originais', hint: 'Como saíram da câmera',
        onSelect: () => bulkDownloadPhotos(ms.map((m) => m._photo), 'original', label, dlBtn) },
    ]);
  });
  head.appendChild(dlBtn);
  const strip = document.createElement('div');
  strip.className = 'route-photos-strip';
  for (const m of ms) {
    const img = makeStripThumb(m._photo.thumb || m._photo.file, mediaA11yLabel('photo', m._photo, { ride: false }));
    // Só abre a foto no mapa — SEM filtrar (era um efeito colateral
    // surpreendente do clique; filtrar agora é explícito, via o botão
    // "Fotos no mapa" da folha).
    img.addEventListener('click', () => openStripMarker(m));
    strip.appendChild(img);
  }
  box.appendChild(head);
  box.appendChild(strip);
  return ms.length;
}

// Baixa todas as fotos de um pedal num .zip (variant = 'original' | 'large').
// Antes de começar mostra o TAMANHO e pede confirmação (os originais de um
// passeio grande passam de 100 MB — era no 4G, sem aviso); o botão vira
// progresso e um 2º toque cancela. O .zip sai de buildStoreZip, sem as cópias
// do JSZip (que lia cada arquivo pra ArrayBuffer, concatenava tudo e copiava
// de novo no Blob: ~3× o tamanho no processo da aba — no iPhone, jetsam). Em
// caso de erro num arquivo, segue baixando os outros — o .zip sai com o que
// conseguiu.
const BULK_DL_TOUCH_WARN_BYTES = 80 * 1048576;
let _bulkDl = null;   // { ctrl, btn } do download em andamento
function fmtMB(bytes) {
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1).replace('.', ',')} GB`;
  return `${(bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0).replace('.', ',')} MB`;
}
async function bulkDownloadPhotos(photos, variant, label, btn) {
  if (!photos || !photos.length) return;
  if (_bulkDl) {
    if (_bulkDl.btn === btn) _bulkDl.ctrl.abort();   // 2º toque = cancelar
    else showToast('Já tem um download de imagens em andamento.');
    return;
  }
  const ctrl = new AbortController();
  _bulkDl = { ctrl, btn };
  const origLabel = btn?.textContent;
  const setLabel = (t) => { if (btn) btn.textContent = t; };
  const aborted = () => ctrl.signal.aborted;
  try {
    const urls = photos.map((ph) => (variant === 'original' ? ph.full : ph.file));
    // 1) Tamanho: HEAD em paralelo (≤ 6 s); o que não responder entra pela média.
    setLabel('Calculando tamanho…');
    const headCtrl = new AbortController();
    const onAbort = () => headCtrl.abort();
    ctrl.signal.addEventListener('abort', onAbort);
    const headTimer = setTimeout(() => headCtrl.abort(), 6000);
    const sizes = await mapConcurrent(urls, 6, async (u) => {
      if (!u || headCtrl.signal.aborted) return null;
      try {
        const r = await fetch(u, { method: 'HEAD', signal: headCtrl.signal });
        const n = r.ok ? Number(r.headers.get('content-length')) : NaN;
        return n > 0 ? n : null;
      } catch (_) { return null; }
    });
    clearTimeout(headTimer);
    ctrl.signal.removeEventListener('abort', onAbort);
    if (aborted()) throw new DOMException('cancelado', 'AbortError');
    const known = sizes.filter((n) => n > 0);
    const avg = known.length
      ? known.reduce((a, b) => a + b, 0) / known.length
      : (variant === 'original' ? 3 * 1048576 : 0.45 * 1048576);
    const total = sizes.reduce((a, n) => a + (n > 0 ? n : avg), 0);
    const what = variant === 'original' ? 'originais' : 'imagens grandes';
    let msg = `Vem num arquivo .zip de ${known.length === sizes.length ? '' : 'cerca de '}${fmtMB(total)}.`;
    if (COARSE_POINTER && total > BULK_DL_TOUCH_WARN_BYTES) {
      msg += ' No celular, um arquivo desse tamanho gasta muitos dados e pode travar a aba.'
        + (variant === 'original' ? ' "Tamanho de tela" é bem mais leve.' : '');
    }
    if (!await confirmSheet({ title: `Baixar ${photos.length} ${what}?`, text: msg, confirmLabel: 'Baixar' })) return;

    // 2) Download, um por vez (o CRC lê os bytes de UM arquivo e solta).
    const entries = [];
    const usedNames = new Set();
    let ok = 0, fail = 0, bytes = 0;
    if (btn) btn.title = 'Toque de novo pra cancelar';
    for (let i = 0; i < photos.length; i++) {
      if (aborted()) throw new DOMException('cancelado', 'AbortError');
      const ph = photos[i];
      const url = urls[i];
      if (!url) { fail++; continue; }
      setLabel(`Baixando ${i + 1}/${photos.length} (${fmtMB(bytes)}) ✕`);
      try {
        const r = await fetch(url, { signal: ctrl.signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const blob = await r.blob();
        const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
        entries.push({ name: zipEntryName(ph, url, blob, usedNames), blob, crc });
        bytes += blob.size;
        ok++;
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        console.warn(`[bulk-dl] ${url}: ${e.message}`);
        fail++;
      }
    }
    if (!ok) { showToast('Não deu para baixar nenhum arquivo. Confira a conexão e tente de novo.', 5000, 'problem'); return; }
    setLabel('Montando .zip…');
    const out = buildStoreZip(entries);
    const safe = (label || 'pedal').replace(/[\\/:*?"<>|\s]+/g, '_');
    const fname = `${safe}_${variant}.zip`;
    const summary = `${ok} ${ok > 1 ? 'imagens compactadas' : 'imagem compactada'} (${fmtMB(bytes)})${fail ? ` · ${fail} com erro` : ''}`;
    // No celular o .zip fica pronto muito depois do toque, e o WebKit só abre
    // a folha de compartilhar DENTRO de um toque (~5 s de ativação): sem ela o
    // saveFile cairia no download direto (Arquivos → Downloads, sem WhatsApp,
    // AirDrop…). Um 2º toque em "💾 Salvar .zip" abre a folha.
    if (needsShareTap(out, fname, 'application/zip')) {
      showActionToast({
        id: 'zip',
        text: `${summary}.`,
        action: '💾 Salvar .zip',
        onAction: () => {
          hideActionToast('zip');
          saveFile(out, fname, { type: 'application/zip' });   // síncrono no toque
        },
      });
      return;
    }
    const r = await saveFile(out, fname, { type: 'application/zip' });
    if (r === 'cancelled') return;
    showToast(summary);
  } catch (e) {
    if (e.name === 'AbortError') showToast('Download cancelado.');
    else { console.warn('[bulk-dl] falhou:', e); showToast('Não deu para terminar o download. Tente de novo.', 5000, 'problem'); }
  } finally {
    _bulkDl = null;
    if (btn) { btn.textContent = origLabel; btn.title = ''; }
  }
}
// Arquivo que ficou pronto DEPOIS do toque e que o saveFile mandaria pra folha
// de compartilhar (toque ou shell nativo, share de arquivos) — mas a ativação
// do toque já expirou: precisa de um 2º toque.
function needsShareTap(blob, fname, type) {
  const native = !!window.Capacitor?.isNativePlatform?.();
  if (!(COARSE_POINTER || native) || typeof navigator.share !== 'function' || typeof File !== 'function') return false;
  if (navigator.userActivation?.isActive) return false;
  try { return !navigator.canShare || navigator.canShare({ files: [new File([blob], fname, { type })] }); }
  catch (_) { return false; }
}
// Nome da entrada no .zip: `orig` (título dcterms), senão o phash, senão o fim
// da URL; sem caracteres proibidos, com extensão, e ÚNICO — duas fotos com o
// mesmo IMG_0001.JPG (celulares diferentes) viravam uma só.
function zipEntryName(ph, url, blob, used) {
  let name = (ph.orig || (ph.phash ? `image_${ph.phash}` : '')) || url.split('/').pop();
  name = name.replace(/[\\/:*?"<>|]+/g, '_');
  if (!/\.[a-z0-9]{1,5}$/i.test(name)) {
    const ext = (blob.type.split('/')[1] || 'jpg').replace('jpeg', 'jpg');
    name = `${name}.${ext}`;
  }
  let out = name;
  for (let k = 2; used.has(out.toLowerCase()); k++) out = name.replace(/(\.[^.]*)?$/, `-${k}$1`);
  used.add(out.toLowerCase());
  return out;
}

// .zip STORE (sem compressão — JPEG não comprime) montado como Blob de
// pedaços: cabeçalhos pequenos + os próprios Blobs baixados, sem copiar os
// dados (o Blob final só referencia as partes). Formato ZIP clássico (sem
// ZIP64: até 4 GB / 65535 arquivos — um passeio fica muito abaixo), nomes em
// UTF-8 (bit 11).
let _crcTable = null;
function crc32(bytes) {
  if (!_crcTable) {
    _crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      _crcTable[n] = c >>> 0;
    }
  }
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = _crcTable[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function buildStoreZip(entries /* [{ name, blob, crc }] */) {
  const enc = new TextEncoder();
  const now = new Date();
  const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const dosDate = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const size = e.blob.size;
    const lh = new DataView(new ArrayBuffer(30));   // cabeçalho local
    lh.setUint32(0, 0x04034b50, true);
    lh.setUint16(4, 20, true);          // versão mínima pra extrair
    lh.setUint16(6, 0x0800, true);      // nome em UTF-8
    lh.setUint16(8, 0, true);           // STORE
    lh.setUint16(10, dosTime, true);
    lh.setUint16(12, dosDate, true);
    lh.setUint32(14, e.crc, true);
    lh.setUint32(18, size, true);
    lh.setUint32(22, size, true);
    lh.setUint16(26, name.length, true);
    lh.setUint16(28, 0, true);
    parts.push(lh.buffer, name, e.blob);
    const ch = new DataView(new ArrayBuffer(46));   // entrada do diretório central
    ch.setUint32(0, 0x02014b50, true);
    ch.setUint16(4, 20, true);
    ch.setUint16(6, 20, true);
    ch.setUint16(8, 0x0800, true);
    ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true);
    ch.setUint16(14, dosDate, true);
    ch.setUint32(16, e.crc, true);
    ch.setUint32(20, size, true);
    ch.setUint32(24, size, true);
    ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);     // (extra/comentário/atributos = 0)
    central.push(ch.buffer, name);
    offset += 30 + name.length + size;
  }
  if (offset > 0xFFFFFFFF || entries.length > 0xFFFF) throw new Error('grande demais pra um .zip');
  const cdSize = central.reduce((a, p) => a + p.byteLength, 0);
  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true);
  eocd.setUint16(8, entries.length, true);
  eocd.setUint16(10, entries.length, true);
  eocd.setUint32(12, cdSize, true);
  eocd.setUint32(16, offset, true);
  return new Blob([...parts, ...central, eocd.buffer], { type: 'application/zip' });
}

// ─── Scripts sob demanda ─────────────────────────────────────────────────────
const JSZIP_URL =
  'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js';

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`falha ao carregar ${src}`));
    document.head.appendChild(s);
  });
}
async function ensureJSZip() {
  if (!window.JSZip) await loadScript(JSZIP_URL);
  return window.JSZip;
}
// ─── Estado dos formulários embutidos (contrato phidro-form-state) ─────────
// Os forms que rodam nas folhas (subir.html, upload_images.html,
// upload_tour.html) avisam o app a cada mudança — e uma vez no load — com
// { type: 'phidro-form-state', busy, dirty, label }: `busy` = trabalho em
// andamento que se perderia (envios, transcodificações, fila), `dirty` = entrada
// ainda não enviada, `label` = o que se perderia ("3 imagens ainda enviando").
// `keepsOnClose` (opcional) = o form guarda tudo quando a folha fecha (o
// upload_images.html mantém os cards e o lote segue): fechar não pergunta.
// O app NÃO fecha nem navega um form com pendência sem perguntar, e nunca
// limpa/apaga um que está ocupado. O aviso vale só pro DOCUMENTO que o mandou:
// se o iframe navegou depois (outra página, ou src=''), o estado é velho.
const _formStates = new Map();   // <iframe> → { doc, busy, dirty, label }
function _noteFormState(e) {
  const f = [uploadIframe, tourIframe, censoIframe].find((x) => x && x.contentWindow === e.source);
  if (!f) return;
  let doc = null;
  try { doc = e.source.document; } catch (_) {}
  _formStates.set(f, {
    doc,
    busy: !!e.data.busy,
    dirty: !!e.data.dirty,
    keepsOnClose: !!e.data.keepsOnClose,
    label: String(e.data.label || '').slice(0, 160),
  });
}
// Pendência atual do form no iframe `f` ({busy, dirty, label}) — ou null.
function formPending(f) {
  const s = f && _formStates.get(f);
  if (!s || !(s.busy || s.dirty)) return null;
  let doc = null;
  try { doc = f.contentDocument; } catch (_) {}
  return doc && doc === s.doc ? s : null;
}
function _formPendingLabel(s) {
  return s.label || (s.busy ? 'Envio em andamento' : 'Há dados ainda não enviados');
}
// Antes de FECHAR a folha. Form que guarda tudo ao fechar (keepsOnClose):
// fecha sem perguntar — reabrir mostra os cards. Ocupado: fechar só esconde —
// o que está em andamento segue em segundo plano (e as fotos aparecem no mapa
// quando chegam). Só com entrada não enviada: fechar descarta.
function confirmFormClose(f) {
  const s = formPending(f);
  if (!s || s.keepsOnClose) return true;
  return window.confirm(s.busy
    ? `${_formPendingLabel(s)}.\n\nFechar a janela? O que está em andamento continua em segundo plano.`
    : `${_formPendingLabel(s)}.\n\nFechar e descartar o que não foi enviado?`);
}
// Antes de NAVEGAR o iframe pra outra página (trocar de form, abrir o editor).
function confirmFormNavigate(f) {
  const s = formPending(f);
  if (!s) return true;
  return window.confirm(s.busy
    ? `${_formPendingLabel(s)}.\n\nSair deste formulário cancela o que falta enviar. Continuar?`
    : `${_formPendingLabel(s)}.\n\nSair deste formulário descarta o que não foi enviado. Continuar?`);
}
// Fechar pela bolinha / Esc passa por aqui (ver makeCloseDot mais abaixo):
// modal → função que fecha com a limpeza e as perguntas certas.
const _modalClosers = new WeakMap();
// Toque: o toque na faixa acima de uma folha de FORMULÁRIO não fecha — era o
// gesto de esconder o teclado e apagava o formulário inteiro. Fecha pela
// bolinha. No desktop, clicar fora fecha (perguntando se há pendência).
// Envios que terminam com a folha FECHADA (lote em segundo plano, ou um save
// feito pelo Censo) também atualizam o mapa — antes só o próximo fechar-a-
// folha recarregava. Com debounce: um lote de 30 fotos vira um reload só.
let _bgReloadTimer = 0;
function scheduleBackgroundReload() {
  clearTimeout(_bgReloadTimer);
  _bgReloadTimer = setTimeout(() => {
    let reload = false;
    if (_uploadDirty && uploadModal?.hidden) { _uploadDirty = false; reload = true; }
    if (_tourDirty && tourModal?.hidden) { _tourDirty = false; reload = true; }
    if (reload) reloadPhotos();
  }, 2000);
}

// "Enviar imagens" abre o upload_images.html dentro de um iframe modal:
// isola o estado da página (CDN imports, Tom Select, etc.) e devolve um
// uploadModal limpo a cada abertura.
const uploadModal      = document.getElementById('upload-modal');
const uploadIframe     = document.getElementById('upload-iframe');
let _uploadDirty = false;   // o form avisou (phidro-media-changed) que salvou/editou algo
// `page` escolhe o form dentro do MESMO iframe/modal: o completo
// (upload_images.html, default — menu Ações; com ?edit=<iri> é o ✎ Editar dos
// popups) ou o simplificado (`subir`, botão 📤 da barra). Os dois avisam o app
// por postMessage (phidro-media-changed), então o reload ao fechar é o mesmo.
function openUploadModal(page = 'upload_images.html') {
  if (!uploadModal) return;
  // Créditos públicos esgotados: nada de envio novo (armazenar e converter
  // mídia é o que mais gasta). O ✎ Editar (?edit=) passa: só mexe na ficha, os
  // arquivos não são reenviados. Form com lote em curso ou cards guardados
  // (fechado sem descartar) também: reabrir é o único jeito de voltar a eles.
  if (!/[?&]edit=/.test(page) && !formPending(uploadIframe) && poolBlocksSending()) return;
  closeOtherMobileDialogs('upload');
  // Lazy-load: só navega o iframe quando a página pedida não é a que ele JÁ
  // mostra (senão mantém o estado do form). Compara com a página DE FATO
  // carregada (contentWindow.location, como o Censo), não com o atributo src:
  // o /subir navega por dentro (✎ editar → upload_images.html?edit=…) e o
  // atributo ficava velho — o 📤 seguia abrindo o form completo. Sem query
  // vale só o caminho; com query (✎ Editar), a URL inteira.
  const want = new URL('./' + page, document.baseURI);
  const norm = (p) => p.replace(/\.html$/, '');
  let cur = null;
  try { cur = uploadIframe.contentWindow?.location || null; } catch (_) {}
  const curPath = cur && cur.protocol !== 'about:' ? norm(cur.pathname) : '';
  let shown = curPath;
  if (curPath !== norm(want.pathname) || (want.search && cur.search !== want.search)) {
    // Trocar de página descarta o form atual — pergunta se ele avisou
    // pendência (um lote do /subir ainda enviando, cards não enviados).
    // Cancelou: mostra o que já está lá.
    if (confirmFormNavigate(uploadIframe)) {
      uploadIframe.src = './' + page;
      shown = norm(want.pathname);
    }
  }
  uploadModal.hidden = false;
  subirImagensBtn?.setAttribute('aria-pressed', String(shown === '/subir'));
}
function closeUploadModal() {
  if (uploadModal) uploadModal.hidden = true;
  subirImagensBtn?.setAttribute('aria-pressed', 'false');
  // Pede pro form limpar os cards — evita acumular fotos já enviadas (ou
  // abandonadas) entre uma abertura e outra do modal. NUNCA com envio em
  // andamento: o lote segue em segundo plano (limpar abortaria transcodificação
  // e pré-envio).
  if (!formPending(uploadIframe)?.busy) {
    try {
      uploadIframe?.contentWindow?.postMessage({ type: 'phidro-upload-modal-closed' }, window.location.origin);
    } catch (_) {}
  }
  // Recarrega o catálogo SÓ se o form avisou que salvou algo
  // (phidro-media-changed): fechar sem enviar não custa mais 4 dumps + um
  // rebuild de todos os marcadores.
  if (_uploadDirty) { _uploadDirty = false; reloadPhotos(); }
}
// Fechar pedido pela pessoa (bolinha, Esc, clique fora, 📤 de novo): pergunta
// antes se o form avisou pendência.
function requestCloseUploadModal() {
  if (!uploadModal || uploadModal.hidden) return;
  if (!confirmFormClose(uploadIframe)) return;
  closeUploadModal();
}
if (uploadModal) _modalClosers.set(uploadModal, requestCloseUploadModal);
// Shell nativo: a fila do aparelho (plugin AmoraUpload — ver o subir.html)
// conclui envios com a folha fechada, ou com o /subir já descarregado. Daqui
// o app só OBSERVA: concluído → recarrega o mapa como num
// phidro-media-changed e, com a folha fechada, avisa num toast. Quem dá o ack
// é o /subir (ou a varredura de 7 dias do plugin).
(() => {
  const up = window.Capacitor?.isNativePlatform?.() ? window.Capacitor.Plugins?.AmoraUpload : null;
  if (!up) return;
  let done = 0, timer = 0;
  Promise.resolve(up.addListener('jobChanged', (job) => {
    if (job?.state !== 'done') return;
    _uploadDirty = true;
    scheduleBackgroundReload();
    if (uploadModal && !uploadModal.hidden) return;
    done++;
    clearTimeout(timer);
    timer = setTimeout(() => {
      showToast(done === 1 ? '✓ 1 imagem enviada em segundo plano' : `✓ ${done} imagens enviadas em segundo plano`, 5000);
      done = 0;
    }, 1500);
  })).catch(() => {});   // app antigo, sem o plugin
})();
// 📤 enviar imgs (barra): o envio simplificado (/subir) no mesmo modal.
const subirImagensBtn = document.getElementById('subir-imagens-btn');
subirImagensBtn?.addEventListener('click', () => {
  if (uploadModal && !uploadModal.hidden && subirImagensBtn.getAttribute('aria-pressed') === 'true') {
    requestCloseUploadModal();
    return;
  }
  openUploadModal('subir');
});
// Clique no overlay (fora do conteúdo) fecha — menos no toque (ver acima).
uploadModal?.addEventListener('click', (e) => {
  if (e.target !== uploadModal || isCoarsePointer()) return;
  requestCloseUploadModal();
});

// Cadastro/edição de passeio em iframe — o src é remontado a cada abertura
// porque o ?id pode mudar entre invocações (novo vs editar X vs editar Y).
const tourModal      = document.getElementById('tour-modal');
const tourIframe     = document.getElementById('tour-iframe');
let _tourDirty = false;     // o form avisou (phidro-tour-changed) que salvou/apagou um passeio
function openTourModal(tourId) {
  if (!tourModal) return;
  // Créditos públicos esgotados: passeio NOVO espera (rota, arte e o que vem
  // com ele); editar um passeio que já existe (tourId) segue valendo.
  if (!tourId && poolBlocksSending('o cadastro de passeios volta')) return;
  closeOtherMobileDialogs('tour');
  if (closeRouteModal && !routeModal?.hidden) closeRouteModal();
  const src = tourId
    ? `./upload_tour.html?id=${encodeURIComponent(tourId)}`
    : './upload_tour.html';
  // Título da faixa reflete o modo (criar vs editar).
  const tourTitle = document.getElementById('tour-modal-title');
  // Forçar reload mesmo quando o ?id é o mesmo: substitui o src. EXCETO se o
  // form que ficou lá (folha escondida com save em curso ou dados não
  // salvos) avisou pendência: o MESMO passeio reabre como está; outro pergunta
  // antes (Cancelar → mostra o que estava lá).
  const pending = formPending(tourIframe);
  let reload = true;
  if (pending) {
    let cur = '';
    try { cur = tourIframe.contentWindow.location.pathname + tourIframe.contentWindow.location.search; } catch (_) {}
    const want = new URL(src, document.baseURI);
    reload = cur !== want.pathname + want.search && confirmFormNavigate(tourIframe);
  }
  if (reload) {
    if (tourTitle) tourTitle.textContent = tourId ? 'Editar passeio' : 'Cadastrar passeio';
    tourIframe.src = src;
  }
  tourModal.hidden = false;
}
function closeTourModal() {
  if (tourModal) tourModal.hidden = true;
  // Libera o iframe (e seu state) — próxima abertura monta limpo. Menos com um
  // save em andamento: aí só esconde (apagar o src cancelaria o envio).
  if (tourIframe && !formPending(tourIframe)?.busy) tourIframe.src = '';
  // Tour criado/editado/deletado (o form avisa via phidro-tour-changed) →
  // recarrega catálogos; fechar sem salvar não recarrega nada. O resumo no
  // route-modal lê os passeios da última carga (ensureTourStore), que o
  // reloadPhotos refaz — mudanças aparecem na próxima abertura, sem refresh.
  if (_tourDirty) { _tourDirty = false; reloadPhotos(); }
}
function requestCloseTourModal() {
  if (!tourModal || tourModal.hidden) return;
  if (!confirmFormClose(tourIframe)) return;
  closeTourModal();
}
if (tourModal) _modalClosers.set(tourModal, requestCloseTourModal);
tourModal?.addEventListener('click', (e) => {
  if (e.target !== tourModal || isCoarsePointer()) return;
  requestCloseTourModal();
});

// Censo em iframe — re-aponta pra censo.html toda vez que abre. Sem isto,
// se o usuário navega de dentro do iframe (ex.: clicando "+ Cadastrar
// passeio", que vai pra upload_tour.html), reabrir o modal mostraria a
// página interna em vez do censo. Re-set explícito é cheap e idempotente.
const censoModal      = document.getElementById('censo-modal');
const censoIframe     = document.getElementById('censo-iframe');
const CENSO_URL = './censo.html';
function openCensoModal() {
  if (!censoModal) return;
  closeOtherMobileDialogs('censo');
  // Compara contra o iframe.contentWindow.location.pathname pra detectar
  // navegação interna; senão, mantém pra preservar scroll/sort do censo
  // entre aberturas. Fallback: comparar com getAttribute('src').
  let needsReset = true;
  try {
    const path = censoIframe.contentWindow?.location?.pathname || '';
    needsReset = !path.endsWith('/censo.html');
  } catch (_) {
    // Cross-origin protection — não devia rolar em same-origin, mas seguro.
    needsReset = !censoIframe.getAttribute('src');
  }
  // O Censo navega por dentro pro form de passeio (Editar/Cadastrar): se ele
  // avisou pendência (phidro-form-state), pergunta antes de voltar pro censo —
  // Cancelar reabre o form como estava.
  if (needsReset && confirmFormNavigate(censoIframe)) censoIframe.src = CENSO_URL;
  censoModal.hidden = false;
}
function closeCensoModal() {
  if (censoModal) censoModal.hidden = true;
}
censoModal?.addEventListener('click', (e) => {
  if (e.target === censoModal) closeCensoModal();
});
// Mensagens dos iframes filhos (Censo, Galeria). Só mesma origem.
window.addEventListener('message', (e) => {
  if (e.origin !== window.location.origin) return;
  if (!e.data || !e.data.type) return;
  switch (e.data.type) {
    case 'phidro-censo-back':     closeCensoModal(); break;
    case 'phidro-gallery-back':   closeImagensModal(); break;
    // reloadPhotos relê o catálogo inteiro — fotos E clipes (setClipsFromModel).
    case 'phidro-gallery-reload': reloadPhotos(); break;
    case 'phidro-gallery-show':   galleryShowMedia(e.data.iri); break;
    // Form de upload salvou/editou / form de passeio salvou/apagou: recarrega ao
    // fechar a folha — ou já, se ela está fechada (lote em segundo plano).
    // Save feito DENTRO do Censo: quem recarrega é o fechar do Censo
    // (_censoDirty) — daqui sairia um 2º reload do catálogo inteiro, com o
    // Censo ainda cobrindo o mapa.
    case 'phidro-media-changed':
      if (censoIframe && e.source === censoIframe.contentWindow) break;
      _uploadDirty = true; scheduleBackgroundReload(); break;
    case 'phidro-tour-changed':
      if (censoIframe && e.source === censoIframe.contentWindow) break;
      _tourDirty = true; scheduleBackgroundReload(); break;
    case 'phidro-form-state':     _noteFormState(e); break;
    default: break;
  }
});

// Galeria de imagens em iframe — mesma mecânica do Censo.
const imagensModal      = document.getElementById('imagens-modal');
const imagensIframe     = document.getElementById('imagens-iframe');
const IMAGENS_URL = './imagens.html';
function openImagensModal() {
  if (!imagensModal) return;
  if (poolEmpty) { poolNotice('a Galeria volta'); return; }   // sem créditos públicos
  closeOtherMobileDialogs('imagens');
  let needsReset = true;
  try {
    const path = imagensIframe.contentWindow?.location?.pathname || '';
    needsReset = !path.endsWith('/imagens.html');
  } catch (_) {
    needsReset = !imagensIframe.getAttribute('src');
  }
  if (needsReset) imagensIframe.src = IMAGENS_URL;
  imagensModal.hidden = false;
}
function closeImagensModal() {
  if (imagensModal) imagensModal.hidden = true;
}
// Abre a galeria já navegada + focada numa mídia específica (usado pelo
// "🔍 Ver grande" do popup de foto/vídeo). Com a galeria já carregada no
// iframe, só pede a mídia por mensagem (`phidro-gallery-pick` — a galeria
// enfileira até terminar o boot); recarregar o iframe a cada "Ver grande"
// custava ~15 requests, o re-parse do catálogo e a galeria inteira de novo.
// Fora dela (iframe vazio, esvaziado por ociosidade ou noutra página), navega.
function openImagensModalToMedia(hash) {
  if (!imagensModal || !hash) return;
  if (poolEmpty) { poolNotice('a Galeria volta'); return; }
  closeOtherMobileDialogs('imagens');
  let onGallery = false;
  try { onGallery = /\/imagens\.html$/.test(imagensIframe.contentWindow?.location?.pathname || ''); } catch (_) {}
  if (onGallery) {
    imagensIframe.contentWindow.postMessage({ type: 'phidro-gallery-pick', hash }, location.origin);
  } else {
    imagensIframe.src = `${IMAGENS_URL}?pick=${encodeURIComponent(hash)}`;
  }
  imagensModal.hidden = false;
}
// Compartilha um link. No toque abre a folha de compartilhar do sistema (é o
// caminho pro WhatsApp no iPhone) — navigator.share tem que ser chamado AINDA
// dentro do toque, por isso nada de await antes. Sem Web Share (ou no
// desktop), copia pro clipboard; fallback final: prompt, pra quem bloqueia a
// Clipboard API (contexto não-https ou permissão negada).
function shareLink(url, label = 'Link', title = '') {
  const copy = () => {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(
        () => showToast(`✓ ${label} copiado`),
        () => prompt('Copie o link:', url));
    } else {
      prompt('Copie o link:', url);
    }
  };
  if (typeof navigator.share === 'function' && window.matchMedia?.('(pointer: coarse)').matches) {
    navigator.share(title ? { title, url } : { url }).catch((err) => {
      // AbortError = a pessoa fechou a folha — não é falha, não copia.
      if (err?.name !== 'AbortError') copy();
    });
    return;
  }
  copy();
}
imagensModal?.addEventListener('click', (e) => {
  if (e.target === imagensModal) closeImagensModal();
});
// "Ver no mapa" da galeria → fecha o modal, voa até o marcador e abre o popup.
// Voa até uma mídia e abre o popup dela. Chamado pela galeria embutida
// (postMessage) e pelo deep link #midia= (tryOpenMediaFromHash). Espera os
// catálogos de foto E de clipe (no boot ainda podem estar em voo); mídia sem
// GPS não tem marcador — avisa na hora, em vez de silêncio. O popup só abre
// DEPOIS do flyTo terminar (moveend): aberto no meio da animação (era um
// setTimeout de 450 ms) ele se perdia quando o voo era longo.
async function galleryShowMedia(iri) {
  closeImagensModal();
  if (!iri) return;
  if (poolBlocksPhotos()) return;
  try { await loadPhotos(); } catch (_) {}
  try { await loadClipsCatalog(); } catch (_) {}   // makeClipMarkers já está encadeado no boot
  if (poolBlocksPhotos()) return;   // a caixa respondeu enquanto o catálogo carregava
  let marker = photoMarkers.find((m) => m._photo && m._photo.id === iri) || null;
  if (!marker) {
    const cm = clipsMarkers.find((x) => x && x.clip && x.clip.iri === iri);
    if (cm) marker = cm.marker;
  }
  if (!marker) { showToast('Esta imagem não tem localização — só mídia com GPS aparece no mapa.'); return; }
  if (!photosVisible) {
    photosVisible = true;
    syncLayerCheckbox('photos', true);
    applyPhotoVisibility();
  }
  const ll = marker.getLatLng();
  const target = Math.max(map.getZoom(), 16);
  const open = () => {
    if (!map.hasLayer(marker)) marker.addTo(map);
    marker.openPopup();
  };
  if (map.getZoom() === target && map.getCenter().distanceTo(ll) < 2) { open(); return; }
  let done = false, guard = 0;
  const finish = () => {
    if (done) return;
    done = true;
    map.off('moveend', finish);
    clearTimeout(guard);
    setTimeout(open, 60);   // deixa o relax/zoomend assentar antes do popup
  };
  map.once('moveend', finish);
  guard = setTimeout(finish, 5000);   // rede de segurança se o moveend não vier
  map.flyTo(ll, target);
}

// ── Iframes da galeria e do Censo: mapa em dia e memória devolvida ───────────
// (1) Salvar pelo Censo (Editar passeio / Subir imagens abrem DENTRO do iframe
//     dele) não atualizava o mapa: as flags de "sujo" só eram consumidas ao
//     fechar os modais de envio e de passeio. O Censo ganha a sua.
// (2) Galeria e Censo fechados seguem vivos de propósito (reabrem onde
//     estavam), cada um com a sua cópia parseada do catálogo — dezenas de MB no
//     mesmo processo do mapa, que no iPhone é o que faz o iOS descartar a aba.
//     Depois de 3 min fechados, ou assim que a aba vai pro fundo, o iframe é
//     esvaziado (about:blank) — só nas páginas de consulta, nunca num form
//     aberto dentro do Censo; reabrir recarrega a página (o open* já trata).
let _censoDirty = false;
window.addEventListener('message', (e) => {
  if (e.origin !== window.location.origin || !e.data) return;
  if (e.data.type !== 'phidro-media-changed' && e.data.type !== 'phidro-tour-changed') return;
  if (censoIframe && e.source === censoIframe.contentWindow) _censoDirty = true;
});
const IFRAME_IDLE_BLANK_MS = 3 * 60 * 1000;
const _idleIframes = [
  { modal: imagensModal, iframe: imagensIframe, timer: null },
  { modal: censoModal,   iframe: censoIframe,   timer: null },
];
function blankIdleIframe(slot) {
  clearTimeout(slot.timer);
  slot.timer = null;
  if (!slot.modal || !slot.iframe || !slot.modal.hidden) return;
  let path = '';
  try { path = slot.iframe.contentWindow?.location?.pathname || ''; } catch (_) {}
  if (!/\/(imagens|censo)\.html$/.test(path)) return;
  slot.iframe.src = 'about:blank';
}
new MutationObserver(() => {
  for (const slot of _idleIframes) {
    if (!slot.modal) continue;
    if (!slot.modal.hidden) { clearTimeout(slot.timer); slot.timer = null; }
    else if (!slot.timer) slot.timer = setTimeout(() => blankIdleIframe(slot), IFRAME_IDLE_BLANK_MS);
  }
  if (_censoDirty && censoModal?.hidden) { _censoDirty = false; reloadPhotos(); }
}).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) for (const slot of _idleIframes) blankIdleIframe(slot);
});

// Menu "Subir" — atalho no topbar que abre um mini-modal com as duas ações
// de contribuição (enviar mídia / cadastrar passeio), cada uma delegando pro
// modal já existente.
const subirBtn        = document.getElementById('subir-btn');
const subirModal      = document.getElementById('subir-modal');
const subirModalClose = document.getElementById('subir-modal-close');
function openSubirModal() {
  if (!subirModal) return;
  closeOtherMobileDialogs('subir');
  subirModal.hidden = false;
}
// "+ Novo": o que CRIA (enviar fotos, cadastrar passeio, arte de anúncio) — era
// metade do menu Ações. Os itens seguem com os ids `subir-*` de sempre.
const novoBtn   = document.getElementById('novo-btn');
const novoModal = document.getElementById('novo-modal');
function openNovoModal() {
  if (!novoModal) return;
  closeOtherMobileDialogs('novo');
  novoModal.hidden = false;
}
// Fecha os DOIS menus (Mais e Novo): todo item de um deles chama isto antes de
// abrir o seu destino.
function closeSubirModal() {
  if (subirModal) subirModal.hidden = true;
  if (novoModal) novoModal.hidden = true;
}
subirBtn?.addEventListener('click', openSubirModal);
novoBtn?.addEventListener('click', openNovoModal);
novoModal?.addEventListener('click', (e) => {
  if (e.target === novoModal || e.target.closest('.close')) closeSubirModal();
});
// Destinos da navegação: Passeios (a lista de rotas) e Galeria.
document.getElementById('rides-btn')?.addEventListener('click', (e) => {
  e.stopPropagation();   // senão o clique-fora fecha a lista recém-aberta (celular)
  toggleRoutesSidebar();
});
document.getElementById('galeria-btn')?.addEventListener('click', () => openImagensModal());
// "Enviar fotos" mora onde as fotos estão: na faixa da própria Galeria.
document.getElementById('imagens-send')?.addEventListener('click', () => {
  if (!formPending(uploadIframe) && poolBlocksSending()) return;   // sem créditos: avisa sem fechar a Galeria
  closeImagensModal();
  openUploadModal('subir');
});
document.getElementById('subir-welcome')?.addEventListener('click', () => {
  closeSubirModal();
  openWelcome();
});
subirModalClose?.addEventListener('click', closeSubirModal);
subirModal?.addEventListener('click', (e) => {
  if (e.target === subirModal) closeSubirModal();
});
document.getElementById('subir-upload-media')?.addEventListener('click', () => {
  closeSubirModal();
  openUploadModal();
});
document.getElementById('subir-new-tour')?.addEventListener('click', () => {
  closeSubirModal();
  openTourModal();
});
document.getElementById('subir-censo')?.addEventListener('click', () => {
  closeSubirModal();
  openCensoModal();
});
// 🎨 Arte de anúncio: editor de pôster sobre o PRÓPRIO mapa (lib/poster.js —
// o #map vira o palco no tamanho da arte; ver o cabeçalho de lá). Importado
// só na 1ª abertura; está no SHELL_ASSETS do SW, então é sempre o do mesmo
// deploy que este app.js.
let _poster = null;
// Rascunho do Traçar (formato do snapshot()) → estado de compartilhamento
// ({wp, sg}) que o /save-route guarda — o passo "Publicar" da arte salva a
// rota no servidor antes de ligá-la ao passeio no Censo. `sid`: a rota salva
// de onde o rascunho veio (re-salvar atualiza ela).
function draftShareState(name) {
  const d = readStoredDraft(TRACE_DRAFT_KEY);
  if (!d) return null;
  const rm = ['straight', ...ROUTED_MODES].includes(d.rm) ? d.rm : 'straight';
  const state = {
    v: SHARE_STATE_VERSION, rm, n: name || d.n || '',
    wp: d.wp.map((w) => {
      const out = [+w.lat.toFixed(5), +w.lng.toFixed(5)];
      if (w.name || w.isPoi) {
        out.push(w.name || '', w.isPoi ? 1 : 0);
        if (w.isPoi && w.sym && w.sym !== 'Flag, Blue') out.push(w.sym);
      }
      return out;
    }),
  };
  Object.assign(state, shareSegments(d.wp.slice(1).map((w) => ({ path: w.path, mode: w.mode })), rm));
  return { state, sid: d.sid || null };
}
// Ajustar a rota da arte no Traçar: abre o editor com a rota salva (ou o
// rascunho) e uma faixa "🎨 Voltar pra arte", que reabre a arte com o
// rascunho como rota.
async function editRouteForPoster(saved) {
  if (!drawingMode) enterDrawingMode();
  if (saved?.id) await loadSavedRoute(saved.id, saved.name);
  else restoreTraceDraft();
  showActionToast({
    id: 'poster-back',
    text: 'Desenhe ou ajuste a rota da arte.',
    action: '🎨 Voltar pra arte',
    onAction: () => { hideActionToast('poster-back'); openPosterEditor({ routeSrc: 'draft', step: 1 }); },
  });
}
// Próximo número de uma série, pelos passeios com rota (sugestão no passo 2).
function nextSeriesNumber(code) {
  let max = 0;
  for (const { entry } of routes.values()) {
    for (const n of entryNumbers(entry)) {
      const v = parseInt(n.value, 10);
      if (n.source === code && Number.isFinite(v) && v > max) max = v;
    }
  }
  return max ? max + 1 : null;
}
async function openPosterEditor(opts = {}) {
  closeSubirModal();
  hideActionToast('poster-back');
  try {
    _poster ??= import('./lib/poster.js').then((m) => m.createPoster({
      map,
      decodePolyline: decodePolylineSafe,
      creditParts: () => mapCredit.parts(),
      osmCredit: OSM_CREDIT,
      osmCopyrightUrl: OSM_COPYRIGHT_URL,
      readTraceDraft: () => readStoredDraft(TRACE_DRAFT_KEY),
      draftShareState,
      editRoute: editRouteForPoster,
      nextSeriesNumber,
      onTourChanged: () => { _tourDirty = true; scheduleBackgroundReload(); },
      // Créditos públicos esgotados: o "publicar no Censo" da arte espera
      // (null = pode publicar). O motivo sai no próprio passo, com a recarga.
      poolHold: () => (poolEmpty ? {
        text: 'Créditos da Abirutolândia esgotados: publicar o passeio volta quando alguém recarregar. A arte fica guardada neste aparelho.',
        action: 'Recarregar com Pix',
        open: () => creditos?.open(),
      } : null),
      // Passeio que usa a rota salva (routes.json espelha o slug dela no `id`
      // das entradas provider "amora") — o mais recente, pra pré-preencher a caixa.
      findTourEntry: (slug, id) => {
        let best = null;
        for (const { entry: e } of routes.values()) {
          if (e?.provider !== 'amora' || !(e.id === slug || (id && e.id === id))) continue;
          if (!best || (e.dateMs ?? 0) > (best.dateMs ?? 0)) best = e;
        }
        return best;
      },
      needsShareTap,
      showActionToast,
      hideActionToast,
      beforeOpen: () => {
        if (drawingMode) exitDrawingMode();   // o rascunho fica guardado (e vira opção de rota)
        closePhotoPreview();
        if (!routeModal.hidden) closeRouteModal();
        closeOtherMobileDialogs('poster');
      },
      afterClose: () => { syncSheetsInert(); fitTopbarActions(); },
    }));
    (await _poster).open(opts);
  } catch (err) {
    _poster = null;
    console.error('[poster]', err);
    problemToast('abrir o editor de arte', err);
  }
}
document.getElementById('subir-poster')?.addEventListener('click', () => openPosterEditor());
document.getElementById('subir-download-gpx')?.addEventListener('click', () => {
  closeSubirModal();
  downloadAllRoutesGpx();
});
document.getElementById('subir-share-loc')?.addEventListener('click', () => {
  closeSubirModal();
  onShareLocClick();
});
document.getElementById('subir-help')?.addEventListener('click', () => {
  closeSubirModal();
  closeOtherMobileDialogs('help');
  setHelpOpen(true);
});
// ⚙ Ajustes saiu da barra de cima (v402) e mora aqui; o modal é o mesmo.
document.getElementById('subir-settings')?.addEventListener('click', () => {
  closeSubirModal();
  openSettings();
});

// ─── Botão de fechar (bolinha vermelha estilo macOS) ─────────────────────────
// Como os modais e painéis não têm mais barra de título, injeta uma bolinha
// vermelha discreta no canto superior esquerdo. Cada contêiner reserva a folga
// no CSS (.close-dot). `onClose` roda no clique.
function makeCloseDot(onClose, title = 'Fechar') {
  const dot = document.createElement('button');
  dot.type = 'button';
  dot.className = 'close-dot';
  dot.title = title;
  dot.setAttribute('aria-label', title);
  dot.addEventListener('click', (e) => { e.stopPropagation(); onClose(e); });
  return dot;
}

// Modais: a bolinha fecha pelo "fechador" registrado do modal (_modalClosers —
// os de formulário perguntam antes se há pendência) ou, sem registro, dispara
// o clique-no-overlay (`modal.click()`), reusando o handler de clique-fora que
// cada modal já tem (e.target === modal → fecha com toda a limpeza:
// reloadPhotos, reset de iframe, aria, etc.). Entra como 1º FILHO: é o
// primeiro controle que o leitor de tela encontra (antes vinha depois de todo o
// conteúdo — ~130 miniaturas num passeio grande) e, no toque, gruda no topo da
// folha ao rolar (CSS: position sticky).
for (const content of document.querySelectorAll('.modal > .modal-content')) {
  const modal = content.closest('.modal');
  if (!modal) continue;
  content.prepend(makeCloseDot(() => {
    const close = _modalClosers.get(modal);
    if (close) close(); else modal.click();
  }));
}

// Bolinha verde de maximizar (estilo macOS) nos modais em iframe e no da rota:
// alterna entre janela e tela cheia (classe .maximized no .modal-content),
// persistida por chave — mas só no desktop. No celular (layout de folhas,
// ≤760px) sempre começa em janela e a escolha NÃO persiste: a verde fica
// grudada na vermelha, um toque torto maximizava a folha pra sempre, e a
// galeria já abria maximizada.
function addMaximizeDot(modalEl, key, defaultOn = false) {
  const content = modalEl?.querySelector('.modal-content');
  if (!content) return;
  const phone = () => window.matchMedia('(max-width: 760px)').matches;
  const dot = document.createElement('button');
  dot.type = 'button';
  dot.className = 'maximize-dot';
  const setMax = (on, persist) => {
    content.classList.toggle('maximized', on);
    dot.setAttribute('aria-pressed', String(on));
    dot.title = on ? 'Restaurar' : 'Maximizar';
    dot.setAttribute('aria-label', dot.title);
    if (persist && !phone()) { try { localStorage.setItem(key, on ? '1' : '0'); } catch (_) {} }
  };
  dot.addEventListener('click', (e) => {
    e.stopPropagation();   // não borbulha pro overlay (que fecharia o modal)
    setMax(!content.classList.contains('maximized'), true);
  });
  // Logo depois da vermelha (ordem de leitura/Tab: fechar, maximizar, título).
  const closeDot = content.querySelector(':scope > .close-dot');
  if (closeDot) closeDot.after(dot); else content.prepend(dot);
  // Sem preferência salva ainda, usa `defaultOn`; uma vez que a pessoa mexe na
  // bolinha (no desktop), a escolha dela persiste e passa a valer sempre.
  let saved = defaultOn;
  if (!phone()) {
    try {
      const stored = localStorage.getItem(key);
      if (stored !== null) saved = stored === '1';
    } catch (_) {}
  }
  setMax(saved, false);
}
addMaximizeDot(imagensModal, 'phidro:galleryMaximized');
addMaximizeDot(censoModal, 'phidro:censoMaximized');
addMaximizeDot(uploadModal, 'phidro:uploadModalMaximized');
addMaximizeDot(tourModal, 'phidro:tourModalMaximized');

// Sidebar de Rotas: a bolinha fecha o painel (mesmo caminho do ☰/toggle). Como
// só é clicável com a sidebar aberta, o toggle sempre fecha.
document.getElementById('sidebar')?.prepend(
  makeCloseDot(() => toggleRoutesSidebar(), 'Fechar rotas'),
);

// ─── Modal de Configurações ───────────────────────────────────────────────
const settingsModal      = document.getElementById('settings-modal');
const settingsClose      = document.getElementById('settings-close');
const photosImportBtn    = document.getElementById('photos-import-btn');
const photosImportInput  = document.getElementById('photos-import-input');
const photosExportTtlBtn = document.getElementById('photos-export-ttl-btn');
const photosExportKitBtn = document.getElementById('photos-export-kit-btn');
const photosReloadBtn    = document.getElementById('photos-reload-btn');

// Aplica TODOS os settings vivos (sem reload). Chamado quando algo muda no
// modal ou quando carrega um JSON-LD importado.
function applyPhotoHoverScale() {
  const s = settings.markerLayout?.hoverScale ?? 3.3;
  document.documentElement.style.setProperty('--photo-hover-scale', String(s));
}
function applyAllSettings() {
  applyPhotoAnim();      // liga/desliga animação + tickMs novo
  relaxPhotoMarkers();   // novos floor/ceil/boost pegam efeito agora
  applyPhotoHoverScale();
  applyClipsGhostSettings();
  applyClipMarkerSettings();
  applyAudioLoopSettings();
  applyImagesSettings();
  applyFovConeSettings();
  mosaicCtl.applySettings();
  viarioLayer.restyle();
  applyLiveLocation();   // liga/desliga transmissão + leitura de posições ao vivo
}
// Cone de visada: a opacidade pega efeito via CSS var (live), mas o
// enable/disable e a escala reconstroem o ícone — então recarregamos as
// fotos quando esses dois mudam. Igual ao truque do useLarge.
let _lastFovEnabled = null;
let _lastFovScale = null;
function applyFovConeSettings() {
  const op = Number.isFinite(settings.fovCone?.opacity) ? settings.fovCone.opacity : 0.45;
  document.documentElement.style.setProperty('--photo-cone-opacity', String(op));
  const enabled = settings.fovCone?.enabled !== false;
  const scale = Number.isFinite(settings.fovCone?.sizeScale) ? settings.fovCone.sizeScale : 1;
  const structuralChange = (_lastFovEnabled !== null && _lastFovEnabled !== enabled)
                        || (_lastFovScale   !== null && _lastFovScale   !== scale);
  _lastFovEnabled = enabled;
  _lastFovScale   = scale;
  if (structuralChange
      && typeof reloadPhotos === 'function'
      && typeof photoMarkers !== 'undefined' && photoMarkers.length) {
    reloadPhotos();
  }
}
// `images.useLarge` é lido em tempo de criação dos markers — pra refletir
// uma mudança no toggle, precisamos reconstruir. `reloadPhotos` faz isso.
// Só dispara um reload se o valor REALMENTE mudou desde a última aplicação.
let _lastUseLarge = null;
function applyImagesSettings() {
  const v = settings.images?.useLarge === true;
  if (_lastUseLarge === v) return;
  _lastUseLarge = v;
  if (typeof reloadPhotos === 'function' && typeof photoMarkers !== 'undefined' && photoMarkers.length) {
    reloadPhotos();
  }
}
// Empurra os params do marker de clipe como custom properties no <html>;
// o CSS lê `--clip-marker-size`, `--clip-marker-border`, `--clip-min-scale`,
// `--clip-max-scale` em vez de valores hardcoded.
function applyClipMarkerSettings() {
  const m = settings.clipMarker || {};
  const root = document.documentElement.style;
  if (Number.isFinite(m.baseSizePx)) root.setProperty('--clip-marker-size', `${m.baseSizePx}px`);
  if (Number.isFinite(m.borderPx))   root.setProperty('--clip-marker-border', `${m.borderPx}px`);
  if (Number.isFinite(m.minScale))   root.setProperty('--clip-min-scale', String(m.minScale));
  if (Number.isFinite(m.maxScale))   root.setProperty('--clip-max-scale', String(m.maxScale));
}
applyClipMarkerSettings();
// Reage a mudanças no `settings.clipsGhost.enabled` quando o slider de
// Ajustes muda em tempo real. Se Animação está ligada e o vídeo foi
// desabilitado, para a reprodução; se foi habilitado e Animação está ligada,
// reinicia. (segmentSec / fadeSec pegam efeito no próximo clipe via
// `clipSegmentS()`/`clipFadeS()`.)
function applyClipsGhostSettings() {
  if (typeof settings === 'undefined') return;
  const animOn = settings.spotlight?.enabled;
  const wantClips = settings.clipsGhost?.enabled !== false;
  const isPlaying = clipsGhostVideo && !clipsGhostVideo.paused;
  if (animOn && wantClips && !isPlaying) {
    unlockClipsAudio();   // quem chega aqui ligando é um gesto (Ajustes / Camadas)
    startClipsGhost();
  } else if (isPlaying && (!animOn || !wantClips)) {
    stopClipsGhost();
  }
  syncLayerCheckbox('clips-ghost', wantClips);
}
// Mantém o checkbox de Camadas em sincronia com o setting (quando o usuário
// muda em Ajustes, o painel reflete; e vice-versa). Não dispara `change`
// pra evitar laço recursivo.
function syncLayerCheckbox(layerId, checked) {
  const row = document.querySelector(`.layer-panel .layer-row[data-id="${CSS.escape(layerId)}"]`);
  const cb = row?.querySelector('input[type="checkbox"]');
  if (cb && cb.checked !== !!checked) cb.checked = !!checked;
}

// ── Audio loop ────────────────────────────────────────────────────────────
// Loop ambiente independente do vídeo: pega o `audio` de cada clipe e toca
// em sequência aleatória com crossfade. Dois `<audio>` elements são tocados
// em paralelo durante o crossfade — A esmaece, B aparece, e na próxima vez
// trocam de papel.
const audioLoopA = new Audio();
const audioLoopB = new Audio();
for (const el of [audioLoopA, audioLoopB]) {
  el.preload = 'auto';
  // /clips/<x> redireciona pro bucket (outra origem): sem CORS a mídia fica
  // "tainted" e o MediaElementSource do Web Audio sai mudo. O bucket já manda
  // Access-Control-Allow-Origin (o vídeo fantasma depende disso também).
  el.crossOrigin = 'anonymous';
  el.volume = 0;
}
let audioLoopCurrent = audioLoopA;
let audioLoopNext    = audioLoopB;
let audioLoopActive  = false;
// Mesma ideia do clipsGhostUserOpacity: o teto inicial sai do `defaultPct`
// do `audio-loop` em OVERLAY_LAYERS.
let audioLoopUserVolume = (
  (OVERLAY_LAYERS.find((l) => l.id === 'audio-loop')?.defaultPct ?? 80) / 100
);
// Ganho por elemento, no AudioContext único (getClipsAudioCtx): no iPhone o
// `.volume` é travado em 1 — o crossfade e o slider do loop não faziam nada e
// as duas trilhas se sobrepunham no máximo. Montado na 1ª vez que o elemento
// toca; null = sem Web Audio (cai no `.volume`, que funciona fora do iPhone).
const audioLoopGains = new Map();
function audioLoopGain(el) {
  if (audioLoopGains.has(el)) return audioLoopGains.get(el);
  let g = null;
  const ctx = getClipsAudioCtx();
  if (ctx) {
    try {
      const src = ctx.createMediaElementSource(el);
      g = ctx.createGain();
      g.gain.value = 0;
      src.connect(g);
      g.connect(ctx.destination);
      el.volume = 1;   // com o grafo, quem manda é o ganho
    } catch (err) {
      console.warn('[audio loop] Web Audio indisponível:', err.message);
      g = null;
    }
  }
  audioLoopGains.set(el, g);
  return g;
}
function setAudioLoopUserVolume(frac) {
  audioLoopUserVolume = Math.max(0, Math.min(1, frac));
  for (const el of [audioLoopA, audioLoopB]) {
    if (!el || el.paused) continue;
    const g = audioLoopGains.get(el);
    // A trilha no ar (a que entrou por último) vai pro teto novo; a que está
    // saindo segue o fade dela.
    if (g && clipsAudioCtx) { if (el === audioLoopCurrent) rampGain(g, audioLoopUserVolume, 150); }
    else el.volume = Math.min(el.volume, audioLoopUserVolume);
  }
}
let audioLoopTimer   = null;
let audioLoopIndex   = -1;
let audioLoopFadeRafs = new WeakMap();   // raf id por elemento

function fadeAudioElement(el, targetVol, durationMs) {
  const prev = audioLoopFadeRafs.get(el);
  if (prev) { cancelAnimationFrame(prev); audioLoopFadeRafs.delete(el); }
  const g = audioLoopGains.get(el);
  if (g && clipsAudioCtx) { rampGain(g, targetVol, durationMs); return; }
  const startVol = el.volume;
  const t0 = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - t0) / durationMs);
    el.volume = Math.max(0, Math.min(1, startVol + (targetVol - startVol) * t));
    if (t < 1) audioLoopFadeRafs.set(el, requestAnimationFrame(step));
    else audioLoopFadeRafs.delete(el);
  };
  audioLoopFadeRafs.set(el, requestAnimationFrame(step));
}

function pickNextAudioClipIndex() {
  if (!clipsCatalog || clipsCatalog.length === 0) return -1;
  const candidates = [];
  for (let i = 0; i < clipsCatalog.length; i++) {
    if (clipsCatalog[i].audio && i !== audioLoopIndex) candidates.push(i);
  }
  if (candidates.length === 0) {
    // Só sobrou o atual (ou nenhum) — repete mesmo.
    for (let i = 0; i < clipsCatalog.length; i++) if (clipsCatalog[i].audio) return i;
    return -1;
  }
  return candidates[Math.floor(Math.random() * candidates.length)];
}

async function startAudioLoop() {
  if (audioLoopActive) return;
  if (!settings.audioLoop?.enabled) return;
  if (poolEmpty) return;   // créditos públicos esgotados: as trilhas saem do bucket (applyPool religa)
  await loadClipsCatalog();
  if (audioLoopActive || !settings.audioLoop?.enabled || poolEmpty) return;   // mudou durante a carga
  if (!clipsCatalog || clipsCatalog.length === 0) return;
  audioLoopActive = true;
  // iOS: o fantasma no ar passa a tocar mudo (ver playClipAt) — com som ele
  // pausaria as trilhas do loop a cada clipe novo.
  if (IS_IOS && clipsGhostVideo && clipsGhostActive) clipsGhostVideo.muted = true;
  updateAudioSessionType();
  audioLoopAdvance();
}

function stopAudioLoop() {
  audioLoopActive = false;
  if (audioLoopTimer) { clearTimeout(audioLoopTimer); audioLoopTimer = null; }
  for (const el of [audioLoopA, audioLoopB]) {
    const r = audioLoopFadeRafs.get(el);
    if (r) cancelAnimationFrame(r);
    audioLoopFadeRafs.delete(el);
    el._loopTok = (el._loopTok || 0) + 1;   // anula a pausa agendada de fim de fade
    try { el.pause(); } catch {}
    const g = audioLoopGains.get(el);
    if (g && clipsAudioCtx) setGainNow(g, 0);
    else el.volume = 0;
  }
  if (IS_IOS && clipsGhostVideo && clipsGhostActive) clipsGhostVideo.muted = false;
  updateAudioSessionType();
}

function audioLoopAdvance() {
  if (!audioLoopActive) return;
  const next = pickNextAudioClipIndex();
  if (next < 0) return;
  audioLoopIndex = next;
  const c = clipsCatalog[next];
  const segS  = Math.max(2, settings.audioLoop?.segmentSec ?? 12);
  const xfS   = Math.max(0.5, Math.min(settings.audioLoop?.crossfadeSec ?? 3, segS / 2));

  // Próxima trilha carrega no elemento "next" e sobe de 0 até o teto; a
  // atual desce simultaneamente. Depois trocamos papel.
  const incoming = audioLoopNext;
  const outgoing = audioLoopCurrent;
  incoming._loopTok = (incoming._loopTok || 0) + 1;   // anula uma pausa pendente dele
  incoming.src = CLIPS_DIR + c.audio.split('/').map(encodeURIComponent).join('/');
  incoming.currentTime = 0;
  const g = audioLoopGain(incoming);
  if (g && clipsAudioCtx) {
    setGainNow(g, 0);
    if (clipsAudioCtx.state === 'suspended') clipsAudioCtx.resume().catch(() => {});
  } else {
    incoming.volume = 0;
  }
  incoming.play().catch((err) => {
    // Sem gesto válido (loop restaurado no boot, elemento nunca destravado):
    // para e espera o próximo toque pra recomeçar — antes seguia "ativo",
    // ciclando mudo pra sempre.
    if (err?.name === 'NotAllowedError' && audioLoopActive) {
      stopAudioLoop();
      armAudioLoopGestureUnlock();
    }
  });
  fadeAudioElement(incoming, audioLoopUserVolume, xfS * 1000);
  fadeAudioElement(outgoing, 0, xfS * 1000);
  // A que saiu PARA no fim do fade — antes seguia tocando até a troca de src
  // no ciclo seguinte (no iPhone, sem fade, no volume máximo).
  const tok = outgoing._loopTok = (outgoing._loopTok || 0) + 1;
  setTimeout(() => {
    if (outgoing._loopTok === tok) { try { outgoing.pause(); } catch (_) {} }
  }, xfS * 1000 + 100);

  // Swap roles pro próximo ciclo.
  audioLoopNext = outgoing;
  audioLoopCurrent = incoming;

  // Agenda próxima troca pra `segS - xfS` (assim o crossfade encavala bonito
  // no fim do segmento, não depois).
  audioLoopTimer = setTimeout(audioLoopAdvance, Math.max(1, (segS - xfS)) * 1000);
}

function applyAudioLoopSettings() {
  if (typeof settings === 'undefined') return;
  const want = settings.audioLoop?.enabled === true;
  if (want && !audioLoopActive) {
    // Browsers bloqueiam play() de áudio sem gesto do usuário. No boot
    // (sem cliques ainda) o `audio.play()` rejeita silencioso. Em vez de
    // tentar e falhar, esperamos o primeiro gesto na página e só então
    // iniciamos. Se o usuário trocou o setting via Ajustes / Camadas (que JÁ
    // é um gesto), o `audioGestureUnlocked` pula a espera — e destrava os
    // elementos AGORA, ainda dentro do gesto.
    if (audioGestureUnlocked) { unlockClipsAudio(); startAudioLoop(); }
    else armAudioLoopGestureUnlock();
  } else if (!want) {
    if (audioLoopActive) stopAudioLoop();
    disarmAudioLoopGestureUnlock();
  }
  syncLayerCheckbox('audio-loop', want);
}

// Só eventos que CONTAM como gesto pro áudio (ativação do usuário): click,
// touchend, keydown. pointerdown/touchstart de toque não contam no iOS — o
// loop restaurado no boot "começava" num touchstart e o play() era recusado.
const AUDIO_UNLOCK_EVENTS = ['click', 'touchend', 'keydown'];
// Marca uma vez que o usuário interagiu — libera autoplay pelo resto da sessão.
let audioGestureUnlocked = false;
for (const t of AUDIO_UNLOCK_EVENTS) {
  document.addEventListener(t, () => { audioGestureUnlocked = true; }, { capture: true, once: true });
}

let audioLoopGestureHandler = null;
function armAudioLoopGestureUnlock() {
  if (audioLoopGestureHandler) return;
  audioLoopGestureHandler = () => {
    disarmAudioLoopGestureUnlock();
    audioGestureUnlocked = true;
    if (settings.audioLoop?.enabled && !audioLoopActive) {
      unlockClipsAudio();   // ainda no gesto: AudioContext + os dois <audio>
      startAudioLoop();
    }
  };
  for (const t of AUDIO_UNLOCK_EVENTS) {
    document.addEventListener(t, audioLoopGestureHandler, { capture: true, once: true });
  }
}
function disarmAudioLoopGestureUnlock() {
  if (!audioLoopGestureHandler) return;
  for (const t of AUDIO_UNLOCK_EVENTS) document.removeEventListener(t, audioLoopGestureHandler, true);
  audioLoopGestureHandler = null;
}
applyPhotoHoverScale();
// Aplica as configs persistidas no boot — sem isso, sliders/checkboxes do
// painel Camadas ficam dessincronizados do estado real do app, e o loop de
// áudio salvo como `enabled: true` só pegaria efeito após a primeira
// interação manual.
applyClipsGhostSettings();
applyAudioLoopSettings();
// …mas o painel de Camadas ainda não existe neste ponto (nasce mais abaixo):
// o checkbox do loop ficava DESLIGADO com o loop armado (e religar pedia três
// toques). Re-sincroniza quando o módulo terminar de montar tudo.
setTimeout(() => {
  syncLayerCheckbox('audio-loop', settings.audioLoop?.enabled === true);
  syncLayerCheckbox('clips-ghost', settings.clipsGhost?.enabled !== false);
}, 0);

// Lê/escreve em settings por caminho "a.b.c".
function getSettingPath(path) {
  return path.split('.').reduce((o, k) => o?.[k], settings);
}
function setSettingPath(path, value) {
  const parts = path.split('.');
  let o = settings;
  for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]];
  o[parts[parts.length - 1]] = value;
}
function syncSettingsControl(el) {
  const val = getSettingPath(el.dataset.setting);
  if (el.type === 'checkbox') {
    el.checked = !!val;
  } else if (el.type === 'range' || el.type === 'number') {
    el.value = String(val);
    const out = el.parentElement?.querySelector('output');
    if (out) out.textContent = el.value;
  } else {
    el.value = String(val);
  }
}
function wireSettingsControls() {
  if (!settingsModal) return;
  for (const el of settingsModal.querySelectorAll('[data-setting]')) {
    syncSettingsControl(el);
    el.addEventListener('input', () => {
      const path = el.dataset.setting;
      let v;
      if (el.type === 'checkbox') v = el.checked;
      else if (el.type === 'range' || el.type === 'number') v = parseFloat(el.value);
      else v = el.value;
      setSettingPath(path, v);
      const out = el.parentElement?.querySelector('output');
      if (out && el.type === 'range') out.textContent = el.value;
      saveSettings();
      applyAllSettings();
    });
  }
}

// "Contar meu uso" fica fora do objeto de ajustes: é deste aparelho, e o
// contador (lib/atencao.js) lê a própria chave.
const contarUsoEl = document.getElementById('contar-uso');
contarUsoEl?.addEventListener('change', () => window.Atencao?.setCounted(contarUsoEl.checked));

function openSettings() {
  if (!settingsModal) return;
  closeOtherMobileDialogs('settings');
  // Radios da fonte de imagens (não usam data-setting porque setPhotoSource
  // faz mais que só mexer no objeto).
  for (const r of settingsModal.querySelectorAll('input[name="photos-source"]')) {
    r.checked = (r.value === photoSource);
  }
  updatePhotoSourceStatus(_photoStatusText || 'Carregando…');
  for (const el of settingsModal.querySelectorAll('[data-setting]')) {
    syncSettingsControl(el);
  }
  if (contarUsoEl) contarUsoEl.checked = window.Atencao?.counted() ?? false;
  settingsModal.hidden = false;
}
function closeSettings() {
  if (settingsModal) settingsModal.hidden = true;
}

settingsClose?.addEventListener('click', closeSettings);
settingsModal?.addEventListener('click', (e) => {
  if (e.target === settingsModal) closeSettings();
});
for (const r of settingsModal?.querySelectorAll('input[name="photos-source"]') || []) {
  r.addEventListener('change', () => setPhotoSource(r.value));
}
photosImportBtn?.addEventListener('click', () => photosImportInput?.click());
photosImportInput?.addEventListener('change', async () => {
  const f = photosImportInput.files && photosImportInput.files[0];
  if (!f) return;
  try { await importPhotosLocal(f); }
  catch (err) { problemToast('abrir esse arquivo', err, 'Confira se é um arquivo de fotos do amora (.zip ou .ttl).'); }
  photosImportInput.value = '';
});
photosExportTtlBtn?.addEventListener('click', downloadTtl);
photosExportKitBtn?.addEventListener('click', () => {
  downloadKit().catch((err) => { console.warn('[kit] falhou:', err); showToast('Não deu para montar o arquivo. Tente de novo.', 5000, 'problem'); });
});
photosReloadBtn?.addEventListener('click', () => reloadPhotos());
wireSettingsControls();

// Export / Import dos settings em JSON-LD.
const SETTINGS_JSONLD_CONTEXT = {
  '@vocab': 'https://pedalhidrografi.co/terms/settings#',
  ph:        'https://id.pedalhidrografi.co/terms#',
};
// Snapshot do estado atual dos controles do painel Camadas (checkbox de
// visibilidade + slider de opacidade) por ID de layer. Fica fora de
// `settings` porque a fonte de verdade é o DOM da Leaflet, não o objeto JS.
function collectLayerStates() {
  const panel = document.querySelector('.layer-panel');
  if (!panel) return null;
  const out = {};
  panel.querySelectorAll('.layer-row').forEach((row) => {
    const id = row.dataset.id;
    if (!id) return;
    const cb = row.querySelector('input[type="checkbox"]');
    const rb = row.querySelector('input[type="radio"]');
    const slider = row.querySelector('input.opacity-slider');
    out[id] = {
      visible: cb ? cb.checked : (rb ? rb.checked : null),
      pct: slider ? Number(slider.value) : null,
    };
  });
  return out;
}
function applyLayerStates(states) {
  if (!states || typeof states !== 'object') return;
  const panel = document.querySelector('.layer-panel');
  if (!panel) return;
  for (const [id, state] of Object.entries(states)) {
    const row = panel.querySelector(`.layer-row[data-id="${CSS.escape(id)}"]`);
    if (!row) continue;
    if (state.visible !== null && state.visible !== undefined) {
      const cb = row.querySelector('input[type="checkbox"]');
      const rb = row.querySelector('input[type="radio"]');
      if (cb) {
        cb.checked = !!state.visible;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      } else if (rb && state.visible) {
        rb.checked = true;
        rb.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    if (Number.isFinite(state.pct)) {
      const slider = row.querySelector('input.opacity-slider');
      if (slider) {
        slider.value = String(state.pct);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  }
}
// URL dos layers customizáveis (XYZ + WMS) vive em localStorage —
// preservamos como parte do export pra trazer junto.
function collectCustomLayers() {
  let wms = null;
  try { wms = JSON.parse(localStorage.getItem('phidro:customWms') || 'null'); }
  catch { wms = null; }
  return {
    xyz: localStorage.getItem('phidro:customXyz') || null,
    wms,
  };
}
function applyCustomLayers(cfg) {
  if (!cfg) return;
  if (cfg.xyz) {
    localStorage.setItem('phidro:customXyz', cfg.xyz);
    if (typeof ensureCustomXyz === 'function') ensureCustomXyz(cfg.xyz);
  }
  if (cfg.wms) {
    localStorage.setItem('phidro:customWms', JSON.stringify(cfg.wms));
    if (typeof ensureCustomWms === 'function') ensureCustomWms(cfg.wms);
  }
}

function downloadSettingsJsonLd() {
  const doc = {
    '@context': SETTINGS_JSONLD_CONTEXT,
    '@type': 'AppSettings',
    generatedAt: new Date().toISOString(),
    ...JSON.parse(JSON.stringify(settings)),
    layers: collectLayerStates(),
    customLayers: collectCustomLayers(),
  };
  const blob = new Blob([JSON.stringify(doc, null, 2)],
    { type: 'application/ld+json' });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  saveFile(blob, `phidro-settings-${stamp}.jsonld`).then((r) => {
    if (r === 'shared' || r === 'downloaded') showToast('Ajustes guardados num arquivo.', 3500, 'done');
  });
}
async function importSettingsJsonLd(file) {
  const text = await file.text();
  let doc;
  try { doc = JSON.parse(text); }
  catch { throw new Error('JSON inválido'); }
  // Separa as duas chaves "fora-do-settings" (camadas e custom layers) do
  // resto antes do deep-merge — elas têm fluxos de aplicação próprios.
  const { '@context': _c, '@type': _t, generatedAt: _g,
          layers: layersState, customLayers, ...rest } = doc;
  const merged = migrateWelcomeSettings(_deepMerge(SETTINGS_DEFAULTS, _deepMerge(settings, rest)));
  // Cuidado: a fonte de imagens muda via setPhotoSource pra disparar reload.
  // Migra valores legados ('pi'/'cdn'/'auto') — um JSON-LD exportado de uma
  // sessão antiga pode trazê-los, e setPhotoSource só aceita 'server'/'local'.
  merged.photoSource = _migratePhotoSourceValue(merged.photoSource);
  const newPhotoSource = merged.photoSource;
  Object.assign(settings, merged);
  saveSettings();
  if (newPhotoSource && newPhotoSource !== photoSource) {
    setPhotoSource(newPhotoSource);
  }
  for (const el of settingsModal?.querySelectorAll('[data-setting]') || []) {
    syncSettingsControl(el);
  }
  applyAllSettings();
  applyCustomLayers(customLayers);
  // Aplica estados das camadas DEPOIS — os controles podem ter sido
  // recriados pela inicialização de camadas customizáveis acima.
  applyLayerStates(layersState);
  showToast('Ajustes trazidos do arquivo.', 3500, 'done');
}
document.getElementById('settings-export-btn')?.addEventListener(
  'click', downloadSettingsJsonLd);
const settingsImportInput = document.getElementById('settings-import-input');
document.getElementById('settings-import-btn')?.addEventListener(
  'click', () => settingsImportInput?.click());
settingsImportInput?.addEventListener('change', async () => {
  const f = settingsImportInput.files && settingsImportInput.files[0];
  if (!f) return;
  try { await importSettingsJsonLd(f); }
  catch (err) { console.warn('[ajustes] arquivo recusado:', err); showToast('Não deu para ler esse arquivo de ajustes.', 5000, 'problem'); }
  settingsImportInput.value = '';
});
document.getElementById('settings-reset-btn')?.addEventListener('click', async () => {
  if (!await confirmSheet({
    title: 'Voltar todos os ajustes ao padrão?',
    text: 'Vale para tudo o que está nesta tela. As suas rotas e as camadas ligadas não mudam.',
    confirmLabel: 'Voltar ao padrão',
  })) return;
  Object.assign(settings, JSON.parse(JSON.stringify(SETTINGS_DEFAULTS)));
  saveSettings();
  for (const el of settingsModal?.querySelectorAll('[data-setting]') || []) {
    syncSettingsControl(el);
  }
  applyAllSettings();
  showToast('Padrões restaurados.');
});

// ─── Cicloinfra (OSM) — estilo e rótulo ──────────────────────────────────────
// O que é "seguro-ish" pra bicicleta, conforme assado no FGB por
// scripts/build-viario.py (mesmo predicado da consulta Overpass anterior):
//   highway=cycleway                          ciclovia segregada
//   highway=path + bicycle=yes/designated     caminho compartilhado
//   highway=* + cycleway[:left|:right|:both]  via com ciclofaixa/faixa
//               = lane/track/…
// Tudo no mesmo ciano de destaque; espessura + tracejado sinalizam o tipo.
// A camada em si (cicloinfraLayer) fica lá em cima, junto da Morros e Águas.
//
// ATENÇÃO aos nomes das colunas: o GDAL SANEIA `cycleway:left` pra
// `cycleway_left` ao assar o FGB, então é assim que chegam aqui — nada de
// `tags['cycleway:left']`, que era a forma do Overpass.
function classifyCycloinfra(p) {
  if (p.highway === 'cycleway') return 'ciclovia';
  if (p.highway === 'path') return 'caminho compartilhado';
  if (p.cycleway || p.cycleway_left || p.cycleway_right || p.cycleway_both) {
    return 'ciclofaixa';
  }
  return '';
}

function styleForCycloinfra(p, detail) {
  const kind = classifyCycloinfra(p);
  // Ciclovia (segregada): contínua + grossa. Ciclofaixa (pintada na via):
  // tracejada + fina. Caminho compartilhado: pontilhado.
  if (kind === 'ciclovia') return { color: tokens.map.cicloinfra.line, weight: 4 };
  // Numa bbox grande, só a malha segregada — ciclofaixa e caminho
  // compartilhado são tracejados finos que somem visualmente nessa escala e
  // respondem pelo grosso das feições.
  if (detail === DETAIL_MAIN) return null;
  if (kind === 'caminho compartilhado') {
    return { color: tokens.map.cicloinfra.line, weight: 3, dashArray: '2 5' };
  }
  if (kind === 'ciclofaixa') {
    return { color: tokens.map.cicloinfra.line, weight: 3, dashArray: '6 4' };
  }
  return { color: tokens.map.cicloinfra.line, weight: 2 };
}

function cicloinfraTipFor(p) {
  const parts = [];
  if (p.name) parts.push(`<strong>${escapeHtml(p.name)}</strong>`);
  const kind = classifyCycloinfra(p);
  if (kind) parts.push(`<em>${kind}</em>`);
  if (p.surface) parts.push(`piso: ${escapeHtml(p.surface)}`);
  return parts.join(' · ') || 'cicloinfra';
}

// ─── Custom XYZ / WMS layers ─────────────────────────────────────────────────
let customXyzUrl = storage.get('phidro:customXyz') || '';   // storage: não lança sem cookies
let customXyzLayer = null;
let customWmsConfig = (() => {
  try { return JSON.parse(localStorage.getItem('phidro:customWms') || 'null'); }
  catch { return null; }
})();
let customWmsLayer = null;

function ensureCustomXyz(url) {
  if (!url) return null;
  if (customXyzLayer && customXyzUrl === url) return customXyzLayer;
  if (customXyzLayer && map.hasLayer(customXyzLayer)) map.removeLayer(customXyzLayer);
  customXyzUrl = url;
  customXyzLayer = L.tileLayer(url, {
    maxZoom: 22,
    opacity: 0.8,
    pane: LAYER_PANE('custom-xyz'),
    attribution: 'Custom XYZ',
  });
  localStorage.setItem('phidro:customXyz', url);
  return customXyzLayer;
}

function showCustomXyz() {
  if (!customXyzUrl) {
    promptCustomXyzUrl();
    if (!customXyzUrl) {
      // user cancelled — uncheck the box again
      const cb = document.querySelector('input[type="checkbox"][data-id="custom-xyz"]');
      if (cb) cb.checked = false;
      return;
    }
  }
  ensureCustomXyz(customXyzUrl);
  if (customXyzLayer && !map.hasLayer(customXyzLayer)) customXyzLayer.addTo(map);
}
function hideCustomXyz() {
  if (customXyzLayer && map.hasLayer(customXyzLayer)) map.removeLayer(customXyzLayer);
}

function promptCustomXyzUrl() {
  const url = prompt(
    'URL do tile XYZ (use {z}/{x}/{y} como placeholders):\n' +
      'Ex: https://server.example.com/tiles/{z}/{x}/{y}.png',
    customXyzUrl,
  );
  if (url == null) return;
  const trimmed = url.trim();
  if (!trimmed) {
    customXyzUrl = '';
    localStorage.removeItem('phidro:customXyz');
    hideCustomXyz();
    return;
  }
  ensureCustomXyz(trimmed);
  if (customXyzLayer && !map.hasLayer(customXyzLayer)) customXyzLayer.addTo(map);
  // Tick the checkbox in case it was unchecked
  const cb = document.querySelector('input[type="checkbox"][data-id="custom-xyz"]');
  if (cb) cb.checked = true;
  showToast(`Custom XYZ carregado`);
}

function ensureCustomWms(cfg) {
  if (!cfg || !cfg.service || !cfg.layers) return null;
  const sameAsBefore = customWmsLayer && customWmsConfig &&
    customWmsConfig.service === cfg.service &&
    customWmsConfig.layers === cfg.layers &&
    customWmsConfig.version === cfg.version;
  if (sameAsBefore) return customWmsLayer;
  if (customWmsLayer && map.hasLayer(customWmsLayer)) map.removeLayer(customWmsLayer);
  customWmsConfig = cfg;
  customWmsLayer = L.tileLayer.wms(cfg.service, {
    layers: cfg.layers,
    format: 'image/png',
    transparent: true,
    version: cfg.version || '1.3.0',
    opacity: 0.8,
    maxZoom: 22,
    pane: LAYER_PANE('custom-wms'),
    attribution: 'Custom WMS',
  });
  localStorage.setItem('phidro:customWms', JSON.stringify(cfg));
  return customWmsLayer;
}

function showCustomWms() {
  if (!customWmsConfig) {
    promptCustomWmsConfig();
    if (!customWmsConfig) {
      const cb = document.querySelector('input[type="checkbox"][data-id="custom-wms"]');
      if (cb) cb.checked = false;
      return;
    }
  }
  ensureCustomWms(customWmsConfig);
  if (customWmsLayer && !map.hasLayer(customWmsLayer)) customWmsLayer.addTo(map);
}
function hideCustomWms() {
  if (customWmsLayer && map.hasLayer(customWmsLayer)) map.removeLayer(customWmsLayer);
}

function promptCustomWmsConfig() {
  const service = prompt(
    'URL do servidor WMS:\nEx: https://example.com/geoserver/wms',
    customWmsConfig?.service || '',
  );
  if (service == null) return;
  const s = service.trim();
  if (!s) {
    customWmsConfig = null;
    localStorage.removeItem('phidro:customWms');
    hideCustomWms();
    return;
  }
  const layers = prompt(
    'Nome da camada WMS (use vírgula para múltiplas):\nEx: workspace:layerName',
    customWmsConfig?.layers || '',
  );
  if (layers == null) return;
  const l = layers.trim();
  if (!l) return;
  ensureCustomWms({ service: s, layers: l, version: customWmsConfig?.version || '1.3.0' });
  if (customWmsLayer && !map.hasLayer(customWmsLayer)) customWmsLayer.addTo(map);
  const cb = document.querySelector('input[type="checkbox"][data-id="custom-wms"]');
  if (cb) cb.checked = true;
  showToast(`Custom WMS carregado`);
}

// "Where am I" control (leaflet-locatecontrol). Adds the small target icon
// in the top-left of the map AND wires the topbar "📍 Localização" button
// to trigger it programmatically — same control instance, two affordances.
//
// Subclasse do controle: o original desliga e dá um alert() em inglês em
// QUALQUER erro que não seja timeout — e o iPhone manda "sem fix por enquanto"
// (túnel, viaduto, dentro de prédio, copa de árvore) como POSITION_UNAVAILABLE
// (code 2): o ponto azul sumia de vez no meio do pedal atrás de um alerta
// bloqueante. Aqui: code 2/3 → o watch do navegador segue vivo (o erro não é
// fatal), UM aviso por queda e o ponto esmaece até o próximo fix; code 1
// (permissão negada) → para e diz onde liberar. Nunca alert().
let locateControl = null;
const LocateBase = L.Control.Locate?.LocateControl;
if (LocateBase && L.control.locate) {
  const PhLocate = LocateBase.extend({
    _onLocationError(err) {
      if (err && err.code === 1) {
        this.stop();
        showToast(geoDeniedHelp(), 10000);
        return;
      }
      map.getContainer().classList.add('locate-no-fix');
      if (!this._phNoFixWarned) {
        this._phNoFixWarned = true;
        showToast('Sem sinal de GPS agora — continuo tentando.');
      }
    },
    _onLocationFound(e) {
      this._phNoFixWarned = false;
      map.getContainer().classList.remove('locate-no-fix');
      return LocateBase.prototype._onLocationFound.call(this, e);
    },
    stop() {
      this._phNoFixWarned = false;
      map.getContainer().classList.remove('locate-no-fix');
      return LocateBase.prototype.stop.call(this);
    },
  });
  locateControl = new PhLocate({
    position: 'topleft',
    // 'once': centraliza/zooma só no PRIMEIRO fix; depois disso o mapa não se
    // mexe mais (cada update do watchPosition reposicionava + re-zoomava pra
    // caber o círculo de precisão, que vai encolhendo → ficava dando zoom).
    setView: 'once',
    flyTo: true,
    cacheLocation: true,
    drawCircle: true,
    showPopup: false,
    keepCurrentZoomLevel: false,
    // Sem o cone de bússola: ele ignorava a rotação do mapa (apontava errado
    // com o mapa girado) e redesenhava o marcador a cada deviceorientation
    // (~60 Hz no iPhone, a pedalada inteira).
    showCompass: false,
    locateOptions: { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    // Redes de segurança — os caminhos acima já tratam tudo, mas nenhum erro
    // deste controle pode cair no alert() padrão da biblioteca.
    onLocationError: () => {},
    onLocationOutsideMapBounds: (ctl) => { ctl.stop(); showToast('Fora dos limites do mapa'); },
    strings: {
      title: 'Mostrar minha localização',
      metersUnit: 'm',
      feetUnit: 'ft',
      popup: 'Você está a até {distance} {unit} deste ponto',
      outsideMapBoundsMsg: 'Fora dos limites do mapa',
    },
  }).addTo(map);
}
// Onde liberar a localização quando ela foi negada (code 1 / NOT_AUTHORIZED).
// "Ajustes" aqui é o app de Ajustes do aparelho, não o ⚙ do amora.
function geoDeniedHelp() {
  if (liveIsNative()) return 'Localização bloqueada para o app — libere em Ajustes do aparelho › Amora › Localização.';
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (ios) return 'Localização bloqueada — libere em Ajustes do iPhone › Privacidade e Segurança › Serviços de Localização › Sites do Safari (“Durante o Uso”) e tente de novo.';
  return 'Localização bloqueada — permita a localização deste site nas configurações do navegador (ícone ao lado do endereço) e tente de novo.';
}
// ─── Rotação do mapa (leaflet-rotate) ───────────────────────────────────────
// O plugin gira; aqui moram os ajustes do amora por cima dele:
//  1. Botão do norte PRÓPRIO: o do plugin (rotateControl) cicla três modos a
//     cada clique (pinça livre → bússola do aparelho → travado), o que
//     confunde. O nosso só aparece com o mapa girado, a agulha aponta o norte
//     e o clique volta pro norte com uma animação curta.
//  2. Shift+roda PRÓPRIO: o do plugin (shiftKeyRotate) só lê deltaY, e no
//     macOS o Shift vira a roda vertical em horizontal (deltaY = 0) — não
//     girava. Aqui vale deltaY OU deltaX, proporcional ao delta (trackpad gira
//     suave; roda de mouse anda ~5° por dente).
//  3. ZONA MORTA na pinça: o plugin gira desde o primeiro grau, então todo zoom
//     de dois dedos entortava o mapa um pouco. Só gira depois de
//     ROTATE_DEADZONE_DEG de torção — e desconta esses graus, pra não pular.
//  4. `rotateend`: o plugin só dispara `rotate`, a cada passo do gesto; quem
//     precisa esperar o giro assentar (a relaxação das fotos) ouve este.
//  5. Toque de dois dedos PARADO: o `_onTouchEnd` do plugin, quando os dedos
//     não se mexeram, zera `_zooming` mas esquece `_rotating` e deixa os
//     listeners de documento presos — a pinça seguinte era ignorada (voltava
//     pro fim da pinça anterior) ou, na 1ª da sessão, jogava o mapa pra zoom
//     NaN no polo sul. Remendado na INSTÂNCIA (não no arquivo vendorado).
//  6. TouchZoom órfão: o init hook do Leaflet já tinha criado e ligado o
//     TouchZoom do core antes de o plugin re-registrar o seu — os dois
//     moviam o mapa a cada quadro da pinça. Desligamos o do core.
// O rumo NÃO persiste entre sessões: o app sempre abre com o norte pra cima
// (um reload/descarte da MESMA aba restaura a vista — ver restoreSessionView).
const ROTATE_DEADZONE_DEG = 15;
if (typeof map.setBearing === 'function' && map.options.rotate) setupMapRotation();

function setupMapRotation() {
  const container = map.getContainer();
  // Ângulo em (-180, 180] — a menor volta entre dois rumos.
  const wrap180 = (deg) => ((deg % 360) + 540) % 360 - 180;

  // 4) rotateend
  let rotateEndTimer = null;
  map.on('rotate', () => {
    clearTimeout(rotateEndTimer);
    rotateEndTimer = setTimeout(() => map.fire('rotateend'), 250);
  });

  // 3) zona morta: embrulha o setBearing da INSTÂNCIA só enquanto há dois dedos
  //    na tela — o handler de pinça do plugin chama map.setBearing, e as outras
  //    origens (botão, Shift+roda) passam direto.
  let pinch = null;   // { start, offset } — offset null até vencer a zona morta
  container.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) pinch = { start: map.getBearing(), offset: null };
  }, { capture: true, passive: true });
  const endPinch = (e) => { if (e.touches.length < 2) pinch = null; };
  container.addEventListener('touchend', endPinch, { capture: true, passive: true });
  container.addEventListener('touchcancel', endPinch, { capture: true, passive: true });
  const rawSetBearing = map.setBearing.bind(map);
  map.setBearing = (deg) => {
    if (!pinch) return rawSetBearing(deg);
    const delta = wrap180(deg - pinch.start);
    if (pinch.offset === null) {
      if (Math.abs(delta) < ROTATE_DEADZONE_DEG) return map;   // ainda é só zoom
      pinch.offset = Math.sign(delta) * ROTATE_DEADZONE_DEG;
    }
    return rawSetBearing(deg - pinch.offset);
  };

  // 5) toque de dois dedos parado. O plugin prende os listeners de documento
  //    com a referência `this._onTouchEnd` lida no touchstart — trocar o método
  //    da instância aqui (antes do 1º gesto) faz o bind pegar este embrulho.
  const tg = map.touchGestures;
  if (tg && typeof tg._onTouchEnd === 'function') {
    const pluginTouchEnd = tg._onTouchEnd;
    tg._onTouchEnd = function (e) {
      if (!this._moved) {
        this._zooming = false;
        this._rotating = false;
        L.DomEvent
          .off(document, 'touchmove', this._onTouchMove, this)
          .off(document, 'touchend touchcancel', this._onTouchEnd, this);
        return;
      }
      return pluginTouchEnd.call(this, e);
    };
  }
  // 6) TouchZoom órfão do core: é o handler com _onTouchStart que não é o
  //    touchGestures do plugin (map.touchZoom já aponta pro do plugin). O
  //    removeHooks do core tira a classe leaflet-touch-zoom, que o do plugin
  //    também usa (é ela que dá o touch-action: none) — devolvemos.
  for (const h of map._handlers || []) {
    if (h === tg || h === map.touchZoom || typeof h._onTouchStart !== 'function') continue;
    if (h._map !== map || !h.enabled?.()) continue;
    h.disable();
    if (map.touchZoom?.enabled?.()) L.DomUtil.addClass(container, 'leaflet-touch-zoom');
  }

  // 2) Shift+roda. Captura no container + stopImmediatePropagation: o
  //    scrollWheelZoom do Leaflet escuta a roda no MESMO container e daria zoom
  //    junto. Sobre um controle (painel de camadas etc.) a roda é dele.
  container.addEventListener('wheel', (e) => {
    if (!e.shiftKey || e.target.closest('.leaflet-control')) return;
    const d = e.deltaY || e.deltaX;
    if (!d) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const perUnit = e.deltaMode ? 5 : 0.05;   // linhas (Firefox) vs pixels
    map.setBearing(map.getBearing() + Math.max(-5, Math.min(5, d * perUnit)));
  }, { capture: true, passive: false });

  // 1) botão do norte
  let anim = null;
  function animateBearingTo(target) {
    cancelAnimationFrame(anim);
    const from = map.getBearing();
    const delta = wrap180(target - from);
    const t0 = performance.now(), dur = 300;
    const step = (now) => {
      const t = Math.min(1, (now - t0) / dur);
      const ease = 1 - (1 - t) ** 3;
      map.setBearing(from + delta * ease);
      if (t < 1) anim = requestAnimationFrame(step);
    };
    anim = requestAnimationFrame(step);
  }
  const NorthControl = L.Control.extend({
    options: { position: 'topleft' },
    onAdd() {
      const bar = L.DomUtil.create('div', 'leaflet-bar leaflet-control-north');
      const a = L.DomUtil.create('a', '', bar);
      a.href = '#';
      a.setAttribute('role', 'button');
      a.title = 'Girar de volta: norte pra cima';
      a.setAttribute('aria-label', a.title);
      // Agulha: metade norte vermelha, sul cinza (a do plugin, em SVG inline).
      a.innerHTML = '<svg class="north-needle" viewBox="0 0 29 29" width="26" height="26" aria-hidden="true">'
        + `<path d="M10.5 14l4-8 4 8h-8z" fill="${tokens.map.compass.north}"/><path d="M10.5 16l4 8 4-8h-8z" fill="${tokens.map.compass.south}"/></svg>`;
      this._bar = bar;
      this._needle = a.firstChild;
      L.DomEvent.disableClickPropagation(bar);
      L.DomEvent.on(a, 'click', (e) => { L.DomEvent.preventDefault(e); animateBearingTo(0); });
      map.on('rotate', this._sync, this);
      this._sync();
      return bar;
    },
    onRemove() { map.off('rotate', this._sync, this); },
    _sync() {
      const b = map.getBearing();
      // Some quando está (praticamente) no norte — a coluna da esquerda não
      // ganha um botão inútil no uso normal.
      this._bar.style.display = Math.abs(wrap180(b)) < 0.5 ? 'none' : '';
      this._needle.style.transform = `rotate(${b}deg)`;
    },
  });
  new NorthControl().addTo(map);
}

// ─── Localização ao vivo ──────────────────────────────────────────────────
// Compartilhamento de posição em tempo (quase) real: opt-in, pseudônimo,
// efêmero. O mesmo substrato roda em três cenários: (a) browser com tela
// ligada/app em foco → watchPosition; (b) browser em segundo plano → pausa
// (limite da plataforma: o iPhone congela o watch com a tela apagada — o
// modal avisa, e com o celular no guidão um wake lock segura a tela acesa);
// (c) shell nativo (Capacitor) → o plugin de background-geolocation chama
// `window.phidroLivePush(coords)` mesmo com a tela apagada. Toda a
// visualização é idêntica independente da fonte do fix.
//
// Rede (pedal em grupo, 4G): o poll é INCREMENTAL (GET /live-locations?since=
// → as posições atuais + só os pontos novos de cada rastro; a 1ª carga vem
// emagrecida pelo servidor), um pedido por vez, com timeout e backoff; a idade
// dos marcadores corre no cliente (sem conexão ninguém fica "agora" pra
// sempre) e um chip avisa "sem conexão". Os meus fixes que não saíram ficam
// numa fila e vão no próximo envio que der certo.
const LIVE_ID_KEY = 'phidro:liveId';
// Único ponto que monta a URL dos endpoints /live-*: no browser fica
// same-origin (base vazia); o shell nativo seta window.PHIDRO_API_BASE
// (ou carrega o site via server.url, caso em que isto também fica vazio).
function liveApiUrl(path) { return (window.PHIDRO_API_BASE || '') + path; }
function liveId() {
  let id = null;
  try { id = localStorage.getItem(LIVE_ID_KEY); } catch {}
  if (!id || !/^[0-9a-fA-F-]{1,64}$/.test(id)) {
    id = (crypto?.randomUUID?.() || (Date.now().toString(16) + Math.random().toString(16).slice(2)))
      .replace(/[^0-9a-fA-F-]/g, '').slice(0, 64);
    try { localStorage.setItem(LIVE_ID_KEY, id); } catch {}
  }
  return id;
}
// Cor estável por pessoa: hash do id → matiz. Mesma pessoa, mesma cor entre
// atualizações; pessoas diferentes ficam distinguíveis.
function liveColorForId(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  // cores-de-dados: início — matiz calculado do token de cada pessoa
  return `hsl(${h % 360}, 72%, 48%)`;
  // cores-de-dados: fim
}

let _liveWatchId = null;       // id do navigator.geolocation.watchPosition
let _liveGeoErrShown = false;  // já avisei de falha de GPS (code 2/3) nesta sessão de envio?
// Ver e transmitir são independentes: dá pra ver as pessoas no mapa sem
// transmitir a própria posição (e vice-versa). Cada um tem seu flag de
// estado aplicado pra evitar start/stop repetido.
let _liveViewing = false;      // poll + render ligado
let _liveSharing = false;      // transmissão da minha posição ligada
let _liveBandOpacity = 0.7;    // opacidade dos pontos do rastro (slider em Pessoas ao vivo)
// token -> { marker, trail, ticks, tickDots, acc, last, pts, mine, iconKey }
//   last = posição atual {id, name, lat, lng, ts, accuracy, heading}
//   pts  = rastro local [[lat, lng, acc|null, ts], …] em ordem de ts
//   (ts = instante do fix no relógio do SERVIDOR, em s)
const _personMarkers = new Map();
// Ajustes por pessoa (clique no dot abre um popup): { token: {color?, opacity?, hideHistory?} }.
// Persistido localmente, aplicado em upsertPersonMarker.
const LIVE_OVERRIDES_KEY = 'phidro:livePersonOverrides';
let _personOverrides = {};
try { _personOverrides = JSON.parse(localStorage.getItem(LIVE_OVERRIDES_KEY)) || {}; } catch { _personOverrides = {}; }
function saveLiveOverrides() {
  try { localStorage.setItem(LIVE_OVERRIDES_KEY, JSON.stringify(_personOverrides)); } catch {}
}
// Os ajustes-por-pessoa usam tokens efêmeros como chave; sem poda o mapa cresce
// pra sempre no localStorage. `ts` é gravado quando o usuário mexe nos ajustes
// de alguém (reapply abaixo). Entradas sem ts (legado) ganham carimbo agora; as
// não-tocadas há mais de 30 dias são descartadas.
const LIVE_OVERRIDE_TTL_MS = 30 * 24 * 3600 * 1000;
function pruneLiveOverrides() {
  const now = Date.now();
  let changed = false;
  for (const [token, ov] of Object.entries(_personOverrides)) {
    if (!ov || typeof ov !== 'object') { delete _personOverrides[token]; changed = true; continue; }
    if (!Number.isFinite(ov.ts)) { ov.ts = now; changed = true; }
    else if (now - ov.ts > LIVE_OVERRIDE_TTL_MS) { delete _personOverrides[token]; changed = true; }
  }
  if (changed) saveLiveOverrides();
}
pruneLiveOverrides();

function livePeoplePane() {
  if (!map.getPane('livePeople')) {
    const pane = map.createPane('livePeople', NOROTATE_PANE);
    pane.style.zIndex = '660';   // acima de clipMarkers (650) e fotos (600)
  }
  return 'livePeople';
}
function liveTrailsPane() {
  if (!map.getPane('liveTrails')) {
    // Linha gira com o mapa → rotatePane; com a rotação ligada, o rastro fica
    // sob TODOS os marcadores (o norotatePane inteiro vem por cima), não só
    // sob os dots das pessoas.
    const pane = map.createPane('liveTrails', ROTATE_PANE);
    pane.style.zIndex = '655';   // linhas de rastro abaixo dos dots (660)
  }
  return 'liveTrails';
}
// Seta de rumo: o marcador mora no norotatePane (fica "em pé" com o mapa
// girado), então soma o rumo do mapa pra apontar pro rumo REAL — 0° = norte.
function liveArrowTransform(heading) {
  const b = typeof map.getBearing === 'function' ? (map.getBearing() || 0) : 0;
  return `translate(-50%,-50%) rotate(${Math.round(heading + b)}deg) translateY(-20px)`;
}
// divIcon de uma pessoa ao vivo — anel colorido + inicial + (opcional) seta
// de rumo. Classe própria (.live-person), distinta do .photo-dot. `stale`
// (sem fix recente) tira o pulso "ao vivo" via .is-stale.
function personDivIcon(p, mine, stale, color) {
  color = color || (mine ? tokens.map.live.me : liveColorForId(p.id));
  const initial = (p.name || '').trim().charAt(0).toUpperCase() || '•';
  const heading = Number.isFinite(p.heading) ? p.heading : null;
  const arrow = heading != null
    ? `<div class="live-person-arrow" style="transform:${liveArrowTransform(heading)}"></div>` : '';
  const label = p.name
    ? `<div class="live-person-label">${escapeHtml(p.name)}</div>` : '';
  const cls = 'live-person' + (mine ? ' is-me' : '') + (stale ? ' is-stale' : '');
  return L.divIcon({
    className: 'live-person-wrap',
    html: `<div class="${cls}" style="--live-color:${color}">`
        + `${arrow}<div class="live-person-dot">${escapeHtml(initial)}</div>${label}</div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
    popupAnchor: [0, -18],
  });
}
// Girar o mapa só mexe no transform das setas (sem refazer os ícones).
function syncLiveArrows() {
  for (const e of _personMarkers.values()) {
    if (!Number.isFinite(e.last?.heading)) continue;
    const el = e.marker.getElement()?.querySelector('.live-person-arrow');
    if (el) el.style.transform = liveArrowTransform(e.last.heading);
  }
}
if (typeof map.getBearing === 'function') map.on('rotate', syncLiveArrows);

// Idade (s) → opacidade do marcador. Janela de 3h: fresco = 1, esmaece
// gradualmente e estaciona em ~0.35 depois de ~20 min sem novo fix.
function liveOpacityForAge(age) {
  if (!Number.isFinite(age)) return 1;
  return Math.max(0.35, 1 - age / 1800);
}
const LIVE_STALE_AGE_S = 120;   // sem fix há mais que isto → marcador "parado"
// Idade (s) → texto "há quanto tempo" pros tooltips dos pontos do rastro.
function formatLiveAgo(sec) {
  if (!Number.isFinite(sec)) return '';
  if (sec < 10) return 'agora';
  if (sec < 60) return `há ${Math.round(sec)} s`;
  if (sec < 3600) return `há ${Math.round(sec / 60)} min`;
  return `há ${(sec / 3600).toFixed(1).replace('.', ',')} h`;
}
// Duração (s) → "45 s" / "3 min" / "1 h 5 min" (avisos de transmissão parada).
function formatLiveDur(sec) {
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 3600) return `${Math.round(sec / 60)} min`;
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}
// Relógio: as idades são calculadas AQUI, do instante do fix (`ts`, relógio do
// servidor) + a diferença de relógio medida a cada poll. Assim elas continuam
// correndo com o poll falhando — antes vinham prontas do servidor e, sem
// conexão, todo mundo ficava "agora" e opaco na última posição conhecida.
let _liveSkewS = 0;            // relógio do servidor − Date.now(), em s
function liveAgeOf(ts) {
  return Number.isFinite(ts) ? Math.max(0, Date.now() / 1000 + _liveSkewS - ts) : NaN;
}

// Aparência de uma pessoa: cor/opacidade (ajustes por pessoa) + idade agora.
function livePersonStyle(e) {
  const ov = _personOverrides[e.last.id] || {};
  return {
    color: ov.color || (e.mine ? tokens.map.live.me : liveColorForId(e.last.id)),
    opMul: Number.isFinite(ov.opacity) ? Math.max(0, Math.min(1, ov.opacity)) : 1,
    showHistory: ov.hideHistory !== true,
    age: liveAgeOf(e.last.ts),
  };
}
// O que depende da IDADE (esmaecer, perder o pulso, o círculo de precisão) —
// refeito também ENTRE polls pelo tick, sem mexer no rastro. O ícone só é
// recriado quando algo dele mudou (antes: setIcon a cada poll).
function applyPersonAge(e, st = livePersonStyle(e)) {
  const p = e.last;
  const stale = st.age > LIVE_STALE_AGE_S;
  const hdg = Number.isFinite(p.heading) ? Math.round(p.heading) : '';
  const key = `${p.name}|${hdg}|${stale ? 1 : 0}|${st.color}|${e.mine ? 1 : 0}`;
  if (key !== e.iconKey) {
    e.iconKey = key;
    e.marker.setIcon(personDivIcon(p, e.mine, stale, st.color));
  }
  const fade = liveOpacityForAge(st.age);
  e.marker.setOpacity(fade * st.opMul);
  if (e.acc) e.acc.setStyle({ opacity: 0.55 * fade * st.opMul, fillOpacity: 0.1 * fade * st.opMul });
}
function refreshLiveAges() {
  for (const e of _personMarkers.values()) applyPersonAge(e);
}

function upsertPersonMarker(p, pts, mine) {
  const ll = [p.lat, p.lng];
  let e = _personMarkers.get(p.id);
  if (!e) {
    const marker = L.marker(ll, { icon: personDivIcon(p, mine, false, null),
      pane: livePeoplePane(), zIndexOffset: 1000 });
    marker.addTo(map);
    marker.on('click', () => openLivePersonControls(p.id));
    e = { marker, trail: null, ticks: null, tickDots: [], acc: null, last: p, pts, mine, iconKey: '' };
    // Tooltip calculado ao abrir: mostra a idade de AGORA, não a do último poll.
    marker.bindTooltip(() => formatLiveAgo(liveAgeOf(e.last.ts)), { direction: 'top' });
    _personMarkers.set(p.id, e);
  } else {
    e.marker.setLatLng(ll);
  }
  e.last = p; e.pts = pts; e.mine = mine;   // guardados p/ reaplicar ajustes na hora
  const st = livePersonStyle(e);
  const { color, opMul, showHistory } = st;
  // Incerteza da posição ATUAL como círculo de verdade, em metros: um fix
  // grosseiro (Wi-Fi/antena, ±1 km) não pode parecer um ponto nítido.
  const accM = Number.isFinite(p.accuracy) && p.accuracy > 0 ? Math.min(p.accuracy, 5000) : 0;
  if (accM) {
    if (!e.acc) {
      e.acc = L.circle(ll, { pane: liveTrailsPane(), radius: accM, color, fillColor: color,
        weight: 1, interactive: false }).addTo(map);
    } else {
      e.acc.setLatLng(ll);
      e.acc.setRadius(accM);
      e.acc.setStyle({ color, fillColor: color });
    }
  } else if (e.acc) {
    map.removeLayer(e.acc); e.acc = null;
  }
  applyPersonAge(e, st);

  // Trajetória = uma LINHA conectando os fixes + um PONTO em cada fix cujo raio
  // reflete a incerteza (precisão) daquele ponto. `showHistory` (toggle no
  // popup) esconde tudo, deixando só o dot atual. Passamos só [lat,lng] pra
  // linha — L.toLatLng() devolve null pra arrays de 4 elementos e estoura o
  // _projectLatlngs no zoom.
  const line = showHistory ? pts.map((q) => [q[0], q[1]]) : [];
  if (line.length >= 2) {
    if (!e.trail) {
      e.trail = L.polyline(line, { pane: liveTrailsPane(), color,
        weight: 2, opacity: 0.7 * opMul, interactive: false }).addTo(map);
    } else {
      e.trail.setLatLngs(line);
      e.trail.setStyle({ color, opacity: 0.7 * opMul });
    }
  } else if (e.trail) {
    map.removeLayer(e.trail); e.trail = null;
  }
  // Pontos do rastro: raio cresce com a incerteza (px); hover/toque mostra "há
  // quanto tempo". ~40 por pessoa, espaçados no TEMPO (o rastro local mistura a
  // 1ª carga emagrecida com os pontos densos dos deltas — amostrar por índice
  // amontoaria os pontos no fim). Reusa os circleMarkers entre polls
  // (setLatLng/setStyle) em vez de destruir+recriar ~40 layers a cada poll.
  if (!e.ticks) { e.ticks = L.layerGroup().addTo(map); e.tickDots = []; }
  const sampled = [];
  if (showHistory && pts.length) {
    const span = pts[pts.length - 1][3] - pts[0][3];
    const step = span > 0 ? span / 40 : Infinity;
    let next = -Infinity;
    for (const q of pts) {
      if (q[3] >= next) { sampled.push(q); next = q[3] + step; }
    }
  }
  for (let k = 0; k < sampled.length; k++) {
    const q = sampled[k];
    const acc = Number.isFinite(q[2]) && q[2] > 0 ? q[2] : 0;
    const radius = Math.max(2.5, Math.min(14, 2 + acc / 5));   // px ~ incerteza
    let dot = e.tickDots[k];
    if (!dot) {
      // Sem borda (stroke:false) — assim opacidade 0 some de vez.
      dot = L.circleMarker([q[0], q[1]], { pane: liveTrailsPane(), radius,
        stroke: false, fillColor: color, fillOpacity: _liveBandOpacity * opMul });
      dot.on('click', () => dot.openTooltip());   // suporte a toque
      dot.bindTooltip(() => formatLiveAgo(liveAgeOf(dot._liveTs)), { direction: 'top', sticky: true });
      dot.addTo(e.ticks);
      e.tickDots[k] = dot;
    } else {
      dot.setLatLng([q[0], q[1]]);
      dot.setRadius(radius);
      dot.setStyle({ fillColor: color, fillOpacity: _liveBandOpacity * opMul });
    }
    dot._liveTs = q[3];
  }
  // Remove o excedente (rastro encolheu ou histórico foi escondido).
  for (let k = sampled.length; k < e.tickDots.length; k++) {
    if (e.tickDots[k]) e.ticks.removeLayer(e.tickDots[k]);
  }
  e.tickDots.length = sampled.length;
}

// Popup de ajustes por pessoa — aberto ao clicar no dot. Cor, opacidade e
// toggle "mostrar histórico" (rastro + faixa + pontos). Persiste por token.
function openLivePersonControls(token) {
  const e = _personMarkers.get(token);
  if (!e) return;
  const ov = _personOverrides[token] || (_personOverrides[token] = {});
  const p = e.last || {};
  const mine = token === liveId();
  const curColor = ov.color || (mine ? tokens.map.live.me : liveColorForId(token));
  const op = Number.isFinite(ov.opacity) ? Math.round(ov.opacity * 100) : 100;
  const showHist = ov.hideHistory !== true;
  const html =
    '<div class="live-ctrl">' +
    `<div class="live-ctrl-name">${escapeHtml(p.name || 'Sem apelido')}</div>` +
    `<label>Cor <input type="color" class="lc-color" value="${curColor}"></label>` +
    `<label>Opacidade <input type="range" class="lc-op" min="10" max="100" value="${op}"></label>` +
    `<label class="lc-hist-row"><input type="checkbox" class="lc-hist"${showHist ? ' checked' : ''}> Mostrar histórico</label>` +
    '<button type="button" class="lc-reset">Restaurar padrão</button>' +
    '</div>';
  const popup = L.popup({ className: 'live-ctrl-popup', closeButton: true })
    .setLatLng(e.marker.getLatLng()).setContent(html).openOn(map);
  const root = popup.getElement();
  if (!root) return;
  const reapply = () => { ov.ts = Date.now(); saveLiveOverrides(); if (e.last) upsertPersonMarker(e.last, e.pts, mine); };
  root.querySelector('.lc-color').addEventListener('input', (ev) => { ov.color = ev.target.value; reapply(); });
  root.querySelector('.lc-op').addEventListener('input', (ev) => { ov.opacity = Number(ev.target.value) / 100; reapply(); });
  root.querySelector('.lc-hist').addEventListener('change', (ev) => { ov.hideHistory = !ev.target.checked; reapply(); });
  root.querySelector('.lc-reset').addEventListener('click', () => {
    delete _personOverrides[token]; saveLiveOverrides();
    if (e.last) upsertPersonMarker(e.last, e.pts, mine);
    map.closePopup(popup);
  });
}

function removePersonMarker(token) {
  const e = _personMarkers.get(token);
  if (!e) return;
  if (e.marker) map.removeLayer(e.marker);
  if (e.acc) map.removeLayer(e.acc);
  if (e.trail) map.removeLayer(e.trail);
  if (e.ticks) map.removeLayer(e.ticks);
  _personMarkers.delete(token);
}
function clearPersonMarkers() {
  for (const token of [..._personMarkers.keys()]) removePersonMarker(token);
}

// ── Envio: fila de fixes, um POST por vez ──────────────────────────────────
// Cada fix aceito (throttle de shareMs + filtro de precisão) entra na fila; o
// POST leva a fila inteira — o mais novo vira a posição atual e os anteriores
// vão em `points` com a idade (o servidor os retrodata no rastro). Sem
// conexão, a fila cresce (acima de LIVE_OUTBOX_MAX a metade mais velha é
// rarefeita) e sai no próximo envio que der certo: o rastro volta sem buraco,
// em vez de uma reta. Parar de transmitir descarta a fila.
const LIVE_OUTBOX_MAX = 120;
const LIVE_POST_TIMEOUT_MS = 10000;
const LIVE_ACC_GOOD_M = 150;       // precisão pior que isto: só se nada melhor vier em…
const LIVE_ACC_GRACE_MS = 30000;   // …30 s (o 1º fix do iPhone costuma ser Wi-Fi/antena, 65–1400 m)
const LIVE_ACC_COARSE_M = 1000;    // ≥ 1 km: "Localização Precisa" desligada — avisa uma vez
const LIVE_STALL_MS = 60000;       // sem envio confirmado há mais que isto → avisa
let _liveOutbox = [];              // [{lat, lng, acc, hdg, t(ms do fix)}] ainda não confirmados
let _livePostCtl = null;           // AbortController do POST em voo
let _livePostFails = 0;            // falhas seguidas (backoff do reenvio + chip)
let _livePostRetryAt = 0;          // antes disto não tenta de novo (Date.now())
let _liveLastFixMs = 0;            // último fix aceito na fila (throttle de shareMs)
let _liveLastGoodFixMs = 0;        // último fix com precisão boa
let _liveLastOkMs = 0;             // último POST confirmado pelo servidor
let _liveShareStartMs = 0;         // início desta sessão de envio
let _liveCoarseWarned = false;     // já avisou de localização aproximada nesta sessão?
let _liveStallWarned = false;      // já avisou desta parada (reseta no próximo envio ok)

// Chamado tanto pelo watchPosition do browser quanto pelo bridge nativo
// (window.phidroLivePush). `fixTimeMs` = quando o aparelho obteve o fix.
function sendLivePosition(lat, lng, accuracy, heading, fixTimeMs) {
  if (!settings.liveLocation?.enabled) return;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  const now = Date.now();
  const acc = Number.isFinite(accuracy) && accuracy > 0 ? accuracy : null;
  // Filtro de precisão: fix grosseiro só vai se nada melhor chegou nos últimos
  // 30 s — senão um fix de 1,4 km vira um ponto nítido longe do grupo (e antes
  // ainda travava o throttle, barrando o fix bom que vinha logo depois).
  if (acc == null || acc <= LIVE_ACC_GOOD_M) _liveLastGoodFixMs = now;
  else if (now - _liveLastGoodFixMs < LIVE_ACC_GRACE_MS) return;
  else if (acc >= LIVE_ACC_COARSE_M && !_liveCoarseWarned) {
    _liveCoarseWarned = true;
    const km = (acc / 1000).toFixed(1).replace('.', ',');
    showToast(`Sua localização está aproximada (±${km} km). Pra transmitir a posição exata, ative a “Localização Precisa” nos ajustes de localização do aparelho.`, 9000);
  }
  const minGap = Math.max(1000, settings.liveLocation?.shareMs || 5000);
  if (now - _liveLastFixMs < minGap) return;
  _liveLastFixMs = now;
  const t = Number.isFinite(fixTimeMs) && fixTimeMs > 0 ? Math.min(now, fixTimeMs) : now;
  _liveOutbox.push({ lat, lng, acc, hdg: Number.isFinite(heading) ? heading : null, t });
  if (_liveOutbox.length > LIVE_OUTBOX_MAX) {
    const half = Math.floor(_liveOutbox.length / 2);
    _liveOutbox = _liveOutbox.filter((_, i) => i >= half || i % 2 === 0);
  }
  noteLiveBeat();
  flushLiveOutbox();
  if (_livePostFails) renderLiveChip();   // contagem da fila em dia no chip
}
function flushLiveOutbox() {
  if (_livePostCtl || !_liveOutbox.length || Date.now() < _livePostRetryAt) return;
  const batch = _liveOutbox.slice();
  const nowMs = Date.now();
  const ageOf = (f) => Math.max(0, Math.round((nowMs - f.t) / 100) / 10);
  const last = batch[batch.length - 1];
  const body = { id: liveId(), name: (settings.liveLocation?.displayName || '').trim().slice(0, 40),
    lat: last.lat, lng: last.lng, ttl: settings.liveLocation?.ttlSec ?? 10800 };
  if (last.acc != null) body.accuracy = last.acc;
  if (last.hdg != null) body.heading = last.hdg;
  if (ageOf(last) >= 1) body.age = ageOf(last);
  if (batch.length > 1) {
    body.points = batch.slice(0, -1).map((f) => {
      const q = { lat: f.lat, lng: f.lng, age: ageOf(f) };
      if (f.acc != null) q.accuracy = f.acc;
      if (f.hdg != null) q.heading = f.hdg;
      return q;
    });
  }
  const json = JSON.stringify(body);
  const ctl = new AbortController();
  _livePostCtl = ctl;
  const timer = setTimeout(() => ctl.abort(), LIVE_POST_TIMEOUT_MS);
  fetch(liveApiUrl('/live-location'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: json,
    // keepalive: o último envio sobrevive à aba indo pro fundo (teto de 64 KB).
    keepalive: json.length < 60000, signal: ctl.signal,
  }).then((r) => {
    if (r.status >= 500) throw new Error('HTTP ' + r.status);
    // 2xx: entregue. 4xx: o servidor recusou o dado — reenviar não resolve.
    const sent = new Set(batch);
    _liveOutbox = _liveOutbox.filter((f) => !sent.has(f));
    _livePostFails = 0;
    _livePostRetryAt = 0;
    if (r.ok) { _liveLastOkMs = Date.now(); _liveStallWarned = false; }
  }).catch(() => {
    _livePostFails++;
    _livePostRetryAt = Date.now() + Math.min(30000, 2000 * 2 ** Math.min(4, _livePostFails - 1));
  }).finally(() => {
    clearTimeout(timer);
    if (_livePostCtl === ctl) _livePostCtl = null;
    renderLiveChip();
    // Chegou fix novo enquanto este ia: manda já (só se o envio deu certo).
    if (!_livePostFails && _liveOutbox.length) flushLiveOutbox();
  });
}
// Hook pro shell nativo: o plugin de background-geolocation chama isto a cada
// fix (inclusive com a tela apagada). { latitude, longitude, accuracy, bearing, time }.
window.phidroLivePush = (c) => {
  if (!c) return;
  sendLivePosition(c.latitude ?? c.lat, c.longitude ?? c.lng,
    c.accuracy, c.bearing ?? c.heading, c.time);
};
// Sem envio confirmado há mais de 1 min com a página à vista (GPS sem sinal ou
// sem conexão): avisa UMA vez por parada — antes o 📍 seguia "ligado" calado.
function checkLiveSendHealth() {
  if (!_liveSharing || _liveStallWarned) return;
  const ref = Math.max(_liveLastOkMs, _liveShareStartMs);
  if (!ref || Date.now() - ref < LIVE_STALL_MS) return;
  _liveStallWarned = true;
  showToast(_liveOutbox.length
    ? 'Sua posição não chega ao servidor há mais de 1 min (sem conexão). Ela fica guardada e vai quando o sinal voltar.'
    : 'Sua posição não é enviada há mais de 1 min — sem sinal de GPS.', 8000);
}
// Volta pra página (tela desbloqueada, voltou de outro app) depois de mais de
// 1 min sem envio: diz que a transmissão ficou parada — no navegador o iPhone
// congela o watch com a tela apagada, e quem via o marcador o viu parado.
function noteLiveVisible() {
  if (document.hidden || !settings.liveLocation?.enabled || !_liveLastOkMs) return;
  const gap = Date.now() - _liveLastOkMs;
  if (gap < LIVE_STALL_MS) return;
  _liveStallWarned = true;   // este aviso já cobre a parada
  showToast(`Sua transmissão ficou parada por ${formatLiveDur(gap / 1000)}`
    + (liveIsNative() ? '' : ' (tela apagada ou outro app)') + ' — retomando.', 7000);
}

// ── Leitura: poll incremental (GET /live-locations?since=<cursor>) ─────────
// Um pedido por vez, com timeout; o cursor é o `now` do servidor no poll
// anterior (0 = carga inicial, que já vem emagrecida). O intervalo cresce
// quando ninguém MAIS está transmitindo e quando o poll falha (a volta da rede
// reseta); a aba oculta pausa SEM perder o estado — ao voltar, só o delta.
const LIVE_POLL_TIMEOUT_MS = 8000;
const LIVE_IDLE_STEP_MS = 15000;     // ninguém transmitindo: 15 → 30 → 45 → 60 s
const LIVE_MAX_BACKOFF_MS = 60000;
let _livePollTimer = null;     // setTimeout do próximo poll
let _livePollCtl = null;       // AbortController do poll em voo (um por vez)
let _livePollGen = 0;          // muda ao ligar/desligar o ver: resposta de ciclo velho é descartada
let _livePollBase = 0;         // pollMs com que o próximo poll foi agendado
let _liveCursor = 0;           // `now` do servidor no último poll aplicado
let _livePollFails = 0;        // falhas seguidas (backoff + chip "sem conexão")
let _livePollIdle = 0;         // polls seguidos sem mais ninguém transmitindo
let _livePollOkAt = 0;         // Date.now() do último poll bem-sucedido
let _liveNoEndpoint = false;   // 404/405: servidor sem o endpoint (host estático) — não é "sem conexão"

function livePollDelay() {
  const base = Math.max(1500, settings.liveLocation?.pollMs || 4000);
  if (_livePollFails) return Math.min(LIVE_MAX_BACKOFF_MS, base * 2 ** Math.min(4, _livePollFails));
  if (_livePollIdle) return Math.min(LIVE_MAX_BACKOFF_MS, Math.max(base, LIVE_IDLE_STEP_MS * _livePollIdle));
  return base;
}
function scheduleLivePoll() {
  clearTimeout(_livePollTimer);
  _livePollTimer = null;
  if (!_liveViewing) return;
  _livePollBase = Math.max(1500, settings.liveLocation?.pollMs || 4000);
  _livePollTimer = setTimeout(pollLivePositions, livePollDelay());
}
async function pollLivePositions() {
  clearTimeout(_livePollTimer);
  _livePollTimer = null;
  if (!_liveViewing || _livePollCtl) return;
  const gen = _livePollGen;
  const ctl = new AbortController();
  _livePollCtl = ctl;
  const timer = setTimeout(() => ctl.abort(), LIVE_POLL_TIMEOUT_MS);
  const since = _liveCursor;
  let ok = false;
  try {
    const r = await fetch(liveApiUrl('/live-locations?since=' + since), { cache: 'no-store', signal: ctl.signal });
    _liveNoEndpoint = r.status === 404 || r.status === 405;
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    if (gen === _livePollGen) ok = applyLiveResponse(data);
  } catch { /* offline, timeout, 5xx: conta como falha */ } finally {
    clearTimeout(timer);
    if (_livePollCtl === ctl) _livePollCtl = null;
  }
  if (gen !== _livePollGen) return;   // o ver foi desligado/religado no meio
  if (ok) { _livePollFails = 0; _livePollOkAt = Date.now(); } else _livePollFails++;
  refreshLiveAges();
  renderLiveChip();
  scheduleLivePoll();
}
// Aplica uma resposta do GET: carga completa (since=0) substitui os rastros,
// delta anexa. Servidor antigo (sem `now`/`since`: rastro inteiro com idades)
// continua funcionando como antes — tudo como carga completa.
function applyLiveResponse(data) {
  if (!data || !Array.isArray(data.positions)) return false;
  const nowS = Number(data.now);
  const legacy = !Number.isFinite(nowS) || data.since === undefined;
  const refNow = Number.isFinite(nowS) ? nowS : Date.now() / 1000;
  _liveSkewS = refNow - Date.now() / 1000;
  const full = legacy || !(Number(data.since) > 0);
  _liveCursor = legacy ? 0 : nowS;
  const mine = liveId();
  const seen = new Set();
  let others = 0;
  for (const p of data.positions) {
    if (!p || typeof p.id !== 'string') continue;
    if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) continue;
    seen.add(p.id);
    if (p.id !== mine) others++;
    const head = {
      id: p.id, name: typeof p.name === 'string' ? p.name : '', lat: p.lat, lng: p.lng,
      ts: Number.isFinite(p.ts) ? p.ts : refNow - (Number(p.age) || 0),
      accuracy: Number.isFinite(p.accuracy) ? p.accuracy : null,
      heading: Number.isFinite(p.heading) ? p.heading : null,
    };
    const e = _personMarkers.get(p.id);
    const pts = (!full && e?.pts) ? e.pts : [];
    const before = pts.length;
    for (const q of Array.isArray(p.trail) ? p.trail : []) {
      if (!Array.isArray(q) || !Number.isFinite(q[0]) || !Number.isFinite(q[1])) continue;
      const ts = legacy ? refNow - (Number(q[3]) || 0) : Number(q[3]);
      pts.push([q[0], q[1], Number.isFinite(q[2]) ? q[2] : null, ts]);
    }
    // Um lote retrodatado (a fila de alguém que voltou a ter sinal) pode cair
    // antes do fim do rastro local: reordena só nesse caso.
    if (before && pts.length > before && pts[before][3] < pts[before - 1][3]) pts.sort((a, b) => a[3] - b[3]);
    // Poda espelhando o servidor: nada antes do ponto mais antigo que ele guarda.
    let kept = pts;
    if (!legacy) {
      if (p.t0 == null) kept = [];
      else if (pts.length && pts[0][3] < p.t0) kept = pts.filter((q) => q[3] >= p.t0);
    }
    upsertPersonMarker(head, kept, p.id === mine);
  }
  for (const token of [..._personMarkers.keys()]) {
    if (!seen.has(token)) removePersonMarker(token);
  }
  _livePollIdle = others ? 0 : _livePollIdle + 1;
  return true;
}

// ── Chip de estado (canto inferior esquerdo, junto dos outros .map-chip) ────
// Oferta de retomar a transmissão depois de um recarregamento, permissão
// negada no app nativo, ou "sem conexão" (poll falhando e/ou posições minhas
// na fila). Some sozinho quando o problema passa.
let _liveResumeOffer = false;  // transmitia até pouco antes da página recarregar
let _liveNativeDenied = false; // o shell nativo recebeu NOT_AUTHORIZED
function renderLiveChip() {
  const acts = [];
  let msg = '';
  if (_liveResumeOffer && !settings.liveLocation?.enabled) {
    msg = '📍 Sua transmissão parou quando a página recarregou.';
    acts.push(['resume', 'Retomar'], ['dismiss', '✕', 'Dispensar']);
  } else if (_liveNativeDenied && !settings.liveLocation?.enabled) {
    msg = '📍 O app está sem permissão de localização.';
    acts.push(['settings', 'Abrir ajustes'], ['dismiss', '✕', 'Dispensar']);
  } else {
    // "Sem conexão" só quando há o que ficar velho (gente no mapa, ou eu
    // transmitindo) — o ver vem ligado por padrão e, sem ninguém ao vivo, o
    // chip só cobria o pé do mapa em 4G ruim. Endpoint ausente não é conexão.
    const recvDown = _liveViewing && _livePollFails > 0 && !_liveNoEndpoint &&
      (_personMarkers.size > 0 || _liveSharing);
    const pending = _liveSharing && _livePostFails > 0 ? _liveOutbox.length : 0;
    if (recvDown || pending) {
      const parts = [];
      if (recvDown) {
        parts.push('Ao vivo sem conexão' + (_livePollOkAt
          ? ` · atualizado ${formatLiveAgo((Date.now() - _livePollOkAt) / 1000)}` : ''));
      }
      if (pending) parts.push(pending === 1 ? '1 posição sua na fila' : `${pending} posições suas na fila`);
      msg = '📡 ' + parts.join(' · ');
      acts.push(['retry', 'Tentar agora']);
    }
  }
  let chip = document.getElementById('live-status-chip');
  if (!msg) { chip?.remove(); return; }
  if (!chip) {
    chip = document.createElement('div');
    chip.id = 'live-status-chip';
    chip.className = 'map-chip';
    chip.setAttribute('role', 'status');
    // O chip mora dentro do #map: sem isto o toque viraria clique no mapa
    // (e, no editor de traçado, um ponto novo).
    L.DomEvent.disableClickPropagation(chip);
    L.DomEvent.disableScrollPropagation(chip);
    chip.addEventListener('click', onLiveChipClick);
    document.getElementById('map').appendChild(chip);
  }
  const html = `<span>${escapeHtml(msg)}</span>` + acts.map(([act, label, aria]) =>
    `<button type="button" data-act="${act}"${aria ? ` aria-label="${aria}" title="${aria}"` : ''}>${escapeHtml(label)}</button>`).join('');
  if (chip.innerHTML !== html) chip.innerHTML = html;
}
function onLiveChipClick(ev) {
  const act = ev.target.closest('button')?.dataset.act;
  if (!act) return;
  if (act === 'resume') {
    _liveResumeOffer = false;
    if (!settings.liveLocation) settings.liveLocation = {};
    settings.liveLocation.enabled = true;   // mesmo apelido/retenção de antes
    saveSettings(); applyLiveLocation(); _syncShareCheckbox();
  } else if (act === 'settings') {
    _liveNativeDenied = false;
    window.Capacitor?.Plugins?.BackgroundGeolocation?.openSettings?.()?.catch?.(() => {});
  } else if (act === 'dismiss') {
    _liveResumeOffer = false;
    _liveNativeDenied = false;
  } else if (act === 'retry') {
    _livePostRetryAt = 0;
    flushLiveOutbox();
    if (_liveViewing && !_livePollCtl) pollLivePositions();
  }
  renderLiveChip();
}

// ── Retomar depois de um recarregamento ─────────────────────────────────────
// Enquanto transmite, um carimbo em localStorage (no máx. 1 gravação/30 s). Se
// a página recarrega no meio (o iOS descartou a aba pesada, o WebContent do app
// caiu, um download navegou a página), o boot volta com `enabled` desligado —
// de propósito, por privacidade — mas OFERECE retomar num toque.
const LIVE_SESSION_KEY = 'phidro:liveShareSession';
const LIVE_RESUME_WINDOW_MS = 20 * 60 * 1000;
let _liveBeatAt = 0;
function noteLiveBeat(force) {
  const now = Date.now();
  if (!force && now - _liveBeatAt < 30000) return;
  _liveBeatAt = now;
  storage.set(LIVE_SESSION_KEY, String(now));
}
{
  const beat = Number(storage.get(LIVE_SESSION_KEY));
  storage.remove(LIVE_SESSION_KEY);
  if (beat > 0 && Date.now() - beat < LIVE_RESUME_WINDOW_MS) _liveResumeOffer = true;
}

// ── Wake lock (browser): com o celular no guidão, a tela acesa mantém a
// transmissão viva — no iPhone o watchPosition congela com a tela apagada. O
// navegador solta o lock ao ocultar a página; religamos na volta (o WebKit só
// exige gesto do usuário no PRIMEIRO pedido, que sai do toque em Compartilhar).
// Opt-out no modal (no bolso, tela acesa só gasta bateria). O app nativo não
// precisa: ele transmite com a tela apagada.
let _liveWakeLock = null;
let _liveWakeLockPending = false;
function acquireLiveWakeLock() {
  if (_liveWakeLock || _liveWakeLockPending || !_liveSharing || liveIsNative()) return;
  if (settings.liveLocation?.keepAwake === false || document.hidden || !navigator.wakeLock?.request) return;
  _liveWakeLockPending = true;
  navigator.wakeLock.request('screen').then((s) => {
    if (!_liveSharing || document.hidden) { s.release().catch(() => {}); return; }
    _liveWakeLock = s;
    s.addEventListener('release', () => { if (_liveWakeLock === s) _liveWakeLock = null; });
  }).catch(() => {}).finally(() => { _liveWakeLockPending = false; });
}
function releaseLiveWakeLock() {
  const s = _liveWakeLock;
  _liveWakeLock = null;
  if (s) s.release().catch(() => {});
}

// Detecta o shell nativo (Capacitor). Aí o plugin de background-geolocation
// dirige o envio (funciona com a tela apagada); no browser usamos watchPosition.
function liveIsNative() {
  return !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function'
    && window.Capacitor.isNativePlatform());
}
let _liveNativeWatcher = null;
let _liveNativeStarting = null;   // Promise do addWatcher em voo
// Guarda um pedido de "parar" que chegou enquanto addWatcher() ainda estava em
// voo (janela em que _liveNativeWatcher segue null) — sem isto, o watcher
// nativo ficava rodando mesmo depois do usuário desligar o compartilhamento.
let _liveWatchStopRequested = false;
let _liveNativeLastCbMs = 0;      // último callback do watcher (watchdog)
let _liveNativeRestarting = false;
// O id do watcher fica guardado: uma recarga da página (WebContent que caiu,
// download que navegou a página) zera as chamadas guardadas do bridge — o
// watcher segue ligado no lado nativo (GPS + o aviso azul de localização) sem
// ninguém que o escute nem o desligue. No boot, removemos o órfão.
const LIVE_NATIVE_WATCHER_KEY = 'phidro:liveNativeWatcherId';
{
  const stale = storage.get(LIVE_NATIVE_WATCHER_KEY);
  if (stale) {
    storage.remove(LIVE_NATIVE_WATCHER_KEY);
    const BG = window.Capacitor?.Plugins?.BackgroundGeolocation;
    if (BG && liveIsNative()) {
      try { Promise.resolve(BG.removeWatcher({ id: stale })).catch(() => {}); } catch {}
    }
  }
}
// Liga o watcher de background do @capacitor-community/background-geolocation.
// O plugin é registrado pelo lado nativo do shell; aqui o acessamos pelo
// global injetado (window.Capacitor.Plugins) — sem import, então este mesmo
// código roda inalterado num browser comum (onde o plugin simplesmente não
// existe e caímos no watchPosition). Cada fix chama window.phidroLivePush.
// Resolve quando a permissão de localização foi respondida (o fix em si não
// importa — timeout/sem sinal também resolvem). Negada: o addWatcher a seguir
// devolve NOT_AUTHORIZED e o onNativeWatchError avisa, como antes.
function ensureAndroidLocationPermission() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) { resolve(); return; }
    navigator.geolocation.getCurrentPosition(() => resolve(), () => resolve(),
      { enableHighAccuracy: false, maximumAge: 600000, timeout: 8000 });
  });
}
function startNativeBackgroundWatch() {
  const BG = window.Capacitor?.Plugins?.BackgroundGeolocation;
  if (!BG) return Promise.resolve(false);
  if (_liveNativeWatcher) return Promise.resolve(true);
  if (_liveNativeStarting) return _liveNativeStarting;
  _liveWatchStopRequested = false; // descarta pedido de parada de um ciclo anterior
  _liveNativeLastCbMs = Date.now();
  _liveNativeStarting = (async () => {
    try {
      // Android 14+: o plugin sobe o serviço de primeiro plano (tipo location)
      // ANTES de pedir a permissão — sem ela, SecurityException, o serviço não
      // sobe e a transmissão para assim que o app sai da tela (só na 1ª vez,
      // com a permissão ainda não dada). Pede antes, pelo geolocation do
      // WebView (o Capacitor converte no pedido de permissão do Android).
      if (window.Capacitor?.getPlatform?.() === 'android') await ensureAndroidLocationPermission();
      const id = await BG.addWatcher({
        backgroundTitle: 'Pedal Hidrográfico',
        backgroundMessage: 'Compartilhando sua localização ao vivo',
        requestPermissions: true,
        stale: false,
        distanceFilter: 10,
      }, (location, error) => {
        if (error) { onNativeWatchError(error); return; }
        if (!location) return;
        _liveNativeLastCbMs = Date.now();
        _liveGeoErrShown = false;
        window.phidroLivePush(location);   // {latitude, longitude, accuracy, bearing, time}
      });
      if (_liveWatchStopRequested) {
        // Usuário desligou o compartilhamento enquanto o addWatcher estava em
        // voo — stopNativeBackgroundWatch não tinha o id ainda pra chamar
        // removeWatcher. Desliga agora que o id existe.
        _liveWatchStopRequested = false;
        try { await BG.removeWatcher({ id }); } catch {}
        return false;
      }
      _liveNativeWatcher = id;
      storage.set(LIVE_NATIVE_WATCHER_KEY, String(id));
      return true;
    } catch { return false; } finally { _liveNativeStarting = null; }
  })();
  return _liveNativeStarting;
}
async function stopNativeBackgroundWatch() {
  const BG = window.Capacitor?.Plugins?.BackgroundGeolocation;
  const id = _liveNativeWatcher;
  _liveNativeWatcher = null;
  storage.remove(LIVE_NATIVE_WATCHER_KEY);
  if (BG && id) {
    try { await BG.removeWatcher({ id }); } catch {}
  } else if (_liveNativeStarting) {
    // addWatcher em voo — sinaliza pro startNativeBackgroundWatch desligar
    // assim que resolver.
    _liveWatchStopRequested = true;
  }
}
// Erros chegam no MESMO callback dos fixes. NOT_AUTHORIZED (tocou "Não
// permitir" ou rebaixou a permissão em Ajustes) desliga de verdade, como o
// code 1 do browser — antes era ignorado e o 📍 seguia "transmitindo" calado.
function onNativeWatchError(error) {
  if (error?.code === 'NOT_AUTHORIZED') {
    _liveNativeDenied = true;
    if (settings.liveLocation?.enabled) disableLiveSharing();
    showToast(geoDeniedHelp(), 10000);
    renderLiveChip();
  } else if (!_liveGeoErrShown) {
    _liveGeoErrShown = true;
    showToast('Não foi possível obter sua localização — tentando de novo.');
  }
}
// Watchdog: transmitindo pelo shell e nenhum callback há 90 s → refaz o
// watcher. Cobre o watcher que perdeu o canal com a página (chamadas do bridge
// zeradas) e, parado num sinal com o distanceFilter, renova a posição.
const LIVE_NATIVE_WATCHDOG_MS = 90000;
function nativeLiveWatchdog() {
  if (!_liveSharing || !liveIsNative() || _liveNativeRestarting || _liveNativeStarting) return;
  if (Date.now() - _liveNativeLastCbMs < LIVE_NATIVE_WATCHDOG_MS) return;
  _liveNativeRestarting = true;
  (async () => {
    await stopNativeBackgroundWatch();
    if (!_liveSharing) return;
    const ok = await startNativeBackgroundWatch();
    if (!ok && _liveSharing && settings.liveLocation?.enabled) {
      disableLiveSharing();
      showToast('A transmissão ao vivo parou e não voltou — ligue de novo no 📍.', 8000);
    }
  })().finally(() => { _liveNativeRestarting = false; });
}

function startLiveShare() {
  _liveShareStartMs = Date.now();
  _liveLastGoodFixMs = Date.now();   // janela de 30 s p/ um fix preciso antes de aceitar um grosseiro
  _liveCoarseWarned = false;
  _liveStallWarned = false;
  _liveResumeOffer = false;
  _liveNativeDenied = false;
  noteLiveBeat(true);
  // No shell nativo devolve a Promise<boolean> do watcher pra applyLiveLocation
  // poder desfazer o estado se o background-geolocation não subir (permissão
  // negada / erro do plugin). No browser retorna undefined (erros são tratados
  // no callback de watchPosition).
  if (liveIsNative()) return startNativeBackgroundWatch();
  if (!navigator.geolocation) return false;   // → rollback + aviso em applyLiveLocation
  acquireLiveWakeLock();   // síncrono no toque de Compartilhar (gesto p/ o WebKit)
  if (_liveWatchId != null) return;
  _liveGeoErrShown = false;
  _liveWatchId = navigator.geolocation.watchPosition(
    (pos) => {
      _liveGeoErrShown = false;   // recuperou o sinal — pode avisar de novo se cair
      const c = pos.coords;
      sendLivePosition(c.latitude, c.longitude, c.accuracy,
        Number.isFinite(c.heading) ? c.heading : NaN, pos.timestamp);
    },
    (err) => {
      if (err && err.code === 1) {   // PERMISSION_DENIED
        disableLiveSharing();
        showToast(geoDeniedHelp(), 10000);
      } else if (err && (err.code === 2 || err.code === 3) && !_liveGeoErrShown) {
        // POSITION_UNAVAILABLE / TIMEOUT: o watch segue tentando (perder o GPS
        // por um tempo é comum pedalando), mas avisa UMA vez pra não mentir
        // "transmitindo" enquanto nenhuma posição é enviada.
        _liveGeoErrShown = true;
        showToast('Não foi possível obter sua localização — tentando de novo.');
      }
    },
    { enableHighAccuracy: true, maximumAge: 3000, timeout: 20000 },
  );
}
// `explicit` = a pessoa desligou (📍, Ajustes, permissão negada). Sem ele é só
// a página indo pro fundo (pagehide): encerra o watch local mas guarda a fila
// e o carimbo, e tenta um último envio.
function stopLiveShare(explicit) {
  if (liveIsNative()) stopNativeBackgroundWatch();
  if (_liveWatchId != null && navigator.geolocation) {
    navigator.geolocation.clearWatch(_liveWatchId);
  }
  _liveWatchId = null;
  _liveLastFixMs = 0;
  releaseLiveWakeLock();
  if (explicit) {
    _liveOutbox = [];
    _livePostFails = 0;
    _livePostRetryAt = 0;
    _liveLastOkMs = 0;   // a próxima sessão conta a parada do zero
    storage.remove(LIVE_SESSION_KEY);
  } else {
    flushLiveOutbox();
  }
  // NÃO chama /live-location/stop: o rastro fica visível até expirar da janela
  // de 3h (decisão de produto). Parar só interrompe novos envios.
}
function disableLiveSharing() {
  if (!settings.liveLocation) settings.liveLocation = {};
  settings.liveLocation.enabled = false;
  saveSettings();
  applyLiveLocation();
  _syncShareCheckbox();
}

// Opacidade dos pontos do rastro (slider da camada Pessoas ao vivo). Atualiza
// os dots existentes na hora; os recriados a cada poll já leem a var.
function setLiveBandOpacity(frac) {
  _liveBandOpacity = Math.max(0, Math.min(1, frac));
  // Reaplica respeitando o multiplicador de opacidade por pessoa (opMul), do
  // mesmo jeito que upsertPersonMarker — senão o slider sobrescreveria o ajuste
  // individual de quem parou de reportar (não volta sozinho no próximo poll).
  for (const [token, e] of _personMarkers.entries()) {
    if (!e.ticks) continue;
    const ov = _personOverrides[token] || {};
    const opMul = Number.isFinite(ov.opacity) ? Math.max(0, Math.min(1, ov.opacity)) : 1;
    e.ticks.eachLayer((c) => c.setStyle && c.setStyle({ fillOpacity: _liveBandOpacity * opMul }));
  }
}

// Liga/desliga "ver pessoas ao vivo" (controlado pelo checkbox no painel de
// camadas, id 'live-people'). Fonte da verdade: settings.liveLocation.view.
function setLiveViewEnabled(v) {
  if (!settings.liveLocation) settings.liveLocation = {};
  settings.liveLocation.view = !!v;
  saveSettings();
  applyLiveLocation();
}

// Tick de 10 s enquanto vê ou transmite: idades/esmaecimento entre polls,
// reenvio da fila, aviso de transmissão parada, chip e o watchdog nativo.
const LIVE_TICK_MS = 10000;
let _liveTickTimer = null;
function syncLiveTick() {
  const want = _liveViewing || _liveSharing;
  if (want && !_liveTickTimer) _liveTickTimer = setInterval(liveTick, LIVE_TICK_MS);
  else if (!want && _liveTickTimer) { clearInterval(_liveTickTimer); _liveTickTimer = null; }
}
function liveTick() {
  if (_liveSharing) {
    nativeLiveWatchdog();
    flushLiveOutbox();
  }
  if (document.hidden) return;
  refreshLiveAges();
  checkLiveSendHealth();
  renderLiveChip();
}

// Reconcilia o subsistema com as configurações. Idempotente (chamado por
// applyAllSettings a cada mudança e por visibilitychange). Ver e transmitir
// são independentes.
function applyLiveLocation() {
  // ── Ver (poll + render): ligado se `view` E a aba está visível. Aba oculta
  // só PAUSA (marcadores e cursor ficam; a volta pede o delta e o tick
  // reenvelhece os marcadores na hora); desligar a camada esquece tudo.
  const viewOn = !!settings.liveLocation?.view;
  const wantView = viewOn && !document.hidden;
  if (!viewOn && (_personMarkers.size || _liveCursor)) {
    clearPersonMarkers();
    _liveCursor = 0;
    _livePollFails = 0;
  }
  if (wantView !== _liveViewing) {
    _liveViewing = wantView;
    _livePollGen++;
    if (_livePollCtl) { _livePollCtl.abort(); _livePollCtl = null; }
    clearTimeout(_livePollTimer);
    _livePollTimer = null;
    if (wantView) {
      _livePollIdle = 0;
      refreshLiveAges();
      pollLivePositions();
    }
  } else if (wantView && _livePollTimer != null
      && _livePollBase !== Math.max(1500, settings.liveLocation?.pollMs || 4000)) {
    // Sem transição: só reagenda se pollMs mudou de verdade (Ajustes mexe em
    // tudo a cada input — não pode escorregar a cadência à toa).
    scheduleLivePoll();
  }

  // ── Transmitir (independente do ver): ligado se `enabled`.
  const wantShare = !!settings.liveLocation?.enabled;
  if (wantShare !== _liveSharing) {
    _liveSharing = wantShare;
    if (wantShare) {
      // startLiveShare pode ser assíncrono (shell nativo). Se o watcher de
      // background não subir (resolve false — permissão negada / erro do
      // plugin), desfaz o estado pra não mentir "transmitindo" e permitir nova
      // tentativa, espelhando o tratamento de PERMISSION_DENIED do browser. No
      // browser startLiveShare devolve undefined (≠ false), então sem rollback.
      // Se a pessoa desligou enquanto subia, não há o que desfazer (nem avisar).
      Promise.resolve(startLiveShare()).then((ok) => {
        if (ok === false && settings.liveLocation?.enabled) {
          _liveSharing = false;
          settings.liveLocation.enabled = false;
          saveSettings();
          _syncShareCheckbox();
          updateShareLocBtn();
          syncLiveTick();
          showToast('Não foi possível iniciar o compartilhamento ao vivo.');
        }
      });
    } else stopLiveShare(true);
  } else if (wantShare && !document.hidden) {
    acquireLiveWakeLock();   // voltou a ficar visível: o navegador soltou o lock ao ocultar
  }
  updateShareLocBtn();   // mantém o botão do topbar em sincronia com `enabled`
  syncLiveTick();
  renderLiveChip();
}

// Ícone 📍 (linha "Pessoas ao vivo") — liga/desliga a transmissão da própria
// posição (settings.liveLocation.enabled). O estado fica espelhado no
// aria-pressed e no checkbox de Ajustes. getElementById (sem TDZ) pra poder
// ser chamado de dentro do applyLiveLocation do boot.
function updateShareLocBtn() {
  const btn = document.getElementById('share-loc-btn');
  if (btn) btn.setAttribute('aria-pressed', String(!!settings.liveLocation?.enabled));
}
function _syncShareCheckbox() {
  const cb = document.querySelector('[data-setting="liveLocation.enabled"]');
  if (cb) cb.checked = !!settings.liveLocation?.enabled;
}
// Clique no 📍 (wired em makeRow; também o item do ☰ Ações): se já transmite,
// confirma antes de parar — o botão é pequeno e fica colado nos ▲▼ da camada,
// e um toque errado no meio do pedal cortava a posição de quem vem atrás.
// Senão abre o modal pra escolher apelido + por quanto tempo guardar o rastro.
function onShareLocClick() {
  if (!settings.liveLocation) settings.liveLocation = {};
  if (settings.liveLocation.enabled) {
    confirmSheet({
      title: 'Parar de aparecer no mapa?',
      text: 'Quem está no mapa ainda vê o seu rastro por um tempo, até ele sumir sozinho.',
      confirmLabel: 'Parar',
    }).then((ok) => { if (ok) disableLiveSharing(); });
  } else {
    openShareNameModal();
  }
}

// Retenção como horas+minutos (campos separados — duração, não horário, então
// nada de AM/PM). Lê/escreve em segundos.
function openShareNameModal() {
  const modal = document.getElementById('share-name-modal');
  if (!modal) return;
  const nameEl = document.getElementById('share-name-input');
  const sec = Math.max(60, Math.min(24 * 3600, settings.liveLocation?.ttlSec ?? 10800));
  const hEl = document.getElementById('share-name-ttl-h');
  const mEl = document.getElementById('share-name-ttl-m');
  if (nameEl) nameEl.value = settings.liveLocation?.displayName || '';
  if (hEl) hEl.value = String(Math.floor(sec / 3600));
  if (mEl) mEl.value = String(Math.floor((sec % 3600) / 60));
  // Aviso da tela apagada + "manter a tela acesa": só no navegador (o app
  // nativo transmite em segundo plano); a opção só aparece com Wake Lock.
  const native = liveIsNative();
  const webNote = document.getElementById('share-name-web-note');
  const nativeNote = document.getElementById('share-name-native-note');
  const awakeRow = document.getElementById('share-name-awake-row');
  const awakeEl = document.getElementById('share-name-awake');
  if (webNote) webNote.hidden = native;
  if (nativeNote) nativeNote.hidden = !native;
  if (awakeRow) awakeRow.hidden = native || !navigator.wakeLock?.request;
  if (awakeEl) awakeEl.checked = settings.liveLocation?.keepAwake !== false;
  if (typeof closeOtherMobileDialogs === 'function') closeOtherMobileDialogs('share');
  modal.hidden = false;
  setTimeout(() => nameEl?.focus(), 0);
}
function closeShareNameModal() {
  const modal = document.getElementById('share-name-modal');
  if (modal) modal.hidden = true;
}
function confirmShareName() {
  if (!settings.liveLocation) settings.liveLocation = {};
  const nameEl = document.getElementById('share-name-input');
  const h = Math.max(0, Math.min(24, Math.floor(Number(document.getElementById('share-name-ttl-h')?.value) || 0)));
  const m = Math.max(0, Math.min(59, Math.floor(Number(document.getElementById('share-name-ttl-m')?.value) || 0)));
  settings.liveLocation.displayName = (nameEl?.value || '').trim().slice(0, 40);
  settings.liveLocation.ttlSec = Math.max(60, Math.min(24 * 3600, h * 3600 + m * 60));
  const awakeRow = document.getElementById('share-name-awake-row');
  if (awakeRow && !awakeRow.hidden) {
    settings.liveLocation.keepAwake = !!document.getElementById('share-name-awake')?.checked;
  }
  settings.liveLocation.enabled = true;
  saveSettings();
  applyLiveLocation();   // síncrono: o pedido de wake lock sai dentro deste toque
  _syncShareCheckbox();
  const dn = document.querySelector('[data-setting="liveLocation.displayName"]');
  if (dn) dn.value = settings.liveLocation.displayName;
  closeShareNameModal();
}
document.getElementById('share-name-close')?.addEventListener('click', closeShareNameModal);
document.getElementById('share-name-confirm')?.addEventListener('click', confirmShareName);
document.getElementById('share-name-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'share-name-modal') closeShareNameModal();
});
document.getElementById('share-name-input')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); confirmShareName(); }
});

// Pausa/retoma o poll quando a aba some/volta (e avisa se a transmissão ficou
// parada enquanto a tela estava apagada).
document.addEventListener('visibilitychange', () => { noteLiveVisible(); applyLiveLocation(); });
// Ao fechar/ocultar a aba, só encerra o watch local — o rastro permanece no
// servidor até expirar (3h). Zera _liveSharing pra que o próximo reconcile
// (visibilitychange/pageshow) veja a transição e religue: pagehide também
// dispara ao entrar no bfcache (trocar de app / bloquear a tela), onde a página
// segue viva — sem isso o watch morria mas o estado dizia "ainda transmitindo".
window.addEventListener('pagehide', () => { if (_liveSharing) { stopLiveShare(false); _liveSharing = false; } });
// Volta do bfcache (pageshow persisted): a página continua com enabled=true mas
// o watch foi encerrado no pagehide — reconcilia pra religar a transmissão.
window.addEventListener('pageshow', (e) => { if (e.persisted) applyLiveLocation(); });
// A rede voltou: reenvia a fila e atualiza já, sem esperar o backoff.
window.addEventListener('online', () => {
  _livePostRetryAt = 0;
  if (_liveSharing) flushLiveOutbox();
  if (_liveViewing && !_livePollCtl) pollLivePositions();
});
// Boot: liga o "ver pessoas ao vivo" já no load (default on), sem depender de
// abrir Ajustes — mesmo padrão dos outros apply*() chamados na inicialização.
applyLiveLocation();

// ─── Persistência das camadas (visibilidade + opacidade) ─────────────────
// O estado do painel de camadas persiste entre sessões. O estado natural de
// boot de cada camada == seu `defaultVisible` (rmsampa entra via .addTo,
// fotos via showPhotos(), o resto começa oculto), então no restore só
// precisamos forçar as camadas que diferem do default.
const LAYER_STATE_KEY = 'phidro:layerState';   // { [id]: { on, pct } }
const LAYER_GROUPS_KEY = 'phidro:layerGroups'; // { [grupo]: aberto? }
// Estas NUNCA auto-restauram visibilidade no boot: custom-* exigem URL;
// audio-loop tocaria sozinho (autoplay bloqueado/indesejado). Seguem
// controláveis manualmente na sessão.
const LAYER_PERSIST_SKIP = new Set(['custom-xyz', 'custom-wms', 'audio-loop', 'route-highlight']);
let _restoringLayers = false;
function readLayerState() {
  try { return JSON.parse(localStorage.getItem(LAYER_STATE_KEY)) || {}; }
  catch { return {}; }
}
function persistLayerState() {
  if (_restoringLayers) return;
  const panel = document.querySelector('.layer-panel');
  if (!panel) return;
  const state = {};
  for (const cb of panel.querySelectorAll('.layer-row input[type="checkbox"]')) {
    const id = cb.dataset.id;
    const slider = panel.querySelector(`input.opacity-slider[data-id="${id}"]`);
    state[id] = { on: cb.checked, pct: slider ? Number(slider.value) : undefined };
  }
  try { localStorage.setItem(LAYER_STATE_KEY, JSON.stringify(state)); } catch {}
}
function restoreLayerState() {
  const panel = document.querySelector('.layer-panel');
  if (!panel) return;
  const saved = readLayerState();
  _restoringLayers = true;
  try {
    for (const l of [...BASE_LAYERS, ...OVERLAY_LAYERS]) {
      if (LAYER_PERSIST_SKIP.has(l.id)) continue;
      const s = saved[l.id];
      if (!s) continue;
      const cb = panel.querySelector(`.layer-row input[type="checkbox"][data-id="${l.id}"]`);
      const slider = panel.querySelector(`input.opacity-slider[data-id="${l.id}"]`);
      // Opacidade: aplica só se diferente do default.
      if (slider && Number.isFinite(s.pct) && s.pct !== l.defaultPct) {
        slider.value = String(s.pct);
        slider.dispatchEvent(new Event('input', { bubbles: true }));
      }
      // Visibilidade: o boot natural == defaultVisible, então só forçamos
      // (via change → show/hide/add/remove) quando o salvo difere do default.
      if (cb && typeof s.on === 'boolean' && s.on !== l.defaultVisible) {
        cb.checked = s.on;
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
  } finally { _restoringLayers = false; }
}

const layerPanel = L.control({ position: 'topright' });
layerPanel.onAdd = function () {
  const div = L.DomUtil.create('div', 'leaflet-bar layer-panel');
  const ALL_LAYERS = [...BASE_LAYERS, ...OVERLAY_LAYERS];
  const byId = (id) => ALL_LAYERS.find((x) => x.id === id);
  // A pilha do mapa (layerOrder), do topo pro fundo: o que o modo Ordenar lista.
  const stackIds = () => layerOrder.slice().reverse();

  const rowsBox = L.DomUtil.create('div', 'layer-rows', div);
  const rowEls = {};

  // Grupos recolhíveis (<details>); aberto/fechado fica em localStorage.
  const groupsOpen = (() => {
    try { return JSON.parse(localStorage.getItem(LAYER_GROUPS_KEY)) || {}; } catch { return {}; }
  })();
  const groupBodies = {};
  for (const g of LAYER_GROUPS) {
    const det = L.DomUtil.create('details', 'layer-group', rowsBox);
    det.dataset.group = g.id;
    det.open = groupsOpen[g.id] ?? !!g.open;
    const sum = L.DomUtil.create('summary', 'layer-group-title', det);
    sum.innerHTML = `${uiIcon('chevron-right', 'layer-group-chevron')}<span>${escapeHtml(g.label)}</span>`;
    groupBodies[g.id] = L.DomUtil.create('div', 'layer-group-body', det);
    det.addEventListener('toggle', () => {
      groupsOpen[g.id] = det.open;
      try { localStorage.setItem(LAYER_GROUPS_KEY, JSON.stringify(groupsOpen)); } catch { /* quota */ }
    });
  }
  // A lista plana do modo Ordenar: as MESMAS linhas, movidas pra cá.
  const stackBox = L.DomUtil.create('div', 'layer-stack', rowsBox);

  // Cenas: quatro mapas prontos no alto do painel — o que a maioria quer, sem
  // montar camada por camada. São os presets da tela de início (SCENE_LAYERS);
  // a cena ativa aparece marcada aqui e no chip do mapa, que a desfaz.
  const scenes = document.createElement('div');
  scenes.className = 'layer-scenes';
  scenes.setAttribute('role', 'group');
  scenes.setAttribute('aria-label', 'Mapas prontos');
  scenes.innerHTML =
    `<button type="button" data-scene="rides">${uiIcon('rides')}<span>Passeios</span></button>` +
    `<button type="button" data-scene="trace">${uiIcon('trace')}<span>Traçar</span></button>` +
    `<button type="button" data-scene="parking">${uiIcon('bike-parking')}<span>Estacionar</span></button>` +
    `<button type="button" data-scene="relief">${uiIcon('relief')}<span>Relevo</span></button>`;
  div.insertBefore(scenes, rowsBox);
  scenes.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-scene]');
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    applyScene(b.dataset.scene);
  });
  const syncScenes = () => {
    for (const b of scenes.querySelectorAll('button')) {
      b.setAttribute('aria-pressed', String(_sceneActive?.key === b.dataset.scene));
    }
  };
  document.addEventListener('phidro:scene', syncScenes);

  // Reordena o empilhamento movendo `id` em layerOrder (+1 = pro topo/frente).
  function moveLayer(id, delta) {
    const i = layerOrder.indexOf(id);
    const j = i + delta;
    if (j < 0 || j >= layerOrder.length) return;
    [layerOrder[i], layerOrder[j]] = [layerOrder[j], layerOrder[i]];
    applyLayerOrder();
    layoutRows();
  }

  // Recoloca as linhas (movendo os nós, sem recriar — preserva checkbox/slider
  // e seus handlers): nos grupos, ou na pilha plana enquanto ordena.
  function layoutRows() {
    const ordering = div.classList.contains('is-ordering');
    for (const g of LAYER_GROUPS) {
      for (const id of g.ids) {
        if (!rowEls[id]) continue;
        const inStack = ordering && layerOrder.includes(id);
        if (!inStack) groupBodies[g.id].appendChild(rowEls[id]);
      }
    }
    if (!ordering) return;
    const stack = stackIds();
    stack.forEach((id, di) => {
      const el = rowEls[id]; if (!el) return;
      stackBox.appendChild(el);
      el.querySelector('.layer-move-up')?.toggleAttribute('disabled', di === 0);
      el.querySelector('.layer-move-down')?.toggleAttribute('disabled', di === stack.length - 1);
    });
  }

  function makeRow(l, reorderable) {
    const row = document.createElement('div');
    row.className = 'layer-row';
    row.dataset.id = l.id;
    if (l.pool) row.dataset.pool = '';   // esmaece com body.pool-empty (créditos públicos esgotados)
    // "Rota destacada" só aparece quando há destaque (setRouteHighlightRow).
    if (l.id === 'route-highlight') row.classList.add('layer-row-hidden');
    // Botões da linha num mini-grid fixo 3 colunas (sempre 3 col → checkboxes
    // alinhados; a ação fica sempre na col 3 → ✨ de "Imagens contribuídas" e
    // "Vídeo animado" no mesmo x):
    //   col1=▲   col2=▼ (ou 🔽 filtro em "Imagens contribuídas", que não tem
    //   setas)   col3=ação (☰/📍/✨/✎/⚙/🗑)
    const btns = [];
    if (reorderable) {
      // O nome da camada no rótulo: o leitor de tela lia só "Empilhar acima"
      // em todas as linhas. (No toque as setas só aparecem no modo ↕ Ordenar.)
      const nm = escapeHtml(l.label);
      btns.push(`<button type="button" class="layer-move-up btn-up" title="Empilhar acima" aria-label="Empilhar acima — ${nm}">${uiIcon('chevron-up')}</button>`);
      btns.push(`<button type="button" class="layer-move-down btn-down" title="Empilhar abaixo" aria-label="Empilhar abaixo — ${nm}">${uiIcon('chevron-down')}</button>`);
    }
    // Ação secundária (col3): filtro de mídias na camada "Imagens contribuídas".
    if (l.id === 'photos')
      btns.push(`<button type="button" class="layer-action layer-filter-toggle btn-filter" title="Filtrar imagens/vídeos por lista ou SPARQL" aria-label="Filtrar imagens" aria-expanded="false">${uiIcon('filter')}</button>`);
    if (l.id === 'routes')
      btns.push(`<button type="button" id="routes-panel-toggle" class="layer-action btn-action" title="Mostrar rotas" aria-label="Mostrar rotas" aria-pressed="false">${uiIcon('list')}</button>`);
    else if (l.id === 'live-people')
      btns.push(`<button type="button" id="share-loc-btn" class="layer-action btn-action" title="Compartilhar minha localização ao vivo" aria-label="Compartilhar localização" aria-pressed="false">${uiIcon('location')}</button>`);
    else if (l.id === 'photos' || l.id === 'clips-ghost')
      btns.push(`<button type="button" class="layer-action layer-anim-toggle btn-action" title="Ligar/desligar animação dos marcadores + vídeo animado" aria-label="Animação" aria-pressed="false">${uiIcon('sparkles')}</button>`);
    else if (l.editable)
      btns.push(`<button type="button" class="layer-action layer-action-edit btn-action" title="Editar URL" aria-label="Editar URL">${uiIcon('edit')}</button>`);
    else if (l.gear)
      btns.push(`<button type="button" class="layer-action layer-action-edit btn-action" title="Configurar" aria-label="Configurar">${uiIcon('settings')}</button>`);
    else if (l.trash)
      btns.push(`<button type="button" class="layer-action layer-action-trash btn-action" title="Remover destaque" aria-label="Remover destaque">${uiIcon('trash')}</button>`);
    const buttons = `<span class="layer-btns">${btns.join('')}</span>`;
    // A opacidade mora num botão discreto ("70%") — o slider só aparece na
    // linha que a pessoa está ajustando (eram 20 sliders laranja disputando a
    // atenção com os nomes das camadas). O slider segue no DOM de todas: o
    // resto do app (presets, restauração) conversa com ele.
    const opacity = l.noOpacity ? ''
      : `<button type="button" class="opacity-value" data-id="${l.id}" aria-expanded="false" title="Ajustar a opacidade" aria-label="Opacidade de ${escapeHtml(l.label)} — ajustar">${l.defaultPct}%</button>`;
    const slider0 = l.noOpacity ? ''
      : `<input type="range" class="opacity-slider" data-id="${l.id}" min="0" max="100" value="${l.defaultPct}" aria-label="Opacidade — ${l.label}" />`;
    // As ações da linha (filtro, lista, animação, configurar…) num menu ⋯ com
    // NOME — eram ícones de 18 px sem rótulo. Os botões antigos seguem no DOM,
    // escondidos: são eles que guardam o estado (aria-pressed) que o app lê.
    const hasMenu = btns.some((b) => b.includes('layer-action'));
    const more = hasMenu
      ? `<button type="button" class="layer-more" aria-label="Mais ações — ${escapeHtml(l.label)}" title="Mais ações">${uiIcon('more')}</button>`
      : '';
    row.innerHTML = buttons
      + `<label><input type="checkbox" data-id="${l.id}" ${l.defaultVisible ? 'checked' : ''} />`
      + `<span>${l.label}</span></label>`
      + opacity + more + slider0;

    row.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
      const o = byId(l.id); if (!o) return;
      // Sem créditos públicos a camada fica marcada e em espera (a trava é do
      // show/refresh dela): quem a liga agora fica sabendo por quê. No boot,
      // restaurando as camadas lembradas, quem avisa é a faixa dos créditos.
      if (o.pool && e.target.checked && poolEmpty && !_restoringLayers) {
        // O vídeo animado só toca com a Animação ligada: sem ela não há o que avisar.
        if (o.id !== 'clips-ghost' || settings.spotlight?.enabled) poolNotice(o.pool);
      }
      if (o.show && o.hide) { if (e.target.checked) o.show(); else o.hide(); }
      else if (o.layer) {
        if (e.target.checked) o.layer.addTo(map);
        else if (map.hasLayer(o.layer)) map.removeLayer(o.layer);
      }
      persistLayerState();
    });
    const slider = row.querySelector('input.opacity-slider');
    if (slider) slider.addEventListener('input', () => {
      const o = byId(l.id); if (!o) return;
      const pct = Number(slider.value);
      if (o.setOpacity) o.setOpacity(pct / 100);
      else if (o.layer && o.layer.setOpacity) o.layer.setOpacity(pct / 100);
      row.querySelector('.opacity-value').textContent = `${pct}%`;
      persistLayerState();
    });
    // Toque no "70%" abre o slider DESTA linha (e fecha o de qualquer outra).
    const pctBtn = row.querySelector('button.opacity-value');
    pctBtn?.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const open = !row.classList.contains('is-adjusting');
      for (const r of div.querySelectorAll('.layer-row.is-adjusting')) {
        r.classList.remove('is-adjusting');
        r.querySelector('button.opacity-value')?.setAttribute('aria-expanded', 'false');
      }
      row.classList.toggle('is-adjusting', open);
      pctBtn.setAttribute('aria-expanded', String(open));
      if (open) slider?.focus({ preventScroll: true });
    });
    const moreBtn = row.querySelector('.layer-more');
    if (moreBtn) {
      const pressed = (sel) => row.querySelector(sel)?.getAttribute('aria-pressed') === 'true';
      moreBtn.addEventListener('click', (e) => {
        e.preventDefault(); e.stopPropagation();
        const items = [];
        if (l.id === 'photos') items.push({ icon: 'filter', label: 'Filtrar fotos e vídeos', hint: 'Por álbum ou por consulta', onSelect: toggleMediaFilterPopover });
        if (l.id === 'routes') items.push({ icon: 'list', label: 'Ver a lista de passeios', onSelect: openRoutesSidebar });
        if (l.id === 'live-people') items.push({ icon: 'location', label: pressed('#share-loc-btn') ? 'Você está aparecendo no mapa' : 'Aparecer no mapa', hint: pressed('#share-loc-btn') ? 'Toque pra ajustar ou parar' : 'Compartilhar onde você está, com um apelido', onSelect: onShareLocClick });
        if (l.id === 'photos' || l.id === 'clips-ghost') items.push({ icon: 'sparkles', label: pressed('.layer-anim-toggle') ? 'Desligar a animação' : 'Ligar a animação', hint: 'As fotos piscam e um vídeo toca sobre o mapa', onSelect: toggleAnimation });
        if (l.editable) items.push({ icon: 'edit', label: 'Trocar o endereço da camada', onSelect: () => { if (l.edit) l.edit(); } });
        else if (l.gear) items.push({ icon: 'settings', label: 'Configurar', onSelect: () => { if (l.edit) l.edit(); } });
        if (l.trash) items.push({ icon: 'trash', label: 'Remover o destaque', danger: true, onSelect: () => { if (l.trashAction) l.trashAction(); } });
        openActionMenu(moreBtn, items);
      });
      // Pontinho no ⋯ quando alguma ação da linha está ligada (transmitindo,
      // animação, filtro) — o estado mora nos botões escondidos.
      const syncMore = () => moreBtn.classList.toggle('is-active',
        !!row.querySelector('.layer-action[aria-pressed="true"]:not(#routes-panel-toggle), .layer-filter-toggle.is-custom'));
      new MutationObserver(syncMore).observe(row.querySelector('.layer-btns'),
        { subtree: true, attributes: true, attributeFilter: ['aria-pressed', 'class'] });
      syncMore();
    }
    // Cada ícone de ação (a linha tem os que se aplicam; querySelector devolve
    // null pros ausentes). stopPropagation evita o fecha-sidebar no clique-fora.
    const onAct = (sel, fn) => row.querySelector(sel)?.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation(); fn();
    });
    onAct('#routes-panel-toggle', toggleRoutesSidebar);
    onAct('#share-loc-btn', onShareLocClick);
    onAct('.layer-anim-toggle', toggleAnimation);
    onAct('.layer-filter-toggle', toggleMediaFilterPopover);
    onAct('.layer-action-edit', () => { if (l.edit) l.edit(); });
    onAct('.layer-action-trash', () => { if (l.trashAction) l.trashAction(); });
    if (reorderable) {
      row.querySelector('.layer-move-up').addEventListener('click', () => moveLayer(l.id, +1));
      row.querySelector('.layer-move-down').addEventListener('click', () => moveLayer(l.id, -1));
    }
    return row;
  }

  for (const l of ALL_LAYERS) rowEls[l.id] = makeRow(l, layerOrder.includes(l.id));
  layoutRows();

  // As setas ▲▼ só aparecem no modo "↕ Ordenar", que troca os grupos pela
  // pilha plana: um grupo mistura camadas de pontos distantes da pilha, então
  // subir/descer só faz sentido vendo a pilha inteira. (E, no toque, a 2 px do
  // ☰/📍, um toque torto reordenava — e persistia — a pilha.)
  const orderToggle = L.DomUtil.create('button', 'layer-order-toggle', div);
  orderToggle.type = 'button';
  const ORDER_LABEL = {
    off: `${uiIcon('sort')} Ordenar camadas`,
    on: `${uiIcon('check')} Pronto`,
  };
  orderToggle.innerHTML = ORDER_LABEL.off;
  orderToggle.setAttribute('aria-pressed', 'false');
  orderToggle.addEventListener('click', () => {
    const on = !div.classList.contains('is-ordering');
    div.classList.toggle('is-ordering', on);
    orderToggle.setAttribute('aria-pressed', String(on));
    orderToggle.innerHTML = on ? ORDER_LABEL.on : ORDER_LABEL.off;
    layoutRows();
  });

  // Reset da ordem de empilhamento (substitui o botão "Restaurar padrão" do
  // antigo modal).
  const reset = L.DomUtil.create('button', 'layer-order-reset-inline', div);
  reset.type = 'button';
  reset.innerHTML = `${uiIcon('reset')} Ordem padrão`;
  reset.addEventListener('click', () => {
    layerOrder = DEFAULT_LAYER_ORDER.slice();
    applyLayerOrder();
    layoutRows();
  });

  // Título "Camadas" na faixa reservada, ao lado da bolinha (absolute → não
  // desloca as linhas).
  const panelTitle = L.DomUtil.create('div', 'layer-panel-title', div);
  panelTitle.textContent = 'Camadas';

  // Bolinha de fechar (macOS) no canto do painel — fecha as camadas (mesmo
  // caminho do botão ⧉ Camadas: esconde + persiste). Absolute → não desloca
  // as linhas; a faixa superior reservada no CSS evita colisão com o conteúdo.
  // 1º filho: primeiro controle pro leitor de tela.
  div.prepend(makeCloseDot(() => {
    closeOtherMobileDialogs('layers');
    applyLayersVisibility(true);
    try { localStorage.setItem(LAYERS_HIDDEN_KEY, '1'); } catch {}
  }, 'Fechar camadas'));

  // Pé do painel: o crédito do mapa, sempre à mão de quem escolhe camadas — é
  // um dos dois lugares onde a licença segue achável com o crédito recolhido.
  const credit = L.DomUtil.create('p', 'layer-credit', div);
  credit.innerHTML = `${OSM_CREDIT_LINK}${CREDIT_SEP}<button type="button" class="credit-more" data-open-credits>Créditos e licenças</button>`;

  L.DomEvent.disableClickPropagation(div);
  L.DomEvent.disableScrollPropagation(div);
  return div;
};
layerPanel.addTo(map);
// A camada "Fotos geo" vem ligada por padrão (defaultVisible: true) — o
// checkbox só reflete o estado, então a ativamos explicitamente aqui.
showPhotos();
// NB: restoreLayerState() é chamado MAIS PARA BAIXO (após `routesGloballyVisible`
// ser declarado) — chamar aqui caía na temporal dead zone desse `let` e o
// toggle de "Rotas do Censo Hidrográfico" não pegava no boot.

// ─── State ───────────────────────────────────────────────────────────────────
const routesList = document.getElementById('routes-list');
const routesStatus = document.getElementById('routes-status');
const dateFilter = document.getElementById('date-filter');
const rangeFrom = document.getElementById('range-from');
const rangeTo = document.getElementById('range-to');
const rangeFromValue = document.getElementById('range-from-value');
const rangeToValue = document.getElementById('range-to-value');
const dateReset = document.getElementById('date-reset');

// tourIri → { entry, layer, casing, badge, listEl, bounds, dateMs, visible }
// Vários passeios podem compartilhar uma rota do RWGPS (entry.id), mas cada
// um é um evento próprio — chaveamos por tourIri pra preservar essa identidade.
const routes = new Map();
let dateMin = null;
let dateMax = null;

// ─── Layer panel toggle (header button) ──────────────────────────────────────
const layersBtn = document.getElementById('layers-btn');
// As camadas mudam o MAPA, não são um lugar pra ir: o botão é um controle do
// mapa (canto de cima à direita, antes do painel que ele abre), não um item da
// navegação.
{
  const topRight = document.querySelector('.leaflet-top.leaflet-right');
  if (layersBtn && topRight) {
    topRight.insertBefore(layersBtn, topRight.firstChild);
    L.DomEvent.disableClickPropagation(layersBtn);
    L.DomEvent.disableScrollPropagation(layersBtn);
  }
}
const LAYERS_HIDDEN_KEY = 'phidro:layersHidden';
function applyLayersVisibility(hidden) {
  document.body.classList.toggle('layers-hidden', hidden);
  if (layersBtn) layersBtn.setAttribute('aria-pressed', String(!hidden));
  syncSheetsInert();
}
// Folhas fechadas no celular (Camadas, Rotas) só saem da tela por transform —
// o VoiceOver seguia lendo ~200 controles invisíveis e o cursor dele sumia
// abaixo da tela. Fechadas, ficam `inert` (fora da leitura e do Tab). No
// desktop o CSS já as tira com display:none.
function syncSheetsInert() {
  const mobile = window.matchMedia('(max-width: 760px)').matches;
  const panel = document.querySelector('.layer-panel');
  if (panel) panel.inert = mobile && document.body.classList.contains('layers-hidden');
  const sb = document.getElementById('sidebar');
  if (sb) sb.inert = mobile && !document.body.classList.contains('sidebar-open');
}
// Sem escolha guardada o painel começa FECHADO: quem chega vê o mapa, e o
// botão de camadas está ali em cima dele. Quem já abriu ou fechou alguma vez
// encontra como deixou.
{
  const persisted = storage.get(LAYERS_HIDDEN_KEY);
  applyLayersVisibility(persisted !== null ? persisted === '1' : true);
}
layersBtn?.addEventListener('click', () => {
  const nowHidden = !document.body.classList.contains('layers-hidden');
  if (!nowHidden) closeOtherMobileDialogs('layers');
  applyLayersVisibility(nowHidden);
  try { localStorage.setItem(LAYERS_HIDDEN_KEY, nowHidden ? '1' : '0'); } catch {}
});

// (O antigo modal "Ordem de empilhamento" foi removido — as setas ↑/↓ agora
// vivem em cada linha do painel de camadas; ver layerPanel.onAdd acima.)

// ─── Header toggle (hide/show topbar) ────────────────────────────────────────
const headerToggle = document.getElementById('header-toggle');
const HEADER_HIDDEN_KEY = 'phidro:headerHidden';
// Park the toggle in Leaflet's top-left control column, above the zoom +/−.
const leafletTopLeft = document.querySelector('.leaflet-top.leaflet-left');
if (headerToggle && leafletTopLeft) {
  leafletTopLeft.insertBefore(headerToggle, leafletTopLeft.firstChild);
  L.DomEvent.disableClickPropagation(headerToggle);
  L.DomEvent.disableScrollPropagation(headerToggle);
}
// O 🔍 da busca de endereços estaciona AQUI, junto com o ☰ — e não lá embaixo,
// onde vive o resto da busca. Motivo: destino comum. Os dois moram na mesma
// coluna do Leaflet, e enquanto o estacionamento ficava ~3600 linhas depois,
// qualquer exceção no meio do arquivo deixava o ☰ estacionado e o 🔍 órfão no
// fluxo do #map — cravado no canto (0,0), meio engolido pela borda superior do
// Safari iOS com o header oculto (num iPhone real foi exatamente o que se viu;
// o gatilho é dependente de estado local, então headless não reproduz). O
// bloco da busca em si continua lá embaixo e NÃO re-estaciona.
// (getElementById próprio: a const geoSearchBtn lá de baixo está em TDZ aqui.)
{
  const geoBtn = document.getElementById('geo-search-btn');
  if (geoBtn && leafletTopLeft) {
    leafletTopLeft.appendChild(geoBtn);
    L.DomEvent.disableClickPropagation(geoBtn);
    L.DomEvent.disableScrollPropagation(geoBtn);
  }
}
function applyHeaderVisibility(hidden) {
  document.body.classList.toggle('header-hidden', hidden);
  if (headerToggle) {
    headerToggle.innerHTML = uiIcon(hidden ? 'header-expand' : 'header-collapse');
    headerToggle.setAttribute('aria-pressed', String(hidden));
    headerToggle.setAttribute('aria-label', hidden ? 'Mostrar cabeçalho' : 'Ocultar cabeçalho');
    headerToggle.setAttribute('title', hidden ? 'Mostrar cabeçalho' : 'Ocultar cabeçalho');
  }
  if (!hidden) fitTopbarActions();   // oculta, a barra não tinha largura pra medir
}
applyHeaderVisibility(storage.get(HEADER_HIDDEN_KEY) === '1');
headerToggle?.addEventListener('click', () => {
  const nowHidden = !document.body.classList.contains('header-hidden');
  applyHeaderVisibility(nowHidden);
  try { localStorage.setItem(HEADER_HIDDEN_KEY, nowHidden ? '1' : '0'); } catch {}
});

// ─── Sidebar toggle (mobile drawer + desktop hide) ───────────────────────────
// Two distinct states so behavior matches each viewport:
//   .sidebar-open   — explicit "show now" on mobile (drawer slide-in).
//   .sidebar-hidden — explicit "hide" on desktop (map gets full width).
const SIDEBAR_HIDDEN_KEY = 'phidro:sidebarHidden';
const isMobileViewport = () => window.matchMedia('(max-width: 760px)').matches;

// No mobile, cada diálogo (Camadas, Rotas, Enviar, Ajustes, Ajuda) é um
// bottom-sheet — e só um pode ficar aberto por vez. Antes de abrir um,
// pedimos pros outros se recolherem. (No desktop é no-op, pra não atrapalhar
// quem quer ver dois painéis lado a lado.)
function closeOtherMobileDialogs(except) {
  // A folha da foto (o popup promovido a modal, anexado no FIM do body, com o
  // mesmo z-index dos modais) ficava POR CIMA do que se abria pelos links dela
  // (Passeio, ✎ Editar): o toque parecia não fazer nada. Sai antes — em
  // qualquer viewport (no desktop estreito o popup também é promovido).
  if (except !== 'photo') {
    const pm = document.getElementById('photo-fallback-modal');
    if (pm && !pm.hidden) closePhotoPreview();
  }
  if (!isMobileViewport()) return;
  if (except !== 'sidebar' && document.body.classList.contains('sidebar-open')) {
    document.body.classList.remove('sidebar-open');
    if (typeof updateMenuBtnPressed === 'function') updateMenuBtnPressed();
  }
  if (except !== 'layers' && !document.body.classList.contains('layers-hidden')) {
    // applyLayersVisibility só altera DOM/aria — não persiste no localStorage.
    applyLayersVisibility(true);
  }
  if (except !== 'help' && helpModal && !helpModal.hidden) {
    helpModal.hidden = true;
  }
  if (except !== 'settings' && settingsModal && !settingsModal.hidden) {
    settingsModal.hidden = true;
  }
  if (except !== 'upload' && uploadModal && !uploadModal.hidden) {
    uploadModal.hidden = true;
  }
  if (except !== 'tour' && tourModal && !tourModal.hidden) {
    tourModal.hidden = true;
    // Só libera o iframe se o form não avisou pendência — senão ele fica lá
    // (escondido) e o próximo openTourModal pergunta antes de trocar.
    if (tourIframe && !formPending(tourIframe)) tourIframe.src = '';
  }
  if (except !== 'censo' && censoModal && !censoModal.hidden) {
    censoModal.hidden = true;
  }
  if (except !== 'imagens' && imagensModal && !imagensModal.hidden) {
    imagensModal.hidden = true;
  }
  if (except !== 'share') {
    const shareModal = document.getElementById('share-name-modal');
    if (shareModal && !shareModal.hidden) shareModal.hidden = true;
  }
  if (except !== 'subir' && subirModal && !subirModal.hidden) {
    subirModal.hidden = true;
  }
  if (except !== 'novo' && novoModal && !novoModal.hidden) {
    novoModal.hidden = true;
  }
}

// Boot defaults para a sidebar no desktop:
//   - Se existir preferência persistida, ela manda (1 = oculta, 0 = visível).
//   - Sem preferência: oculta automaticamente quando a viewport for pequena
//     demais — não cabem ~4 rotas verticalmente OU a tela não tem largura pra
//     pelo menos 4× a sidebar (320px cada).
// No mobile, ignoramos `.sidebar-hidden` (que `display:none`-aria a sidebar
// e quebraria o drawer); o drawer começa fechado por outros meios.
const SIDEBAR_AUTO_HIDE_MIN_HEIGHT = 400;   // ~50px/rota × 4 + cabeçalho
const SIDEBAR_AUTO_HIDE_MIN_WIDTH  = 320 * 4; // 4× largura da sidebar
function defaultDesktopSidebarHidden() {
  return (
    window.innerHeight < SIDEBAR_AUTO_HIDE_MIN_HEIGHT ||
    window.innerWidth  < SIDEBAR_AUTO_HIDE_MIN_WIDTH
  );
}
if (!isMobileViewport()) {
  const persisted = storage.get(SIDEBAR_HIDDEN_KEY);
  const shouldHide = persisted !== null ? persisted === '1' : defaultDesktopSidebarHidden();
  if (shouldHide) {
    document.body.classList.add('sidebar-hidden');
    // O grid muda pra coluna única — o container do mapa cresce. Leaflet
    // cacheia o tamanho na hora de inicializar, então sem `invalidateSize()`
    // a área onde a sidebar ficaria não pede tiles até o usuário panejar.
    setTimeout(() => map.invalidateSize(), 0);
  }
}
updateMenuBtnPressed();

// O toggle das rotas agora mora no ícone ☰ da linha "Rotas do Censo Hidrográfico" no
// painel de camadas (ver makeRow). A lógica fica aqui pra reaproveitar o
// estado + a persistência da sidebar.
function routesSidebarOpen() {
  return isMobileViewport()
    ? document.body.classList.contains('sidebar-open')
    : !document.body.classList.contains('sidebar-hidden');
}
function openRoutesSidebar() {
  if (!routesSidebarOpen()) toggleRoutesSidebar();
}
function toggleRoutesSidebar() {
  if (isMobileViewport()) {
    const willOpen = !document.body.classList.contains('sidebar-open');
    if (willOpen) closeOtherMobileDialogs('sidebar');
    document.body.classList.toggle('sidebar-open');
  } else {
    const nowHidden = !document.body.classList.contains('sidebar-hidden');
    document.body.classList.toggle('sidebar-hidden', nowHidden);
    try { localStorage.setItem(SIDEBAR_HIDDEN_KEY, nowHidden ? '1' : '0'); } catch {}
    // Trigger a Leaflet reflow so the map fills the new width cleanly.
    setTimeout(() => map.invalidateSize(), 220);
  }
  updateMenuBtnPressed();
}

// Tap outside the drawer closes it (mobile only).
document.addEventListener('click', (e) => {
  if (!isMobileViewport()) return;
  if (!document.body.classList.contains('sidebar-open')) return;
  if (e.target.closest('#sidebar') || e.target.closest('#routes-panel-toggle, #rides-btn')) return;
  document.body.classList.remove('sidebar-open');
  updateMenuBtnPressed();
});

// Transição mobile → desktop (ex.: usuário gira pra landscape e a viewport
// cruza 760px): mantém a sidebar oculta. Sem isto, o CSS desktop volta a
// mostrá-la porque `.sidebar-hidden` não foi aplicado no boot mobile.
let _wasMobileViewport = isMobileViewport();
window.addEventListener('resize', () => {
  const nowMobile = isMobileViewport();
  if (_wasMobileViewport && !nowMobile) {
    document.body.classList.add('sidebar-hidden');
    document.body.classList.remove('sidebar-open');
    setTimeout(() => map.invalidateSize(), 0);
  }
  _wasMobileViewport = nowMobile;
  updateMenuBtnPressed();
  updateTitleAlignment();
  fitTopbarActions();
});

// Título "amora: ajudante bicigeoenergético": alinhado à esquerda por padrão,
// mas centraliza quando o texto embrulha em mais de uma linha (celulares
// estreitos em retrato) — senão a segunda linha fica "pendurada" à esquerda.
// A partir de 900px o CSS já força nowrap+ellipsis (nunca embrulha), então a
// checagem nem roda ali.
function updateTitleAlignment() {
  const titleText = document.querySelector('.title-text');
  const titleH1 = document.querySelector('.topbar h1');
  if (!titleText || !titleH1) return;
  if (window.matchMedia('(min-width: 900px)').matches) {
    titleH1.classList.remove('title-wrapped');
    return;
  }
  const lineHeight = parseFloat(getComputedStyle(titleText).lineHeight) || 0;
  const wrapped = lineHeight > 0 && titleText.getBoundingClientRect().height > lineHeight * 1.4;
  titleH1.classList.toggle('title-wrapped', wrapped);
}
updateTitleAlignment();

// Botões da barra de cima numa linha só no celular. Abaixo de 760px o CSS
// deixa a faixa quebrar, e a largura dos botões depende da fonte e dos emojis
// de cada aparelho — no Galaxy S24 (360px, emojis/fonte do Android mais
// largos) os 5 botões viravam 2 linhas, ~40px a menos de mapa. Então MEDE: se
// quebrou, encurta o rótulo mais longo ("enviar imgs" → "enviar", .tb-c1); se
// ainda quebra (fonte grande nas configurações do aparelho), só os ícones
// (.tb-c2 — os botões têm aria-label/title).
function fitTopbarActions() {
  const nav = document.querySelector('.topbar-actions');
  if (!nav) return;
  nav.classList.remove('tb-c1', 'tb-c2');
  // matchMedia direto (não isMobileViewport): o applyHeaderVisibility do boot
  // chama isto antes de aquele const existir (TDZ derrubava o módulo).
  if (!window.matchMedia('(max-width: 760px)').matches || document.body.classList.contains('header-hidden')) return;
  const kids = [...nav.children].filter((el) => el.getClientRects().length);
  if (kids.length < 2) return;
  const wraps = () => kids[kids.length - 1].getBoundingClientRect().top
    >= kids[0].getBoundingClientRect().bottom - 2;
  if (wraps()) nav.classList.add('tb-c1');
  if (wraps()) nav.classList.add('tb-c2');
}
// Rótulo de um botão da barra: ícone + texto num <span class="tb-txt"> (que o
// modo só-ícones esconde) — e re-mede a barra.
function setTopbarLabel(btn, iconName, text) {
  const span = document.createElement('span');
  span.className = 'tb-txt';
  span.textContent = text;
  btn.innerHTML = `${uiIcon(iconName)} `;
  btn.append(span);
  fitTopbarActions();
}
fitTopbarActions();
document.fonts?.ready.then(fitTopbarActions);

function updateMenuBtnPressed() {
  const visible = isMobileViewport()
    ? document.body.classList.contains('sidebar-open')
    : !document.body.classList.contains('sidebar-hidden');
  for (const btn of document.querySelectorAll('#routes-panel-toggle, .layer-routes-btn, #rides-btn')) {
    btn.setAttribute('aria-pressed', String(visible));
  }
  // Todo abre/fecha da sidebar passa por aqui — mantém o `inert` das folhas.
  syncSheetsInert();
}

// ─── PWA: register service worker ────────────────────────────────────────────
// Em dev local (localhost / 127.0.0.1) o SW fica DESLIGADO: ele serve o app do
// cache (o deploy inteiro, cache-first), o que obrigaria a mexer na VERSION pra
// ver cada edição. Aqui desregistramos qualquer SW e limpamos os caches, então
// um reload normal sempre traz o código mais novo. Em produção (amora) registra
// normalmente. (Testar o SW local: http://amora.localhost:<porta> — o Chrome
// trata *.localhost como contexto seguro e esta checagem não o pega.)
const _isLocalDev = ['localhost', '127.0.0.1', '0.0.0.0', ''].includes(location.hostname);
if ('serviceWorker' in navigator) {
  if (_isLocalDev) {
    navigator.serviceWorker.getRegistrations()
      .then((rs) => rs.forEach((r) => r.unregister())).catch(() => {});
    if (window.caches) {
      caches.keys().then((ks) => ks.forEach((k) => caches.delete(k))).catch(() => {});
    }
  } else {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch((err) => {
        console.warn('[sw] registration failed:', err);
      });
    });
    watchSwUpdates();
  }
}

// Versão nova do app. O SW novo só assume com o deploy INTEIRO já no cache
// (instalação atômica — ver sw.js) e assume na hora (skipWaiting + claim), mas
// a página aberta segue com o código que carregou até recarregar. Então: aviso
// tocável, em vez de recarregar sozinho (perderia um envio ou o traçado em
// curso). O app da tela inicial do iPhone volta do segundo plano SEM navegar —
// e só navegação dispara a checagem automática do SW —, então checa também ao
// voltar pro primeiro plano (no máx. a cada SW_UPDATE_CHECK_MS).
const SW_UPDATE_CHECK_MS = 15 * 60 * 1000;
function watchSwUpdates() {
  const sw = navigator.serviceWorker;
  // Sem controlador no load = 1ª visita (ou recarga forçada): o claim() do SW
  // recém-instalado dispara um controllerchange que NÃO é versão nova.
  let hadController = !!sw.controller;
  sw.addEventListener('controllerchange', () => {
    if (!hadController) { hadController = true; return; }
    showActionToast({
      id: 'sw-update',
      text: 'Nova versão do amora disponível.',
      action: '↻ Atualizar',
      onAction: reloadForUpdate,
    });
  });
  let lastCheck = Date.now();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastCheck < SW_UPDATE_CHECK_MS) return;
    lastCheck = Date.now();
    sw.getRegistration().then((r) => r?.update()).catch(() => {});
  });
}

// Recarregar com envio/edição em curso num form embutido perderia o trabalho
// (mesmo num que guarda tudo ao fechar a folha): pergunta antes. O estado vem
// do contrato phidro-form-state — formPending, junto dos modais de formulário.
function pendingFormWork() {
  for (const f of [uploadIframe, tourIframe, censoIframe]) {
    const s = formPending(f);
    if (s) return _formPendingLabel(s);
  }
  return null;
}
async function reloadForUpdate() {
  const pending = pendingFormWork();
  if (pending && !await confirmSheet({
    title: 'Atualizar o amora agora?',
    text: `${pending}. Atualizar agora interrompe isso.`,
    confirmLabel: 'Atualizar',
    cancelLabel: 'Depois',
  })) return;
  location.reload();
}

// Aviso COM ação (o #toast comum é só texto e não recebe toque): faixas fixas
// empilhadas no rodapé, uma por id (reusar o id troca o texto) — "Nova
// versão… ↻ Atualizar", "Sem conexão… ↻ Tentar de novo".
function showActionToast({ id, text, action, onAction, dismissible = true }) {
  let box = document.getElementById('action-toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'action-toasts';
    box.className = 'action-toasts';
    document.body.appendChild(box);
  }
  let bar = document.getElementById(`action-toast-${id}`);
  if (!bar) {
    bar = document.createElement('div');
    bar.id = `action-toast-${id}`;
    bar.className = 'action-toast';
    bar.setAttribute('role', 'status');
    box.appendChild(bar);
  }
  const msg = document.createElement('span');
  msg.textContent = text;
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'action-toast-go';
  go.textContent = action;
  go.addEventListener('click', () => onAction());
  bar.replaceChildren(msg, go);
  if (dismissible) {
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'action-toast-close';
    x.setAttribute('aria-label', 'Fechar aviso');
    x.textContent = '×';
    x.addEventListener('click', () => bar.remove());
    bar.append(x);
  }
  return bar;
}
function hideActionToast(id) {
  document.getElementById(`action-toast-${id}`)?.remove();
}

// ─── Boot ────────────────────────────────────────────────────────────────────
// `routesReady` resolve quando as rotas estão no mapa (ou o boot desistiu) —
// quem age logo no load e depende delas espera por ela (tela de boas-vindas).
let _resolveRoutesReady;
const routesReady = new Promise((resolve) => { _resolveRoutesReady = resolve; });
boot()
  .catch((err) => {
    console.error(err);
    routesStatus.classList.add('error');
    routesStatus.textContent = 'Não deu para carregar os passeios. Recarregue a página.';
  })
  .finally(() => {
    _resolveRoutesReady();
    // After the page is ready, decode any #st=... shared route from the URL;
    // sem estado embutido, tenta o deep link de rota salva por nome
    // (#rt=<slug>, plantado pelo 303 de /route/<slug>).
    tryLoadFromShareHash()
      .then((loaded) => (loaded ? true : tryLoadSavedRouteFromHash()))
      .catch((err) => console.warn('[share] hash load failed:', err));
    if (!tryOpenTourFromPath()) tryOpenTourFromQuery();
    tryOpenMediaFromHash();
    tryOpenComerFromHash();
  });

// Deep link de MÍDIA por fragmento (#midia=<hash>) — plantado pelo "📍 Ver no
// mapa" da galeria STANDALONE (aberta por /listas/…, /midia/…, ?pick=; sem
// app-pai pra receber o postMessage). Fragmento, como #rt=/#st=: sobrevive ao
// strip de query da Cloudflare e ao cache do SW. Espera os marcadores de foto
// (photosLoaded) e de clipe carregarem, tira o fragmento da URL e voa até a
// mídia com o popup aberto (galleryShowMedia — que avisa se ela não tem GPS).
function tryOpenMediaFromHash() {
  const raw = new URLSearchParams(location.hash.replace(/^#/, '')).get('midia');
  if (!raw) return false;
  const iri = MED_NS + raw.trim().replace(/^(image|video)_/, '');   // aceita o formato legado
  window.history.replaceState(null, '', location.pathname + location.search);
  galleryShowMedia(iri);   // espera os catálogos e avisa se a mídia não tem GPS
  return true;
}

// Abre o modal da rota cujo passeio bate com `slug` — o slug8 (sufixo do
// tourIri) OU o slug legível (entry.slug, o schema:identifier que o backend
// espelha em routes.json). Retorna true se abriu.
function _openTourBySlug(slug) {
  for (const [key, r] of routes) {
    const tourId = _tourIdFromIri(r.entry?.tourIri);
    if (tourId !== slug && r.entry?.slug !== slug) continue;
    const canon = document.querySelector('link[rel="canonical"]');
    if (canon) canon.href = `https://amora.pedalhidrografi.co/passeio/${encodeURIComponent(r.entry?.slug || tourId)}`;
    // O backend injeta um <article> SSR pra crawlers/no-JS (já oculto desde o
    // boot — ver antes do L.map); com o modal aberto ele é redundante —
    // remove. Se o tour NÃO está em routes.json (sem rota), o article vira uma
    // folha (showSsrTourArticle). invalidateSize: o mapa re-mede depois da
    // mudança de layout (o ResizeObserver também cobre).
    document.getElementById('tour-article')?.remove();
    map.invalidateSize();
    openRouteModal(key);
    return true;
  }
  return false;
}

// Passeio SEM rota em routes.json (ou routes.json indisponível, ex. offline):
// o <article> SSR do backend é o conteúdo — abre numa folha por cima do mapa em
// vez de voltar pro grid do body (onde espremia o mapa). Fechar volta pra raiz,
// como o modal da rota.
function showSsrTourArticle() {
  const art = document.getElementById('tour-article');
  if (!art) return false;
  let modal = document.getElementById('tour-article-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'tour-article-modal';
    modal.className = 'modal tour-article-modal';
    modal.hidden = true;
    const content = document.createElement('div');
    content.className = 'modal-content tour-article-content';
    const title = art.querySelector('h1')?.textContent || 'Passeio';
    content.innerHTML = `<header><h2>${escapeHtml(title)}</h2>`
      + '<button class="close" type="button" aria-label="Fechar">&times;</button></header>';
    const close = () => { modal.hidden = true; _clearTourUrl(); };
    content.querySelector('.close').addEventListener('click', close);
    content.prepend(makeCloseDot(close));
    art.hidden = false;
    content.appendChild(art);
    modal.appendChild(content);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
    document.body.appendChild(modal);
  }
  closeOtherMobileDialogs('tour-article');
  modal.hidden = false;
  return true;
}

// ── URL legível por passeio (/passeio/<slug>) ─────────────────────────────
// Abrir um passeio reflete o endereço canônico na barra (replaceState — sem
// poluir o histórico); fechar volta pra raiz. Só quando o app está servido
// na raiz do host — num deploy em subpath a URL fica como está.
function _urlAtHostRoot() {
  const p = location.pathname;
  return p === '/' || p === '/index.html' || p.startsWith('/passeio/');
}
function _setTourUrl(entry) {
  if (!_urlAtHostRoot()) return;
  const tourId = _tourIdFromIri(entry?.tourIri);
  if (!tourId) return;   // rota sem passeio (importação legada) — URL fica
  history.replaceState(null, '', `/passeio/${encodeURIComponent(entry.slug || tourId)}`);
}
function _clearTourUrl() {
  if (location.pathname.startsWith('/passeio/')) history.replaceState(null, '', '/');
}

// Deep link por caminho: /passeio/<slug legível ou slug8> — a URL canônica
// dos links compartilhados/sitemap. O servidor serve o index SSR'ado nesse
// caminho (com <base href="/">); aqui só abrimos o modal correspondente.
function tryOpenTourFromPath() {
  const m = /^\/passeio\/([A-Za-z0-9-]+)$/.exec(location.pathname);
  if (!m) return false;
  if (_openTourBySlug(m[1])) return true;
  console.warn(`[tour] deep link /passeio/${m[1]} não encontrado em routes.json`);
  return showSsrTourArticle();
}

// Deep link por query: /?tour=<slug> (forma antiga — segue viva; o backend
// 303a pra /passeio/<slug>, mas a Cloudflare pode comer a query string antes
// de chegar na origem, então o cliente resolve aqui também). Depois de abrir,
// openRouteModal normaliza a barra pro endereço canônico.
//
// A resolução do LEGADO (?tour=<id-numérico> antigo → slug) é feita AQUI, no
// cliente, pelo mesmo motivo. O mapa (só byOldId) é buscado sob demanda, só
// quando o id não bate direto — o caso comum (slug novo) não paga nada.
async function tryOpenTourFromQuery() {
  const id = new URLSearchParams(location.search).get('tour');
  if (!id) return;
  if (_openTourBySlug(id)) return;
  try {
    const res = await fetch('./data/tour-iri-map.json', { cache: 'no-cache' });
    if (res.ok) {
      const slug = ((await res.json()).byOldId || {})[id];
      if (slug && _openTourBySlug(slug)) return;
    }
  } catch (_) { /* sem mapa — degrada pro warning */ }
  console.warn(`[tour] deep link ?tour=${id} não encontrado em routes.json`);
}

// Lê o corpo da resposta em streaming, chamando onProgress(bytesRecebidos)
// a cada chunk. Reporta bytes *descomprimidos* — com gzip no servidor o
// Content-Length é o tamanho comprimido, então uma % seria mentirosa; o
// contador absoluto não. Fallback pro .text() quando não há body stream.
async function readBodyWithProgress(res, onProgress) {
  if (!res.body || typeof res.body.getReader !== 'function') return res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.byteLength;
    onProgress(received);
  }
  const all = new Uint8Array(received);
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(all);
}

// Sem routes.json (nem a cópia offline do SW): em vez de um erro de dev sem
// saída, um aviso com "tentar de novo" — na lista E numa faixa tocável (no
// celular a lista mora na gaveta fechada) —, e nova tentativa sozinha quando a
// rede volta. O boot fica esperando aqui: os deep links (/passeio/<slug>) abrem
// assim que as rotas chegarem.
function waitForRoutesRetry() {
  return new Promise((resolve) => {
    const retry = () => {
      window.removeEventListener('online', retry);
      hideActionToast('routes');
      resolve();
    };
    const text = 'Não foi possível carregar as rotas — verifique a conexão.';
    routesStatus.hidden = false;
    routesStatus.classList.add('error');
    routesStatus.textContent = `${text} `;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'linkbtn';
    btn.textContent = '↻ Tentar de novo';
    btn.addEventListener('click', retry);
    routesStatus.appendChild(btn);
    showActionToast({ id: 'routes', text: 'As rotas não carregaram — sem conexão?',
      action: '↻ Tentar de novo', onAction: retry });
    window.addEventListener('online', retry);
  });
}

async function boot() {
  routesStatus.textContent = 'Carregando rotas…';
  let data;
  for (;;) {
    try {
      // Sem `cache: 'no-cache'` de propósito: precisa casar com o
      // <link rel="preload" as="fetch"> do index.html (modos de cache
      // diferentes não casam e o download duplicaria). A revalidação fica
      // por conta do Cache-Control: no-cache + ETag que o backend manda.
      const res = await fetch(ROUTES_JSON_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      data = JSON.parse(await readBodyWithProgress(res, (received) => {
        routesStatus.textContent =
          `Carregando rotas… ${(received / 1048576).toFixed(1).replace('.', ',')} MB`;
      }));
      break;
    } catch (err) {
      console.warn(`[routes] ${ROUTES_JSON_URL}: ${err.message}`);
      await waitForRoutesRetry();
      routesStatus.classList.remove('error');
      routesStatus.textContent = 'Carregando rotas…';
    }
  }

  const all = Array.isArray(data?.routes) ? data.routes : [];
  if (all.length === 0) throw new Error('routes.json não contém rotas');

  // Sort by Data descending; rows without a date sink to the bottom.
  all.sort((a, b) => (b.dateMs ?? -Infinity) - (a.dateMs ?? -Infinity));

  const allBounds = L.latLngBounds([]);
  let drawn = 0;

  for (const entry of all) {
    const key = entry.tourIri || entry.id;
    const li = addRouteToSidebar(entry);
    if (!entry.latlngs || entry.latlngs.length === 0) {
      li.classList.add('failed');
      li.title = entry.error || 'Sem traçado disponível';
      // O motivo também VISÍVEL (o iOS nunca mostra o title): uma linha curta
      // sob o nome da rota esmaecida.
      const why = document.createElement('small');
      why.className = 'route-fail-reason';
      why.textContent = entry.error
        ? `sem traçado — ${String(entry.error).slice(0, 90)}`
        : 'sem traçado disponível';
      li.querySelector('div')?.appendChild(why);
      routes.set(key, { entry, listEl: li, dateMs: entry.dateMs ?? null, visible: false });
      continue;
    }

    const numberLabel = formatNumbers(entry);

    // Dark casing + white stroke for readability on top of OSM/hydrography.
    // Both live in the reorderable 'routes' pane (number badges stay markers,
    // so they remain above everything).
    const casing = L.polyline(entry.latlngs, {
      color: tokens.map.route.casing,
      weight: 3.5,
      opacity: 0.55,
      lineCap: 'round',
      lineJoin: 'round',
      pane: LAYER_PANE('routes'),
    });
    const layer = L.polyline(entry.latlngs, {
      color: tokens.map.route.line,
      weight: 1.75,
      opacity: 1,
      lineCap: 'round',
      lineJoin: 'round',
      pane: LAYER_PANE('routes'),
    });

    const nums = entryNumbers(entry);
    const popupHtml =
      `<strong>${escapeHtml(buildLabel(entry))}</strong><br>` +
      (entry.date ? `${escapeHtml(fmtDateShort(entry.date))}<br>` : '') +
      (entry.igPost ? `<br><a href="#" class="popup-open-modal" data-route-id="${escapeHtml(key)}">Abrir passeio</a>` : '');
    layer.bindPopup(popupHtml);
    layer.on('click', () => openRouteModal(key));
    layer.on('popupopen', () => wireUpPopupLinks());
    // Faixa de toque invisível por cima da linha: o traço branco tem 1,75 px e
    // o SVG não dá folga nenhuma pro dedo (só o badge do número era alvo
    // decente). opacity 0 segue clicável (pointer-events: visiblePainted conta
    // o traço mesmo transparente). No Traçar o toque passa direto pro mapa
    // (vira ponto), igual à linha branca sem handler.
    const hit = L.polyline(entry.latlngs, {
      color: tokens.map.route.hit,
      weight: ROUTE_HIT_WEIGHT,
      opacity: 0,
      lineCap: 'round',
      lineJoin: 'round',
      pane: LAYER_PANE('routes'),
    });
    hit.on('click', (e) => onRouteHitClick(key, e));

    // Plain-text number overlay (no background) at the route's midpoint.
    let badge = null;
    if (nums.length) {
      const mid = entry.latlngs[Math.floor(entry.latlngs.length / 2)];
      const iconH = 18 * nums.length;
      badge = L.marker(mid, {
        icon: L.divIcon({
          className: 'route-number-icon',
          html: `<span class="route-number-text">${formatNumbersHtml(entry)}</span>`,
          iconSize: [60, iconH],
          iconAnchor: [30, iconH / 2],
        }),
        interactive: true,
        keyboard: false,
      });
      badge.on('click', () => openRouteModal(key));
    }

    // Só adiciona ao mapa se a camada "Rotas do Censo Hidrográfico" está visível. Sem
    // isto, rotas recém-construídas entram no mapa direto, e o filtro de data
    // (setRouteVisible) faz early-return pras que já estão `visible:true`, então
    // nunca reconcilia contra routesGloballyVisible — e o toggle "off" salvo de
    // sessões anteriores não pegava no boot.
    if (routesGloballyVisible) {
      casing.addTo(map);
      layer.addTo(map);
      hit.addTo(map);
      if (badge) badge.addTo(map);
    }
    allBounds.extend(layer.getBounds());

    // POIs from the GPX (entry.pois) are kept on the entry but NOT rendered
    // on the always-visible map — they appear only when the user enters edit
    // mode for this route via the modal's "Editar este traçado" button.

    routes.set(key, {
      entry,
      layer,
      casing,
      hit,
      badge,
      listEl: li,
      bounds: layer.getBounds(),
      dateMs: entry.dateMs ?? null,
      visible: true,
    });
    drawn++;
  }

  // Default view stays at São Paulo (set above) — don't auto-fit to all routes.
  // Click a sidebar entry to zoom to a specific route.
  for (const r of routes.values()) { styleRoute(r); fillRideRowKj(r); }
  scheduleBadgeDeclutter();
  setupDateFilter(all);
  // Rota destacada antes de um reload/descarte da aba (sessionStorage).
  restoreSessionHighlight();
  // Status oculto no sucesso — só aparece pra "Loading…" e mensagens de erro.
  routesStatus.classList.remove('error');
  routesStatus.textContent = '';
  routesStatus.hidden = true;
}

// ── Toque nas linhas das rotas ──────────────────────────────────────────────
// Largura da faixa invisível de toque (px): um dedo cobre ~44 pt, o mouse é
// preciso — no desktop uma faixa larga abriria a rota em cliques no mapa.
const ROUTE_HIT_WEIGHT = window.matchMedia?.('(pointer: coarse)').matches ? 22 : 10;
function onRouteHitClick(key, e) {
  // No Traçar o clique segue pro mapa (onMapClickInDrawing adiciona o ponto).
  if (drawingMode) return;
  // Toque pra DISPENSAR (popup aberto no toque, busca de endereço aberta):
  // segue pro mapa, cujos handlers fecham o que estiver aberto — no celular
  // as faixas cobrem mais da metade do mapa, e esse toque abria um passeio
  // de brinde por cima.
  if ((COARSE_POINTER && _popupOpenAtPreclick) || (geoSearchPanel && !geoSearchPanel.hidden)) return;
  // Fotos costumam estar EM CIMA da rota: um toque que errou o dot por pouco
  // abre a foto, não o passeio (os dots encolhem a 16–23 px).
  const near = nearestMediaMarkerAt(e.containerPoint);
  L.DomEvent.stopPropagation(e);   // o toque já tem dono — não borbulha pro mapa
  if (near) { openMediaMarker(near); return; }
  openRouteModal(key);
}

// ─── Sidebar ─────────────────────────────────────────────────────────────────
function addRouteToSidebar(entry) {
  const key = entry.tourIri || entry.id;
  const li = document.createElement('li');
  li.dataset.routeId = key;
  const numbersHtml = formatNumbersHtml(entry);
  li.innerHTML = `
    <span class="route-number sidebar-badge">${numbersHtml || '·'}</span>
    <div class="ride-row-main">
      <strong class="ride-row-name">${escapeHtml(rideName(entry))}</strong>
      <span class="ride-row-meta"><span class="ride-row-date">${escapeHtml(fmtDateShort(entry.date))}</span><span class="ride-row-kj"></span></span>
    </div>
  `;
  li.addEventListener('click', () => openRouteModal(key));
  // Linha acionável também pro VoiceOver/teclado: era um <li> com clique, que
  // o leitor de tela não anunciava como botão.
  li.setAttribute('role', 'button');
  li.tabIndex = 0;
  li.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    openRouteModal(key);
  });
  // Só mouse: no iOS o toque emula mouseenter e o mouseleave só vem no toque
  // seguinte em outro lugar — a rota ficava laranja/grossa e o tooltip boiava
  // sobre o modal.
  li.addEventListener('pointerenter', (e) => { if (e.pointerType === 'mouse') onRouteRowHover(entry, li, true); });
  li.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') onRouteRowHover(entry, li, false); });
  routesList.appendChild(li);
  return li;
}

// ─── Sidebar hover preview (highlight on map + floating stats tooltip) ───────
const routeTooltip = document.getElementById('route-tooltip');

let _hoveredRoute = null;   // rota acesa pelo hover da lista (apaga ao abrir o modal)
function onRouteRowHover(entry, li, hovering) {
  const r = routes.get(entry.tourIri || entry.id);
  if (!r || drawingMode) {
    if (!hovering) hideRouteTooltip();
    return;
  }
  if (hovering) {
    highlightRoute(r);
    showRouteTooltip(entry, li);
    _hoveredRoute = r;
  } else {
    unhighlightRoute(r);
    hideRouteTooltip();
    if (_hoveredRoute === r) _hoveredRoute = null;
  }
}
function clearRouteRowHover() {
  if (_hoveredRoute) { unhighlightRoute(_hoveredRoute); _hoveredRoute = null; }
  hideRouteTooltip();
}

function highlightRoute(r) {
  if (!r.layer) return;
  r.layer.setStyle({ color: tokens.map.route.hover, weight: 6, opacity: 1 });
  if (r.layer.bringToFront) r.layer.bringToFront();
}
// Volta pro estilo CALCULADO (idade, foco, opacidade da camada) — um retrato
// guardado no 1º hover ficava velho quando o passeio em foco mudava.
function unhighlightRoute(r) {
  if (r.layer) styleRoute(r);
}

function showRouteTooltip(entry, li) {
  if (!routeTooltip) return;
  const stats = entry.stats;
  const numberLabel = formatNumbers(entry);
  const km =
    stats?.distMeters != null
      ? `${(stats.distMeters / 1000).toFixed(1).replace('.', ',')} km`
      : '';
  const asc = stats?.ascentMeters != null ? `↑${stats.ascentMeters} m` : '';
  const desc = stats?.descentMeters != null ? `↓${stats.descentMeters} m` : '';
  const statsLine = [km, asc, desc].filter(Boolean).join(' · ');
  const metaLine = [numberLabel, fmtDateShort(entry.date)].filter(Boolean).join(' · ');
  routeTooltip.innerHTML =
    `<strong>${escapeHtml(entry.name || `Route ${entry.id}`)}</strong>` +
    (metaLine ? `<div class="rt-meta">${escapeHtml(metaLine)}</div>` : '') +
    (statsLine ? `<div class="rt-stats">${statsLine}</div>` : '');

  // Position to the LEFT of the sidebar item (sidebar sits on the right edge),
  // vertically centered on the row.
  const rect = li.getBoundingClientRect();
  routeTooltip.style.right = `${Math.max(8, window.innerWidth - rect.left + 8)}px`;
  routeTooltip.style.top = `${rect.top + rect.height / 2}px`;
  routeTooltip.style.left = 'auto';
  routeTooltip.hidden = false;
}
function hideRouteTooltip() {
  if (routeTooltip) routeTooltip.hidden = true;
}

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
function dateParts(v) {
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
function fmtHour(p) {
  if (!p || p.h == null) return '';
  return p.mi ? `${p.h}h${String(p.mi).padStart(2, '0')}` : `${p.h}h`;
}
function fmtDateShort(v, { weekday = true, time = true, year = true } = {}) {
  const p = dateParts(v);
  if (!p) return '';
  const day = `${weekday ? `${_DATE_WD[p.wd]}, ` : ''}${p.d} ${_DATE_MO[p.mo - 1]}${year ? ` ${p.y}` : ''}`;
  const hour = time ? fmtHour(p) : '';
  return hour ? `${day} · ${hour}` : day;
}
const fmtTimeShort = (v) => fmtHour(dateParts(v));

// ── kJ e a faixa de intensidade ─────────────────────────────────────────────
// Onde quer que um valor de kJ apareça, ele vem com a faixa do Censo (De boa ·
// Ok · Endorfinado · Frito · Insano) num chip colorido: cinco passos que a
// pessoa aprende uma vez.
function fmtKj(v) {
  const n = Math.round(parseFloat(v));
  return Number.isFinite(n) ? `${n.toLocaleString('pt-BR')} kJ` : '';
}
function bandChipHtml(kj, { label = true, cls = '' } = {}) {
  const n = parseFloat(kj);
  if (!Number.isFinite(n)) return '';
  const band = intensityForKj(n);
  return `<span class="band-chip${cls ? ` ${cls}` : ''}" data-band="${band}" title="Faixa de intensidade: ${band}">` +
    `<b>${fmtKj(n)}</b>${label ? ` ${band}` : ''}</span>`;
}

// Nome do passeio em palavras: "PH 118 · tietê até barueri-mirim". A data vai
// à parte, por extenso (fmtDateShort) — nunca o ISO colado no título.
const rideName = (entry) => entry.name || `Rota ${entry.id}`;
function buildLabel(entry) {
  return [formatNumbers(entry), rideName(entry)].filter(Boolean).join(' · ');
}

// Códigos de série atribuídos ao passeio. `formatNumbers` devolve uma string
// junta com ` · ` (contextos de texto puro como nome de arquivo); a variante
// `_Html` escapa cada código e usa `<br>` por padrão, pra empilhar verticalmente
// em badges/popups quando o tour pertence a mais de uma série. Cai pra
// `entry.number` quando o backend ainda não emite `numbers`.
function entryNumbers(entry) {
  return Array.isArray(entry.numbers) && entry.numbers.length
    ? entry.numbers
    : (entry.number?.value ? [entry.number] : []);
}
function formatNumbers(entry) {
  return entryNumbers(entry).map((n) => `${n.source} ${n.value}`).join(' · ');
}
function formatNumbersHtml(entry, sep = '<br>') {
  return entryNumbers(entry)
    .map((n) => escapeHtml(`${n.source} ${n.value}`))
    .join(sep);
}

// No desktop a folha do passeio não cobre o mapa: fica ancorada à direita (no
// lugar da lista) e o mapa segue vivo ao lado — a rota fica à vista enquanto se
// lê. As medidas espelham o CSS de `body.ride-docked #route-modal`.
const RIDE_DOCK_WIDTH = 420;
const RIDE_DOCK_MARGIN = 12;
function dockRideSheet() {
  const docked = !isMobileViewport();
  document.body.classList.toggle('ride-docked', docked);
  // Os controles da direita do mapa (camadas) saem de baixo da folha.
  let covered = 0;
  if (docked) {
    const mapRect = map.getContainer().getBoundingClientRect();
    covered = Math.max(0, mapRect.right - (window.innerWidth - RIDE_DOCK_MARGIN - RIDE_DOCK_WIDTH));
  }
  document.body.style.setProperty('--ride-dock-cover', `${Math.round(covered)}px`);
}
window.addEventListener('resize', () => {
  if (!routeModal || routeModal.hidden) return;
  const was = document.body.classList.contains('ride-docked');
  dockRideSheet();
  if (was !== document.body.classList.contains('ride-docked')) _syncModalBackdrop?.();
});

// ─── Menu de ações (⋯) ───────────────────────────────────────────────────────
// Um menu pequeno ancorado num botão: as ações secundárias de um item (passeio,
// foto, linha de camada) saem da frente das principais. items = [{ icon?,
// label, hint?, danger?, onSelect }, null (separador), …].
let _actionMenu = null;
function closeActionMenu({ refocus = false } = {}) {
  const m = _actionMenu;
  if (!m) return;
  _actionMenu = null;
  m.el.remove();
  document.removeEventListener('pointerdown', m.onDown, true);
  document.removeEventListener('keydown', m.onKey, true);
  window.removeEventListener('resize', m.onResize);
  m.anchor.setAttribute('aria-expanded', 'false');
  if (refocus) { try { m.anchor.focus({ preventScroll: true }); } catch (_) {} }
}
function openActionMenu(anchor, items) {
  if (_actionMenu?.anchor === anchor) { closeActionMenu(); return; }
  closeActionMenu();
  const el = document.createElement('div');
  el.className = 'action-menu';
  el.setAttribute('role', 'menu');
  for (const it of items) {
    if (!it) {
      const hr = document.createElement('hr');
      hr.setAttribute('role', 'separator');
      el.appendChild(hr);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'action-menu-item' + (it.danger ? ' is-danger' : '');
    b.setAttribute('role', 'menuitem');
    b.innerHTML = `${it.icon ? uiIcon(it.icon) : ''}<span>${escapeHtml(it.label)}` +
      `${it.hint ? `<small>${escapeHtml(it.hint)}</small>` : ''}</span>`;
    b.addEventListener('click', () => { closeActionMenu(); it.onSelect(); });
    el.appendChild(b);
  }
  // Dentro do modal (se houver) pra entrar no foco e na ordem dele; senão no body.
  (anchor.closest('.modal') || document.body).appendChild(el);
  const place = () => {
    const a = anchor.getBoundingClientRect();
    const w = el.offsetWidth, h = el.offsetHeight;
    const left = Math.max(8, Math.min(a.right - w, window.innerWidth - w - 8));
    const below = a.bottom + 6;
    const top = below + h <= window.innerHeight - 8 ? below : Math.max(8, a.top - h - 6);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  };
  place();
  const onDown = (e) => { if (!el.contains(e.target) && !anchor.contains(e.target)) closeActionMenu(); };
  const onKey = (e) => {
    const btns = [...el.querySelectorAll('.action-menu-item')];
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      // preventDefault: o Esc do controlador de modais não fecha a folha por cima.
      e.preventDefault(); e.stopPropagation();
      closeActionMenu({ refocus: true });
    } else if (e.key === 'ArrowDown') {
      e.preventDefault(); btns[(i + 1) % btns.length]?.focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault(); btns[(i - 1 + btns.length) % btns.length]?.focus();
    } else if (e.key === 'Tab') {
      closeActionMenu();
    }
  };
  const onResize = () => closeActionMenu();
  document.addEventListener('pointerdown', onDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', onResize);
  anchor.setAttribute('aria-haspopup', 'menu');
  anchor.setAttribute('aria-expanded', 'true');
  _actionMenu = { el, anchor, onDown, onKey, onResize };
  el.querySelector('.action-menu-item')?.focus({ preventScroll: true });
}

function focusRoute(id) {
  const r = routes.get(id);
  if (!r || !r.bounds) return;
  document.querySelectorAll('#routes-list li.active').forEach((el) => el.classList.remove('active'));
  r.listEl.classList.add('active');
  map.fitBounds(r.bounds, routeFitOptions());
}
// No celular o modal da rota é um bottom-sheet (até 70vh) POR CIMA do mapa: o
// fit no container inteiro deixava a rota atrás dele, só o topo à mostra.
// Reserva embaixo a altura que o sheet ocupa (a máxima — o conteúdo ainda está
// carregando na hora do fit), limitada pra sobrar uma faixa útil de mapa.
function routeFitOptions() {
  if (!isMobileViewport()) {
    // Folha do passeio ancorada à direita (dockRideSheet): reserva a faixa
    // que ela cobre do mapa pra rota inteira caber no que sobra.
    if (!document.body.classList.contains('ride-docked')) return { padding: [40, 40] };
    const mapRect = map.getContainer().getBoundingClientRect();
    const dockLeft = window.innerWidth - RIDE_DOCK_MARGIN - RIDE_DOCK_WIDTH;
    const covered = Math.max(0, mapRect.right - dockLeft);
    return { paddingTopLeft: [40, 40], paddingBottomRight: [Math.min(covered + 40, mapRect.width - 160), 40] };
  }
  const mapRect = map.getContainer().getBoundingClientRect();
  const content = routeModal?.querySelector('.modal-content');
  let sheetH = window.innerHeight * 0.7;
  if (content) {
    const maxH = parseFloat(getComputedStyle(content).maxHeight);
    if (Number.isFinite(maxH) && maxH > 0) sheetH = maxH;
    if (!routeModal.hidden) sheetH = Math.max(sheetH, content.getBoundingClientRect().height);
  }
  const covered = Math.max(0, Math.min(mapRect.bottom, window.innerHeight) - (window.innerHeight - sheetH));
  const bottom = Math.min(covered + 16, Math.max(0, mapRect.height - 120));
  return { paddingTopLeft: [24, 24], paddingBottomRight: [24, bottom] };
}

// ─── Date filter ─────────────────────────────────────────────────────────────
function setupDateFilter(entries) {
  const datedMs = entries.map((e) => e.dateMs).filter((d) => Number.isFinite(d));
  if (datedMs.length === 0) return;

  dateMin = Math.min(...datedMs);
  dateMax = Math.max(...datedMs);
  if (dateMin === dateMax) {
    // Pad to a 1-day window so the slider has motion.
    dateMax = dateMin + DAY_MS;
  }

  for (const input of [rangeFrom, rangeTo]) {
    input.min = String(dateMin);
    input.max = String(dateMax);
    input.step = String(DAY_MS);
  }
  rangeFrom.value = String(dateMin);
  rangeTo.value = String(dateMax);

  // Arrastando (input), só a lista e as rotas acompanham o dedo; as fotos
  // (visibilidade de centenas de marcadores + relaxação) vêm no `change` ao
  // soltar — ou numa pausa do arrasto (ver applyDateWindow).
  rangeFrom.addEventListener('input', () => onRangeChange(false));
  rangeTo.addEventListener('input', () => onRangeChange(false));
  rangeFrom.addEventListener('change', () => onRangeChange());
  rangeTo.addEventListener('change', () => onRangeChange());
  dateReset.addEventListener('click', () => {
    rangeFrom.value = String(dateMin);
    rangeTo.value = String(dateMax);
    onRangeChange();
  });

  // Clicar nos rótulos `from`/`to` abre um date-picker nativo — um
  // <input type="date"> por rótulo; o span continua sendo o que se lê.
  // Mouse: o input fica oculto e o clique no rótulo chama showPicker().
  // Toque (e todo iOS): showPicker() NÃO abre nada no iOS (WebKit bug 261703
  // — e nem lança, então nenhum fallback rodava: os rótulos eram mortos no
  // iPhone). Lá o input REAL, transparente, cobre o rótulo e o próprio toque
  // abre a roda nativa. iPadOS se anuncia como Mac: denuncia-o o toque.
  const dateIsIOS = /iP(hone|ad|od)/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const dateOverlay = dateIsIOS || !!window.matchMedia?.('(pointer: coarse)').matches;
  // O slider anda em passos de 1 dia ancorados no HORÁRIO do 1º passeio; a
  // meia-noite do dia escolhido caía entre dois passos e o range arredondava
  // pro vizinho (escolher 01/jan mostrava 31/dez). Encaixa no passo DO dia.
  const snapToDay = (dayStartMs) => dateMin + Math.ceil((dayStartMs - dateMin) / DAY_MS) * DAY_MS;
  const fromPicker = makeHiddenDatePicker(dateMin, dateMax, (ms) => {
    rangeFrom.value = String(Math.max(dateMin, Math.min(snapToDay(ms), Number(rangeTo.value))));
    onRangeChange();
  });
  const toPicker = makeHiddenDatePicker(dateMin, dateMax, (ms) => {
    rangeTo.value = String(Math.max(Number(rangeFrom.value), Math.min(snapToDay(ms), dateMax)));
    onRangeChange();
  });
  const mountPicker = (label, picker, currentMs) => {
    if (!dateOverlay || label.parentElement?.classList.contains('date-pick-wrap')) {
      dateFilter.appendChild(picker);
      return;
    }
    // O input fica POR CIMA do rótulo, num wrapper (applyDateWindow reescreve
    // o textContent do span — o input não pode morar dentro dele).
    const wrap = document.createElement('span');
    wrap.className = 'date-pick-wrap';
    label.replaceWith(wrap);
    wrap.append(label, picker);
    picker.classList.add('date-pick-overlay');
    picker.tabIndex = -1;                      // teclado/leitor usam o rótulo
    picker.setAttribute('aria-hidden', 'true');
    // O toque vai direto pro input: semeia com a data atual antes de a roda abrir.
    const seed = () => { picker.value = toIsoDate(currentMs()); };
    picker.addEventListener('pointerdown', seed);
    picker.addEventListener('focus', seed);
  };
  mountPicker(rangeFromValue, fromPicker, () => Number(rangeFrom.value));
  mountPicker(rangeToValue, toPicker, () => Number(rangeTo.value));
  rangeFromValue.classList.add('clickable-date');
  rangeFromValue.setAttribute('role', 'button');
  rangeFromValue.setAttribute('tabindex', '0');
  rangeToValue.classList.add('clickable-date');
  rangeToValue.setAttribute('role', 'button');
  rangeToValue.setAttribute('tabindex', '0');
  const triggerPicker = (picker, currentMs) => {
    picker.value = toIsoDate(currentMs);
    // showPicker() pede gesto (é um click/tecla) e pode lançar; no iOS ele é
    // mudo — lá quem abre a roda é o foco dentro do gesto.
    try {
      if (!dateIsIOS && typeof picker.showPicker === 'function') picker.showPicker();
      else picker.focus();
    } catch (_) { picker.focus(); }
  };
  for (const [label, picker, range] of [[rangeFromValue, fromPicker, rangeFrom], [rangeToValue, toPicker, rangeTo]]) {
    label.addEventListener('click', () => triggerPicker(picker, Number(range.value)));
    // role=button: Enter/Espaço também abrem (antes só o clique).
    label.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      triggerPicker(picker, Number(range.value));
    });
  }

  dateFilter.hidden = false;
  applyDateWindow(dateMin, dateMax);
}

function makeHiddenDatePicker(minMs, maxMs, onPicked) {
  const el = document.createElement('input');
  el.type = 'date';
  el.className = 'date-picker-hidden';
  el.min = toIsoDate(minMs);
  el.max = toIsoDate(maxMs);
  el.addEventListener('change', () => {
    if (!el.value) return;
    const ms = fromIsoDate(el.value);
    if (Number.isFinite(ms)) onPicked(ms);
  });
  return el;
}
// Date <-> "YYYY-MM-DD" em horário local — o input type=date trabalha em
// strings ISO sem timezone, então não usamos toISOString() (que é UTC e
// causaria off-by-one no fuso de SP).
function toIsoDate(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function fromIsoDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

function onRangeChange(photosNow = true) {
  let from = Number(rangeFrom.value);
  let to = Number(rangeTo.value);
  if (from > to) {
    // Push the inactive thumb out of the way.
    if (document.activeElement === rangeFrom) {
      to = from;
      rangeTo.value = String(to);
    } else {
      from = to;
      rangeFrom.value = String(from);
    }
  }
  applyDateWindow(from, to, photosNow);
}

// `photosNow` false = arrasto em curso: a janela das fotos é aplicada numa
// pausa de 250 ms (ou no `change` ao soltar), não a cada `input` — cada passada
// custava dezenas de ms e o polegar ficava atrás do dedo.
let _photoWindowTimer = null;
function applyDateWindow(from, to, photosNow = true) {
  rangeFromValue.textContent = formatDay(from);
  rangeToValue.textContent = formatDay(to);
  // Sem isto o VoiceOver lia o valor cru do slider (milissegundos desde 1970).
  rangeFrom.setAttribute('aria-valuetext', formatDay(from));
  rangeTo.setAttribute('aria-valuetext', formatDay(to));

  let visible = 0;
  for (const r of routes.values()) {
    // Undated routes (often older imports without a Data column entry — many
    // BP/BT/S-only rides) can't be placed on the timeline, so always show
    // them rather than silently hiding them.
    const inRange =
      r.dateMs == null ? true : r.dateMs >= from && r.dateMs <= to + DAY_MS - 1;
    setRouteVisible(r, inRange);
    if (inRange) visible++;
  }

  // Estado vazio: se o filtro de data escondeu TODAS as rotas, avisa no lugar
  // da lista silenciosamente vazia (o "Carregando…" já some quando o catálogo
  // termina). Só age com o catálogo carregado e fora do estado de erro.
  if (routes.size > 0 && !routesStatus.classList.contains('error')) {
    if (visible === 0) {
      routesStatus.textContent = 'Nenhuma rota neste período — toque ↺ pra limpar o filtro.';
      routesStatus.hidden = false;
    } else {
      routesStatus.textContent = '';
      routesStatus.hidden = true;
    }
  }

  // Propaga a mesma janela pras fotos. `to + DAY_MS - 1` inclui o dia
  // inteiro do limite superior (mesma convenção das rotas).
  photoDateWindow = { from, to: to + DAY_MS - 1 };
  clearTimeout(_photoWindowTimer);
  if (photosNow) applyPhotoVisibility();
  else _photoWindowTimer = setTimeout(applyPhotoVisibility, 250);
}

// ─── Loaded-routes pseudo-layer (visibility + opacity from layer panel) ──────
// Per-route on-map-ness is the AND of two booleans:
//   r.visible            — set by the date filter
//   routesGloballyVisible — set by the master checkbox in the layer panel
// Opacity is scaled by routesOpacityPct (0..100) over baseline values.
const ROUTE_OPACITY_BASE = { casing: 0.55, layer: 1.0, badge: 1.0 };
let routesGloballyVisible = true;
let routesOpacityPct = 100;

// Restaura a visibilidade/opacidade das camadas escolhidas em sessões
// anteriores. Roda AQUI (e não logo após o painel) de propósito: o estado de
// boot de cada camada == seu defaultVisible, mas a camada "Rotas do Censo Hidrográfico"
// guarda o estado em `routesGloballyVisible`/`routesOpacityPct` (declarados
// logo acima) — restaurar antes disso esbarrava na temporal dead zone desses
// `let` e o hide() das rotas era engolido. As rotas carregam async depois e
// respeitam o flag já ajustado aqui (sem flash). No 1º acesso, sem estado
// salvo, é no-op.
restoreLayerState();

function setRouteVisible(r, visible) {
  if (r.visible === visible) return;
  r.visible = visible;
  r.listEl.classList.toggle('hidden-by-filter', !visible);
  applyRouteOnMap(r);
}

function applyRouteOnMap(r) {
  const onMap = r.visible && routesGloballyVisible;
  const add = (l) => l && !map.hasLayer(l) && l.addTo(map);
  const drop = (l) => l && map.hasLayer(l) && map.removeLayer(l);
  if (onMap) {
    add(r.casing); add(r.layer); add(r.hit); add(r.badge);
  } else {
    drop(r.casing); drop(r.layer); drop(r.hit); drop(r.badge);
  }
  scheduleBadgeDeclutter();
}

function setRoutesGloballyVisible(visible) {
  routesGloballyVisible = visible;
  for (const r of routes.values()) applyRouteOnMap(r);
}

function applyRoutesOpacity(pct) {
  routesOpacityPct = pct;
  for (const r of routes.values()) styleRoute(r);
}

// Peso de cada rota no mapa. Três coisas entram na conta:
//   • a opacidade da camada (slider "Rotas do Censo");
//   • a IDADE do passeio — os dos últimos 12 meses saem inteiros, os mais
//     antigos vão esmaecendo até ROUTE_AGE_FLOOR aos 3 anos (137 linhas
//     brancas iguais viravam um emaranhado sem leitura);
//   • o FOCO — com um passeio aberto, ele sai grosso, na cor de destaque, e
//     todos os outros caem pra ROUTE_DIM (a rota aberta era uma linha branca
//     entre cem linhas brancas).
const ROUTE_AGE_FLOOR = 0.35;
const ROUTE_DIM = 0.22;
const ROUTE_YEAR_MS = 365 * DAY_MS;
let _rideFocusKey = null;
function routeAgeFactor(r) {
  if (!Number.isFinite(r.dateMs)) return 0.6;
  const age = Date.now() - r.dateMs;
  if (age <= ROUTE_YEAR_MS) return 1;
  const t = Math.min(1, (age - ROUTE_YEAR_MS) / (2 * ROUTE_YEAR_MS));
  return 1 - t * (1 - ROUTE_AGE_FLOOR);
}
function styleRoute(r) {
  if (!r.layer) return;
  const f = routesOpacityPct / 100;
  const sel = _rideFocusKey != null && routes.get(_rideFocusKey) === r;
  const k = sel ? 1 : (_rideFocusKey != null ? ROUTE_DIM : routeAgeFactor(r));
  r.casing?.setStyle({
    opacity: sel ? 0.75 : ROUTE_OPACITY_BASE.casing * f * k,
    weight: sel ? 8 : 3.5,
  });
  r.layer.setStyle({
    color: sel ? tokens.map.route.accent : tokens.map.route.line,
    opacity: sel ? 1 : ROUTE_OPACITY_BASE.layer * f * k,
    weight: sel ? 4.5 : 1.75,
  });
  r.badge?.setOpacity(sel ? 1 : ROUTE_OPACITY_BASE.badge * f * (_rideFocusKey != null ? ROUTE_DIM : Math.max(k, 0.6)));
}

// Passeio em foco (folha aberta): destaca a rota dele e apaga as outras. Se a
// camada de rotas está desligada, a rota em foco entra no mapa só enquanto a
// folha estiver aberta.
function setRideFocus(key) {
  const r = routes.get(key);
  if (_rideFocusKey === key) return;
  clearRideFocus({ restyle: false });
  if (!r?.layer) { for (const o of routes.values()) styleRoute(o); return; }
  _rideFocusKey = key;
  if (!map.hasLayer(r.layer)) {
    r.casing?.addTo(map); r.layer.addTo(map);
    r._focusAdded = true;
  }
  for (const o of routes.values()) styleRoute(o);
  r.casing?.bringToFront(); r.layer.bringToFront();
  scheduleBadgeDeclutter();
  drawOnRoute(r);
}
function clearRideFocus({ restyle = true } = {}) {
  const r = _rideFocusKey != null ? routes.get(_rideFocusKey) : null;
  if (_rideFocusKey == null) return;
  _rideFocusKey = null;
  if (r?._focusAdded) { r._focusAdded = false; applyRouteOnMap(r); }
  const el = r?.layer?.getElement?.();
  if (el) { el.style.transition = ''; el.style.strokeDasharray = ''; el.style.strokeDashoffset = ''; }
  if (restyle) for (const o of routes.values()) styleRoute(o);
  scheduleBadgeDeclutter();
}

// A rota do passeio aberto se desenha do começo ao fim, depois do enquadre
// (o dash depende do comprimento do path NA TELA, que muda com o zoom — por
// isso só depois do moveend). Sem animação com "reduzir movimento".
let _drawOnToken = 0;
function drawOnRoute(r) {
  const token = ++_drawOnToken;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const run = () => {
    if (token !== _drawOnToken || routes.get(_rideFocusKey) !== r) return;
    const el = r.layer.getElement?.();
    if (!el || typeof el.getTotalLength !== 'function') return;
    let len = 0;
    try { len = el.getTotalLength(); } catch (_) { return; }
    if (!(len > 0)) return;
    el.style.transition = 'none';
    el.style.strokeDasharray = `${len} ${len}`;
    el.style.strokeDashoffset = String(len);
    void el.getBoundingClientRect();   // assenta o estado inicial antes da transição
    el.style.transition = 'stroke-dashoffset 900ms cubic-bezier(0.2, 0.8, 0.2, 1)';
    el.style.strokeDashoffset = '0';
    const done = () => {
      if (token !== _drawOnToken) return;
      el.style.transition = ''; el.style.strokeDasharray = ''; el.style.strokeDashoffset = '';
    };
    setTimeout(done, 1000);
  };
  // O fitBounds do focusRoute pode ou não mover o mapa; esperamos o moveend
  // por um instante e desenhamos de qualquer jeito.
  let ran = false;
  const once = () => { if (!ran) { ran = true; run(); } };
  map.once('moveend', () => setTimeout(once, 30));
  setTimeout(once, 450);
}
// Qualquer zoom no meio do desenho invalida o comprimento medido: solta o dash.
map.on('zoomstart', () => {
  const r = _rideFocusKey != null ? routes.get(_rideFocusKey) : null;
  const el = r?.layer?.getElement?.();
  if (el && el.style.strokeDasharray) {
    _drawOnToken++;
    el.style.transition = ''; el.style.strokeDasharray = ''; el.style.strokeDashoffset = '';
  }
});

// Números das rotas no mapa: quando dois se sobrepõem, fica o do passeio mais
// NOVO (o em foco ganha de todos) — no zoom da cidade os códigos viravam uma
// pilha ilegível no centro. A linha da rota escondida segue clicável.
let _badgeDeclutterRaf = 0;
function scheduleBadgeDeclutter() {
  if (_badgeDeclutterRaf) return;
  _badgeDeclutterRaf = setTimeout(() => { _badgeDeclutterRaf = 0; declutterRouteBadges(); }, 60);
}
function declutterRouteBadges() {
  const size = map.getSize();
  const cands = [];
  for (const [key, r] of routes) {
    if (!r.badge || !map.hasLayer(r.badge)) continue;
    const el = r.badge.getElement();
    if (!el) continue;
    const p = map.latLngToContainerPoint(r.badge.getLatLng());
    if (p.x < -40 || p.y < -20 || p.x > size.x + 40 || p.y > size.y + 20) continue;
    const txt = el.textContent || '';
    const lines = Math.max(1, (r.entry.numbers || []).length || 1);
    const w = Math.max(28, Math.min(120, (txt.length / lines) * 7.5 + 10));
    const h = 16 * lines + 4;
    cands.push({ key, r, el, x0: p.x - w / 2, y0: p.y - h / 2, x1: p.x + w / 2, y1: p.y + h / 2 });
  }
  cands.sort((a, b) =>
    (b.key === _rideFocusKey) - (a.key === _rideFocusKey) || (b.r.dateMs || 0) - (a.r.dateMs || 0));
  const kept = [];
  for (const c of cands) {
    const hit = kept.some((k) => c.x0 < k.x1 && c.x1 > k.x0 && c.y0 < k.y1 && c.y1 > k.y0);
    c.el.classList.toggle('is-cluttered', hit);
    if (!hit) kept.push(c);
  }
}
map.on('moveend rotateend', scheduleBadgeDeclutter);

// ─── Rota destacada (botão "Destacar rota" no modal de rota) ─────────────────
// Desenha uma cópia 1,5× mais grossa da rota (mesmo estilo: casing escuro +
// traço branco) num featureGroup próprio, acima das rotas normais. A linha
// "Rota destacada" no painel de camadas (escondida até existir destaque) tem 🗑.
function addRouteHighlight(key) {
  const r = routes.get(key);
  if (!r || !Array.isArray(r.entry?.latlngs) || r.entry.latlngs.length < 2) return;
  const dup = routeHighlightGroup.getLayers().some((l) => l._phKey === key);
  if (!dup) {
    const pane = LAYER_PANE('route-highlight');
    const base = { lineCap: 'round', lineJoin: 'round', pane, interactive: false };
    const casing = L.polyline(r.entry.latlngs, { ...base, color: tokens.map.route.casing, weight: 5.25, opacity: 0.55 });
    const line   = L.polyline(r.entry.latlngs, { ...base, color: tokens.map.route.line, weight: 2.6,  opacity: 1 });
    casing._phKey = key; line._phKey = key;
    routeHighlightGroup.addLayer(casing);
    routeHighlightGroup.addLayer(line);
  }
  if (!map.hasLayer(routeHighlightGroup)) routeHighlightGroup.addTo(map);
  setRouteHighlightRow(true);
  saveSessionState({ hl: highlightedRouteKeys() });
}
function clearRouteHighlight() {
  routeHighlightGroup.clearLayers();
  if (map.hasLayer(routeHighlightGroup)) map.removeLayer(routeHighlightGroup);
  setRouteHighlightRow(false);
  saveSessionState({ hl: [] });
}
function highlightedRouteKeys() {
  return [...new Set(routeHighlightGroup.getLayers().map((l) => l._phKey).filter(Boolean))];
}
// Mostra/esconde a linha "Rota destacada" no painel e sincroniza o checkbox.
function setRouteHighlightRow(show) {
  const row = document.querySelector('.layer-row[data-id="route-highlight"]');
  if (row) row.classList.toggle('layer-row-hidden', !show);
  const cb = row?.querySelector('input[type="checkbox"]');
  if (cb) cb.checked = show;
}

// ─── Estado da sessão: sobreviver a um reload / descarte da aba ──────────────
// No meio do pedal a pessoa troca pra Câmera/WhatsApp e o iOS descarta a aba;
// a volta recarregava em SP zoom 12, norte pra cima, sem a localização e sem a
// rota destacada. Guardamos vista (centro/zoom/rumo), localização ligada e
// rotas destacadas no sessionStorage — que sobrevive ao reload/descarte da
// MESMA aba e só dela (aba nova ou app relançado abrem do zero, e o rumo
// continua não persistindo entre sessões). Deep link (/passeio/…, ?tour=,
// #st= / #rt= / #midia=) manda na vista: aí só a rota destacada volta.
const SESSION_STATE_KEY = 'phidro:session:v1';
function readSessionState() {
  try { return JSON.parse(sessionStorage.getItem(SESSION_STATE_KEY) || 'null') || {}; }
  catch { return {}; }
}
function saveSessionState(patch) {
  try {
    sessionStorage.setItem(SESSION_STATE_KEY, JSON.stringify({ ...readSessionState(), ...patch }));
  } catch { /* sem storage (bloqueio de cookies/aba privada) — segue sem */ }
}
// Calculado AGORA (avaliação do módulo): os tryOpen*FromHash do boot tiram o
// fragmento da URL depois.
const _bootHasDeepLink = /^\/passeio\//.test(location.pathname)
  || new URLSearchParams(location.search).has('tour')
  || /(^|[#&])(st|rt|midia|comer)=/.test(location.hash);
function restoreSessionView() {
  if (_bootHasDeepLink) return;
  const s = readSessionState();
  const v = s.view;
  if (v && Number.isFinite(v.lat) && Number.isFinite(v.lng) && Number.isFinite(v.z)) {
    map.setView([v.lat, v.lng], v.z, { animate: false });
    if (Number.isFinite(v.b) && v.b && typeof map.setBearing === 'function') map.setBearing(v.b);
  }
  // Localização: volta ligada (o ponto azul). O start() programático não
  // recentra (o setView 'once' do controle só age depois de um clique) — a
  // vista fica a restaurada, que é o que a pessoa via antes do descarte.
  if (s.locate && locateControl && !locateControl._active) {
    try { locateControl.start(); } catch (_) {}
  }
}
function restoreSessionHighlight() {
  for (const k of readSessionState().hl || []) addRouteHighlight(k);
}
restoreSessionView();
{
  let viewTimer = null;
  map.on('moveend rotateend', () => {
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() => {
      const c = map.getCenter();
      saveSessionState({ view: {
        lat: +c.lat.toFixed(6), lng: +c.lng.toFixed(6), z: map.getZoom(),
        b: typeof map.getBearing === 'function' ? +map.getBearing().toFixed(1) : 0,
      } });
    }, 400);
  });
  map.on('locateactivate', () => saveSessionState({ locate: true }));
  map.on('locatedeactivate', () => saveSessionState({ locate: false }));
}

// Dia na família curta de datas ("9 set 2024") — ver fmtDateShort.
function formatDay(ms) {
  return fmtDateShort(ms, { weekday: false, time: false });
}

// ─── Route detail modal (with human-friendly summary + edit) ────────────────
const routeModal = document.getElementById('route-modal');
const routeModalTitle = document.getElementById('route-modal-title');
const routeModalMeta = document.getElementById('route-modal-meta');
const routeModalSummary = document.getElementById('route-modal-ig');  // legacy id, repurposed
const routeModalHead = document.getElementById('route-modal-head');
const routeModalHero = document.getElementById('route-modal-hero');
const routeModalClose = document.getElementById('route-modal-close');
let _routeModalReqId = 0;  // guarda contra summary de um modal antigo sobrescrever um novo

routeModalClose.addEventListener('click', closeRouteModal);
routeModal.addEventListener('click', (e) => {
  if (e.target === routeModal) closeRouteModal();
});
addMaximizeDot(routeModal, 'phidro:routeModalMaximized');

// Extrai o slug do passeio (sufixo após `pas:` / IRI completa). Aceita também
// as formas legadas phd:tour_ por segurança (dados/links pré-migração).
function _tourIdFromIri(iri) {
  if (!iri) return null;
  const PHD = 'https://pedalhidrografi.co/data/';
  if (iri.startsWith(PAS_NS))         return iri.slice(PAS_NS.length);
  if (iri.startsWith('pas:'))         return iri.slice('pas:'.length);
  if (iri.startsWith(PHD + 'tour_'))  return iri.slice((PHD + 'tour_').length);
  if (iri.startsWith('phd:tour_'))    return iri.slice('phd:tour_'.length);
  return null;
}

// Quads do passeio + vizinhança (associação → série, pessoas, referência de
// rota) tirados do grafo que o app JÁ parseou (ensureTourStore: os quads de
// tours + identities do loadPhotos — que a tira de fotos do modal também espera).
// Antes cada abertura do modal re-baixava tours.ttl + identities.ttl (network-
// first) e reparseava ~300 KB: em 4G fraco o resumo ficava em "carregando…"
// por dezenas de segundos com tudo em cache. Depois de um save no form de
// passeio o closeTourModal recarrega o catálogo (reloadPhotos), e o
// loadPhotos() abaixo espera essa recarga. O fetch direto fica pra fonte
// "local" (o kit não traz passeios) e pra passeio que o grafo ainda não tem.
async function _tourSummaryQuads(tourIri) {
  if (photoSource === 'server') {
    try { await loadPhotos(); } catch (_) { /* segue pro fetch */ }
    const store = ensureTourStore();
    if (store?.getQuads && window.N3?.DataFactory) {
      const own = store.getQuads(window.N3.DataFactory.namedNode(tourIri), null, null, null);
      if (own.length) {
        // 2 saltos a partir do passeio cobrem o que o resumo lê: rótulos de
        // pessoas/organização (1), séries via associação e provedor da rota (2).
        const out = [...own];
        const seen = new Set([`NamedNode ${tourIri}`]);
        let frontier = own;
        for (let hop = 0; hop < 2; hop++) {
          const next = [];
          for (const q of frontier) {
            const o = q.object;
            if (o.termType !== 'NamedNode' && o.termType !== 'BlankNode') continue;
            const k = `${o.termType} ${o.value}`;
            if (seen.has(k)) continue;
            seen.add(k);
            const qs = store.getQuads(o, null, null, null);
            out.push(...qs);
            next.push(...qs);
          }
          frontier = next;
        }
        return out;
      }
    }
  }
  const Parser = await ensureN3();
  // Pessoas (schema:Person + nomes) vivem SÓ em identities.ttl desde o
  // split dos catálogos — sem ela, autoras/quem-subiu/participantes caem
  // no fallback de IRI crua (nameOf() nunca acha o label).
  const [tRes, iRes] = await Promise.all([
    fetch('./data/tours.ttl', { cache: 'no-cache' }),
    fetch('./data/identities.ttl', { cache: 'no-cache' }),
  ]);
  if (!tRes.ok) throw new Error(`HTTP ${tRes.status}`);
  const identitiesText = iRes.ok ? await iRes.text() : '';
  return new Parser().parse((await tRes.text()) + '\n\n' + identitiesText);
}

// Falha ao montar o resumo (sem rede e sem cópia, parser que não carregou):
// aviso pra gente + "tentar de novo" (tratado por delegação logo abaixo).
function _tourSummaryRetryHtml(tourId) {
  return `<p class="muted">Não foi possível carregar o resumo do passeio — verifique a conexão. ` +
    `<button type="button" class="linkbtn tour-summary-retry" data-tour-id="${escapeHtml(tourId)}">↻ Tentar de novo</button></p>`;
}
document.addEventListener('click', (e) => {
  const btn = e.target.closest?.('.tour-summary-retry');
  if (!btn || !routeModalSummary.contains(btn)) return;
  routeModalSummary.innerHTML = `<p class="muted">Abrindo o passeio…</p>`;
  const reqId = ++_routeModalReqId;
  _renderTourSummary(btn.dataset.tourId).then((sum) => {
    if (reqId === _routeModalReqId) applyRideSummary(sum);
  });
});

// Constrói uma view legível do passeio a partir de tours.ttl + identities.ttl
// (ver _tourSummaryQuads): resolve o IRI alvo e seus nós aninhados (route
// reference) e dependentes (associações → série+edição), mapeia pessoas/séries
// pra nomes e devolve HTML pronto pra render no modal.
async function _renderTourSummary(tourId) {
  const PH = PH_NS, PAS = PAS_NS;

  const tourIri = `${PAS}${tourId}`;
  let quads;
  try {
    quads = await _tourSummaryQuads(tourIri);
  } catch (e) {
    console.warn(`[tour] resumo de ${tourId}:`, e);
    return { error: _tourSummaryRetryHtml(tourId) };
  }

  const subjBy = new Map();  // subject IRI/bnode-id → array of quads
  const types = new Map();   // subject → Set of types
  const labels = new Map();  // subject → human label (name/title/code)
  for (const q of quads) {
    const s = q.subject.value, p = q.predicate.value, o = q.object.value;
    if (!subjBy.has(s)) subjBy.set(s, []);
    subjBy.get(s).push(q);
    if (p === RDFT) {
      if (!types.has(s)) types.set(s, new Set());
      types.get(s).add(o);
    } else if (p === SCHEMA + 'name') {
      labels.set(s, o);   // nome real vence sobre apelido/título
    } else if (p === SCHEMA + 'alternateName' || p === DCT + 'title') {
      if (!labels.has(s)) labels.set(s, o);
    }
  }
  const own = subjBy.get(tourIri) || [];
  if (!own.length) {
    return { error: `<p class="muted">Não achei este passeio no catálogo.</p>` };
  }

  function nameOf(iri) {
    if (!iri) return null;
    if (labels.has(iri)) return labels.get(iri);
    // Fallback: parte após o último separador.
    return iri.replace(/^.*[#/]/, '');
  }
  // Nome de pessoa como link pro IRI (dereferenciável — 303 pra pessoas.html
  // focada nela). Usado só pra campos com range garantido schema:Person.
  function personLink(iri) {
    return `<a href="${escapeHtml(iri)}" target="_blank" rel="noopener">${escapeHtml(nameOf(iri))}</a>`;
  }

  // Coleta valores agrupados por predicado.
  const get = (pred, kind = 'lit') => {
    const out = [];
    for (const q of own) {
      if (q.predicate.value !== pred) continue;
      if (kind === 'iri' && q.object.termType !== 'NamedNode') continue;
      if (kind === 'lit' && q.object.termType !== 'Literal') continue;
      if (kind === 'bn'  && q.object.termType !== 'BlankNode') continue;
      out.push(q.object.value);
    }
    return out;
  };
  const first = (pred, kind = 'lit') => get(pred, kind)[0] || null;
  const bnodeProps = (bn) => {
    const m = new Map();
    for (const q of subjBy.get(bn) || []) m.set(q.predicate.value, q.object.value);
    return m;
  };

  const title       = first(DCT + 'title');
  const date        = first(DCT + 'date');
  const description = first(DCT + 'description');
  const instagram   = first(PH + 'linkInstagram');
  const announce    = first(SCHEMA + 'image', 'iri') || first(SCHEMA + 'image');
  const attendees   = first(PH + 'countAttendee');
  const newcomers   = first(PH + 'countNewcomer');
  const departed    = first(PH + 'departedAt');
  const arrived     = first(PH + 'arrivedAt');
  const moving      = first(PH + 'movingDuration');
  const totalDur    = first(PH + 'totalDuration');
  const hadBonde    = first(PH + 'hadBonde');
  const hadRain     = first(PH + 'hadRain');
  const incidents   = get(PH + 'hadIncident');

  // Série + edição via ph:inSeriesEdition → resolve associações.
  const seriesPairs = [];
  for (const assocIri of get(PH + 'inSeriesEdition', 'iri')) {
    const m = bnodeProps(assocIri);
    const evIri = m.get(PH + 'inEventSeries');
    const seq   = m.get(PH + 'sequenceInSeries');
    if (evIri && seq) {
      seriesPairs.push({
        code: evIri.replace(/^.*[#/]/, ''),
        title: nameOf(evIri),
        n: seq,
        iri: evIri,
      });
    }
  }

  // Rota via ph:linkRoute — hoje um IRI derivado (`<passeio>_route`); blank
  // node só em catálogo antigo. Só 'bn' aqui escondia a linha "Rota" de todo
  // passeio desde a migração pra IRIs.
  let route = null;
  const routeBn = first(PH + 'linkRoute', 'iri') || first(PH + 'linkRoute', 'bn');
  if (routeBn) {
    const m = bnodeProps(routeBn);
    route = {
      url: m.get(SCHEMA + 'url'),
      provider: m.get(SCHEMA + 'provider'),
    };
  }

  // ph:energyEstimate / ph:measuredEnergy são literais xsd:decimal (kJ) direto
  // no tour. A classificação de intensidade é derivada do valor por faixas
  // fixas (não é mais armazenada no TTL).
  function readEnergy(pred, withClass) {
    const v = first(pred);
    if (v == null) return null;
    return { value: v, class: withClass ? intensityForKj(parseFloat(v)) : null };
  }
  const energyEst  = readEnergy(PH + 'energyEstimate', true);
  const energyMeas = readEnergy(PH + 'measuredEnergy', false);

  // Pessoas (autoras + participantes + iniciantes). "Quem subiu" (provedores)
  // não é exibido — pouco relevante pro resumo do passeio. Os dois últimos
  // são listados nominalmente APENAS quando o toggle de privacidade
  // `attendees.list` está ligado em Ajustes. Os triples vivem no TTL
  // independentemente — só a renderização é controlada.
  const authors   = get(PROV + 'wasAttributedTo', 'iri').map(personLink);
  // organizer pode ser Pessoa OU Organização — sem link (não garante /pessoas/).
  const organizers= get(SCHEMA + 'organizer',     'iri').map(nameOf);
  const showAttendeeList = settings.attendees?.list === true;
  const attendeeList = showAttendeeList ? get(SCHEMA + 'attendee', 'iri').map(personLink) : [];
  const newcomerList = showAttendeeList ? get(PH + 'hasNewcomer', 'iri').map(personLink) : [];

  // Helpers de formatação.
  function fmtDuration(s) {
    if (!s) return '';
    const m = s.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
    if (!m) return s;
    const h = parseInt(m[1] || '0', 10);
    const mn = parseInt(m[2] || '0', 10);
    const sc = parseInt(m[3] || '0', 10);
    const parts = [];
    if (h) parts.push(`${h}h`);
    if (mn) parts.push(h ? String(mn).padStart(2, '0') : `${mn} min`);
    if (sc && !h && !mn) parts.push(`${sc} s`);
    return parts.join('') || '0 min';
  }
  function row(label, html) {
    return `<dt>${escapeHtml(label)}</dt><dd>${html}</dd>`;
  }
  const plural = (n, one, many) => `${n} ${Number(n) === 1 ? one : many}`;

  // ── Faixa de fatos: o que se quer saber antes de ler a história ──
  const facts = [];
  const estKj = energyEst ? parseFloat(energyEst.value) : NaN;
  const measKj = energyMeas ? parseFloat(energyMeas.value) : NaN;
  if (Number.isFinite(estKj)) facts.push(bandChipHtml(estKj, { cls: 'pop' }));
  else if (Number.isFinite(measKj)) facts.push(bandChipHtml(measKj, { cls: 'pop' }));
  if (attendees) facts.push(`<span class="fact">${escapeHtml(plural(attendees, 'pessoa', 'pessoas'))}</span>`);
  if (newcomers && newcomers !== '0') facts.push(`<span class="fact">${escapeHtml(newcomers)} de primeira vez</span>`);
  if (hadBonde === 'true') facts.push('<span class="fact">teve bonde</span>');
  if (hadRain  === 'true') facts.push('<span class="fact">choveu</span>');

  // ── Detalhes: quem, a série, como foi no dia, os links — por nome ──
  const rows = [];
  if (seriesPairs.length) {
    rows.push(row('Série', seriesPairs.map(s =>
      `<a href="${escapeHtml(s.iri)}" target="_blank" rel="noopener"><strong>${escapeHtml(s.code)}</strong> ${escapeHtml(s.n)}</a>` +
      (s.title && s.title !== s.code ? ` <span class="muted">${escapeHtml(s.title)}</span>` : '')
    ).join(' · ')));
  }
  if (organizers.length) rows.push(row('Organização', organizers.map(escapeHtml).join(', ')));
  // authors/attendeeList/newcomerList já vêm como HTML (personLink) — NÃO
  // escapar de novo aqui (double-escape quebraria os links).
  if (authors.length)   rows.push(row('Autoria',  authors.join(', ')));
  if (attendeeList.length) rows.push(row('Quem foi', attendeeList.join(', ')));
  if (newcomerList.length) rows.push(row('Primeira vez', newcomerList.join(', ')));

  // Como foi no dia (medido): saída, chegada, tempos, energia.
  const realParts = [];
  if (departed) realParts.push(`saída ${escapeHtml(fmtTimeShort(departed))}`);
  if (arrived)  realParts.push(`chegada ${escapeHtml(fmtTimeShort(arrived))}`);
  // Tempo total: derivado (chegada − saída) quando há os dois horários; senão
  // o literal ph:totalDuration que o form grava na falta deles.
  {
    let totalIso = null;
    if (departed && arrived) {
      const ms = Date.parse(arrived) - Date.parse(departed);
      if (Number.isFinite(ms) && ms > 0) {
        const mins = Math.round(ms / 60000);
        totalIso = `PT${Math.floor(mins / 60)}H${mins % 60}M`;
      }
    } else if (totalDur) {
      totalIso = totalDur;
    }
    if (totalIso) realParts.push(`${escapeHtml(fmtDuration(totalIso))} no total`);
  }
  if (moving)   realParts.push(`${escapeHtml(fmtDuration(moving))} pedalando`);
  if (Number.isFinite(measKj)) {
    const delta = Number.isFinite(estKj) && estKj > 0 ? Math.round((measKj / estKj - 1) * 100) : null;
    realParts.push(`medido ${escapeHtml(fmtKj(measKj))}` +
      (delta != null && delta !== 0 ? ` <span class="muted">(${delta > 0 ? '+' : '−'}${Math.abs(delta)}% do planejado)</span>` : ''));
  }
  if (realParts.length) rows.push(row('No dia', realParts.join(' · ')));

  if (incidents.length) {
    rows.push(row('Incidentes',
      `<ul class="tour-incidents">${incidents.map(i => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`));
  }

  // Links pelo NOME do que abrem — nunca a URL crua.
  const links = [];
  const ext = (href, label) => {
    const u = safeUrl(href);
    return u ? `<a href="${escapeHtml(u)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>` : '';
  };
  if (route?.url) {
    const prov = (route.provider || '').replace(/^.*[#/]/, '');
    links.push(ext(route.url, prov === 'amora' ? 'Rota no amora' : prov === 'rwgps' ? 'Rota no RideWithGPS' : 'Rota'));
  }
  if (instagram) links.push(ext(instagram, 'Instagram'));
  const activities = [...get(PH + 'linkActivity', 'iri'), ...get(PH + 'linkActivity')];
  if (activities.length === 1) links.push(ext(activities[0], 'Gravação do passeio'));
  else activities.forEach((u, i) => links.push(ext(u, `Gravação ${i + 1}`)));
  const linksHtml = links.filter(Boolean).join(' · ');
  if (linksHtml) rows.push(row('Links', linksHtml));

  // Hero do anúncio. URL pode vir como `file:///app/tour_assets/<id>/...`
  // (caminho server-side de scripts antigos) — remapeamos pro path web
  // servido pelo backend (`/tour_assets/...`). URLs http(s) passam direto.
  let announceUrl = announce || null;
  if (announceUrl && announceUrl.startsWith('file:///app/tour_assets/')) {
    announceUrl = './' + announceUrl.slice('file:///app/'.length);
  }
  // A <img> mostra a variante web que o backend deriva da arte (≤ 1350 px,
  // ~300 KB — as recentes são PNGs de 3–4 MB); o link "tamanho real" segue no
  // original. Falhas: ver o listener de 'error' logo depois desta função.
  const heroHtml = announceUrl
    ? `<a class="tour-announce-hero" href="${escapeHtml(announceUrl)}" ` +
      `target="_blank" rel="noopener" title="Abrir a arte em tamanho real">` +
      `<img src="${escapeHtml(tourArtVariant(announceUrl, 'web') || announceUrl)}" ` +
      `data-orig="${escapeHtml(announceUrl)}" alt="Arte de anúncio do passeio" decoding="async"></a>`
    : '';

  const storyHtml = description
    ? `<div class="tour-narrative">${escapeHtml(description).replace(/\n/g, '<br>')}</div>` : '';
  return {
    title,
    when: date ? fmtDateShort(date) : '',
    factsHtml: facts.join(''),
    heroHtml,
    bodyHtml: storyHtml + (rows.length ? `<dl class="tour-summary">${rows.join('')}</dl>` : ''),
  };
}

// Põe o resumo (objeto do _renderTourSummary, ou { error }) nos pedaços da
// folha: data com hora, faixa de fatos, arte e história + detalhes.
function applyRideSummary(sum) {
  if (!sum || sum.error) {
    routeModalSummary.innerHTML = sum?.error || '';
    return;
  }
  const whenEl = routeModalHead.querySelector('.ride-when');
  if (whenEl && sum.when) whenEl.textContent = sum.when;
  const factsEl = routeModalHead.querySelector('.ride-facts');
  if (factsEl) factsEl.insertAdjacentHTML('afterbegin', sum.factsHtml);
  routeModalHero.innerHTML = sum.heroHtml;
  routeModalSummary.innerHTML = sum.bodyHtml;
}

// Variante leve da arte do anúncio (backend: _serve_art_variant). A URL do
// original (…/tour_assets/<dir>/announcement.<ext>, em qualquer host: bucket,
// amora, localhost) vira ./tour_assets/<dir>/announcement.<web|thumb>.jpg,
// gerada no 1º pedido. null = arte externa (fica o original).
function tourArtVariant(url, name) {
  const m = /\/tour_assets\/([A-Za-z0-9_-]+)\/announcement\.(?:jpe?g|png|webp|gif)$/i.exec(url || '');
  return m ? `./tour_assets/${m[1]}/announcement.${name}.jpg` : null;
}

// Erro na arte do hero. O onerror INLINE que havia aqui é barrado pela CSP do
// index.html (script-src sem 'unsafe-inline') — offline o modal mostrava a
// caixa quebrada "anúncio". Variante falhou → tenta o original; o original
// falhou → some o hero. `error` de <img> não borbulha: captura no contêiner.
routeModalHero?.addEventListener('error', (e) => {
  const img = e.target;
  const hero = img instanceof HTMLImageElement && img.closest('.tour-announce-hero');
  if (!hero) return;
  const orig = img.dataset.orig;
  if (orig && img.getAttribute('src') !== orig) img.src = orig;
  else hero.style.display = 'none';
}, true);

function openRouteModal(id) {
  const r = routes.get(id);
  if (!r) return;
  // No mobile a sidebar (z 5500) fica ACIMA do modal de rota (z 5000); sem
  // fechá-la, tocar numa rota "abria" o modal atrás dela (parecia não abrir).
  if (typeof closeOtherMobileDialogs === 'function') closeOtherMobileDialogs('route');
  clearRouteRowHover();   // tooltip do hover (z 6500) não pode boiar sobre o modal
  dockRideSheet();        // antes do enquadre: o fit desconta a folha ancorada
  focusRoute(id);

  const entry = r.entry;
  const numberLabel = formatNumbers(entry);
  const tourId = _tourIdFromIri(entry.tourIri);
  const hasTrace = Array.isArray(entry.latlngs) && entry.latlngs.length >= 2;

  // A faixa do título leva só o código da série; o nome vem no corpo, na
  // letra dos pôsteres, com a data em palavras embaixo.
  routeModalTitle.textContent = numberLabel || 'Passeio';
  const km = hasTrace ? routeDistanceKm(entry.latlngs) : null;
  routeModalHead.innerHTML =
    `<h3 class="ride-title">${escapeHtml(rideName(entry))}</h3>` +
    `<p class="ride-when">${escapeHtml(fmtDateShort(entry.date))}</p>` +
    `<div class="ride-facts">${km ? `<span class="fact"><b class="data">${km.toFixed(1).replace('.', ',')} km</b></span>` : ''}</div>`;

  // Três ações de quem LÊ o passeio; o resto (destacar, editar, abrir a rota
  // no provedor) fica no menu ⋯ — manutenção não disputa o lugar com ler.
  const shareUrl = tourId
    ? `https://amora.pedalhidrografi.co/passeio/${encodeURIComponent(entry.slug || tourId)}` : null;
  const btn = (cls, iconHtml, label, title = '') =>
    `<button type="button" class="ride-action ${cls}"${title ? ` title="${escapeHtml(title)}"` : ''}>${iconHtml}<span>${escapeHtml(label)}</span></button>`;
  routeModalMeta.innerHTML =
    (shareUrl ? btn('share-tour-btn is-primary', uiIcon('share'), 'Compartilhar') : '') +
    (entry.date ? btn('filter-ride-photos-btn', uiIcon('gallery'), 'Fotos', 'Mostrar no mapa só as fotos e vídeos deste passeio') : '') +
    (hasTrace && (entry.slug || tourId) ? btn('garmin-send-btn', uiIcon('watch'), 'No GPS', 'Baixar o percurso em .fit ou mandar pro app Amora do aparelho') : '') +
    `<button type="button" class="ride-action ride-more-btn" aria-label="Mais ações deste passeio" title="Mais ações">${uiIcon('more')}</button>`;
  routeModalMeta.querySelector('.filter-ride-photos-btn')?.addEventListener('click', () => {
    showPhotosForRide(entry.date, numberLabel || buildLabel(entry));
    closeRouteModal();
  });
  // Link canônico do passeio (mesmo formato do <link rel="canonical"> da
  // SSR e do sitemap — abre direto no modal certo pra quem recebe). Slug
  // legível quando o backend já o mintou; senão o slug8.
  routeModalMeta.querySelector('.share-tour-btn')?.addEventListener('click', () => {
    shareLink(shareUrl, 'Link do passeio', buildLabel(entry));
  });
  routeModalMeta.querySelector('.garmin-send-btn')?.addEventListener('click', () => {
    garminAction('t', entry.slug || tourId);
  });
  const moreBtn = routeModalMeta.querySelector('.ride-more-btn');
  moreBtn.addEventListener('click', () => {
    const items = [];
    if (hasTrace) {
      items.push({ icon: 'star', label: 'Destacar no mapa', hint: 'A rota fica marcada depois de fechar', onSelect: () => { addRouteHighlight(id); closeRouteModal(); } });
    }
    items.push({ icon: 'upload', label: 'Enviar fotos deste passeio', onSelect: () => openUploadModal('subir') });
    items.push({
      icon: 'external',
      label: entry.provider === 'amora' ? 'Abrir a rota no amora' : 'Abrir a rota no RideWithGPS',
      onSelect: () => window.open(entry.provider === 'amora'
        ? `./route/${encodeURIComponent(entry.id)}` : `https://ridewithgps.com/routes/${entry.id}`, '_blank', 'noopener'),
    });
    if (hasTrace || tourId) items.push(null);
    if (hasTrace) {
      items.push({ icon: 'trace', label: 'Editar este traçado', hint: 'Abre a rota no Traçar', onSelect: () => { closeRouteModal(); editEntryInDrawingTool(entry); } });
    }
    if (tourId) items.push({ icon: 'edit', label: 'Editar passeio', hint: 'Dados do Censo: data, pessoas, energia', onSelect: () => openTourModal(tourId) });
    openActionMenu(moreBtn, items);
  });

  // Resumo do passeio: view legível a partir de tours.ttl. Sem tour vinculado,
  // mostra placeholder.
  routeModalHero.innerHTML = '';
  if (tourId) {
    routeModalSummary.innerHTML = `<p class="muted">Abrindo o passeio…</p>`;
    const reqId = ++_routeModalReqId;
    _renderTourSummary(tourId).then((sum) => {
      // Evita corrida se o usuário trocou de modal antes da resposta.
      if (reqId !== _routeModalReqId) return;
      applyRideSummary(sum);
    });
  } else {
    _routeModalReqId++;  // invalida qualquer resposta pendente de um modal anterior
    routeModalSummary.innerHTML =
      `<p class="muted">Esta rota ainda não tem um passeio cadastrado.</p>`;
  }

  setRideFocus(id);
  renderRoutePhotos(entry);
  _setTourUrl(entry);   // barra de endereço ← /passeio/<slug> (canônico)
  routeModal.hidden = false;
}

function closeRouteModal() {
  routeModal.hidden = true;
  closeActionMenu();
  clearRideFocus();
  document.body.classList.remove('ride-docked');
  routeModalSummary.innerHTML = '';
  routeModalHero.innerHTML = '';
  document.getElementById('route-modal-photos').innerHTML = '';
  _routeModalReqId++;  // invalida qualquer _renderTourSummary pendente
  _routePhotosReq++;   // …e a tira de fotos ainda esperando o catálogo
  _routePhotosEntry = null;
  _clearTourUrl();
}


// Popup links (rendered in Leaflet popup) need delegation since they're
// detached from the document until popupopen.
function wireUpPopupLinks() {
  document.querySelectorAll('.popup-open-modal').forEach((a) => {
    if (a.dataset.wired) return;
    a.dataset.wired = '1';
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const id = a.dataset.routeId;
      if (id) openRouteModal(id);
    });
  });
}

// ─── Utils ─── (moved to lib/utils.js — imported at the top of this file)

// ─── GPX drawing tool ────────────────────────────────────────────────────────
// Each click is a USER WAYPOINT. Between consecutive waypoints we render a
// path; when the "Rotear via OSM" toggle is on, that path is fetched from the
// FOSSGIS OSRM instance (real bike/foot profiles) so the line follows real
// streets. Otherwise the path is a straight segment.
//
// Drag a waypoint to move it — the two segments touching it get re-fetched.
// Press the line itself (tap/click, or hold-and-drag) to insert an
// intermediate waypoint into that segment — see onLinePointerDown.
// Undo/Redo walk a snapshot history (waypoint positions + cached paths).
// Save → assembles the full path into a GPX file and downloads it.

const traceBtn = document.getElementById('trace-btn');
const traceControls = document.getElementById('trace-controls');
const traceUndo = document.getElementById('trace-undo');
const traceRedo = document.getElementById('trace-redo');
const traceSave = document.getElementById('trace-save');
const traceView = document.getElementById('trace-view');
const traceTrash = document.getElementById('trace-trash');
const traceReverse = document.getElementById('trace-reverse');
// Modo "Ver": dentro da edição, oculta os pontos e suaviza a linha pra
// pré-visualizar o traçado limpo. O botão Cancelar vira "Editar".
let previewMode = false;

// The floating panel sits inside the map container, so without this Leaflet
// would treat clicks on its buttons as map clicks and add trackpoints.
L.DomEvent.disableClickPropagation(traceControls);
L.DomEvent.disableScrollPropagation(traceControls);
const traceRoutingMode = document.getElementById('trace-routing-mode');
const traceMetrics = document.getElementById('trace-metrics');
const traceProfile = document.getElementById('trace-profile');

// ⓘ da barra de edição: como usar o editor, com os mesmos ícones da barra.
// Os números da rota (tempos, energia por termo, comparação com o carro)
// abrem num toque NOS NÚMEROS — os dois dividem o mesmo painel (#trace-info).
const traceInfoBtn = document.createElement('button');
traceInfoBtn.type = 'button';
traceInfoBtn.id = 'trace-info-btn';
traceInfoBtn.className = 'trace-info-btn';
traceInfoBtn.innerHTML = uiIcon('info');
traceInfoBtn.title = 'Como usar o editor';
traceInfoBtn.setAttribute('aria-label', 'Como usar o editor');
traceInfoBtn.setAttribute('aria-expanded', 'false');
traceInfoBtn.setAttribute('aria-controls', 'trace-info');
const traceInfo = document.createElement('div');
traceInfo.id = 'trace-info';
traceInfo.className = 'trace-info';
traceInfo.hidden = true;
traceInfo.setAttribute('role', 'region');
traceControls.insertBefore(traceInfoBtn, traceControls.querySelector('.trace-break'));
traceControls.append(traceInfo);

// O que a última simulação deixou pra quem abre os números: linhas em
// palavras (`rows`) e a conta inteira (`full`, texto de largura fixa).
let _traceDetail = { rows: [], full: '' };
let _traceInfoMode = '';   // '' fechado | 'legend' | 'detail'

function traceLegendHtml() {
  const t = isCoarsePointer();
  const tap = t ? 'Toque' : 'Clique';
  const rows = [
    ['', `${tap} no mapa`, 'Põe um ponto no fim da rota.'],
    ['', t ? 'Segure na linha' : 'Clique na linha', 'Põe um ponto no meio. Arraste para acertar.'],
    ['', 'Arraste um ponto', `Muda o caminho. ${tap} nele para dar nome ou remover.`],
    [uiIcon('undo') + uiIcon('redo'), 'Desfazer e refazer', ''],
    ['', 'Caminho', 'Como ligar os pontos: em linha reta, pelas ruas ou gastando menos energia. Vale para os próximos trechos; os que já existem ficam como estão.'],
    [uiIcon('reroute'), 'Refazer tudo', 'Refaz a rota inteira do jeito escolhido em Caminho.'],
    [uiIcon('settings'), 'Você e sua bike', 'Seu peso, sua força, sua bike: muda a conta de energia.'],
    [uiIcon('trash'), 'Descartar', 'Apaga o traçado e o rascunho guardado.'],
    [uiIcon('swap'), 'Inverter', 'A chegada vira a partida.'],
    [uiIcon('folder-open'), 'Carregar', 'Abre uma rota salva ou um arquivo GPX.'],
    [uiIcon('save'), 'Salvar', 'Salva e copia o link, mostra o QR ou baixa o GPX.'],
    [uiIcon('view'), 'Ver', 'Mostra a rota limpa, sem os pontos.'],
    [uiIcon('trace'), 'Fechar', 'Fecha o editor. O rascunho fica guardado.'],
  ];
  return '<div class="trace-info-head"><strong>Como usar o editor</strong>' +
    `<button type="button" class="trace-info-close" aria-label="Fechar">${uiIcon('close')}</button></div>` +
    '<dl class="trace-legend">' +
    rows.map(([icon, k, v]) =>
      `<dt><span class="trace-legend-icon" aria-hidden="true">${icon}</span>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('') +
    '</dl>';
}
function traceDetailHtml() {
  const rows = _traceDetail.rows;
  return '<div class="trace-info-head"><strong>Os números desta rota</strong>' +
    `<button type="button" class="trace-info-close" aria-label="Fechar">${uiIcon('close')}</button></div>` +
    (rows.length
      ? '<dl class="trace-facts">' +
        rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${v}</dd>`).join('') + '</dl>' +
        '<details class="trace-advanced"><summary>Avançado: a conta inteira</summary>' +
        `<pre class="trace-metrics-detail">${escapeHtml(_traceDetail.full)}</pre></details>`
      : '<p class="muted">Ponha dois pontos no mapa para ver distância, subida e energia.</p>');
}
function refreshTraceInfoDetail() {
  if (_traceInfoMode !== 'detail') return;
  // Guarda o "Avançado" aberto entre uma simulação e a outra.
  const wasOpen = !!traceInfo.querySelector('.trace-advanced')?.open;
  traceInfo.innerHTML = traceDetailHtml();
  const adv = traceInfo.querySelector('.trace-advanced');
  if (adv && wasOpen) adv.open = true;
}
function openTraceInfo(mode = 'legend') {
  _traceInfoMode = mode;
  traceInfo.innerHTML = mode === 'detail' ? traceDetailHtml() : traceLegendHtml();
  traceInfo.setAttribute('aria-label', mode === 'detail' ? 'Os números desta rota' : 'Como usar o editor');
  traceInfo.hidden = false;
  traceInfoBtn.setAttribute('aria-expanded', String(mode === 'legend'));
  traceMetrics.setAttribute('aria-expanded', String(mode === 'detail'));
}
function closeTraceInfo() {
  _traceInfoMode = '';
  traceInfo.hidden = true;
  traceInfoBtn.setAttribute('aria-expanded', 'false');
  traceMetrics.setAttribute('aria-expanded', 'false');
}
traceInfoBtn.addEventListener('click', () => (_traceInfoMode === 'legend' ? closeTraceInfo() : openTraceInfo('legend')));
traceMetrics.addEventListener('click', () => (_traceInfoMode === 'detail' ? closeTraceInfo() : openTraceInfo('detail')));
traceInfo.addEventListener('click', (e) => { if (e.target.closest('.trace-info-close')) closeTraceInfo(); });

// ─── Physics + simulation parameters ─────────────────────────────────────────
// Per-segment forces:
//   F_roll = Crr × m × g
//   F_aero = 0.5 × ρ × CdA × v²
//   F_grav = m × g × sin(θ)              (θ from elevation/length)
// Rider holds constant power on flat/uphill → solve cubic for v.
// On descent, rider coasts and brakes, capturing ε of the gravity assist as
// extra speed beyond the flat-equivalent: v = v_flat + ε·(v_coast − v_flat).
const G = 9.81;
// Stored as fractions in the params object; surfaced as % in the UI.
const PCT_PARAMS = new Set(['epsilon', 'efficiency', 'slopeFlatThreshold', 'kEff', 'carKEff', 'carEpsilon', 'carSlopeFlatThreshold']);
const DEFAULT_PARAMS = {
  mass: 75,                 // kg (rider + bike)
  crr: 0.008,
  cda: 0.5,                 // m² — typical upright tourist
  rho: 1.1,                 // kg/m³ — ~750 m asl (São Paulo)
  // Three-tier power profile, chosen by gradient (see slopeFlatThreshold).
  powerAscent: 100,         // W when slope > +threshold
  powerFlat: 50,            // W when |slope| ≤ threshold
  powerDescent: 10,         // W when slope < −threshold
  epsilon: 0.17,            // 0..1 — fração da gravidade de descida virada velocidade (só tempo)
  efficiency: 0.90,         // 0..1 — moving time / total time
  slopeFlatThreshold: 0.02, // 0..1 — ±2% boundary; também o limiar de subida v2 (arrasto cai acima)
  // Modelo de energia v2 (bicycling-energy-model): eficiência da transmissão e
  // deadband de elevação. v_f (velocidade no plano p/ o arrasto) é derivada do
  // equilíbrio na potência de plano. ε (recuperação na descida) é estimada do
  // perfil — o param `epsilon` acima só afeta a velocidade simulada (tempo).
  kEff: 0.97,               // 0..1 — eficiência da transmissão
  deadbandM: 2,             // m — deadband de elevação p/ h± na energia v2
  // Fonte de elevação: FABDEM (Range fetch de tiles 1°×1°) por padrão; cai
  // pra Open-Meteo se desligado ou se a célula vier nodata/404.
  useFabdem: true,
  // DEM local de alta resolução de São Paulo (sampa_geral, ~5 m, COG único).
  // Quando ligado, tem prioridade sobre o FABDEM dentro da extensão da RMSP;
  // fora dela (ou nodata) cai pro FABDEM/Open-Meteo. Ligado por padrão.
  useSampaDem: true,
  // Roteamento "menor energia" (FABDEM + Dijkstra assimétrico): o custo por aresta
  // é o modelo v2 derivado dos parâmetros físicos acima (mass/crr/cda/rho/kEff +
  // v_f da potência de plano) via readCost() — não há mais α/β/η.
  energySearchMarginPct: 100, // % de margem em torno da bbox dos endpoints
  // Direções de movimento do Dijkstra em grade ("pelo terreno" e fallback
  // raster do viário): 4/8/16/32/64/128. Conjuntos maiores (escada de Farey do
  // simujaules: 16 = +movimentos de cavalo, etc.) reduzem a superestimativa de
  // energia da grade-8 (~⅔ dela some em 16) ao custo de mais arestas por célula.
  // Movimentos longos são integrados por perfil no worker (ver buildMoves).
  // Default 16 = a recomendação do bicycling-energy-model (Entry 74 / paper 3
  // §3.2(d)): o ótimo de med|Δ%| no levantamento local (0,20 pp do ótimo
  // n=32 do FABDEM); 8 é a escolha rápida e ganhos além de 32 são marginais.
  nDirs: 16,
  // Tratamento σ do mapa (bicycling-energy-model, Entry 74): Gaussiana com
  // σ em metros aplicada ao mosaico DEM ANTES do roteamento por energia
  // (grade do terreno + grafo vetorial do viário que amostra o mosaico) —
  // inclusive nas fontes grossas (FABDEM). Perfis tratados vivem na banda de
  // descida rasa que o ε grade-local credita perto do limite de coasting;
  // sem o tratamento, o ruído fabrica micro-descidas íngremes e o custo v2
  // explode. 0 = desligado. NÃO afeta a Câmera Topográfica nem a amostragem
  // de elevação do traçado (que segue com o deadband).
  demSmoothSigmaM: 30,
  // Fonte do viário no "menor energia pelo viário": grafo PRÉ-COZIDO de SP
  // (sampa-viario-graph.bin — elevações baked, sem DEM por rota) por padrão,
  // com o FGB da América do Sul (range requests) como fallback; desligado
  // roteia no grid raster da MESMA rede (serrilhado de ~30 m, sem grafo).
  // Fora da América do Sul não há viário nenhum — o modo cai na energia livre.
  // (Chave histórica "Gpkg" mantida — renomear órfanaria a preferência salva.)
  useViarioGpkg: true,
  // "Menor energia pelo terreno": tratar lagos/represas e rios dos FGBs de
  // água como barreira intransponível (a rota não cruza água). Desligado =
  // água ignorada (nem os FGBs são consultados se os portais também
  // estiverem off).
  useWaterMask: true,
  // "Menor energia pelo terreno": atravessar lagos/rios barrados por cima de
  // pontes/túneis via portais (atalho no tabuleiro). Desligado = água é barreira
  // total (sem travessia). Não afeta o "pelo viário" (já roteia nas vias).
  usePortals: true,
  // Comparação com um SUV (editar traçado): liga/desliga o cálculo e a exibição
  // na barra de métricas + tooltip. Os campos abaixo são a física do carro
  // usada nesse cálculo — mesmo modelo v2 por segmento da bike, ver
  // carEnergyJ() e powerForCar(). Perfil de potência de 3 níveis próprio do
  // SUV (a potência em descida pode ser NEGATIVA — freio ativo, o SUV não
  // deixa a gravidade acelerá-lo livre como a bike faz).
  suvCompareEnabled: true,
  // Defaults calibrados p/ ~10,7 km/L no plano (meta 10 ± 2 km/L com gasolina
  // a 32.000 kJ/L), com valores de literatura pra um SUV a gasolina em São
  // Paulo — ver docs/car_efficiency_methodology.md.
  carMass: 5000,           // kg
  carCrr: 0.013,           // rolamento no asfalto (0,010–0,015 p/ pneus de SUV)
  carCda: 1.1,             // m² — Cd~0,38 × área frontal ~2,9 m² (SUV grande/boxy)
  carKEff: 0.28,           // 0..1 — eficiência tanque→roda em cruzeiro (0,25–0,30)
  carEpsilon: 0.20,        // 0..1 — combustível evitado na descida; baixo p/ SP (trânsito para
                           //        toda hora + grades rasos → motor segue queimando; DFCO raro)
  carPowerAscent: 45000,   // W — potência em subida (> +limiar): motorista acelera na subida
                           //     (em SP não se "cruza" em morro) — ~69/50/35 km/h a +3/+5/+8%
  carPowerFlat: 15000,     // W — potência em plano (±limiar): cruzeiro ~65 km/h
  carPowerDescent: 5000,   // W — potência em descida (< −limiar): acelerador leve (motorista ainda dá um gás)
  carSlopeFlatThreshold: 0.03, // 0..1 — limiar de plano do SUV (±3%): grade de equilíbrio do coasting em estrada
  // Escala a energia mecânica da bike ("nas pernas") pra energia metabólica
  // (comida) — eficiência humana ~25% → ~4×. Usado só na comparação com o SUV.
  bikeMetabolicFactor: 4,
};

function powerFor(gradient, p) {
  if (gradient > p.slopeFlatThreshold) return p.powerAscent;
  if (gradient < -p.slopeFlatThreshold) return p.powerDescent;
  return p.powerFlat;
}
let params = loadParams();

function loadParams() {
  try {
    const raw = localStorage.getItem('phidro:params:v1');
    if (!raw) return { ...DEFAULT_PARAMS };
    return { ...DEFAULT_PARAMS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_PARAMS };
  }
}
function saveParams() {
  try { localStorage.setItem('phidro:params:v1', JSON.stringify(params)); } catch {}
}

let drawingMode = false;
let defaultSaveName = ''; // pre-populated by GPX import / route-modal edit
let layersWasVisible = false; // remembers panel state across drawing sessions
// Each trackpoint is a user waypoint.
//   pathFromPrev: [[lat,lng], ...] inclusive of both endpoints.
//                 null for the first waypoint.
let trackpoints = [];
// `drawHistory` (e não `history`) — um identificador module-level chamado
// `history` sombrearia window.history e quebraria history.replaceState().
let drawHistory = [[]];      // snapshots of [{ lat, lng, pathFromPrev }, ...]
let historyIndex = 0;
// Teto do desfazer: cada snapshot compartilha os arrays de geometria (ver
// snapshot()), mas uma sessão longa ainda acumularia centenas de entradas.
const HISTORY_MAX = 100;
// "Linhagem" do rascunho: cada carregamento que SUBSTITUI o traçado (link,
// rota salva, GPX, Editar este traçado) abre uma nova. O vínculo com o
// servidor (id/nome) é da linhagem — desfazer até o rascunho de antes de um
// carregamento devolve o id/nome DELE, senão um "Salvar no servidor" depois
// do desfazer sobrescreveria a rota carregada com o traçado antigo.
let _draftLineage = 0;
let _lineageCounter = 0;
const _lineageMeta = new Map();   // linhagem → { sid, n, rm }
let draftPolyline = null;
let draftCasing = null;
let pointIdCounter = 0;
// O modo SELECIONADO na barra ('straight' | 'cycling' | 'foot' | 'energy' |
// 'energy_road'): vale pros trechos que forem criados ou mexidos DAQUI PRA
// FRENTE. O modo de roteamento é POR TRECHO — cada um lembra o modo que o
// produziu (`path.mode`, no waypoint em que o trecho chega) e só muda quando
// o próprio trecho é refeito: ponto novo, ponto arrastado/removido/inserido.
// Trocar o seletor não toca no traçado.
let routingMode = 'straight';
// Roteamento é POR SEGMENTO: cada um (o caminho que CHEGA em tp) leva o
// próprio carimbo (tp._routeSeq) e um resultado só entra se o carimbo ainda é
// o dele e as duas pontas não mudaram desde o pedido — ver refetchPath. Um
// contador global único descartava o resultado dos OUTROS segmentos a cada
// toque/arraste durante um roteamento em voo, e eles ficavam na reta pra
// sempre. `pendingRouteSeq` sobrou como ÉPOCA do rascunho: operações em bloco
// (desfazer, descartar, inverter, carregar) incrementam e invalidam tudo que
// está em voo.
let pendingRouteSeq = 0;
let _segRouteSeq = 0;        // fonte dos carimbos por segmento
let _routesInFlight = 0;     // roteamentos em voo (a varredura espera zerar)
let _markerDragActive = 0;   // arraste de waypoint em andamento
let _markerDragEndAt = 0;    // fim do último arraste (ver onMapClickInDrawing)

traceBtn.addEventListener('click', () => {
  if (previewMode) { exitPreviewMode(); return; }  // "Editar" volta pra edição
  if (!drawingMode) {
    enterDrawingMode();
    // Rascunho persistido (fechou o navegador / Cancelar sem descartar)
    // volta pra tela — o descarte explícito é o 🗑 da barra.
    restoreTraceDraft();
  } else {
    exitDrawingMode();
  }
});
traceSave.addEventListener('click', () => saveAndExit());
traceView.addEventListener('click', () => enterPreviewMode());
traceTrash?.addEventListener('click', () => discardTrace());
traceReverse.addEventListener('click', () => reverseTraceDirection());
document.getElementById('trace-reroute')?.addEventListener('click', () => rerouteAllInSelectedMode());
traceUndo.addEventListener('click', undo);
traceRedo.addEventListener('click', redo);
traceRoutingMode.addEventListener('change', () => {
  routingMode = traceRoutingMode.value || 'straight';
  // Trocar o modo NÃO refaz o traçado (até a v443 re-roteava tudo — e um
  // arraste depois refazia os dois trechos num modo, o resto noutro, sem a
  // pessoa ter como saber qual). Vale pro que for criado ou mexido a partir
  // de agora: arrastar B em A-B-C-D refaz A-B e B-C neste modo; C-D fica.
  syncLineageMeta();          // o desfazer não devolve o seletor antigo
  scheduleTraceDraftSave();   // persiste o modo selecionado
  noteRoutingModeScope();
});
// "Refazer tudo neste modo" (o 🔁 ao lado do seletor): o jeito EXPLÍCITO de
// re-rotear o traçado inteiro no modo selecionado — o que trocar o seletor
// fazia sozinho até a v443. Vale pra todos os trechos, inclusive os de
// geometria importada (um GPX) e os de outros modos. Entra no histórico: ↶
// volta pro traçado de antes.
async function rerouteAllInSelectedMode() {
  if (!drawingMode || previewMode || trackpoints.length < 2) return;
  const tps = trackpoints.slice(1);
  const label = routingModeLabel(routingMode);
  if (tps.length > REROUTE_CONFIRM_THRESHOLD && !await confirmSheet({
    title: `Refazer os ${tps.length} trechos em "${label}"?`,
    text: 'Pode demorar bastante. Dá para desfazer depois.',
    confirmLabel: 'Refazer',
  })) return;
  showToast(`Refazendo ${tps.length} trecho${tps.length === 1 ? '' : 's'} em "${label}"… (↶ desfaz)`, 3000);
  await routeSegmentsBatch(tps);   // sem modeOf: o modo selecionado
}
// Avisa, uma vez por sessão e só com traçado na tela, o alcance do seletor.
let _routingModeScopeTold = false;
function noteRoutingModeScope() {
  if (_routingModeScopeTold || !drawingMode || trackpoints.length < 2) return;
  _routingModeScopeTold = true;
  showToast(`${routingModeLabel(routingMode)}: vale pros trechos novos e pros que você mexer — o resto do traçado fica como está. Pra refazer tudo neste modo, use o 🔁 ao lado.`, 6000);
}
// Rótulo de um modo de roteamento — o texto da própria opção do seletor.
function routingModeLabel(mode) {
  const opt = [...traceRoutingMode.options].find((o) => o.value === mode);
  return opt ? opt.textContent.trim() : mode;
}

document.addEventListener('keydown', (e) => {
  // Defer to whatever modal is open instead of acting on the drawing tool
  // (Esc closes the top modal in the global handler at the end of the file).
  if (!paramsModal.hidden) return;
  const saveModalOpen = document.getElementById('save-modal') && !document.getElementById('save-modal').hidden;
  if (saveModalOpen) return; // Enter is the name input's; Esc is the global one
  if (!drawingMode) return;
  const isMod = e.metaKey || e.ctrlKey;
  if (isMod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    if (e.shiftKey) redo(); else undo();
  } else if (e.key === 'Escape') {
    // Esc com um modal aberto (QR do link, Ajuda, …) é do modal — o Esc
    // global fecha o do topo. Sem este guard o mesmo keydown também
    // derrubava o modo de edição e o traçado ia embora junto.
    if (document.querySelector('.modal:not([hidden])')) return;
    if (previewMode) exitPreviewMode();   // Esc no modo Ver volta pra edição
    else exitDrawingMode();
  }
});

function enterDrawingMode() {
  // O roteamento (ruas, OSRM) e a busca usam dado do OpenStreetMap: com o
  // editor aberto o crédito conta como fonte à vista, mesmo sem camada do OSM.
  if (!drawingMode) mapCredit.add(OSM_CREDIT);
  drawingMode = true;
  document.body.classList.add('drawing');
  // Toda sessão de desenho começa DESVINCULADA de qualquer rota do servidor.
  // Quem carrega uma rota (loadSavedRoute / loadGpxIntoEditor) re-seta o id
  // depois. Sem isto, traçar uma rota NOVA logo após salvar outra reusaria o
  // `currentSavedRouteId` e sobrescreveria a rota anterior no servidor.
  currentSavedRouteId = null;

  for (const r of routes.values()) {
    if (r.casing) r.casing.setStyle({ opacity: 0.15 });
    if (r.layer) {
      r.layer.setStyle({ opacity: 0.25 });
      r.layer.unbindPopup();
      r.layer.off('click');
    }
    if (r.badge) {
      r.badge.setOpacity(0.3);
      r.badge.off('click');
    }
  }

  trackpoints = [];
  drawHistory = [[]];
  historyIndex = 0;
  _lineageMeta.clear();
  _draftLineage = ++_lineageCounter;
  if (draftPolyline) { map.removeLayer(draftPolyline); draftPolyline = null; }
  if (draftCasing)   { map.removeLayer(draftCasing);   draftCasing = null; }

  routingMode = traceRoutingMode.value || 'straight';
  map.on('click', onMapClickInDrawing);
  // Suspend the map's double-click-to-zoom while drawing: a double-click on
  // empty map would otherwise fire two click-to-add points and then zoom.
  map.doubleClickZoom.disable();
  // Tuck the layer panel away while drawing so it can't crowd the trace
  // controls. Remember its prior state to restore on exit.
  layersWasVisible = !document.body.classList.contains('layers-hidden');
  if (layersWasVisible) {
    document.body.classList.add('layers-hidden');
    if (layersBtn) layersBtn.setAttribute('aria-pressed', 'false');
  }
  setTopbarLabel(traceBtn, 'trace', 'fechar');
  traceBtn.setAttribute('aria-label', 'Cancelar');
  traceBtn.setAttribute('title', 'Cancelar (Esc) — o traçado fica guardado');
  traceBtn.setAttribute('aria-pressed', 'true');
  traceControls.hidden = false;
  updateTraceControls();
  updateMetrics();
}

// ─── Modo "Ver" (pré-visualização limpa do traçado) ──────────────────────────
// Oculta os pontos editáveis e mostra a linha suavizada; esconde a barra de
// edição e troca Cancelar → Editar. Editar (ou Esc) desfaz. Não altera os
// dados — só a apresentação; sair restaura a geometria exata.
function chaikinSmooth(points, iterations = 2) {
  let pts = points;
  for (let it = 0; it < iterations; it++) {
    if (pts.length < 3) break;
    const out = [pts[0]];
    for (let i = 0; i < pts.length - 1; i++) {
      const [ax, ay] = pts[i];
      const [bx, by] = pts[i + 1];
      out.push([ax + 0.25 * (bx - ax), ay + 0.25 * (by - ay)]);
      out.push([ax + 0.75 * (bx - ax), ay + 0.75 * (by - ay)]);
    }
    out.push(pts[pts.length - 1]);
    pts = out;
  }
  return pts;
}

function enterPreviewMode() {
  if (!drawingMode || previewMode) return;
  previewMode = true;
  document.body.classList.add('trace-preview');   // oculta marcadores/rótulos (CSS)
  // Suaviza a linha exibida (Chaikin sobre o caminho montado).
  if (draftPolyline) {
    const smooth = chaikinSmooth(assembleLatLngs().map((ll) => [ll.lat, ll.lng]), 2);
    if (draftCasing) draftCasing.setLatLngs(smooth);
    draftPolyline.setLatLngs(smooth);
  }
  traceControls.hidden = true;
  // Cancelar → Editar; mantém aria-pressed='true' (laranja).
  setTopbarLabel(traceBtn, 'edit', 'editar');
  traceBtn.setAttribute('aria-label', 'Editar');
  traceBtn.setAttribute('title', 'Voltar a editar');
}

function exitPreviewMode() {
  if (!previewMode) return;
  previewMode = false;
  document.body.classList.remove('trace-preview');
  updateDraftPolyline();   // restaura a geometria exata (des-suaviza)
  traceControls.hidden = false;
  setTopbarLabel(traceBtn, 'trace', 'fechar');
  traceBtn.setAttribute('aria-label', 'Cancelar');
  traceBtn.setAttribute('title', 'Cancelar (Esc) — o traçado fica guardado');
}

function exitDrawingMode() {
  // Cancelar/Esc NÃO descartam o traçado: o rascunho fica no localStorage e
  // volta no próximo Traçar (o descarte explícito é o 🗑 da barra). Uma
  // gravação debounced ainda pendente precisa ser descarregada AGORA — senão
  // o timer dispararia depois do wipe abaixo e salvaria um rascunho vazio.
  // (O popup de ponto fecha ANTES: fechar pode registrar o nome digitado,
  // que agenda outra gravação.)
  if (_tpPopup) map.closePopup(_tpPopup);
  flushTraceDraft();
  // O rascunho vive só neste navegador (e o Safari fora da tela de início
  // apaga o armazenamento de sites sem visita há 7 dias) — uma vez por
  // sessão, lembra que o servidor é o lugar seguro.
  if (trackpoints.length >= 2 && !currentSavedRouteId && !_draftNudgeShown) {
    _draftNudgeShown = true;
    showToast('O rascunho fica guardado só neste aparelho. Para não perder, toque em Salvar.', 6000);
  }
  closeTraceInfo();
  if (drawingMode) mapCredit.remove(OSM_CREDIT);
  drawingMode = false;
  previewMode = false;
  document.body.classList.remove('drawing', 'trace-preview');

  for (const t of trackpoints) map.removeLayer(t.marker);
  trackpoints = [];
  if (draftPolyline) { map.removeLayer(draftPolyline); draftPolyline = null; }
  if (draftCasing)   { map.removeLayer(draftCasing);   draftCasing = null; }
  drawHistory = [[]];
  historyIndex = 0;

  for (const [key, r] of routes) {
    const entry = r.entry;
    const numsHtml = formatNumbersHtml(entry);
    if (r.layer) {
      const popupHtml =
        `<strong>${escapeHtml(buildLabel(entry))}</strong><br>` +
        (numsHtml ? `${numsHtml}<br>` : '') +
        `Rota ${entry.id}` +
        (entry.igPost
          ? `<br><a href="#" class="popup-open-modal" data-route-id="${escapeHtml(key)}">Abrir passeio</a>`
          : '');
      r.layer.bindPopup(popupHtml);
      r.layer.on('click', () => openRouteModal(key));
    }
    if (r.badge) r.badge.on('click', () => openRouteModal(key));
  }
  // Restore the route opacity to whatever the layer-panel slider says.
  applyRoutesOpacity(routesOpacityPct);

  map.off('click', onMapClickInDrawing);
  map.doubleClickZoom.enable();
  // Restore the layer panel if drawing mode had hidden it.
  if (layersWasVisible) {
    document.body.classList.remove('layers-hidden');
    if (layersBtn) layersBtn.setAttribute('aria-pressed', 'true');
    layersWasVisible = false;
  }
  setTopbarLabel(traceBtn, 'trace', 'traçar');
  traceBtn.setAttribute('aria-label', 'Traçar GPX');
  traceBtn.setAttribute('title', 'Traçar GPX');
  traceBtn.removeAttribute('aria-pressed');
  traceControls.hidden = true;
  defaultSaveName = '';
}

async function onMapClickInDrawing(e) {
  if (previewMode) return;   // no modo Ver não se adiciona ponto
  // Ignore the trailing click of a press-to-insert gesture on the draft line
  // (its mousedown started on the line; the click can still fire on the map
  // container) so it doesn't append a stray point at the end.
  if (lineInsertActive) return;
  // Idem pra escolha na busca de endereços: o clique no resultado remove o
  // <li> ainda durante o dispatch, e o walk de _leaflet_disable_click do
  // Leaflet (que sobe por parentNode a partir do target) morre no nó
  // destacado antes de achar a flag do painel — o clique "vira" clique no
  // mapa e caía aqui como ponto extra num lugar aleatório (meio do flyTo).
  // Também engole o ghost click do toque e um duplo-clique no painel recém-
  // encolhido. Ver geoSearchPickTs em pickGeoSearchResult.
  if (Date.now() - geoSearchPickTs < 700) return;
  // Soltar um waypoint arrastado (mouse) em cima de outro marcador (uma
  // foto): o click vai pro ancestral comum, que o Leaflet entrega como
  // clique no MAPA — virava um ponto extra no fim da rota.
  if (Date.now() - _markerDragEndAt < 400) return;
  // Toque no mapa com o popup de um ponto aberto: só FECHA o popup. Tocar
  // fora é o jeito natural de fechar (o ✕ é pequeno) e de baixar o teclado
  // do nome — e cada fechamento virava um waypoint novo, re-roteado. (O
  // popup tem closeOnClick:false justamente pra ainda estar aberto aqui.)
  if (_tpPopup && map.hasLayer(_tpPopup)) {
    map.closePopup(_tpPopup);
    return;
  }
  // Idem pros outros popups (foto, bicicletário, Onde comer — que no editor
  // abrem pra oferecer "Traçar até aqui"): o toque que FECHA o popup não cria
  // ponto. O Leaflet já o fechou; `_popupOpenAtPreclick` lembra que havia um.
  if (_popupOpenAtPreclick) return;
  const tp = createTrackpoint(e.latlng);
  trackpoints.push(tp);

  // Initial straight path from the previous waypoint (if any).
  if (trackpoints.length > 1) {
    const prev = trackpoints[trackpoints.length - 2];
    tp.pathFromPrev = straightPath(prev.marker.getLatLng(), tp.marker.getLatLng());
  }
  redrawAndMetrics();
  updateTraceControls();

  // O histórico registra a edição NA HORA (com o segmento marcado pendente —
  // o roteamento completa o snapshot quando chega, ver patchPendingHistory).
  // Empilhar depois do await deixava um desfazer feito no meio do voo pular
  // um passo e perder o refazer quando a resposta chegava.
  const job = trackpoints.length > 1 ? routeNewSegment(tp) : null;
  pushHistory();
  if (job) {
    await job;
    redrawAndMetrics();
  }
}

// Initial state for the new trackpoint can be passed in (used by snapshot
// restore, GPX import, and edit-from-route flows) so the marker is built with
// the right icon up front instead of via a follow-up setIcon call.
function createTrackpoint(latlng, init = {}) {
  const id = ++pointIdCounter;
  const isPoi = !!init.isPoi;
  const sym = init.sym || 'Flag, Blue';
  const name = init.name || '';
  const marker = L.marker(latlng, {
    icon: tpIcon(isPoi, sym),
    draggable: true,
    keyboard: false,
    zIndexOffset: 1000,
  });
  marker._tpId = id;
  // Durante o arraste só a LINHA acompanha (1× por quadro); física/métricas e
  // elevação recalculam no dragend — numa rota longa, a simulação inteira a
  // cada evento de toque (60 Hz) deixava o marcador atrás do dedo.
  marker.on('dragstart', () => { _markerDragActive++; });
  marker.on('drag', scheduleDragRedraw);
  marker.on('dragend', () => {
    _markerDragActive = Math.max(0, _markerDragActive - 1);
    _markerDragEndAt = Date.now();
    onMarkerDragEnd(id);
  });
  marker.on('click', () => openTpPopup(id));
  marker.addTo(map);
  if (name) {
    marker.bindTooltip(name, {
      permanent: true,
      direction: 'right',
      offset: [10, 0],
      className: 'tp-label',
    });
  }
  return { id, marker, pathFromPrev: null, name, isPoi, sym };
}

// Map of POI sym/type values → short Portuguese label rendered as plain text
// next to each POI marker. Covers both Garmin's vocabulary (used by the
// drawing tool) and RWGPS's lowercase types (used by the build script when
// exporting from RWGPS GPX wpts).
const POI_LABEL = {
  // Garmin-style
  'Flag, Blue':     'ponto',
  'Flag, Red':      'ponto',
  'Flag, Green':    'ponto',
  'Pin, Yellow':    'ponto',
  'Pin, Red':       'ponto',
  'Summit':         'pico',
  'Restaurant':     'comida',
  'Drinking Water': 'água',
  'Restroom':       'banheiro',
  'Picnic Area':    'piquenique',
  'Trail Head':     'trilha',
  'Information':    'vista',
  'Bridge':         'ponte',
  'Tunnel':         'túnel',
  'Crossing':       'travessia',
  // RWGPS-style (lowercase) — fallback if sym wasn't translated.
  'water':          'água',
  'summit':         'pico',
  'viewpoint':      'vista',
  'overlook':       'vista',
  'food':           'comida',
  'restroom':       'banheiro',
  'picnic':         'piquenique',
  'parking':        'estac.',
  'bike_shop':      'bike',
  'bike_parking':   'bike',
  'camping':        'camping',
  'lodging':        'hotel',
  'monument':       'monum.',
  'photo':          'foto',
  'shopping':       'loja',
  'transit':        'metrô',
  'first_aid':      'soc.',
  'caution':        'atenção',
  'crossing':       'travessia',
  'generic':        'POI',
  'Dot':            'POI',
};
function symLabel(sym) {
  return POI_LABEL[sym] || POI_LABEL[String(sym || '').toLowerCase()] || 'POI';
}

// Emoji rendered on the map for each POI symbol — same keys as POI_LABEL
// (Garmin vocabulary + RWGPS lowercase types). Falls back to a generic pin.
const POI_EMOJI = {
  // Garmin-style
  'Flag, Blue':     '📍',
  'Flag, Red':      '📍',
  'Flag, Green':    '📍',
  'Pin, Yellow':    '📍',
  'Pin, Red':       '📍',
  'Summit':         '⛰️',
  'Restaurant':     '🍴',
  'Drinking Water': '💧',
  'Restroom':       '🚻',
  'Picnic Area':    '🧺',
  'Trail Head':     '🥾',
  'Information':    '👁️',
  'Bridge':         '🌉',
  'Tunnel':         '🚇',
  'Crossing':       '⚠️',
  // RWGPS-style (lowercase)
  'water':          '💧',
  'summit':         '⛰️',
  'viewpoint':      '👁️',
  'overlook':       '👁️',
  'food':           '🍴',
  'restroom':       '🚻',
  'picnic':         '🧺',
  'parking':        '🅿️',
  'bike_shop':      '🚲',
  'bike_parking':   '🚲',
  'camping':        '⛺',
  'lodging':        '🏨',
  'monument':       '🗿',
  'photo':          '📷',
  'shopping':       '🛍️',
  'transit':        '🚇',
  'first_aid':      '⛑️',
  'caution':        '⚠️',
  'crossing':       '🚸',
  'generic':        '📍',
  'Dot':            '📍',
};
function symEmoji(sym) {
  return POI_EMOJI[sym] || POI_EMOJI[String(sym || '').toLowerCase()] || '📍';
}

// RideWithGPS exports always set <sym>Dot</sym> — the actual semantic lives
// in <type> (water / summit / overlook / generic / etc.). Translate that to a
// Garmin-recognized <sym> name so:
//   1) the in-editor icon picks the right emoji, and
//   2) re-saving the GPX produces a sym Garmin Edge devices render natively.
const RWGPS_TYPE_TO_GARMIN_SYM = {
  water:        'Drinking Water',
  food:         'Restaurant',
  restroom:     'Restroom',
  picnic:       'Picnic Area',
  summit:       'Summit',
  overlook:     'Information',
  viewpoint:    'Information',
  parking:      'Pin, Yellow',
  bike_shop:    'Pin, Yellow',
  bike_parking: 'Pin, Yellow',
  camping:      'Pin, Yellow',
  lodging:      'Pin, Yellow',
  monument:     'Pin, Red',
  photo:        'Information',
  shopping:     'Pin, Yellow',
  transit:      'Tunnel',
  first_aid:    'Pin, Red',
  caution:      'Crossing',
  crossing:     'Crossing',
  generic:      'Flag, Blue',
};
function rwgpsToGarminSym(poi) {
  const t = String(poi.type || '').trim().toLowerCase();
  if (t && RWGPS_TYPE_TO_GARMIN_SYM[t]) return RWGPS_TYPE_TO_GARMIN_SYM[t];
  // Garmin-style sym already? Use it. RWGPS's "Dot" alone has no semantic, so
  // fall back to a generic flag in that case.
  if (poi.sym && poi.sym !== 'Dot') return poi.sym;
  return 'Flag, Blue';
}

// Garmin-friendly symbol vocabulary. These names render as native icons on
// Edge cycling computers when present in the GPX <sym> element.
const GARMIN_SYMS = [
  ['Flag, Blue',     'Bandeira azul'],
  ['Flag, Red',      'Bandeira vermelha'],
  ['Flag, Green',    'Bandeira verde'],
  ['Pin, Yellow',    'Pino amarelo'],
  ['Pin, Red',       'Pino vermelho'],
  ['Summit',         'Mirante / pico'],
  ['Restaurant',     'Restaurante'],
  ['Drinking Water', 'Água'],
  ['Restroom',       'Banheiro'],
  ['Picnic Area',    'Piquenique'],
  ['Trail Head',     'Início de trilha'],
  ['Information',    'Informação'],
  ['Bridge',         'Ponte'],
  ['Tunnel',         'Túnel'],
  ['Crossing',       'Travessia'],
];

// Ponteiro grosso (dedo) como entrada principal — gestos e alvos do editor
// mudam de forma (segurar pra inserir, alvos de 40 px, Enter só busca…).
function isCoarsePointer() {
  try { return window.matchMedia('(pointer: coarse)').matches; } catch { return false; }
}

// No toque a CAIXA do marcador (transparente) vira a área de toque de 40 px;
// o ponto visível segue do mesmo tamanho, centralizado (CSS). 16 px era um
// terço do alvo mínimo: quem errava por pouco pegava a linha (inseria ponto)
// ou o mapa (acrescentava ponto no fim).
function tpIcon(isPoi, sym) {
  const coarse = isCoarsePointer();
  if (isPoi) {
    const s = coarse ? 40 : 26;
    return L.divIcon({
      className: 'trackpoint-marker poi',
      html: `<span class="poi-emoji" title="${symLabel(sym)}">${symEmoji(sym)}</span>`,
      iconSize: [s, s],
      iconAnchor: [s / 2, s / 2],
    });
  }
  const s = coarse ? 40 : 16;
  return L.divIcon({
    className: 'trackpoint-marker',
    html: '<div class="trackpoint-dot"></div>',
    iconSize: [s, s],
    iconAnchor: [s / 2, s / 2],
  });
}

function refreshMarker(tp) {
  tp.marker.setIcon(tpIcon(tp.isPoi, tp.sym));
  // Show the name as a permanent tooltip — handy for POIs especially.
  if (tp.name) {
    if (!tp.marker.getTooltip()) {
      tp.marker.bindTooltip(tp.name, {
        permanent: true,
        direction: 'right',
        offset: [10, 0],
        className: 'tp-label',
      });
    } else {
      tp.marker.setTooltipContent(tp.name);
    }
  } else if (tp.marker.getTooltip()) {
    tp.marker.unbindTooltip();
  }
}

let _tpPopup = null;   // popup de edição de ponto aberto (no máx. um)

// Como o trecho que CHEGA em `tp` foi feito, em palavras — '' pro 1º ponto.
function segmentModeNote(tp) {
  if (trackpoints.indexOf(tp) < 1) return '';
  if (tp._routePending) return `roteando (${routingModeLabel(tp._routePending)})…`;
  const path = tp.pathFromPrev;
  if (path?.mode) return routingModeLabel(path.mode);
  return path && path.length > 2
    ? 'traçado importado (sem roteamento)'
    : 'reta — o roteamento não respondeu';
}

function openTpPopup(id) {
  const tp = trackpoints.find((t) => t.id === id);
  if (!tp) return;

  const root = document.createElement('div');
  root.className = 'tp-popup-body';
  root.innerHTML = `
    <label class="tp-row">
      <span>Nome</span>
      <input type="text" class="tp-name" placeholder="ex.: Mirante do Pacaembu" enterkeyhint="done" />
    </label>
    <label class="tp-row tp-checkbox">
      <input type="checkbox" class="tp-poi" />
      <span>Mostrar como ponto de interesse no GPS</span>
    </label>
    <label class="tp-row tp-sym-row">
      <span>Símbolo</span>
      <select class="tp-sym"></select>
    </label>
    <p class="tp-seg" hidden></p>
    <div class="tp-actions">
      <button type="button" class="tp-delete">Remover ponto</button>
    </div>
  `;

  // O modo é por trecho: mostra o do trecho que CHEGA neste ponto (muda só
  // quando o trecho é refeito — arrastar este ponto ou o anterior).
  const segNote = segmentModeNote(tp);
  if (segNote) {
    const segEl = root.querySelector('.tp-seg');
    segEl.textContent = `Trecho até aqui: ${segNote}`;
    segEl.hidden = false;
  }

  const nameInput = root.querySelector('.tp-name');
  const poiCheck = root.querySelector('.tp-poi');
  const symSelect = root.querySelector('.tp-sym');
  const symRow = root.querySelector('.tp-sym-row');
  const deleteBtn = root.querySelector('.tp-delete');

  for (const [code, label] of GARMIN_SYMS) {
    const opt = document.createElement('option');
    opt.value = code;
    opt.textContent = `${label} (${code})`;
    symSelect.appendChild(opt);
  }

  // Pre-check "POI Garmin" for a fresh point (no name, not yet a POI) so
  // dropping a POI is one tap — opening the popup marks it and reveals the
  // symbol picker. Already-configured points (named, or already a POI) keep
  // their state; uncheck to turn it back into a plain route point.
  if (!tp.isPoi && !tp.name) {
    tp.isPoi = true;
    refreshMarker(tp);
    pushHistory();
  }

  nameInput.value = tp.name || '';
  poiCheck.checked = !!tp.isPoi;
  symSelect.value = tp.sym || 'Flag, Blue';
  symRow.style.display = tp.isPoi ? '' : 'none';

  nameInput.addEventListener('input', () => {
    tp.name = nameInput.value;
    refreshMarker(tp);
  });
  // O nome entra no histórico quando "assenta": change (blur) OU o popup
  // fechando com o campo ainda focado (remover um input focado não dispara
  // change — o nome ficava fora do desfazer/rascunho).
  let committedName = tp.name || '';
  const commitName = () => {
    if ((tp.name || '') === committedName) return;
    committedName = tp.name || '';
    pushHistory();
  };
  nameInput.addEventListener('change', commitName);
  nameInput.addEventListener('keydown', (e) => {
    // Nada daqui vaza pro keydown global (Esc sairia do editor, Cmd+Z
    // desfaria um waypoint em vez do texto). Enter/"OK" do teclado: confirma
    // e fecha o popup.
    e.stopPropagation();
    if (e.key === 'Enter' || e.key === 'Escape') {
      e.preventDefault();
      nameInput.blur();
      map.closePopup(popup);
    }
  });
  poiCheck.addEventListener('change', () => {
    tp.isPoi = poiCheck.checked;
    symRow.style.display = tp.isPoi ? '' : 'none';
    refreshMarker(tp);
    pushHistory();
  });
  symSelect.addEventListener('change', () => {
    tp.sym = symSelect.value;
    refreshMarker(tp);
    pushHistory();
  });
  deleteBtn.addEventListener('click', () => {
    map.closePopup(popup);
    removeTrackpoint(id);
  });

  // closeOnClick:false — um toque no mapa NÃO fecha sozinho: quem fecha é o
  // onMapClickInDrawing, que assim sabe que o toque era pra fechar o popup e
  // não pra criar ponto.
  const popup = L.popup({ closeButton: true, autoClose: false, closeOnClick: false, className: 'tp-popup' })
    .setLatLng(tp.marker.getLatLng())
    .setContent(root);
  popup.on('remove', () => {
    // Fechado por um desfazer/refazer: o snapshot restaurado vence — empilhar
    // o nome aqui truncaria o refazer no meio da restauração.
    if (!popup._discard) commitName();
    if (_tpPopup === popup) _tpPopup = null;
  });
  if (_tpPopup && _tpPopup !== popup) map.closePopup(_tpPopup);
  _tpPopup = popup;
  popup.openOn(map);
}

async function removeTrackpoint(id) {
  const idx = trackpoints.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const tp = trackpoints[idx];
  map.removeLayer(tp.marker);
  trackpoints.splice(idx, 1);

  // The trackpoint that used to come *after* the removed one needs a fresh
  // pathFromPrev (or null if it just became the first point).
  if (idx < trackpoints.length) {
    const next = trackpoints[idx];
    if (idx === 0) {
      next.pathFromPrev = null;
    } else {
      const prev = trackpoints[idx - 1];
      next.pathFromPrev = straightPath(prev.marker.getLatLng(), next.marker.getLatLng());
    }
  }
  redrawAndMetrics();
  updateTraceControls();
  const job = idx > 0 && idx < trackpoints.length
    ? routeNewSegment(trackpoints[idx]) : null;
  pushHistory();   // na hora — ver onMapClickInDrawing
  if (job) {
    await job;
    redrawAndMetrics();
  }
}

async function onMarkerDragEnd(id) {
  const idx = trackpoints.findIndex((t) => t.id === id);
  if (idx === -1) return;
  const tp = trackpoints[idx];
  const next = trackpoints[idx + 1] || null;

  // Always update incoming/outgoing straight fallback first so the line snaps
  // to the new waypoint position immediately.
  if (idx > 0) {
    tp.pathFromPrev = straightPath(trackpoints[idx - 1].marker.getLatLng(), tp.marker.getLatLng());
  }
  if (next) {
    next.pathFromPrev = straightPath(tp.marker.getLatLng(), next.marker.getLatLng());
  }
  redrawAndMetrics();

  // Os dois lados em paralelo e POR REFERÊNCIA — um índice capturado antes
  // do await apontaria pro ponto errado se outro fosse inserido no meio. Só
  // estes dois trechos são refeitos (no modo selecionado); os demais ficam
  // com a geometria e o modo que tinham.
  const jobs = [idx > 0 ? routeNewSegment(tp) : null, next ? routeNewSegment(next) : null]
    .filter(Boolean);
  pushHistory();   // na hora — ver onMapClickInDrawing
  if (jobs.length) {
    await Promise.all(jobs);
    redrawAndMetrics();
  }
}

// Redesenho da linha durante o arraste de um waypoint: no máximo 1× por quadro.
let _dragRedrawRaf = 0;
function scheduleDragRedraw() {
  if (_dragRedrawRaf) return;
  _dragRedrawRaf = requestAnimationFrame(() => {
    _dragRedrawRaf = 0;
    if (drawingMode) updateDraftPolyline();
  });
}

function straightPath(fromLatLng, toLatLng) {
  return [
    [fromLatLng.lat, fromLatLng.lng],
    [toLatLng.lat, toLatLng.lng],
  ];
}
// Reta que é o RESULTADO do trecho (modo 'straight'), não a provisória de um
// roteamento em voo ou que falhou: leva a proveniência, como os roteados.
function straightSegment(fromLatLng, toLatLng) {
  const path = straightPath(fromLatLng, toLatLng);
  path.mode = 'straight';
  return path;
}

// O trecho que CHEGA em `tp` acabou de ser criado ou mexido (ponto novo,
// arrastado, removido, inserido) e está na reta provisória: fecha-o no modo
// SELECIONADO. É o único lugar em que o modo de um trecho muda. Em 'straight'
// a reta é o resultado; senão pede a rota. Devolve a promise do roteamento,
// ou null quando não há o que esperar.
function routeNewSegment(tp) {
  const idx = tp ? trackpoints.indexOf(tp) : -1;
  if (idx < 1) return null;
  if (routingMode !== 'straight') return refetchPath(tp);
  // Um roteamento ainda em voo pra este trecho perde (carimbo novo) e não
  // fica pendente — senão a varredura o refaria no modo antigo.
  tp._routeSeq = ++_segRouteSeq;
  tp._routePending = null;
  tp.pathFromPrev = straightSegment(trackpoints[idx - 1].marker.getLatLng(), tp.marker.getLatLng());
  return null;
}

// (Re)roteia o segmento que CHEGA em `target` — o trackpoint (ou, por
// compatibilidade, o índice dele, resolvido NA HORA da chamada) — a partir do
// waypoint anterior. Falha mantém a reta provisória. Devolve true se o
// resultado entrou. O 2º argumento das chamadas em lote antigas (um seq
// compartilhado) é ignorado: cada segmento se carimba sozinho, então lote e
// edição interativa não se invalidam mais. `mode`: o modo DESTE trecho — o
// selecionado, pra um trecho novo/mexido (routeNewSegment); o próprio modo do
// trecho quando é só pra refazê-lo (varredura de pendentes, lote de uma rota
// carregada sem geometria).
async function refetchPath(target, mode) {
  if (!mode) mode = routingMode;
  const tp = typeof target === 'number' ? trackpoints[target] : target;
  const idx = tp ? trackpoints.indexOf(tp) : -1;
  if (idx < 1) return false;
  const prev = trackpoints[idx - 1];
  if (!ROUTED_MODES.includes(mode)) {   // 'straight' (ou lixo): não há rota a pedir
    tp._routeSeq = ++_segRouteSeq;
    tp._routePending = null;
    tp.pathFromPrev = straightSegment(prev.marker.getLatLng(), tp.marker.getLatLng());
    return true;
  }
  const epoch = pendingRouteSeq;
  const seq = ++_segRouteSeq;
  tp._routeSeq = seq;
  tp._routePending = mode;   // reta provisória até a resposta (ver sweepPendingRoutes)
  const a = prev.marker.getLatLng();
  const b = tp.marker.getLatLng();
  const from = L.latLng(a.lat, a.lng);
  const to = L.latLng(b.lat, b.lng);
  let path = null;
  _routesInFlight++;
  try {
    if (mode === 'energy' || mode === 'energy_road') {
      // Cancela as leituras (DEM/FGB/grafo) quando um pedido mais novo pro
      // MESMO segmento o supera — devolve null, e `fresh` abaixo já é falso.
      // Sem a época no predicado: desfazer/refazer reaproveita o resultado.
      path = await energyRoute(from, to, mode === 'energy_road' ? 'road' : 'free',
        () => tp._routeSeq !== seq);
    } else {
      path = await osrmRoute(from, to, mode === 'foot' ? 'foot' : 'cycling');
    }
  } catch (err) {
    console.warn(`Route failed (mode=${mode}):`, err.message);
    path = null;
  } finally {
    _routesInFlight--;
  }
  // Só vale se NADA mudou no segmento desde o pedido: mesma época, carimbo
  // ainda deste pedido (um mais novo pro mesmo segmento vence), mesmo vizinho
  // anterior (inserir/remover/inverter trocam o par) e as duas pontas paradas.
  const i = trackpoints.indexOf(tp);
  const fresh = epoch === pendingRouteSeq && tp._routeSeq === seq && i >= 1 &&
    trackpoints[i - 1] === prev &&
    prev.marker.getLatLng().equals(from) && tp.marker.getLatLng().equals(to);
  const ok = Array.isArray(path) && path.length >= 2;
  // Proveniência do segmento: o modo que produziu ESTA geometria (o do
  // PEDIDO, não o do seletor agora). Viaja no snapshot/undo, no rascunho
  // persistido, na rota salva / link (`sm`, ver shareSegments) e no GPX
  // exportado (userWaypoints) — reabrir devolve o modo de cada trecho.
  if (ok) path.mode = mode;
  let committed = false;
  if (fresh) {
    tp._routePending = null;
    if (ok) { tp.pathFromPrev = path; committed = true; celebrateSegment(path); }
    else noteRouteFailure();   // fica a reta provisória
  } else if (ok && epoch !== pendingRouteSeq) {
    // Desfazer/refazer recriou os pontos durante o voo: um segmento ainda
    // pendente com as MESMAS pontas no mesmo modo recebe o resultado (é a
    // mesma rota) — poupa a varredura de pedir de novo.
    for (let j = 1; j < trackpoints.length; j++) {
      const t = trackpoints[j];
      if (t._routePending !== mode || !t.marker.getLatLng().equals(to) ||
          !trackpoints[j - 1].marker.getLatLng().equals(from)) continue;
      t._routePending = null;
      t.pathFromPrev = path;
      committed = true;
    }
  }
  if (ok) patchPendingHistory(from, to, mode, path);
  if (committed) scheduleTraceDraftSave();
  if (!_routesInFlight) scheduleRouteSweep();
  return committed;
}

// Os snapshots do desfazer tirados enquanto o segmento estava na reta
// provisória (marcados `pending`) recebem a geometria que acabou de chegar —
// senão desfazer/refazer até eles devolveria a reta (e re-rotearia).
function patchPendingHistory(from, to, mode, path) {
  for (const snap of drawHistory) {
    for (let j = 1; j < snap.length; j++) {
      const s = snap[j];
      if (s.pending !== mode || s.lat !== to.lat || s.lng !== to.lng) continue;
      const p = snap[j - 1];
      if (p.lat !== from.lat || p.lng !== from.lng) continue;
      s.path = path;
      s.deckFlag = path.deckFlag || null;
      s.routedEnergyJ = Number.isFinite(path.routedEnergyJ) ? path.routedEnergyJ : null;
      s.mode = mode;
      s.pending = null;
    }
  }
}

// Varredura: quando não há roteamento em voo, re-pede todo segmento que
// ainda está na reta provisória (a resposta dele chegou "velha" — o ponto foi
// mexido, um desfazer restaurou um estado pendente — e ninguém mais é dono).
// Garante que, quando o usuário para, nenhum trecho fica reto por corrida.
// Falha de verdade (roteador fora) NÃO fica pendente: não re-tenta sozinho.
let _routeSweepTimer = null;
function scheduleRouteSweep() {
  if (_routeSweepTimer) return;
  _routeSweepTimer = setTimeout(sweepPendingRoutes, 0);
}
async function sweepPendingRoutes() {
  _routeSweepTimer = null;
  if (!drawingMode) return;
  // Arraste/inserção em curso: o dragend/pointerup deles pede o próprio
  // roteamento — varrer agora rotearia a posição do meio do gesto à toa.
  if (_routesInFlight > 0 || _markerDragActive > 0 || lineInsertActive) return;
  // No modo em que cada um foi PEDIDO — o seletor pode ter mudado desde
  // então. O par é capturado agora; se até a vez dele o trecho foi refeito
  // (arraste → pendente noutro modo, ou já resolvido), esse pedido é pulado.
  const todo = trackpoints.filter((t, i) => i > 0 && t._routePending)
    .map((t) => [t, t._routePending]);
  if (!todo.length) return;
  const results = await mapConcurrent(todo, 4,
    ([t, mode]) => (t._routePending === mode ? refetchPath(t, mode) : false));
  if (results.some(Boolean)) redrawAndMetrics();
}

// Roteador não respondeu: o trecho fica na reta. Avisa (no máx. 1× a cada
// poucos segundos) em vez de deixar km/kJ/GPX cortando quarteirão em silêncio.
let _routeFailToastAt = 0;
function noteRouteFailure() {
  const now = Date.now();
  if (now - _routeFailToastAt < 8000) return;
  _routeFailToastAt = now;
  showToast('O roteador não respondeu — um trecho ficou em linha reta. Arraste um dos pontos pra tentar de novo.', 5000);
}

// ─── Roteamento por menor energia (FABDEM + Dijkstra) ────────────────────
// Limite do segmento na energia LIVRE (pelo relevo) — fora dele o custo do DEM
// cresce demais e a experiência azeda. Acima desta distância cai pra reta.
// "Pelo viário" NÃO tem limite de distância: o grafo pré-cozido nem lê o DEM.
// Os fallbacks dele leem, e seguem presos ao DEM_MOSAIC_MAX_CELLS (memória).
const ENERGY_MAX_SEGMENT_KM = 20;

let _energyWorker = null;
function getEnergyWorker() {
  if (!_energyWorker) {
    _energyWorker = new Worker('./lib/energy-worker.js');
  }
  return _energyWorker;
}

// Contador de requisições pro worker singleton — chamadas concorrentes
// (ex.: mapConcurrent com 4 em voo no restore de share-link/GPX) adicionam
// um listener cada; sem o reqId todas resolveriam com o PRIMEIRO `done`.
let energyReqSeq = 0;

function runEnergyWorker(payload) {
  const w = getEnergyWorker();
  const reqId = ++energyReqSeq;
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      w.removeEventListener('message', onmsg);
      w.removeEventListener('error', onerr);
    };
    const onmsg = (ev) => {
      const m = ev.data;
      // Mensagem de outra requisição concorrente — não é nossa, ignora.
      // reqId ausente = worker antigo em cache (pré-eco): aceita pra não
      // pendurar a promise (compatível com chamadas isoladas).
      if (m.reqId !== undefined && m.reqId !== reqId) return;
      if (m.kind === 'progress') return;
      // Só 'done'/'error' resolvem a promise — outros kinds (ex.: 'warning',
      // sem reqId) não têm .path e deixariam o caller com um resultado vazio.
      if (m.kind === 'error') { cleanup(); reject(new Error(m.message)); return; }
      if (m.kind !== 'done') return;
      cleanup();
      resolve(m);
    };
    // Sem isto, uma exceção não-tratada no worker deixava a promise pendurada
    // pra sempre (o caller de estimateEnergy travava). O worker pode ter
    // crashado, então o descartamos pra forçar recriação no próximo uso.
    const onerr = (ev) => {
      cleanup();
      _energyWorker = null;
      reject(new Error(ev.message || 'energy worker error'));
    };
    w.addEventListener('message', onmsg);
    w.addEventListener('error', onerr);
    w.postMessage({ kind: 'run', reqId, ...payload });
  });
}

// ─── Memória do roteamento: soltar quando o editor fecha ou fica ocioso ─────
// O grafo do viário (worker, ~130 MB), os tiles de DEM decodificados, as
// feições FGB em cache e os produtos do viário só valem enquanto se roteia —
// antes ficavam presos até a página recarregar (num PWA, dias). Cada uso marca
// o relógio; um temporizador solta tudo ROUTING_IDLE_OUTSIDE_MS depois de sair
// do editor, ou após ROUTING_IDLE_INSIDE_MS parado dentro dele. Tudo volta sob
// demanda (o grafo e os blocos FGB saem do cache do service worker). Não mexe
// no rascunho nem nas elevações já amostradas.
const ROUTING_IDLE_OUTSIDE_MS = 30 * 1000;
const ROUTING_IDLE_INSIDE_MS = 5 * 60 * 1000;
let _routingLastUse = 0;
let _routingIdleTimer = null;
let _routingInflight = 0;       // roteamentos/esperas em andamento (não solta no meio)

function touchRoutingMemory() {
  _routingLastUse = Date.now();
  if (!_routingIdleTimer) _routingIdleTimer = setTimeout(checkRoutingIdle, ROUTING_IDLE_OUTSIDE_MS);
}
function checkRoutingIdle() {
  _routingIdleTimer = null;
  const idle = Date.now() - _routingLastUse;
  const limit = drawingMode ? ROUTING_IDLE_INSIDE_MS : ROUTING_IDLE_OUTSIDE_MS;
  const loading = !!_graphLoad && !_graphWorker;   // grafo ainda baixando
  if (idle >= limit && !_routingInflight && !loading) { releaseRoutingMemory(); return; }
  // Rechecagem curta: sair do editor solta em ≤ ROUTING_IDLE_OUTSIDE_MS.
  _routingIdleTimer = setTimeout(checkRoutingIdle,
    Math.max(5000, Math.min(Math.max(0, limit - idle), ROUTING_IDLE_OUTSIDE_MS)));
}
function releaseRoutingMemory() {
  const had = { graph: !!_graphWorker, tiles: _demTiles.size, fgb: _fgbCache.size, road: _roadProductsCache.size };
  if (_graphWorker) dropGraphWorker(new Error('grafo solto (editor ocioso)'));
  _fgbCache.clear();
  _fgbCacheBytes = 0;
  _roadProductsCache.clear();
  demTilesDrop();
  if (had.graph || had.tiles || had.fgb || had.road) {
    console.info(`[routing] memória solta — grafo ${had.graph ? 'sim' : 'não'} · ${had.tiles} tiles de DEM · ` +
      `${had.fgb} consultas FGB · ${had.road} produtos do viário`);
  }
}

// Costura tiles 1°×1° em um Float32Array sobre uma bbox dada. Cells fora
// da cobertura → NaN/mask=0. Devolve { height, mask, H, W }. A grade é a do
// próprio FABDEM (1″), então os pixels são copiados direto dos tiles 512² do
// COG (cacheados — ver demTile), sem reamostrar.
async function loadFabdemMosaic(bb, signal) {
  const A = FABDEM_ARCSEC;
  const W = Math.round((bb.east  - bb.west)  / A);
  const H = Math.round((bb.north - bb.south) / A);
  if (W * H > DEM_MOSAIC_MAX_CELLS) throw new Error('área grande demais para o mosaico de relevo');
  const height = new Float32Array(W * H);
  const mask   = new Uint8Array(W * H);
  height.fill(NaN);

  const eps = 1e-9;
  const latLo = Math.floor(bb.south);
  const latHi = Math.floor(bb.north - eps);
  const lonLo = Math.floor(bb.west);
  const lonHi = Math.floor(bb.east  - eps);

  for (let lat = latLo; lat <= latHi; lat++) {
    for (let lon = lonLo; lon <= lonHi; lon++) {
      const t = await openFabdemTile(lat, lon);
      if (!t) continue;
      const interWest  = Math.max(bb.west,  lon);
      const interEast  = Math.min(bb.east,  lon + 1);
      const interSouth = Math.max(bb.south, lat);
      const interNorth = Math.min(bb.north, lat + 1);
      if (interEast <= interWest || interNorth <= interSouth) continue;
      const [oX, oY] = t.origin;
      const [rX, rY] = t.resolution;
      const wnd = [
        Math.round((interWest  - oX) / rX),
        Math.round((interNorth - oY) / rY),
        Math.round((interEast  - oX) / rX),
        Math.round((interSouth - oY) / rY),
      ];
      const rW = wnd[2] - wnd[0];
      const rH = wnd[3] - wnd[1];
      if (rW <= 0 || rH <= 0) continue;
      const colOffset = Math.round((interWest - bb.west)    / A);
      const rowOffset = Math.round((bb.north  - interNorth) / A);
      const px = await demWindowReader(t, t.level0, wnd, signal);
      if (!px) continue;
      for (let r = 0; r < rH; r++) {
        const mr = rowOffset + r;
        if (mr < 0 || mr >= H) continue;
        for (let c = 0; c < rW; c++) {
          const mc = colOffset + c;
          if (mc < 0 || mc >= W) continue;
          const v = px(wnd[0] + c, wnd[1] + r);
          if (v !== undefined && Number.isFinite(v) && (t.nodata == null || v !== t.nodata)) {
            const idx = mr * W + mc;
            height[idx] = v;
            mask[idx]   = 1;
          }
        }
      }
    }
  }
  return { height, mask, H, W };
}

// Leitor de pixels de uma janela [c0,r0,c1,r1) de um nível do COG: busca (em
// paralelo, pelo cache) os tiles que a cobrem e devolve px(c, r) → valor, ou
// undefined fora da imagem. null se a janela pede tiles demais (DEM custom
// muito fino sem overviews) — o chamador cai pra outra fonte.
async function demWindowReader(h, lv, wnd, signal) {
  const c0 = Math.max(0, wnd[0]), r0 = Math.max(0, wnd[1]);
  const c1 = Math.min(lv.W, wnd[2]), r1 = Math.min(lv.H, wnd[3]);
  if (c1 <= c0 || r1 <= r0) return () => undefined;
  const tx0 = Math.floor(c0 / lv.tw), tx1 = Math.floor((c1 - 1) / lv.tw);
  const ty0 = Math.floor(r0 / lv.th), ty1 = Math.floor((r1 - 1) / lv.th);
  const ntx = tx1 - tx0 + 1, nty = ty1 - ty0 + 1;
  if (ntx * nty > DEM_MOSAIC_MAX_TILES) {
    console.warn(`[dem] janela pede ${ntx * nty} tiles (> ${DEM_MOSAIC_MAX_TILES}) — pulando esta fonte`);
    return null;
  }
  const tiles = new Array(ntx * nty);
  const jobs = [];
  for (let ty = ty0; ty <= ty1; ty++) {
    for (let tx = tx0; tx <= tx1; tx++) {
      const slot = (ty - ty0) * ntx + (tx - tx0);
      jobs.push(demTile(h, lv, tx, ty, signal).then((t) => { tiles[slot] = t; }));
    }
  }
  await Promise.all(jobs);
  const { W, H, tw, th } = lv;
  return (c, r) => {
    if (c < 0 || r < 0 || c >= W || r >= H) return undefined;
    const tx = Math.floor(c / tw) - tx0, ty = Math.floor(r / th) - ty0;
    if (tx < 0 || ty < 0 || tx >= ntx || ty >= nty) return undefined;
    const t = tiles[ty * ntx + tx];
    return t.data[(r - t.y0) * t.w + (c - t.x0)];
  };
}

// Mosaico de elevação a partir de um DEM de COG único (SP ou custom),
// reamostrado pra MESMA grade do FABDEM (A = FABDEM_ARCSEC) — assim o Dijkstra
// e o índice seed/goal seguem idênticos, independente da fonte. Lê o OVERVIEW
// mais grosso que ainda é ≤ a grade (no DEM de SP o IFD2, ~21 m, AVERAGE) e
// amostra o pixel que CONTÉM o centro de cada célula (floor — com o round de
// antes o erro de meia célula era 10 m nesse nível). Antes lia o IFD0 (~5 m)
// sobre a bbox inteira: 16× os pixels, 10–45 MB por trecho. Retorna null se a
// bbox não couber inteira na extensão do DEM (aí o chamador cai pro FABDEM,
// evitando buracos).
async function loadDemHandleMosaic(t, bb, signal) {
  if (!t) return null;
  // Só usa este DEM se a bbox do segmento cabe INTEIRA na extensão dele —
  // senão devolve null e o caller cai pra próxima fonte (sem costurar bordas).
  if (!(withinSampaDem(t.bounds, bb.north, bb.west) &&
        withinSampaDem(t.bounds, bb.south, bb.east))) return null;
  const A = FABDEM_ARCSEC;
  const W = Math.round((bb.east  - bb.west)  / A);
  const H = Math.round((bb.north - bb.south) / A);
  if (!W || !H) return null;
  if (W * H > DEM_MOSAIC_MAX_CELLS) throw new Error('área grande demais para o mosaico de relevo');
  let lv = t.level0;
  try {
    for (const L of await demLevels(t)) {
      if (Math.abs(L.rX) <= A * 1.0001 && Math.abs(L.rY) <= A * 1.0001 && Math.abs(L.rX) > Math.abs(lv.rX)) lv = L;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    console.warn(`[dem] overviews indisponíveis, lendo a resolução cheia: ${e.message}`);
  }
  const [oX, oY] = t.origin;
  const colPx = new Int32Array(W), rowPx = new Int32Array(H);
  for (let mc = 0; mc < W; mc++) {
    const c = Math.floor((bb.west + (mc + 0.5) * A - oX) / lv.rX);
    colPx[mc] = c < 0 ? 0 : c >= lv.W ? lv.W - 1 : c;
  }
  for (let mr = 0; mr < H; mr++) {
    const r = Math.floor((bb.north - (mr + 0.5) * A - oY) / lv.rY);
    rowPx[mr] = r < 0 ? 0 : r >= lv.H ? lv.H - 1 : r;
  }
  let px;
  try {
    px = await demWindowReader(t, lv, [colPx[0], rowPx[0], colPx[W - 1] + 1, rowPx[H - 1] + 1], signal);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    console.warn(`[dem] mosaico falhou: ${e.message}`);
    return null;
  }
  if (!px) return null;
  const height = new Float32Array(W * H);
  const mask   = new Uint8Array(W * H);
  height.fill(NaN);
  for (let mr = 0; mr < H; mr++) {
    const r = rowPx[mr];
    for (let mc = 0; mc < W; mc++) {
      const v = px(colPx[mc], r);
      if (v !== undefined && Number.isFinite(v) && (t.nodata == null || v !== t.nodata)) {
        const idx = mr * W + mc;
        height[idx] = v;
        mask[idx]   = 1;
      }
    }
  }
  return { height, mask, H, W };
}
async function loadSampaDemMosaic(bb, signal) { return loadDemHandleMosaic(await openSampaDem(), bb, signal); }
async function loadCustomDemMosaic(bb, signal) { return loadDemHandleMosaic(_customDem, bb, signal); }

// Tratamento σ do mapa (Entry 74 do bicycling-energy-model): suavização
// Gaussiana do mosaico DEM antes do roteamento por energia. CÓPIA MANTIDA À
// MÃO do smoothHeightsInPlace do sampasimu (app.js; test-dem-smoothing.mjs
// de lá trava a transformação — validada pelo harness da Entry 20): Gaussiana
// sequencial por eixo, normalizada pela máscara, truncada em 3σ, σ_px por
// eixo a partir do passo em metros, in place. Só o roteamento chama (ver
// energyRoute) — a Câmera Topográfica lê o mosaico cru. Não trocar por um
// blur genérico: as escolhas de σ do estudo só valem pra ESTA transformação.
function smoothHeightsInPlace(height, mask, H, W, dxM, dyM, sigmaM) {
  if (!(sigmaM > 0)) return;
  const passes = [
    { sigPx: sigmaM / dxM, horizontal: true },
    { sigPx: sigmaM / dyM, horizontal: false },
  ];
  for (const p of passes) {
    const R = Math.ceil(3 * p.sigPx);
    if (!(R >= 1)) continue;
    const w = new Float64Array(R + 1);
    for (let k = 0; k <= R; k++) w[k] = Math.exp(-(k * k) / (2 * p.sigPx * p.sigPx));
    if (p.horizontal) {
      const buf = new Float64Array(W);
      for (let r = 0; r < H; r++) {
        const base = r * W;
        for (let c = 0; c < W; c++) {
          const idx = base + c;
          if (!mask[idx]) continue;
          let num = w[0] * height[idx], den = w[0];
          for (let k = 1; k <= R; k++) {
            const a = c - k, b = c + k;
            if (a >= 0 && mask[base + a]) { num += w[k] * height[base + a]; den += w[k]; }
            if (b < W && mask[base + b]) { num += w[k] * height[base + b]; den += w[k]; }
          }
          buf[c] = num / den;
        }
        for (let c = 0; c < W; c++) if (mask[base + c]) height[base + c] = buf[c];
      }
    } else {
      // Vertical pass, row-major streaming: for output row r, accumulate the
      // (2R+1) source rows r±k sequentially into num/den, then defer the
      // write by R rows via a ring buffer (source rows must stay unmodified
      // while they can still appear in a later output row's window).
      const num = new Float64Array(W), den = new Float64Array(W);
      const ring = []; // { row, vals: Float64Array }
      const flushRow = (entry) => {
        const base = entry.row * W;
        for (let c = 0; c < W; c++) if (mask[base + c]) height[base + c] = entry.vals[c];
      };
      for (let r = 0; r < H; r++) {
        num.fill(0); den.fill(0);
        const k0 = Math.max(0, r - R), k1 = Math.min(H - 1, r + R);
        for (let rr = k0; rr <= k1; rr++) {
          const wk = w[Math.abs(rr - r)], base = rr * W;
          for (let c = 0; c < W; c++) {
            if (mask[base + c]) { num[c] += wk * height[base + c]; den[c] += wk; }
          }
        }
        const vals = new Float64Array(W);
        const base = r * W;
        for (let c = 0; c < W; c++) vals[c] = mask[base + c] ? num[c] / den[c] : height[base + c];
        ring.push({ row: r, vals });
        // Flush rows whose window can no longer include any unwritten source row.
        while (ring.length && ring[0].row <= r - R) flushRow(ring.shift());
      }
      while (ring.length) flushRow(ring.shift());
    }
  }
}

// Escolhe a fonte do mosaico: DEM custom (se carregado e a bbox cabe nele) →
// DEM de SP (se ligado) → FABDEM. Cada fonte só vale onde cobre a bbox inteira.
// `signal` aborta as leituras de tile em voo (trecho superado — ver energyRoute).
async function loadDemMosaic(bb, signal) {
  if (_customDem) {
    const custom = await loadCustomDemMosaic(bb, signal);
    if (custom) return custom;
  }
  if (params.useSampaDem) {
    const sampa = await loadSampaDemMosaic(bb, signal);
    if (sampa) return sampa;
  }
  return loadFabdemMosaic(bb, signal);
}

// Bresenham: pinta (r0,c0)→(r1,c1) na máscara.
function rasterizeLineToMask(mask, W, H, r0, c0, r1, c1) {
  let r = r0, c = c0;
  const dr = Math.abs(r1 - r0), dc = Math.abs(c1 - c0);
  const sr = r0 < r1 ? 1 : -1;
  const sc = c0 < c1 ? 1 : -1;
  let err = dc - dr;
  while (true) {
    if (r >= 0 && r < H && c >= 0 && c < W) mask[r * W + c] = 1;
    if (r === r1 && c === c1) break;
    const e2 = err * 2;
    if (e2 > -dr) { err -= dr; c += sc; }
    if (e2 <  dc) { err += dc; r += sr; }
  }
}

// Constrói a máscara binária do viário (1-célula de largura ≈ 30 m, a
// resolução do FABDEM). Sem dilatação — o caminho fica preso aos eixos
// das vias. O carimbo 3×3 ao redor de seed/goal acontece DEPOIS, em
// energyRoute(), pra garantir que a origem/destino estejam acessíveis
// mesmo que o clique fique a 1 célula do nó OSM mais próximo.
// `lines` são as polilinhas [[lng,lat],…] do viário (queryViarioLines) — as
// mesmas que alimentam o grafo vetorial. Antes vinham do Overpass no formato
// {nodes, ways}; agora a rede é só uma, e este raster é o fallback dela.
function rasterizeRoads(lines, bb, H, W, A) {
  const mask = new Uint8Array(W * H);
  for (const line of lines) {
    let prev = null;
    for (const pt of line) {
      const r = Math.round((bb.north - pt[1]) / A);
      const c = Math.round((pt[0] - bb.west) / A);
      if (prev) rasterizeLineToMask(mask, W, H, prev[0], prev[1], r, c);
      prev = [r, c];
    }
  }
  return mask;
}

// ─── Rede viária vetorial (FlatGeobuf da América do Sul) ────────────────────
// FlatGeobuf do viário (OSM highway= com bridge/tunnel/layer) hospedado junto
// dos DEMs — cobre a AMÉRICA DO SUL inteira. O índice espacial do FGB (packed
// Hilbert R-tree) permite buscar SÓ OS BYTES da bbox via HTTP Range — nada de
// baixar o arquivo inteiro (o antigo gpkg de SP, ~125 MB, era baixado inteiro
// e consultado via sql.js). No "Menor energia pelo viário" é FALLBACK do grafo
// pré-cozido (VIARIO_GRAPH_URL abaixo); segue sendo a fonte PRIMÁRIA do modo
// terreno (água + corredores + portais de ponte/túnel). Gerado por
// scripts/build-viario.py. sql.js/proj4 ficam SÓ pra rede custom em .gpkg.
const VIARIO_FGB_URL       = 'https://fabdem.pedalhidrografi.co/viario/south-america-viario.fgb';
const WATER_AREAS_FGB_URL  = 'https://fabdem.pedalhidrografi.co/viario/south-america-water-areas.fgb';
const WATER_RIVERS_FGB_URL = 'https://fabdem.pedalhidrografi.co/viario/south-america-water-rivers.fgb';
const SQLJS_BASE = 'https://cdn.jsdelivr.net/npm/sql.js@1.10.3/dist/';
const PROJ4_URL  = 'https://cdn.jsdelivr.net/npm/proj4@2.9.0/dist/proj4.js';

// flatgeobuf (vendorado em lib/): deserialize(url, rect) → async generator de
// Features GeoJSON, buscando por range request; deserialize(Uint8Array) idem
// pra arquivo local (rede custom .fgb).
let _flatgeobufPromise = null;
async function ensureFlatgeobuf() {
  if (!_flatgeobufPromise) {
    _flatgeobufPromise = (async () => {
      if (!window.flatgeobuf) await loadScript('./lib/flatgeobuf-geojson.min.js');
      return window.flatgeobuf;
    })();
    _flatgeobufPromise.catch(() => { _flatgeobufPromise = null; });
  }
  return _flatgeobufPromise;
}

// Cache LRU das consultas FGB por (url, bbox arredondada), já PARSEADAS: o
// cache de blocos do SW (sw.js) poupa a rede, mas cada consulta ainda refaria
// o parse — este absorve a consulta repetida da mesma bbox (água do modo
// terreno, viário do fallback do "pelo viário", rotas re-traçadas). Com
// orçamento em BYTES (estimado pelos vértices), não só em entradas: uma bbox
// de viário são dezenas de MB de GeoJSON, e 10 delas passavam de 200 MB. O
// modo terreno não guarda mais o viário aqui (ver viarioRoadProducts); o
// cache é solto quando o editor fecha/fica ocioso (releaseRoutingMemory).
const _fgbCache = new Map();   // chave → { feats, bytes }
let _fgbCacheBytes = 0;
const FGB_CACHE_MAX = 10;
function fgbCacheBudget() { return (isCoarsePointer() ? 32 : 128) * 1024 * 1024; }
// ~56 B por vértice ([x,y] num array JS) + ~200 B por feição (objeto,
// properties, geometry) — ordem de grandeza medida no heap do Chrome.
const FGB_BYTES_PER_VERTEX = 56, FGB_BYTES_PER_FEATURE = 200;

function geomVertexCount(g) {
  if (!g || !g.coordinates) return 0;
  const c = g.coordinates;
  switch (g.type) {
    case 'Point': return 1;
    case 'LineString': case 'MultiPoint': return c.length;
    case 'MultiLineString': case 'Polygon': { let n = 0; for (const p of c) n += p.length; return n; }
    case 'MultiPolygon': { let n = 0; for (const poly of c) for (const r of poly) n += r.length; return n; }
    default: return 0;
  }
}

function fgbCachePut(key, feats, bytes) {
  const budget = fgbCacheBudget();
  if (bytes > budget / 2) return;   // grande demais pra valer a pena segurar
  _fgbCache.set(key, { feats, bytes });
  _fgbCacheBytes += bytes;
  for (const [k, v] of _fgbCache) {
    if (_fgbCacheBytes <= budget && _fgbCache.size <= FGB_CACHE_MAX) break;
    if (k === key) continue;
    _fgbCache.delete(k);
    _fgbCacheBytes -= v.bytes;
  }
}

function fgbCancelError() { return new DOMException('consulta FGB cancelada', 'AbortError'); }

// Cancelamento DE VERDADE dos range requests. O flatgeobuf 4.4 não aceita
// AbortSignal e, depois de percorrer o índice, pede TODOS os lotes de feições
// da bbox de uma vez (Repeater.merge, um GET por lote) — sair do for-await
// parava o parse, mas os bytes já pedidos continuavam chegando (medido: os
// ~3 MB inteiros da hidrografia de um z10 baixados DEPOIS de desligar a
// camada), e o return() do gerador ainda esperava esses downloads acabarem. O
// cliente HTTP dele chama o fetch GLOBAL com os headers que o deserialize
// recebe (5º argumento): um header-marcador liga cada range request à sua
// consulta, e este gancho troca o marcador pelo AbortSignal dela. O marcador
// sai ANTES do request ir pra rede — o que o servidor/SW vê não muda (sem
// header extra, sem preflight de CORS). Qualquer outro fetch passa direto.
const FGB_QUERY_HEADER = 'x-phidro-fgb-query';
const _fgbQuerySignals = new Map();   // id da consulta → AbortSignal
let _fgbQuerySeq = 0;
function installFgbFetchAbort() {
  if (window.__phidroFgbFetchAbort) return;
  window.__phidroFgbFetchAbort = true;
  const orig = window.fetch;
  window.fetch = function (input, init) {
    const h = init && init.headers;
    if (h instanceof Headers && h.has(FGB_QUERY_HEADER)) {
      const signal = _fgbQuerySignals.get(h.get(FGB_QUERY_HEADER));
      const headers = new Headers(h);
      headers.delete(FGB_QUERY_HEADER);
      init = { ...init, headers };
      if (signal) init.signal = signal;
    }
    return orig.call(window, input, init);
  };
}

// Devolve a vez pro event loop (uma macrotarefa). O gerador do flatgeobuf
// entrega um LOTE inteiro de feições em microtarefas encadeadas — dezenas de
// milhares de feições parseadas sem o navegador desenhar nem responder a toque
// (medido: blocos de ~2 s com CPU×4 num trecho de 9 km). MessageChannel e não
// setTimeout: aba em segundo plano estica o setTimeout pra ≥1 s.
function yieldToEventLoop() {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    ch.port1.onmessage = () => { ch.port1.close(); resolve(); };
    ch.port2.postMessage(null);
  });
}
const FGB_YIELD_EVERY_MS = 40;

// Itera as feições do FGB na bbox (range requests), chamando onFeature(f) —
// que devolve false pra parar (teto). Parar (teto, `isStale()`, `signal`,
// timeout) ABORTA os range requests da consulta ainda em voo (ver
// installFgbFetchAbort) e sai do for-await; cancelado rejeita com AbortError
// (quem chamou não usa resultado parcial). `isStale()` é conferido a cada
// feição e, enquanto nenhuma chega (a travessia do índice, os lotes em voo),
// a cada 250 ms. O timeout é de INATIVIDADE — VIARIO_FETCH_TIMEOUT_MS sem
// nenhuma feição: uma bbox grande num 4G lento pode passar disso no total sem
// estar travada.
async function forEachFgbFeature(url, bb, onFeature, { isStale = null, signal = null } = {}) {
  const stale = () => (signal && signal.aborted) || (isStale && isStale());
  if (stale()) throw fgbCancelError();
  const fgb = await ensureFlatgeobuf();
  if (stale()) throw fgbCancelError();
  installFgbFetchAbort();
  const rect = { minX: bb.west, minY: bb.south, maxX: bb.east, maxY: bb.north };
  const ctrl = new AbortController();
  const qid = String(++_fgbQuerySeq);
  _fgbQuerySignals.set(qid, ctrl.signal);
  let timer = null, poll = null, expired = false, cancelled = false, stopping = false, fail = null;
  let lastFeature = performance.now();
  const timeout = new Promise((_, rej) => { fail = rej; });
  // Aborta ANTES de sair do laço: o return() do gerador espera os lotes em voo.
  const stop = () => { stopping = true; ctrl.abort(); };
  // Um temporizador só, que se reagenda pelo tempo que falta — rearmar um
  // setTimeout por feição custava ~150 ms num trecho de 56 mil vias.
  const check = () => {
    const idle = performance.now() - lastFeature;
    if (idle >= VIARIO_FETCH_TIMEOUT_MS) { expired = true; stop(); fail(new Error('timeout FGB')); }
    else timer = setTimeout(check, VIARIO_FETCH_TIMEOUT_MS - idle);
  };
  const loop = (async () => {
    let slice = lastFeature;
    try {
      for await (const f of fgb.deserialize(url, rect, undefined, false, { [FGB_QUERY_HEADER]: qid })) {
        if (expired || stopping) break;
        if (stale()) { cancelled = true; stop(); break; }
        const now = performance.now();
        lastFeature = now;
        if (onFeature(f) === false) { stop(); break; }
        // A cada ~40 ms de parse, uma pausa pro navegador (ver yieldToEventLoop).
        if (now - slice > FGB_YIELD_EVERY_MS) {
          await yieldToEventLoop();
          slice = lastFeature = performance.now();
          if (expired || stopping) break;
          if (stale()) { cancelled = true; stop(); break; }
        }
      }
    } catch (e) {
      // O abort que NÓS demos rejeita os ranges em voo, e o erro pode vazar
      // pelo gerador (na travessia do índice) ou pelo return() dele — não é falha.
      if (!stopping) throw e;
    }
  })();
  // Se o timeout ganhou, um erro tardio do laço não fica órfão; e o marcador só
  // sai do mapa quando o gerador acabou de vez (um range pedido depois do abort
  // ainda pega o sinal já abortado).
  loop.catch(() => {}).then(() => _fgbQuerySignals.delete(qid));
  timer = setTimeout(check, VIARIO_FETCH_TIMEOUT_MS);
  if (isStale || signal) poll = setInterval(() => { if (!stopping && stale()) { cancelled = true; stop(); } }, 250);
  try {
    await Promise.race([loop, timeout]);
  } finally {
    clearTimeout(timer);
    if (poll) clearInterval(poll);
  }
  if (cancelled) throw fgbCancelError();
}

// `useCache=false` pras CAMADAS DE MAPA (Morros e Águas / Cicloinfra): elas
// reconsultam a cada pan, então cada viewport viraria uma entrada nova e o LRU
// acabaria segurando viewports inteiras de feições na memória — dezenas de
// milhares de linhas cada. Elas redesenham do zero de qualquer jeito, e os
// BYTES já ficam no cache de blocos do SW. `opts`: {isStale, signal} cortam o
// download (AbortError); `maxParts` é o teto de feições guardadas (o array
// volta com `.capped = true`, e resultado cortado não entra no cache);
// `keep(props)` descarta na hora o que não vai ser desenhado.
async function streamFgbFeatures(url, bb, useCache = true, { isStale = null, signal = null, maxParts = Infinity, keep = null } = {}) {
  const key = `${url}|${bb.west.toFixed(4)},${bb.south.toFixed(4)},${bb.east.toFixed(4)},${bb.north.toFixed(4)}`;
  const hit = useCache && _fgbCache.get(key);
  if (hit) {
    _fgbCache.delete(key); _fgbCache.set(key, hit);   // refresca a posição LRU
    touchRoutingMemory();
    return hit.feats;
  }
  const feats = [];
  let verts = 0, capped = false;
  await forEachFgbFeature(url, bb, (f) => {
    if (keep && !keep(f.properties || {})) return true;
    feats.push(f);
    verts += geomVertexCount(f.geometry);
    if (feats.length >= maxParts) { capped = true; return false; }
    return true;
  }, { isStale, signal });
  if (capped) feats.capped = true;
  else if (useCache) {
    fgbCachePut(key, feats, verts * FGB_BYTES_PER_VERTEX + feats.length * FGB_BYTES_PER_FEATURE);
    touchRoutingMemory();
  }
  return feats;
}

// Irmã da streamFgbFeatures pras camadas densas (o viário): em vez de juntar
// feições GeoJSON, projeta cada vértice (mercX/mercY) direto em Float64Arrays
// enquanto o FGB ainda está chegando — a feição vira lixo na hora, e o pico de
// memória fica no tamanho dos vértices. Os vértices vão em PEDAÇOS de até
// PACKED_CHUNK_VERTS (1 MB cada), não num array que dobra e depois é copiado
// inteiro (eram 2–3 cópias do maior array no pico); cada pedaço guarda a caixa
// das suas linhas — como o FGB entrega em ordem Hilbert, um pedaço é uma região
// compacta e o PackedLinesLayer pula os que estão fora da tela. Devolve
// {chunks: [{xy, starts, parts, box}], parts, capped}: no pedaço, a linha p
// ocupa os vértices [starts[p], starts[p+1]) de xy (x,y intercalados). Sem LRU
// (camada de mapa, ver acima). `isStale()` (um pan mais novo já saiu), o teto
// `maxParts` ou o timeout cortam o DOWNLOAD, não só o resultado — no zoom 12
// são dezenas de MB que não devem continuar baixando à toa.
const PACKED_CHUNK_VERTS = 1 << 16;
async function streamFgbPackedLines(url, bb, { maxParts = Infinity, isStale = null, tol = 0 } = {}) {
  const chunks = [];
  let cur = null, parts = 0, capped = false;
  const addLine = (coords) => {
    if (!Array.isArray(coords) || coords.length < 2) return;
    const n = coords.length;
    if (!cur || cur.nv + n > cur.xy.length / 2) {
      cur = { xy: new Float64Array(Math.max(PACKED_CHUNK_VERTS, n) * 2), starts: new Uint32Array(1024),
        parts: 0, nv: 0, box: [Infinity, Infinity, -Infinity, -Infinity] };
      chunks.push(cur);
    }
    if (cur.parts + 2 > cur.starts.length) {   // +1 da sentinela do fim
      const grown = new Uint32Array(cur.starts.length * 2);
      grown.set(cur.starts); cur.starts = grown;
    }
    cur.starts[cur.parts++] = cur.nv;
    const xy = cur.xy, box = cur.box;
    let k = cur.nv * 2, lx = 0, ly = 0;
    for (let i = 0; i < n; i++) {
      const x = mercX(coords[i][0]), y = mercY(coords[i][1]);
      // Afinação (zoom afastado): pula o vértice a menos de `tol` do último
      // guardado; as duas pontas sempre ficam.
      if (i && i < n - 1 && Math.abs(x - lx) < tol && Math.abs(y - ly) < tol) continue;
      lx = x; ly = y;
      xy[k++] = x; xy[k++] = y;
      if (x < box[0]) box[0] = x;
      if (y < box[1]) box[1] = y;
      if (x > box[2]) box[2] = x;
      if (y > box[3]) box[3] = y;
    }
    cur.nv = k / 2;
    parts++;
  };
  await forEachFgbFeature(url, bb, (f) => {
    const g = f.geometry;
    if (!g) return true;
    if (g.type === 'LineString') addLine(g.coordinates);
    else if (g.type === 'MultiLineString') g.coordinates.forEach(addLine);
    if (parts >= maxParts) { capped = true; return false; }
    return true;
  }, { isStale });
  for (const ch of chunks) {
    ch.starts[ch.parts] = ch.nv;               // sentinela
    // Só o último pedaço tem folga grande; devolve ela (os outros saem cheios).
    if (ch === cur && ch.nv * 2 < ch.xy.length * 0.75) ch.xy = ch.xy.slice(0, ch.nv * 2);
  }
  return { chunks, parts, capped };
}

// Produtos do viário que o modo TERRENO usa — sem guardar as feições: a
// máscara raster das vias (corredores passáveis sobre a água) e a lista de
// tabuleiros de ponte/túnel (portais), [lng0, lat0, lng1, lat1, compr. m] das
// pontas. Antes o terreno parseava e prendia o viário inteiro da bbox num LRU
// (dezenas de MB por trecho, ~120–200 MB depois de uns trechos) só pra isto.
// Um cache pequeno de produtos por bbox evita reler/reparsear no re-roteamento
// do mesmo trecho.
const _roadProductsCache = new Map();   // bbox → { road, decks, bytes }
const ROAD_PRODUCTS_MAX = 4;

function newRoadProducts(bb, W, H, A) {
  const road = new Uint8Array(W * H), decks = [];
  const toG = (lng, lat) => [(lng - bb.west) / A, (bb.north - lat) / A];
  const M = 111320;
  // Uma linha [[lng,lat],…] (com o recorte de bbox e a regra de tabuleiro de
  // queryGeojsonLines) → pinta a máscara e, se for tabuleiro, anota o portal.
  const addLine = (coords, isDeck) => {
    if (!Array.isArray(coords) || coords.length < 2) return;
    let loX = Infinity, hiX = -Infinity, loY = Infinity, hiY = -Infinity;
    for (const c of coords) {
      const x = c[0], y = c[1];
      if (x < loX) loX = x; if (x > hiX) hiX = x;
      if (y < loY) loY = y; if (y > hiY) hiY = y;
    }
    if (hiX < bb.west || loX > bb.east || hiY < bb.south || loY > bb.north) return;
    rasterSupercover(coords.map((p) => toG(p[0], p[1])), road, W, H);
    if (!isDeck) return;
    let len = 0;
    for (let i = 1; i < coords.length; i++) {
      const dLat = (coords[i][1] - coords[i - 1][1]) * M;
      const dLng = (coords[i][0] - coords[i - 1][0]) * M * Math.cos((coords[i][1] + coords[i - 1][1]) / 2 * Math.PI / 180);
      len += Math.hypot(dLat, dLng);
    }
    const a = coords[0], b = coords[coords.length - 1];
    decks.push([a[0], a[1], b[0], b[1], len]);
  };
  return { road, decks, addLine };
}

// A partir de linhas já em mãos (o "pelo viário", que acabou de consultar o FGB).
function roadProductsFromLines(lines, meta, bb, W, H, A) {
  const p = newRoadProducts(bb, W, H, A);
  for (let i = 0; i < lines.length; i++) p.addLine(lines[i], !!(meta && meta[i] && meta[i].deck));
  return { road: p.road, decks: p.decks };
}

// Lendo o FGB do viário direto pros produtos (terreno).
async function viarioRoadProducts(bb, W, H, A, { signal = null } = {}) {
  const key = `${bb.west.toFixed(5)},${bb.south.toFixed(5)},${bb.east.toFixed(5)},${bb.north.toFixed(5)}|${W}x${H}`;
  const hit = _roadProductsCache.get(key);
  if (hit) {
    _roadProductsCache.delete(key); _roadProductsCache.set(key, hit);
    touchRoutingMemory();
    return hit;
  }
  const t0 = performance.now();
  const p = newRoadProducts(bb, W, H, A);
  let nFeat = 0;
  await forEachFgbFeature(VIARIO_FGB_URL, bb, (f) => {
    const g = f.geometry;
    if (!g) return true;
    nFeat++;
    const props = f.properties || {};
    const deck = (props.bridge && props.bridge !== 'no') || props.tunnel === 'yes';
    if (g.type === 'LineString') p.addLine(g.coordinates, deck);
    else if (g.type === 'MultiLineString') for (const ln of g.coordinates) p.addLine(ln, deck);
    return true;
  }, { signal });
  const out = { road: p.road, decks: p.decks, bytes: p.road.byteLength + p.decks.length * 64 };
  _roadProductsCache.set(key, out);
  while (_roadProductsCache.size > ROAD_PRODUCTS_MAX) _roadProductsCache.delete(_roadProductsCache.keys().next().value);
  touchRoutingMemory();
  console.info(`[viario] FGB → máscara+portais ${(performance.now() - t0).toFixed(0)} ms · ` +
    `${nFeat} feições (${p.decks.length} tabuleiros), sem guardar as feições`);
  return out;
}

let _sqlJsPromise = null;
async function ensureSqlJs() {
  if (!_sqlJsPromise) {
    _sqlJsPromise = (async () => {
      if (typeof window.initSqlJs !== 'function') await loadScript(SQLJS_BASE + 'sql-wasm.js');
      return window.initSqlJs({ locateFile: (f) => SQLJS_BASE + f });
    })();
    _sqlJsPromise.catch(() => { _sqlJsPromise = null; });
  }
  return _sqlJsPromise;
}
let _proj4Promise = null;
async function ensureProj4() {
  if (!_proj4Promise) {
    _proj4Promise = (async () => {
      if (!window.proj4) await loadScript(PROJ4_URL);
      return window.proj4;
    })();
    _proj4Promise.catch(() => { _proj4Promise = null; });
  }
  return _proj4Promise;
}

// Decodifica blob StandardGeoPackageBinary → array de linhas ([x,y][]),
// ou null quando a geometria não é (Multi)LineString. Layout do header
// conforme OGC GeoPackage 1.4 §2.1.3.
function parseGpkgGeom(blob) {
  if (!(blob instanceof Uint8Array) || blob.length < 8) return null;
  if (blob[0] !== 0x47 || blob[1] !== 0x50) return null; // "GP"
  const flags = blob[3];
  const envelopeType = (flags >> 1) & 0x07;
  const envBytes = [0, 32, 48, 48, 64, 0, 0, 0][envelopeType] || 0;
  const wkbStart = 8 + envBytes;
  if (blob.length < wkbStart + 9) return null;
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  return parseWKB(view, wkbStart);
}
// Tipo WKB → tipo-base 2-D + stride por vértice. Cobre as duas codificações
// de dimensão: ISO/OGC (1002 = LineString Z, padrão do QGIS p/ fontes 3-D) e
// EWKB (bits 0x80000000 Z / 0x40000000 M).
function wkbTypeInfo(t) {
  const code = t & 0x0fffffff;
  const base = code % 1000;
  const isoDim = Math.floor(code / 1000) | 0;
  const hasZ = (t & 0x80000000) !== 0 || isoDim === 1 || isoDim === 3;
  const hasM = (t & 0x40000000) !== 0 || isoDim === 2 || isoDim === 3;
  return { base, stride: 16 + (hasZ ? 8 : 0) + (hasM ? 8 : 0) };
}
function parseWKB(view, off) {
  const le = view.getUint8(off) === 1; off += 1;
  const t = view.getUint32(off, le);   off += 4;
  const { base: baseType, stride } = wkbTypeInfo(t);
  if (baseType === 2) { // LineString
    const n = view.getUint32(off, le); off += 4;
    const out = new Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = [view.getFloat64(off, le), view.getFloat64(off + 8, le)];
      off += stride;
    }
    return [out];
  }
  if (baseType === 5) { // MultiLineString — cada filho repete o header
    const k = view.getUint32(off, le); off += 4;
    const lines = [];
    for (let j = 0; j < k; j++) {
      const subLE = view.getUint8(off) === 1; off += 1;
      const subT = view.getUint32(off, subLE); off += 4;
      const { base: subBase, stride: subStride } = wkbTypeInfo(subT);
      if (subBase !== 2) return null;
      const n = view.getUint32(off, subLE); off += 4;
      const ln = new Array(n);
      for (let i = 0; i < n; i++) {
        ln[i] = [view.getFloat64(off, subLE), view.getFloat64(off + 8, subLE)];
        off += subStride;
      }
      lines.push(ln);
    }
    return lines;
  }
  return null;
}

// Timeout de INATIVIDADE das consultas FGB (sem nenhuma feição por este tempo
// → desiste; ver forEachFgbFeature). O grafo pré-cozido tem o seu
// (VIARIO_GRAPH_STALL_MS).
const VIARIO_FETCH_TIMEOUT_MS = 60000;

// Abre um GeoPackage (bytes já em memória) num handle de viário reusável pelas
// consultas — descobre a camada de linhas, resolve o CRS (reprojeção proj4
// quando não é WGS84) e quais tags de tabuleiro existem. Só usado pela REDE
// CUSTOM em .gpkg (o viário remoto migrou pra FlatGeobuf); uma camada `water`
// que exista num gpkg custom é ignorada. Quando a fonte é WGS84 o caminho
// comum NÃO carrega proj4 nem reprojeta vértice a vértice — os transformadores
// `toWgs`/`fromWgs` viram identidade. O parser de geometria é o
// `parseGpkgGeom` acima.
async function buildViarioSrc(SQL, bytes) {
  const db = new SQL.Database(bytes);
  try {
  const gc = db.exec('SELECT table_name, column_name, srs_id FROM gpkg_geometry_columns');
  if (!gc.length || !gc[0].values.length) throw new Error('gpkg sem gpkg_geometry_columns');
  // Pode haver 2+ camadas (ex.: `water` num gpkg antigo) — fica a 1ª de linhas.
  let vRow = null;
  for (const r of gc[0].values) { if (r[0] !== 'water' && !vRow) vRow = r; }
  if (!vRow) vRow = gc[0].values[0];
  const tableName = vRow[0];
  const geomCol   = vRow[1] || 'geom';
  const srsId     = vRow[2];
  const isSrcWgs = srsId === 4326 || srsId === 0 || srsId === -1;
  let toWgs = (xy) => xy;     // fonte → [lng,lat]   (vértices)
  let fromWgs = (xy) => xy;   // [lng,lat] → fonte   (cantos da bbox)
  if (!isSrcWgs) {
    const proj4 = await ensureProj4();
    const srsRes = db.exec(`SELECT definition FROM gpkg_spatial_ref_sys WHERE srs_id = ${srsId}`);
    if (!srsRes.length || !srsRes[0].values[0][0]) throw new Error(`SRS ${srsId} sem definição`);
    proj4.defs(`EPSG:${srsId}`, srsRes[0].values[0][0]);
    const tr = proj4('EPSG:4326', `EPSG:${srsId}`);  // transformador reusável
    toWgs = (xy) => tr.inverse(xy);
    fromWgs = (xy) => tr.forward(xy);
  }
  // Tags de ponte/túnel/nível pro achatamento do tabuleiro no roteamento.
  // Esquemas variam: colunas dedicadas (bridge/tunnel/layer) OU um hstore
  // `other_tags` (export do osmium/QGIS). Lemos as que existirem; se nenhuma,
  // o grafo roteia sem achatamento (e o FGB do viário vira a fonte das tags,
  // por proximidade — ver fetchViarioDecksForBbox/markDecksByProximity).
  let tagCols = [];
  try {
    const ti = db.exec(`PRAGMA table_info("${tableName}")`);
    const allCols = ti.length ? ti[0].values.map((r) => r[1]) : [];
    tagCols = ['bridge', 'tunnel', 'layer', 'name', 'other_tags'].filter((c) => allCols.includes(c));
  } catch { /* sem tags = sem achatamento */ }
  return { db, tableName, geomCol, isSrcWgs, toWgs, fromWgs, tagCols };
  } catch (e) {
    try { db.close(); } catch { /* já fechado */ }   // não vaza o handle WASM na falha
    throw e;
  }
}

// ─── Grafo pré-cozido do viário (sampa-viario-graph.bin) ─────────────────────
// Fonte PRIMÁRIA do "Menor energia pelo viário": o grafo já montado no bake
// (scripts/build-viario.py --graph) com as elevações amostradas POR NÓ (DEM de
// SP ~5 m onde cobre, FABDEM no resto) e tabuleiros de ponte/túnel achatados em
// rampa. Zero DEM, zero montagem de grafo por sessão. O FGB do viário
// (streamFgbFeatures acima) segue em uso pro modo TERRENO (água/corredores/
// portais) e como fallback do viário fora da cobertura do grafo (que é SÓ SP —
// o FGB cobre a América do Sul). Formato: ver o bloco "Grafo pré-cozido" no
// script.
//
// O grafo (~4,8 M nós, ~68 MB descomprimido) mora num WORKER
// (lib/viario-graph-worker.js): decode e Dijkstra fora do main thread, buffers
// do tamanho da bbox, buffer cru descartado — e terminar o worker devolve tudo
// (releaseRoutingMemory, quando o editor fecha/fica ocioso). No main thread
// ficou só o DOWNLOAD (pelo service worker — é ele que guarda o arquivo), com
// progresso e timeout de INATIVIDADE: antes um teto de 60 s pro arquivo
// INTEIRO abortava qualquer 4G abaixo de ~4,6 Mbps e cada trecho recomeçava do
// zero. Depois de uma falha, espera VIARIO_GRAPH_RETRY_MS antes de tentar de
// novo (no meio-tempo o trecho cai pro FGB). Não há retomada por Range: o
// arquivo é servido com Content-Encoding gzip, e um pedaço do meio de um gzip
// não se descomprime sozinho.
const VIARIO_GRAPH_URL = 'https://telhas.pedalhidrografi.co/viario/sampa-viario-graph.bin';
// Extensão do grafo = GRAPH_BBOX do scripts/build-viario.py (manter em
// sincronia). O cabeçalho do .bin não a traz, e ela é consultada ANTES de
// baixar: trecho com ponta fora dela vai direto pro FGB, sem os ~34 MB.
const VIARIO_GRAPH_BBOX = { west: -47.419098, south: -24.041109, east: -45.807267, north: -23.088709 };
const VIARIO_GRAPH_STALL_MS = 20 * 1000;       // sem NENHUM byte por 20 s → desiste
const VIARIO_GRAPH_RETRY_MS = 60 * 1000;
const VIARIO_GRAPH_MAX_BYTES = 256 * 1024 * 1024;   // cabeçalho absurdo = arquivo errado

function viarioGraphCovers(a, b) {
  const g = VIARIO_GRAPH_BBOX;
  const inside = (p) => p.lat >= g.south && p.lat <= g.north && p.lng >= g.west && p.lng <= g.east;
  return inside(a) && inside(b);
}

// Custo v2 por aresta — IDÊNTICO ao v2Edge do worker (lib/energy-worker.js),
// ao stepCost do lib/graph-engine.js (que o worker do grafo pré-cozido usa) e
// ao v2_edge do backend Rust do simujaules; manter em sincronia. dist = metros
// de solo, dh = desnível com sinal. Rolamento sempre; arrasto só fora das
// subidas; recuperação na descida ε por grade. Usado pelo grafo do FGB
// (viarioGraphRoute).
function v2EdgeCostFn(cost) {
  return (dist, dh) => {
    if (dh >= 0) {
      const aero = (dh < cost.climbThr * dist) ? cost.aAero * dist : 0;
      return cost.aRoll * dist + aero + cost.beta * dh;
    }
    const ndh = -dh;
    let eps = cost.abRatio * dist / ndh;
    if (eps > 1) eps = 1;
    eps -= cost.epsOffset;
    if (eps < 0) eps = 0;
    const e = cost.aRoll * dist + cost.aAero * dist - eps * cost.beta * ndh;
    return e < 0 ? 0 : e;
  };
}

// Tamanho EXATO do arquivo PHVG a partir do cabeçalho de 24 bytes (seções
// alinhadas a 4 — mesmo layout que o worker decodifica): o download escreve
// direto num buffer desse tamanho (sem o acúmulo + cópia do arrayBuffer()) e o
// progresso é a fração real, não uma estimativa.
function phvgByteLength(head) {
  const dv = new DataView(head.buffer, head.byteOffset, 24);
  if (dv.getUint32(0, true) !== 0x47564850) throw new Error('grafo: magic inválido');   // 'PHVG' LE
  const version = dv.getUint32(4, true);
  if (version !== 1) throw new Error(`grafo: versão ${version} não suportada`);
  const N = dv.getUint32(8, true), NESC = dv.getUint32(12, true), EX = dv.getUint32(16, true);
  let off = 24;
  for (const s of [2 * N, 2 * N, 2 * N, N, 2 * N, 4 * NESC, 4 * NESC, 4 * NESC, 4 * EX, 4 * EX, 2 * EX]) {
    off = Math.ceil(off / 4) * 4 + s;
  }
  if (off > VIARIO_GRAPH_MAX_BYTES) throw new Error('grafo: tamanho inválido no cabeçalho');
  return off;
}

async function downloadViarioGraph() {
  const ctrl = new AbortController();
  let stall = null;
  const arm = () => { clearTimeout(stall); stall = setTimeout(() => ctrl.abort(), VIARIO_GRAPH_STALL_MS); };
  const t0 = performance.now();
  showToast('Baixando o grafo do viário de SP…', 4000);
  arm();
  try {
    const res = await fetch(VIARIO_GRAPH_URL, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`grafo HTTP ${res.status}`);
    // Bytes NA REDE (o .bin vem gzip, ~metade do descomprimido) — só pro rótulo.
    const netBytes = Number(res.headers.get('content-length')) || 0;
    if (!res.body || !res.body.getReader) return await res.arrayBuffer();
    const reader = res.body.getReader();
    const head = new Uint8Array(24);
    let headLen = 0, out = null, total = 0, got = 0, lastToast = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      let chunk = value;
      if (!out) {
        const take = Math.min(24 - headLen, chunk.length);
        head.set(chunk.subarray(0, take), headLen);
        headLen += take;
        if (headLen < 24) continue;
        total = phvgByteLength(head);
        out = new Uint8Array(total);
        out.set(head, 0);
        got = 24;
        chunk = chunk.subarray(take);
      }
      if (got + chunk.length > total) throw new Error('grafo: maior que o cabeçalho diz');
      out.set(chunk, got);
      got += chunk.length;
      const now = performance.now();
      if (now - lastToast > 700) {
        lastToast = now;
        showToast(`Baixando o grafo do viário de SP… ${Math.floor(got * 100 / total)}%` +
          (netBytes ? ` de ${Math.round(netBytes / 1e6)} MB` : ''), 4000);
      }
    }
    if (!out || got !== total) throw new Error('grafo: download incompleto');
    console.info(`[viario] grafo baixado: ${(total / 1e6).toFixed(0)} MB em ${(performance.now() - t0).toFixed(0)} ms`);
    return out.buffer;
  } catch (e) {
    if (ctrl.signal.aborted) throw new Error(`grafo: download parado (${VIARIO_GRAPH_STALL_MS / 1000} s sem dados)`);
    throw e;
  } finally {
    clearTimeout(stall);
  }
}

// Worker do grafo + chamadas correlacionadas por reqId.
let _graphWorker = null;
let _graphLoad = null;          // Promise do grafo carregado no worker atual
let _graphFailUntil = 0;
let _graphReqSeq = 0;
const _graphPending = new Map();   // reqId → { resolve, reject }

function dropGraphWorker(err) {
  if (_graphWorker) { try { _graphWorker.terminate(); } catch { /* já morto */ } }
  _graphWorker = null;
  _graphLoad = null;
  for (const p of _graphPending.values()) p.reject(err);
  _graphPending.clear();
}

function graphCall(msg, transfer = []) {
  if (!_graphWorker) {
    const w = new Worker('./lib/viario-graph-worker.js');
    w.onmessage = (ev) => {
      const m = ev.data || {};
      const p = _graphPending.get(m.reqId);
      if (!p) return;
      _graphPending.delete(m.reqId);
      if (m.kind === 'error') p.reject(new Error(m.message)); else p.resolve(m);
    };
    // Erro não tratado no worker (ou falha ao carregar o script): descarta —
    // o próximo uso recria e recarrega.
    w.onerror = (ev) => {
      if (ev && ev.preventDefault) ev.preventDefault();
      dropGraphWorker(new Error((ev && ev.message) || 'worker do grafo falhou'));
    };
    _graphWorker = w;
  }
  const reqId = ++_graphReqSeq;
  return new Promise((resolve, reject) => {
    _graphPending.set(reqId, { resolve, reject });
    _graphWorker.postMessage({ ...msg, reqId }, transfer);
  });
}

function ensureViarioGraph() {
  if (_graphLoad) return _graphLoad;
  if (Date.now() < _graphFailUntil) {
    return Promise.reject(new Error('grafo do viário indisponível — nova tentativa em instantes'));
  }
  const p = (async () => {
    const buf = await downloadViarioGraph();
    const info = await graphCall({ kind: 'load', buf }, [buf]);   // transfere: o main thread solta os 68 MB
    console.info(`[viario] grafo pré-cozido: ${info.N} nós · ${info.E} arestas dirigidas · ` +
      `decode ${info.ms.toFixed(0)} ms no worker`);
    return info;
  })();
  _graphLoad = p;
  p.catch((e) => {
    if (_graphLoad !== p) return;   // worker solto de propósito (releaseRoutingMemory)
    _graphLoad = null;
    _graphFailUntil = Date.now() + VIARIO_GRAPH_RETRY_MS;
    console.warn('[viario] grafo pré-cozido indisponível:', e.message);
    showToast('Grafo do viário indisponível agora — roteando pelo FGB (mais lento).', 4000);
  });
  return p;
}

// Roteia origem→destino no grafo pré-cozido, restrito à bbox (paridade com o
// grafo por-bbox do FGB). Devolve a polilinha [lat,lng] com .deckFlag e
// .routedEnergyJ, ou null se não há caminho. Sem DEM: as elevações já vêm
// baked por nó. `signal` só desiste de ESPERAR (o download do grafo é de
// todos os trechos e segue).
async function bakedViarioRoute(fromLatLng, toLatLng, bb, signal) {
  _routingInflight++;
  try {
    await withAbort(ensureViarioGraph(), signal);
    const t0 = performance.now();
    const r = await graphCall({
      kind: 'route',
      from: { lat: fromLatLng.lat, lng: fromLatLng.lng },
      to: { lat: toLatLng.lat, lng: toLatLng.lng },
      bb: { west: bb.west, south: bb.south, east: bb.east, north: bb.north },
      cost: readCost(params),
    });
    if (!r.path) {
      console.info(`[viario] grafo pré-cozido: ${r.nAllowed} nós na bbox · sem caminho`);
      return null;
    }
    const n = r.path.length / 2;
    const path = new Array(n), deckFlag = new Array(n);
    for (let i = 0; i < n; i++) {
      path[i] = [r.path[2 * i], r.path[2 * i + 1]];
      deckFlag[i] = r.deck[i] === 1;
    }
    path.deckFlag = deckFlag;
    // Objetivo do roteador (J) — exibido na barra de métricas (ver energyRoute).
    path.routedEnergyJ = r.J;
    console.info(`[viario] grafo pré-cozido: ${r.nAllowed} nós na bbox · rota ${n} pts em ` +
      `${r.ms.toFixed(0)} ms no worker (${(performance.now() - t0).toFixed(0)} ms ida e volta)`);
    return path;
  } finally {
    _routingInflight--;
    touchRoutingMemory();
  }
}

// ─── Rede viária custom (fgb, gpkg ou GeoJSON carregado de arquivo) ──────────
// Carregada em memória pelo modal "Fontes de dados"; tem PRIORIDADE sobre o
// FGB da América do Sul no "Menor energia pelo viário". .fgb é
// parseado inteiro (arquivo local não ganha nada com range) e vira o kind
// geojson; .gpkg passa pelo pipeline sql.js (buildViarioSrc + queryGpkgLines);
// GeoJSON (sempre WGS84, RFC 7946) é varrido direto pra [lng,lat]. Efêmera:
// some ao recarregar.
let _customNetwork = null;   // { kind:'gpkg', src, name } | { kind:'geojson', fc, name }
async function setCustomNetwork(file) {
  const name = file.name || 'rede';
  const lower = name.toLowerCase();
  // Carrega o novo PRIMEIRO; só depois fecha o anterior — assim uma falha de
  // leitura preserva a rede atual em vez de deixar o usuário sem nenhuma.
  let next;
  if (lower.endsWith('.fgb')) {
    const fgb = await ensureFlatgeobuf();
    const feats = [];
    // deserialize(Uint8Array) também é um async generator (sem range).
    for await (const f of fgb.deserialize(new Uint8Array(await file.arrayBuffer()))) feats.push(f);
    if (!feats.length) throw new Error('FGB sem feições');
    next = { kind: 'geojson', fc: { features: feats }, name };
  } else if (lower.endsWith('.geojson') || lower.endsWith('.json')) {
    const fc = JSON.parse(await file.text());
    const feats = fc && (fc.type === 'FeatureCollection' ? fc.features
      : fc.type === 'Feature' ? [fc] : (Array.isArray(fc) ? fc : null));
    if (!Array.isArray(feats)) throw new Error('GeoJSON sem FeatureCollection/Feature');
    next = { kind: 'geojson', fc: { features: feats }, name };
  } else {
    const SQL = await ensureSqlJs();
    const src = await buildViarioSrc(SQL, new Uint8Array(await file.arrayBuffer()));
    next = { kind: 'gpkg', src, name };
  }
  clearCustomNetwork();   // fecha o db do gpkg anterior (se houver) sem vazar
  _customNetwork = next;
  return _customNetwork;
}
function clearCustomNetwork() {
  if (_customNetwork && _customNetwork.kind === 'gpkg') {
    try { _customNetwork.src.db.close(); } catch { /* já fechado */ }
  }
  _customNetwork = null;
}

// Linhas de uma rede GeoJSON que tocam a bbox → mesmo formato de queryViarioLines
// ({ lines:[[lng,lat],…], meta:[{deck,…}], hasTags }). GeoJSON é sempre WGS84.
function queryGeojsonLines(bb, fc) {
  const lines = [], meta = [];
  let hasTags = false;
  for (const f of (fc.features || [])) {
    const g = f && f.geometry; if (!g) continue;
    const props = f.properties || {};
    if (props.bridge != null || props.tunnel != null) hasTags = true;
    const bridge = props.bridge, tunnel = props.tunnel;
    const deck = (bridge && bridge !== 'no') || tunnel === 'yes';
    const m = deck
      ? { deck: true, tunnel: tunnel === 'yes', layer: parseInt(props.layer, 10) || (tunnel === 'yes' ? -1 : 1) }
      : { deck: false };
    const polys = g.type === 'LineString' ? [g.coordinates]
      : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const coords of polys) {
      if (!Array.isArray(coords) || coords.length < 2) continue;
      let loX = Infinity, hiX = -Infinity, loY = Infinity, hiY = -Infinity;
      for (const c of coords) {
        const x = c[0], y = c[1];
        if (x < loX) loX = x; if (x > hiX) hiX = x;
        if (y < loY) loY = y; if (y > hiY) hiY = y;
      }
      if (hiX < bb.west || loX > bb.east || hiY < bb.south || loY > bb.north) continue;
      lines.push(coords.map((c) => [c[0], c[1]]));   // [lng,lat]
      meta.push(m);
    }
  }
  return { lines, meta, hasTags };
}

// Despacha a consulta da rede custom (gpkg → pipeline sql.js; geojson/fgb → varre).
async function queryCustomNetworkLines(bb) {
  if (!_customNetwork) return { lines: [], meta: [], hasTags: false };
  if (_customNetwork.kind === 'geojson') return queryGeojsonLines(bb, _customNetwork.fc);
  return queryViarioLines(bb, _customNetwork.src);
}

// Ganchos de depuração do stack do viário (o app é um module — sem isto nada
// é alcançável do console). Ex.: __phidroViario.queryViarioLines({west,south,
// east,north}) pra inspecionar o que o FGB devolve numa bbox.
window.__phidroViario = {
  queryViarioLines, queryWater, streamFgbFeatures,
  setCustomNetwork, clearCustomNetwork, queryCustomNetworkLines,
  // Memória/rede do roteamento (diagnóstico e testes). Getter: demStats é
  // declarado mais abaixo no módulo (TDZ na avaliação desta linha).
  releaseRoutingMemory,
  get demStats() { return demStats; },
  memory: () => ({
    demTiles: _demTiles.size, demTileMB: +(_demTileBytes / 1e6).toFixed(1),
    fgbEntries: _fgbCache.size, fgbMB: +(_fgbCacheBytes / 1e6).toFixed(1),
    roadProducts: _roadProductsCache.size, graphWorker: !!_graphWorker,
  }),
};

// Consulta o viário que cai na bbox e devolve as linhas em WGS84 (array de
// polilinhas [[lng,lat], …]). É a matéria-prima do roteamento vetorial — a
// rota segue a geometria real das vias, sem o serrilhado do grid raster.
// Sem `src`: o FGB remoto da América do Sul, por range request (só os bytes
// da bbox; `opts` = {signal, isStale} de streamFgbFeatures). Com `src`: um
// .gpkg custom já aberto (pipeline sql.js abaixo).
async function queryViarioLines(bb, src, opts = {}) {
  if (!src) {
    const t0 = performance.now();
    const feats = await streamFgbFeatures(VIARIO_FGB_URL, bb, true, opts);
    const out = queryGeojsonLines(bb, { features: feats });
    // O produtor SEMPRE grava bridge/tunnel/layer no FGB — hasTags fixo em
    // true pra nunca acionar o fallback de tags por proximidade (que só
    // existia pra gpkg antigo sem colunas).
    out.hasTags = true;
    const decks = out.meta.reduce((n, m) => n + (m.deck ? 1 : 0), 0);
    console.info(`[viario] FGB ${(performance.now() - t0).toFixed(0)} ms · ` +
      `${feats.length} feições → ${out.lines.length} linhas na bbox (${decks} tabuleiros)`);
    return out;
  }
  return queryGpkgLines(bb, src);
}

// Pipeline sql.js da rede custom em .gpkg (era o caminho do antigo gpkg de SP).
async function queryGpkgLines(bb, src) {
  const { db, tableName, geomCol, isSrcWgs, toWgs, fromWgs, tagCols } = src;
  const t0 = performance.now();
  // Geometria é a coluna 0; as tags (se houver) vêm depois, nesta ordem.
  const tagIdx = {}; (tagCols || []).forEach((c, i) => { tagIdx[c] = i + 1; });
  const tagSel = (tagCols || []).map((c) => `, t."${c}"`).join('');
  // Lê bridge/tunnel/layer da linha — coluna dedicada OU hstore other_tags.
  // Túnel ou bridge!=no → "deck" (tabuleiro plano); senão via comum.
  const deckMeta = (row) => {
    if (!tagCols || !tagCols.length) return { deck: false };
    const get = (c) => (tagIdx[c] != null ? row[tagIdx[c]] : null);
    const ot = get('other_tags');
    const otv = (k) => { if (!ot) return null; const m = ot.match(new RegExp('"' + k + '"=>"([^"]*)"')); return m ? m[1] : null; };
    const bridge = get('bridge') || otv('bridge');
    const tunnel = get('tunnel') || otv('tunnel');
    const deck = (bridge && bridge !== 'no') || tunnel === 'yes';
    if (!deck) return { deck: false };
    const layerRaw = get('layer') || otv('layer');
    return { deck: true, tunnel: tunnel === 'yes', layer: parseInt(layerRaw, 10) || (tunnel === 'yes' ? -1 : 1) };
  };

  // bbox em CRS de origem pro filtro R-tree (evita varrer o estado inteiro).
  let xmin, xmax, ymin, ymax;
  if (isSrcWgs) {
    xmin = bb.west; xmax = bb.east; ymin = bb.south; ymax = bb.north;
  } else {
    const corners = [
      [bb.west, bb.south], [bb.east, bb.south],
      [bb.east, bb.north], [bb.west, bb.north],
    ].map(fromWgs);
    xmin = Math.min(...corners.map((p) => p[0]));
    xmax = Math.max(...corners.map((p) => p[0]));
    ymin = Math.min(...corners.map((p) => p[1]));
    ymax = Math.max(...corners.map((p) => p[1]));
  }

  const rtree = `rtree_${tableName}_${geomCol}`;
  let stmt, usedRtree = true;
  try {
    stmt = db.prepare(`
      SELECT t."${geomCol}"${tagSel} FROM "${tableName}" t
      WHERE t.fid IN (
        SELECT id FROM "${rtree}"
        WHERE minx <= ? AND maxx >= ? AND miny <= ? AND maxy >= ?
      )`);
    stmt.bind([xmax, xmin, ymax, ymin]);
  } catch (e) {
    // Sem R-tree = scan da tabela INTEIRA por segmento — o caso lento. Avisa.
    console.warn('[viario] SEM R-tree — scan completo (lento!):', e.message);
    usedRtree = false;
    stmt = db.prepare(`SELECT t."${geomCol}"${tagSel} FROM "${tableName}" t`); // alias t: tagSel usa t."col"
  }

  const lines = [];
  const meta = []; // paralelo a `lines`: { deck, tunnel?, layer? } por linha
  let scanned = 0, kept = 0, decks = 0;
  while (stmt.step()) {
    scanned++;
    const row = stmt.get();
    const geom = parseGpkgGeom(row[0]);
    if (!geom) continue;
    const m = deckMeta(row);
    for (const coords of geom) {
      // Filtro bbox em JS (coords da fonte): ESSENCIAL quando o módulo R-tree
      // não está no sql.js (a query cai pro scan da tabela inteira) — mantém só
      // as linhas que tocam a bbox do segmento; sem isso, o grafo abrangeria
      // SP inteira (~3 M nós/segmento). Com R-tree, é um no-op barato.
      let loX = Infinity, hiX = -Infinity, loY = Infinity, hiY = -Infinity;
      for (let i = 0; i < coords.length; i++) {
        const x = coords[i][0], y = coords[i][1];
        if (x < loX) loX = x; if (x > hiX) hiX = x;
        if (y < loY) loY = y; if (y > hiY) hiY = y;
      }
      if (hiX < xmin || loX > xmax || hiY < ymin || loY > ymax) continue;
      const out = new Array(coords.length);
      for (let i = 0; i < coords.length; i++) {
        out[i] = isSrcWgs ? coords[i] : toWgs(coords[i]);   // [lng, lat]
      }
      lines.push(out);
      meta.push(m); // MultiLineString: cada filho herda as tags da feição
      kept++;
      if (m.deck) decks++;
    }
  }
  stmt.free();
  console.info(`[viario] consulta ${(performance.now() - t0).toFixed(0)} ms · ` +
    `${scanned} varridas → ${lines.length} na bbox (${decks} tabuleiros) · rtree=${usedRtree} · ` +
    `crs=${isSrcWgs ? 'wgs84' : 'reprojetado'} · tags=${(tagCols || []).join('|') || 'nenhuma'}`);
  // hasTags: o gpkg já traz ponte/túnel (não precisa casar por proximidade).
  const hasTags = (tagCols || []).some((c) => c === 'bridge' || c === 'tunnel' || c === 'other_tags');
  return { lines, meta, hasTags };
}

// Pontes/viadutos (bridge!=no) e túneis (tunnel=yes) do viário na bbox, COM
// geometria. Só entra pra uma rede CUSTOM sem tags (o FGB remoto sempre traz
// bridge/tunnel — hasTags fixo em true): é o viário que diz quais
// linhas são tabuleiros pra achatar. Pull pequeno (poucas estruturas por
// segmento). Best-effort: falha → sem achatamento.
// Pontes/túneis da bbox pra marcar tabuleiro numa rede CUSTOM que não traz as
// tags. Antes era uma consulta Overpass própria; agora sai do MESMO FGB do
// viário, que já carrega bridge/tunnel/layer — uma fonte a menos e uma
// consulta a menos (o LRU do streamFgbFeatures ainda reaproveita a busca que
// o roteamento já fez pra esta bbox).
async function fetchViarioDecksForBbox(bb, opts = {}) {
  const { lines, meta } = await queryViarioLines(bb, null, opts);
  const decks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = meta[i];
    if (!m || !m.deck) continue;
    decks.push({ pts: lines[i], tunnel: !!m.tunnel, layer: m.layer });
  }
  return decks;
}

// Marca quais linhas da rede (custom sem tags) são tabuleiros casando-as por
// PROXIMIDADE com as pontes/túneis do OSM. Como ambas seguem a mesma
// estrutura física, ficam a poucos metros uma da outra. Uma linha vira deck se
// a maioria (≥60%) dos seus vértices amostrados está a ≤ TOL de algum segmento
// de ponte do OSM — conservador, pra NÃO achatar uma via de superfície que só
// CRUZA o viaduto (toca em ~1 ponto) nem uma paralela distante. Anota
// tunnel/layer da estrutura casada. Devolve quantas linhas marcou.
function markDecksByProximity(lines, meta, decks, bb) {
  if (!decks || !decks.length) return 0;
  const TOL = 14, TOL2 = TOL * TOL;            // m — rede vs OSM ~uma faixa
  const midLat = (bb.south + bb.north) / 2;
  const mPerLat = 111320, mPerLng = 111320 * Math.cos(midLat * Math.PI / 180);
  const segs = [];                              // [x0,y0,x1,y1,deck] em metros
  for (const d of decks) {
    for (let i = 0; i + 1 < d.pts.length; i++) {
      segs.push([d.pts[i][0] * mPerLng, d.pts[i][1] * mPerLat,
                 d.pts[i + 1][0] * mPerLng, d.pts[i + 1][1] * mPerLat, d]);
    }
  }
  if (!segs.length) return 0;
  const ptSeg2 = (px, py, x0, y0, x1, y1) => {
    const dx = x1 - x0, dy = y1 - y0, L2 = dx * dx + dy * dy;
    let tt = L2 ? ((px - x0) * dx + (py - y0) * dy) / L2 : 0;
    tt = tt < 0 ? 0 : tt > 1 ? 1 : tt;
    const ex = x0 + tt * dx - px, ey = y0 + tt * dy - py;
    return ex * ex + ey * ey;
  };
  let marked = 0;
  for (let li = 0; li < lines.length; li++) {
    if (meta[li] && meta[li].deck) continue;   // já marcado por tag do gpkg
    const line = lines[li];
    const step = Math.max(1, (line.length / 6) | 0); // amostra ≤ ~6 vértices
    let near = 0, tot = 0, matched = null;
    for (let i = 0; i < line.length; i += step) {
      tot++;
      const px = line[i][0] * mPerLng, py = line[i][1] * mPerLat;
      let best = Infinity, bestD = null;
      for (const s of segs) { const d2 = ptSeg2(px, py, s[0], s[1], s[2], s[3]); if (d2 < best) { best = d2; bestD = s[4]; } }
      if (best <= TOL2) { near++; matched = bestD; }
    }
    if (tot && near / tot >= 0.6 && matched) {
      meta[li] = { deck: true, tunnel: matched.tunnel, layer: matched.layer };
      marked++;
    }
  }
  return marked;
}

// ── Água (FGBs de áreas + rios) → máscara de barreira no "Menor energia pelo
//    terreno" ──────────────────────────────────────────────────────────────
// A água vem em DOIS FGBs (FGB é mono-camada): polígonos (lagos/represas/
// riverbank) e linhas (waterway=river). Preenche os polígonos (even-odd,
// buracos = ilhas) e barra os rios (supercover). Coords [lng,lat].
// Even-odd scanline fill (rings em coords de GRADE) → marca `out` (1 = barrado).
function fillRingsEvenOdd(rings, out, W, H) {
  let yMin = Infinity, yMax = -Infinity;
  for (const r of rings) for (const p of r) { if (p[1] < yMin) yMin = p[1]; if (p[1] > yMax) yMax = p[1]; }
  if (!Number.isFinite(yMin)) return;
  const r0 = Math.max(0, Math.floor(yMin)), r1 = Math.min(H - 1, Math.floor(yMax));
  const xs = [];
  for (let ry = r0; ry <= r1; ry++) {
    const yc = ry + 0.5; xs.length = 0;
    for (const ring of rings) { const n = ring.length; if (n < 3) continue; for (let i = 0, j = n - 1; i < n; j = i++) { const yi = ring[i][1], yj = ring[j][1]; if ((yi > yc) !== (yj > yc)) xs.push(ring[i][0] + (yc - yi) / (yj - yi) * (ring[j][0] - ring[i][0])); } }
    if (xs.length < 2) continue; xs.sort((a, b) => a - b); const base = ry * W;
    for (let k = 0; k + 1 < xs.length; k += 2) { const cA = Math.max(0, Math.ceil(xs[k] - 0.5)), cB = Math.min(W - 1, Math.floor(xs[k + 1] - 0.5)); for (let c = cA; c <= cB; c++) out[base + c] = 1; }
  }
}
// Supercover (4-conn) de polilinha (coords de GRADE) → marca `out`.
function rasterSupercover(pts, out, W, H) {
  const mark = (cx, cy) => { if (cx >= 0 && cx < W && cy >= 0 && cy < H) out[cy * W + cx] = 1; };
  for (let s = 0; s + 1 < pts.length; s++) {
    const x0 = pts[s][0], y0 = pts[s][1], x1 = pts[s + 1][0], y1 = pts[s + 1][1];
    const dX = x1 - x0, dY = y1 - y0;
    let ix = Math.floor(x0), iy = Math.floor(y0); const ixe = Math.floor(x1), iye = Math.floor(y1);
    const sx = dX > 0 ? 1 : dX < 0 ? -1 : 0, sy = dY > 0 ? 1 : dY < 0 ? -1 : 0;
    const tdx = dX !== 0 ? Math.abs(1 / dX) : Infinity, tdy = dY !== 0 ? Math.abs(1 / dY) : Infinity;
    let tmx = dX !== 0 ? ((sx > 0 ? ix + 1 : ix) - x0) / dX : Infinity, tmy = dY !== 0 ? ((sy > 0 ? iy + 1 : iy) - y0) / dY : Infinity;
    mark(ix, iy); let g = Math.abs(ixe - ix) + Math.abs(iye - iy) + 4;
    while ((ix !== ixe || iy !== iye) && g-- > 0) { if (tmx < tmy) { tmx += tdx; ix += sx; } else { tmy += tdy; iy += sy; } mark(ix, iy); }
  }
}
// Lê a água que cai na bbox → { polys, lines } em [lng,lat] (FGBs são 4326).
// polys = anéis por polígono ([anel externo, buracos…]); lines = polilinhas.
// Best-effort por arquivo: um dos dois falhando não derruba o outro; os dois
// falhando → null (o chamador segue sem máscara, como antes).
async function queryWater(bb, opts = {}) {
  let failures = 0;
  const grab = (url) => streamFgbFeatures(url, bb, true, opts).catch((e) => {
    if (e && e.name === 'AbortError') throw e;
    failures++; console.warn('[water] FGB falhou:', url, e.message); return [];
  });
  const [areas, rivers] = await Promise.all([
    grab(WATER_AREAS_FGB_URL), grab(WATER_RIVERS_FGB_URL),
  ]);
  if (failures === 2) return null;
  const polys = [], lines = [];
  for (const f of areas) {
    const g = f && f.geometry; if (!g) continue;
    if (g.type === 'Polygon') polys.push(g.coordinates);
    else if (g.type === 'MultiPolygon') for (const rings of g.coordinates) polys.push(rings);
  }
  for (const f of rivers) {
    const g = f && f.geometry; if (!g) continue;
    if (g.type === 'LineString') lines.push(g.coordinates);
    else if (g.type === 'MultiLineString') for (const ln of g.coordinates) lines.push(ln);
  }
  return { polys, lines };
}

// Min-heap binário (prioridade f64 + id int) com deleção preguiçosa — o
// suficiente pra um Dijkstra sobre o grafo do viário. Sem decrease-key:
// reinserimos e ignoramos nós já finalizados.
class MinHeap {
  constructor() { this.pri = []; this.id = []; }
  get size() { return this.id.length; }
  push(p, i) {
    const pri = this.pri, id = this.id;
    let c = id.length;
    pri.push(p); id.push(i);
    while (c > 0) {
      const par = (c - 1) >> 1;
      if (pri[par] <= pri[c]) break;
      const tp = pri[par]; pri[par] = pri[c]; pri[c] = tp;
      const ti = id[par];  id[par]  = id[c];  id[c]  = ti;
      c = par;
    }
  }
  pop() {
    const pri = this.pri, id = this.id;
    const top = id[0];
    const lp = pri.pop(), li = id.pop();
    if (id.length) {
      pri[0] = lp; id[0] = li;
      let c = 0; const m = id.length;
      while (true) {
        const l = 2 * c + 1, r = 2 * c + 2; let s = c;
        if (l < m && pri[l] < pri[s]) s = l;
        if (r < m && pri[r] < pri[s]) s = r;
        if (s === c) break;
        const tp = pri[s]; pri[s] = pri[c]; pri[c] = tp;
        const ti = id[s];  id[s]  = id[c];  id[c]  = ti;
        c = s;
      }
    }
    return top;
  }
}

// Roteia origem→destino SOBRE o grafo vetorial do viário (não no grid). Monta
// nós (vértices, junções compartilham coordenada) e arestas dirigidas com o
// custo de energia assimétrico do modelo (mesma fórmula do energy-worker:
// subida = alpha·dist + beta·Δh; descida = max(0, alpha·dist − eta·beta·|Δh|)),
// amostrando a elevação do DEM por nó. Devolve a polilinha lat/lng da via, ou
// null se não há caminho (cai pro fallback). `from`/`to` reais são costurados
// nas pontas pra conectar com os marcadores.
function viarioGraphRoute(lines, meta, fromLatLng, toLatLng, dem, bb, A) {
  const t0 = performance.now();
  const W = dem.W, H = dem.H, height = dem.height, mask = dem.mask;
  const nodeKey = new Map();          // "latq,lngq" → id
  const nodeLat = [], nodeLng = [], nodeElev = [];
  const KEY = 1e6;                    // ~0.1 m de quantização p/ junções

  // NaN = elevação DESCONHECIDA (fora da bbox do mosaico, ou célula sem
  // cobertura de DEM). NUNCA 0: as consultas do viário devolvem linhas
  // INTEIRAS que só TOCAM a bbox, então os vértices de fora viravam nós a
  // 0 m — um penhasco falso de ~730 m em SP, e sair dele custa β·730 ≈
  // 554 kJ. Era isso que inflava o "objetivo do roteador" a ~10× a
  // estimativa. Quem consome descarta o nó/aresta (ver `allowed` abaixo).
  function sampleElev(lat, lng) {
    const r = Math.round((bb.north - lat) / A);
    const c = Math.round((lng - bb.west) / A);
    if (r < 0 || r >= H || c < 0 || c >= W) return NaN;
    const i = r * W + c;
    if (mask && !mask[i]) return NaN;
    const h = height[i];
    return Number.isFinite(h) ? h : NaN;
  }
  function getNode(lng, lat) {
    const k = Math.round(lat * KEY) + ',' + Math.round(lng * KEY);
    let id = nodeKey.get(k);
    if (id === undefined) {
      id = nodeLat.length;
      nodeKey.set(k, id);
      nodeLat.push(lat); nodeLng.push(lng); nodeElev.push(sampleElev(lat, lng));
    }
    return id;
  }

  const adj = [];                     // adj[u] = [v0, cost0, v1, cost1, …]
  const M_DEG = 111320;
  const cellM = A * M_DEG;            // ~tamanho da célula do DEM em metros
  // Custo v2 por aresta — mesma fórmula do grafo pré-cozido (v2EdgeCostFn, na
  // seção dele acima; o worker do grafo usa o stepCost do graph-engine.js).
  const edgeCost = v2EdgeCostFn(readCost(params));

  // Pontos do caminho que caem em tabuleiro (p/ achatar também o perfil do
  // display, depois — usando a elevação que o PRÓPRIO display amostrou nos
  // apoios, não o DEM grosseiro do roteamento).
  const deckNodes = new Set();
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (line.length < 2) continue;
    // Tabuleiro (ponte/túnel): a elevação NÃO segue o DEM de terreno nu por
    // baixo (vale/sela). Achata pra uma reta entre os dois apoios no solo
    // (interpolada por comprimento de arco) — igual ao modo grafo do sampasimu.
    // Os apoios ficam no solo (compartilham nó com a via de acesso); só o vão
    // intermediário é achatado.
    const isDeck = !!(meta && meta[li] && meta[li].deck);
    let flat = null;
    const h0 = isDeck ? sampleElev(line[0][1], line[0][0]) : NaN;
    const h1 = isDeck ? sampleElev(line[line.length - 1][1], line[line.length - 1][0]) : NaN;
    // Sem os DOIS apoios com elevação conhecida não dá pra achatar o tabuleiro
    // (a rampa sairia NaN) — segue pelo caminho normal, e as arestas com ponta
    // desconhecida são descartadas logo abaixo.
    if (isDeck && Number.isFinite(h0) && Number.isFinite(h1)) {
      const arc = new Array(line.length); arc[0] = 0;
      for (let i = 1; i < line.length; i++) {
        const dLat = (line[i][1] - line[i - 1][1]) * M_DEG;
        const dLng = (line[i][0] - line[i - 1][0]) * M_DEG *
          Math.cos((line[i][1] + line[i - 1][1]) / 2 * Math.PI / 180);
        arc[i] = arc[i - 1] + Math.hypot(dLat, dLng);
      }
      const total = arc[line.length - 1];
      flat = arc.map((a) => (total > 0 ? h0 + (h1 - h0) * (a / total) : h0));
    }
    let pu = -1, pi = -1;
    for (let i = 0; i < line.length; i++) {
      const lng = line[i][0], lat = line[i][1];
      const u = getNode(lng, lat);
      // Marca só o VÃO (interior) do tabuleiro; os apoios (i=0 e i=último) ficam
      // no solo e servem de âncora pro achatamento do perfil no display.
      if (isDeck && i > 0 && i < line.length - 1) deckNodes.add(u);
      // Aresta só entre nós com elevação CONHECIDA — senão o custo v2 sairia
      // NaN (ou, como antes, de um 0 m fabricado).
      if (pu !== -1 && pu !== u &&
          Number.isFinite(nodeElev[pu]) && Number.isFinite(nodeElev[u])) {
        const dLat = (nodeLat[u] - nodeLat[pu]) * M_DEG;
        const dLng = (nodeLng[u] - nodeLng[pu]) * M_DEG *
          Math.cos((nodeLat[u] + nodeLat[pu]) / 2 * Math.PI / 180);
        const dist = Math.hypot(dLat, dLng);
        let fwd, bwd;
        if (flat) {
          // Tabuleiro: rampa uniforme entre os apoios (não amostra o DEM).
          const dh = flat[i] - flat[pi];
          fwd = edgeCost(dist, dh); bwd = edgeCost(dist, -dh);
        } else {
          // Amostra o PERFIL de elevação ao longo do segmento (~1 célula do DEM
          // por passo) e soma o custo assimétrico passo a passo — igual ao
          // profileCost do grafo do sampasimu. Vértices esparsos numa via reta
          // sobre um morro deixavam o custo só pelo desnível das pontas (≈0),
          // barateando a subida-e-descida; o perfil captura o morro.
          const nsub = Math.max(1, Math.ceil(dist / cellM));
          const subD = dist / nsub;
          const eU = nodeElev[pu], eV = nodeElev[u];
          const phs = [eU];
          for (let sct = 1; sct <= nsub; sct++) {
            const tt = sct / nsub;
            let hs = sct === nsub ? eV : sampleElev(
              nodeLat[pu] + (nodeLat[u] - nodeLat[pu]) * tt,
              nodeLng[pu] + (nodeLng[u] - nodeLng[pu]) * tt);
            // Buraco de cobertura NO MEIO do segmento: interpola entre as
            // pontas (ambas conhecidas) em vez de deixar o custo virar NaN.
            if (!Number.isFinite(hs)) hs = eU + (eV - eU) * tt;
            phs.push(hs);
          }
          fwd = 0; for (let sct = 0; sct < nsub; sct++) fwd += edgeCost(subD, phs[sct + 1] - phs[sct]);
          bwd = 0; for (let sct = nsub; sct > 0; sct--) bwd += edgeCost(subD, phs[sct - 1] - phs[sct]);
        }
        (adj[pu] || (adj[pu] = [])).push(u, fwd);
        (adj[u]  || (adj[u]  = [])).push(pu, bwd);
      }
      pu = u; pi = i;
    }
  }

  const N = nodeLat.length;
  if (!N) return null;

  // Nós ELEGÍVEIS = os com elevação conhecida (⇔ dentro da bbox e com
  // cobertura de DEM). Mesma restrição que o grafo pré-cozido aplica com o seu
  // `allowed`; sem ela o Dijkstra roteava por vértices de FORA da bbox, que
  // vinham com elevação fabricada.
  const allowed = new Uint8Array(N);
  let nAllowed = 0;
  for (let i = 0; i < N; i++) if (Number.isFinite(nodeElev[i])) { allowed[i] = 1; nAllowed++; }
  if (!nAllowed) return null;

  // Snap origem/destino no nó ELEGÍVEL mais próximo (varredura linear — N pequeno).
  function nearest(lat, lng) {
    let best = -1, bestD = Infinity;
    for (let i = 0; i < N; i++) {
      if (!allowed[i]) continue;
      const dl = nodeLat[i] - lat, dg = nodeLng[i] - lng;
      const d = dl * dl + dg * dg;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }
  const s = nearest(fromLatLng.lat, fromLatLng.lng);
  const t = nearest(toLatLng.lat, toLatLng.lng);
  if (s < 0 || t < 0) return null;

  const distA = new Float64Array(N).fill(Infinity);
  const prev  = new Int32Array(N).fill(-1);
  const done  = new Uint8Array(N);
  distA[s] = 0;
  const heap = new MinHeap();
  heap.push(0, s);
  while (heap.size) {
    const u = heap.pop();
    if (done[u]) continue;
    done[u] = 1;
    if (u === t) break;
    const a = adj[u];
    if (!a) continue;
    const du = distA[u];
    for (let k = 0; k < a.length; k += 2) {
      const v = a[k], w = a[k + 1];
      if (done[v] || !allowed[v]) continue;
      const nd = du + w;
      if (nd < distA[v]) { distA[v] = nd; prev[v] = u; heap.push(nd, v); }
    }
  }
  if (!done[t]) {
    console.info(`[viario] grafo ${nAllowed}/${N} nós elegíveis · sem caminho (origem/destino desconexos)`);
    return null;
  }

  const path = [];
  const deckFlag = [];
  for (let v = t; v !== -1; v = prev[v]) {
    path.push([nodeLat[v], nodeLng[v]]);
    deckFlag.push(deckNodes.has(v));
  }
  path.reverse(); deckFlag.reverse();
  path.unshift([fromLatLng.lat, fromLatLng.lng]); deckFlag.unshift(false);
  path.push([toLatLng.lat, toLatLng.lng]); deckFlag.push(false);
  // Anexa as flags de tabuleiro ao próprio array do caminho (viaja junto até o
  // trackpoint). flattenDeckProfile() depois achata o perfil do display nesses
  // pontos usando a elevação amostrada nos apoios.
  path.deckFlag = deckFlag;
  // Objetivo do roteador (J) — exibido na barra de métricas (ver energyRoute).
  path.routedEnergyJ = distA[t];
  console.info(`[viario] grafo ${nAllowed}/${N} nós elegíveis · rota ${path.length} pts em ` +
    `${(performance.now() - t0).toFixed(0)} ms`);
  return path;
}

// `mode` = 'free' (qualquer célula do DEM) | 'road' (restringe ao viário:
// grafo pré-cozido → FGB da América do Sul → grid raster do mesmo FGB)
// `superseded` diz quando o resultado não vai mais ser usado: um número = o
// pendingRouteSeq da chamada (modelo de seq global — velho quando outra edição
// sai na frente) ou uma função que devolve true quando o pedido ficou velho
// (roteamento por segmento: um pedido mais novo pro mesmo trecho). Sair do
// editor sempre conta. Nesses casos as leituras em voo (tiles de DEM, FGB,
// espera do grafo) são abortadas e a função devolve null — NUNCA uma reta, que
// o chamador tomaria por resultado roteado e poderia gravar no trecho.
async function energyRoute(fromLatLng, toLatLng, mode = 'free', superseded = null) {
  const distKm = fromLatLng.distanceTo(toLatLng) / 1000;
  if (mode !== 'road' && distKm > ENERGY_MAX_SEGMENT_KM) {
    showToast(`Segmento ${distKm.toFixed(2)} km > ${ENERGY_MAX_SEGMENT_KM} km — usando reta`);
    return straightPath(fromLatLng, toLatLng);
  }
  const extra = typeof superseded === 'function' ? superseded
    : typeof superseded === 'number' ? () => superseded !== pendingRouteSeq : null;
  const isStale = () => !drawingMode || !!(extra && extra());
  if (isStale()) return null;
  const ctrl = new AbortController();
  const signal = ctrl.signal;
  const poll = setInterval(() => { if (isStale()) ctrl.abort(); }, 200);
  _routingInflight++;
  try {
    return await energyRouteInner(fromLatLng, toLatLng, mode, signal);
  } catch (e) {
    if (signal.aborted || (e && e.name === 'AbortError')) return null;
    throw e;
  } finally {
    clearInterval(poll);
    _routingInflight--;
    touchRoutingMemory();
  }
}

async function energyRouteInner(fromLatLng, toLatLng, mode, signal) {
  const checkAbort = () => { if (signal.aborted) throw demAbortError(); };
  // Clampa nos dois lados: sem teto, um valor corrompido importado inflaria
  // a bbox do mosaico FABDEM e alocaria um Float32Array gigante. 200% é
  // folga de sobra pro segmento de até 2 km.
  const margin = Math.min(2, Math.max(0, (params.energySearchMarginPct || 0) / 100));
  let west  = Math.min(fromLatLng.lng, toLatLng.lng);
  let east  = Math.max(fromLatLng.lng, toLatLng.lng);
  let south = Math.min(fromLatLng.lat, toLatLng.lat);
  let north = Math.max(fromLatLng.lat, toLatLng.lat);
  // Folga ISOTRÓPICA (em metros), dimensionada pelo MAIOR eixo do segmento.
  // Inflar cada eixo pelo PRÓPRIO span dava um corredor degenerado quando o
  // trecho é quase leste-oeste (ou norte-sul): com o span de latitude ~0 a
  // bbox saía como uma fatia (medimos 15486 m × 773 m num trecho de 5 km),
  // que corta o viário em ilhas desconexas — o grafo não achava caminho e o
  // roteamento despencava pros fallbacks. PAD_MAX_M limita o custo do mosaico
  // DEM nos segmentos longos (mesma função do clamp de `margin` acima).
  const M_PER_DEG = 111320;
  const cosLat = Math.max(0.05, Math.cos((south + north) / 2 * Math.PI / 180));
  const spanLatM = (north - south) * M_PER_DEG;
  const spanLngM = (east  - west)  * M_PER_DEG * cosLat;
  const PAD_MAX_M = 5000;
  const padM = Math.min(PAD_MAX_M, Math.max(Math.max(spanLatM, spanLngM) * margin, 25));
  const padLat = padM / M_PER_DEG;
  const padLng = padM / (M_PER_DEG * cosLat);
  west  -= padLng; east  += padLng;
  south -= padLat; north += padLat;

  const A = FABDEM_ARCSEC;
  const bb = {
    west:  Math.floor(west  / A) * A,
    east:  Math.ceil (east  / A) * A,
    south: Math.floor(south / A) * A,
    north: Math.ceil (north / A) * A,
  };

  // ROAD primário: grafo PRÉ-COZIDO do viário de SP — elevações já amostradas
  // no bake, então resolve SEM baixar DEM nem FGB (por isso roda antes do
  // mosaico abaixo). Só é tentado quando as DUAS pontas caem na extensão do
  // grafo (VIARIO_GRAPH_BBOX) — fora dela nem baixa os ~34 MB. Rede custom
  // carregada tem prioridade e cai pro fluxo clássico; falha/sem caminho cai
  // pro FGB, como sempre. O mesmo toggle useViarioGpkg governa grafo
  // pré-cozido + FGB (é a mesma fonte, só o empacotamento muda); desligado,
  // pula direto pro grid raster.
  if (mode === 'road' && !_customNetwork && params.useViarioGpkg !== false &&
      viarioGraphCovers(fromLatLng, toLatLng)) {
    try {
      const path = await bakedViarioRoute(fromLatLng, toLatLng, bb, signal);
      if (path && path.length) return path;
      console.info('[energy_road] grafo pré-cozido sem caminho — caindo pro FGB');
    } catch (e) {
      checkAbort();
      console.warn('[energy_road] grafo pré-cozido indisponível:', e.message);
    }
  }

  // Créditos públicos esgotados: daqui pra baixo o trecho lê o armazém de
  // relevo (mosaico do FABDEM, viário e água em FGB). Fica a reta, com o
  // motivo — o mesmo desfecho de quando nenhuma fonte de relevo responde. O
  // grafo pré-cozido do viário (acima) não passa por aqui: ele não lê o armazém.
  if (poolEmpty) {
    poolNotice('o traçado por menor energia volta', 'Este trecho ficou em linha reta.');
    return straightPath(fromLatLng, toLatLng);
  }

  // Sem limite de distância no viário, um trecho enorme fora do grafo
  // pré-cozido pediria um mosaico que não cabe na memória.
  if (Math.round((bb.east - bb.west) / A) * Math.round((bb.north - bb.south) / A) > DEM_MOSAIC_MAX_CELLS) {
    showToast('Trecho grande demais pra calcular aqui — ficou em linha reta. Ponha um ponto no meio.', 6000, 'problem');
    return straightPath(fromLatLng, toLatLng);
  }

  try {
    await ensureGeoTIFF();
  } catch (e) {
    noteDemDegraded('leitor de relevo (geotiff.js)', false);
    console.warn('[energy] geotiff.js indisponível — reta:', e.message);
    return straightPath(fromLatLng, toLatLng);
  }
  checkAbort();
  const tDem = performance.now();
  const dem = await loadDemMosaic(bb, signal);
  checkAbort();
  let covered = 0;
  if (dem.W && dem.H) for (let i = 0; i < dem.mask.length; i++) covered += dem.mask[i];
  console.info(`[energy] DEM ${dem.W}×${dem.H} (${covered} células com dado) em ${(performance.now() - tDem).toFixed(0)} ms`);
  if (!covered) {
    // Nenhuma fonte de relevo respondeu (fora do ar/sem cobertura): antes a
    // rota virava reta EM SILÊNCIO.
    showToast('Sem dados de relevo pra este trecho agora — ficou em linha reta.', 4000);
    return straightPath(fromLatLng, toLatLng);
  }

  // Passo da célula em metros — usado já pelo tratamento σ e depois pelo worker.
  const midLat = (bb.south + bb.north) / 2;
  const EARTH_R = 6378137;
  const dy = A * Math.PI / 180 * EARTH_R;
  const dx = dy * Math.cos(midLat * Math.PI / 180);

  // Tratamento σ do mapa (Entry 74): suaviza o mosaico ANTES de qualquer
  // consumidor de roteamento — a grade do terreno E os grafos vetoriais do
  // viário (FGB / rede custom) amostram estas alturas. Inclui as
  // fontes grossas (FABDEM) de propósito — ver DEFAULT_PARAMS.demSmoothSigmaM.
  const sigmaM = Math.max(0, +(params.demSmoothSigmaM ?? DEFAULT_PARAMS.demSmoothSigmaM) || 0);
  if (sigmaM > 0) {
    const tSm = performance.now();
    smoothHeightsInPlace(dem.height, dem.mask, dem.H, dem.W, dx, dy, sigmaM);
    console.info(`[energy] tratamento σ=${sigmaM} m em ${(performance.now() - tSm).toFixed(0)} ms`);
  }

  // ROAD com rede custom: se o usuário carregou um fgb/gpkg/GeoJSON de viário
  // no modal "Fontes de dados", ele tem PRIORIDADE — mesma engine de grafo do
  // viário remoto. Sucesso = retorno imediato; falha/sem caminho cai pro FGB
  // da América do Sul abaixo (a rede custom pode cobrir só parte do trecho).
  if (mode === 'road' && _customNetwork) {
    try {
      const { lines, meta, hasTags } = await queryCustomNetworkLines(bb);
      if (lines.length) {
        if (!hasTags) {
          try {
            const decks = await fetchViarioDecksForBbox(bb, { signal });
            markDecksByProximity(lines, meta, decks, bb);
          } catch (e3) {
            checkAbort();
            console.warn('[energy_road] pontes do viário (rede custom) indisponíveis:', e3.message);
          }
        }
        const path = viarioGraphRoute(lines, meta, fromLatLng, toLatLng, dem, bb, A);
        if (path && path.length) return path;
        console.info('[energy_road] rede custom sem caminho — caindo pro FGB');
      }
    } catch (e) {
      checkAbort();
      console.warn('[energy_road] grafo da rede custom falhou:', e.message);
    }
  }

  // ROAD, fonte única: o FGB do viário da América do Sul. A rede é buscada UMA
  // vez e serve às duas tentativas, do melhor pro pior:
  //   1) grafo VETORIAL → a rota segue a geometria real das vias (linhas
  //      suaves, sem o serrilhado de ~30 m do grid), com ponte/túnel achatados
  //      a partir das colunas bridge/tunnel do próprio FGB;
  //   2) grid RASTER (máscara + Dijkstra no DEM) → serrilhado, porém
  //      resiliente; só roda se o grafo não achar caminho.
  // Não há mais terceira fonte: o Overpass saiu (era o plano B ao vivo, e com
  // ele saiu a cobertura fora da América do Sul — lá o "pelo viário" agora cai
  // direto na energia livre).
  // Toggle (Parâmetros): ligado usa o grafo vetorial; desligado vai direto ao
  // grid raster da MESMA rede.
  let roadLines = null, roadMeta = null;
  if (mode === 'road') {
    try {
      const { lines, meta } = await queryViarioLines(bb, null, { signal });
      roadLines = lines; roadMeta = meta;
      if (params.useViarioGpkg !== false) {
        const path = viarioGraphRoute(lines, meta, fromLatLng, toLatLng, dem, bb, A);
        if (path && path.length) return path;
        console.info('[energy_road] grafo do FGB sem caminho — tentando grid raster');
      }
    } catch (e) {
      checkAbort();
      console.warn('[energy_road] viário do FGB falhou:', e.message);
      showToast('As ruas não carregaram agora. Traçando pelo relevo.', 5000, 'problem');
    }
  }

  // Rede viária no grid raster — fallback do grafo vetorial, mesma rede.
  // Último caso: energia livre (networkMask = null).
  let networkMask = null;
  if (mode === 'road' && roadLines) {
    if (!roadLines.length) {
      showToast('Sem ruas mapeadas aqui. Traçando pelo relevo.', 4000);
    } else {
      networkMask = rasterizeRoads(roadLines, bb, dem.H, dem.W, A);
    }
  }

  const seedR = Math.max(0, Math.min(dem.H - 1, Math.round((bb.north - fromLatLng.lat) / A)));
  const seedC = Math.max(0, Math.min(dem.W - 1, Math.round((fromLatLng.lng - bb.west) / A)));
  const goalR = Math.max(0, Math.min(dem.H - 1, Math.round((bb.north - toLatLng.lat)   / A)));
  const goalC = Math.max(0, Math.min(dem.W - 1, Math.round((toLatLng.lng - bb.west)    / A)));

  // Garante que seed/goal estão sempre na máscara de viário — senão
  // Dijkstra nunca sai da origem. Pintamos um carimbo 3×3 ao redor de cada.
  if (networkMask) {
    for (const [pr, pc] of [[seedR, seedC], [goalR, goalC]]) {
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const rr = pr + dr, cc = pc + dc;
        if (rr >= 0 && rr < dem.H && cc >= 0 && cc < dem.W) networkMask[rr * dem.W + cc] = 1;
      }
    }
  }

  // Máscara de barreira de ÁGUA (modos raster: terreno livre + fallback raster
  // do viário): preenche lagos/represas e barra rios dos FGBs de água, pra
  // rota não atravessar água. Pontes/túneis viram PORTAIS (abaixo), pra
  // cruzar a água barrada no tabuleiro. Origem/destino nunca são barrados.
  // A ÁGUA vem primeiro: ela é pequena e diz se o viário precisa abrir
  // corredores (só onde a água barra alguma célula).
  let portals = null;
  const waterBlocked = [];   // células barradas pela água (p/ refazer sem elas)
  const toG = (lng, lat) => [(lng - bb.west) / A, (bb.north - lat) / A];
  let block = null, waterCells = 0, waterInfo = '';
  // Toggle nos Parâmetros (useWaterMask): desligado → água ignorada (e os FGBs
  // nem são consultados).
  if (params.useWaterMask !== false) try {
    const water = await queryWater(bb, { signal });
    if (water && (water.polys.length || water.lines.length)) {
      block = new Uint8Array(dem.W * dem.H);
      for (const rings of water.polys) fillRingsEvenOdd(rings.map((r) => r.map((p) => toG(p[0], p[1]))), block, dem.W, dem.H);
      for (const ln of water.lines) rasterSupercover(ln.map((p) => toG(p[0], p[1])), block, dem.W, dem.H);
      for (let i = 0; i < block.length; i++) if (block[i] && dem.mask[i]) waterCells++;
      waterInfo = `${water.polys.length} áreas, ${water.lines.length} rios`;
    }
  } catch (e) { checkAbort(); console.warn('[energy] máscara de água falhou:', e.message); }

  // Viário: (a) CORREDORES passáveis sobre a água — estradas/pontes atravessam
  // a água, como no sampasimu (só precisa se a água barrou alguma célula);
  // (b) os PORTAIS de ponte/túnel (se ligados). No "pelo viário" as linhas já
  // estão em mãos (roadLines); no terreno o FGB é LIDO DIRETO pra máscara +
  // lista de tabuleiros, sem guardar as feições (eram dezenas de MB por trecho
  // presos num LRU).
  let road = null, decks = null;
  const needCorridors = waterCells > 0;
  const needPortals = params.usePortals !== false;
  if (needCorridors || needPortals) {
    try {
      const prod = roadLines
        ? roadProductsFromLines(roadLines, roadMeta, bb, dem.W, dem.H, A)
        : await viarioRoadProducts(bb, dem.W, dem.H, A, { signal });
      road = prod.road; decks = prod.decks;
    } catch (e) { checkAbort(); console.warn('[energy] viário (corredores/portais) falhou:', e.message); }
  }

  if (block) {
    // CORREDORES: as vias (incl. pontes/túneis) abrem caminho passável sobre a
    // água — uma estrada que cruza um rio/represa não é barreira. Poupa essas
    // células do bloqueio (o "network carves corridors" do sampasimu). Sem
    // isto, um destino sobre/à beira d'água fica ilhado.
    //
    // Duas fontes de corredor: (a) `networkMask` — a rede RASTER em uso no
    // "pelo viário" quando o grafo vetorial não achou caminho (ou o toggle
    // está desligado); é ELA que o worker roteia, então é ELA que precisa
    // atravessar a água, senão a ponte fica barrada e a rota cai na reta.
    // (b) `road` — as linhas VETORIAIS do FGB rasterizadas (corredores do modo
    // terreno). Sem (a), o fallback raster perdia todas as travessias d'água.
    let blocked = 0, corr = 0;
    for (let i = 0; i < block.length; i++) {
      if (!block[i] || !dem.mask[i]) continue;
      if (networkMask && networkMask[i]) { corr++; continue; }   // via raster cruza a água
      if (road && road[i]) { corr++; continue; }                 // via vetorial (FGB) cruza a água
      dem.mask[i] = 0; waterBlocked.push(i); blocked++;
    }
    dem.mask[seedR * dem.W + seedC] = 1; dem.mask[goalR * dem.W + goalC] = 1;
    console.info(`[energy] máscara de água: ${blocked} células barradas (${waterInfo})${corr ? `, ${corr} de corredor viário liberadas` : ''}`);
  }

  // Portais de ponte/túnel (raster): atalho dirigido entre as duas células de
  // apoio no custo do tabuleiro plano — deixa a rota cruzar a água barrada por
  // cima da ponte. Decks = linhas do viário com bridge/tunnel; o worker calcula
  // o custo a partir das alturas das pontas.
  // Toggle nos Parâmetros (usePortals): desligado → água vira barreira total.
  if (needPortals && decks && decks.length) try {
    const u = [], v = [], lenM = [];
    const cellOf = (lng, lat) => { const r = Math.round((bb.north - lat) / A), c = Math.round((lng - bb.west) / A); return (r < 0 || r >= dem.H || c < 0 || c >= dem.W) ? -1 : r * dem.W + c; };
    for (const d of decks) {
      const a = cellOf(d[0], d[1]), b = cellOf(d[2], d[3]);
      if (a < 0 || b < 0 || a === b) continue;
      u.push(a); v.push(b); lenM.push(d[4]);
    }
    if (u.length) portals = { u: Int32Array.from(u), v: Int32Array.from(v), lenM: Float64Array.from(lenM), n: u.length };
    if (portals) console.info(`[energy] ${portals.n} portais de ponte/túnel`);
  } catch (e) { console.warn('[energy] portais falharam:', e.message); }

  try {
    checkAbort();
    const tWork = performance.now();
    const baseOpts = {
      height: dem.height,
      networkMask,
      // O worker vendado lê os portais como 5 arrays soltos (portalU/V/LenM/HU/HV),
      // não como objeto. amora não tem `ele` de tabuleiro → HU/HV = null (o worker
      // cai pra altura do DEM nas pontas, igual ao comportamento anterior).
      portalU:    portals ? portals.u    : null,
      portalV:    portals ? portals.v    : null,
      portalLenM: portals ? portals.lenM : null,
      portalHU:   null,
      portalHV:   null,
      H: dem.H, W: dem.W, dx, dy,
      seedR, seedC, goalR, goalC,
      mode: 'from',
      cost: readCost(params),
      // Valida aqui (o worker degrada valores inválidos pra 8, não pro nosso
      // default 16 — um params corrompido mudaria o traçado silenciosamente).
      nDirs: [4, 8, 16, 32, 64, 128].includes(params.nDirs | 0) ? (params.nDirs | 0) : 16,
    };
    let res = await runEnergyWorker({ ...baseOpts, mask: dem.mask });
    // Rede de segurança: se mesmo com os corredores viários a água ainda selou
    // o caminho (ex.: destino em água aberta, sem via por perto), refaz UMA vez
    // sem a barreira. Uma rota real que raspa a água é melhor que cair na reta.
    // (mask é CLONADA no postMessage, não transferida → dá pra reusar dem.mask.)
    if ((!res.path || !res.path.length) && waterBlocked.length) {
      checkAbort();
      for (const idx of waterBlocked) dem.mask[idx] = 1;
      console.warn(`[energy] água ainda selou o caminho — refazendo sem a barreira (${waterBlocked.length} células)`);
      res = await runEnergyWorker({ ...baseOpts, mask: dem.mask });
    }
    console.info(`[energy] worker em ${(performance.now() - tWork).toFixed(0)} ms`);
    if (!res.path || !res.path.length) {
      console.warn('[energy] sem caminho — fallback pra reta');
      return straightPath(fromLatLng, toLatLng);
    }
    const out = Array.from(res.path, (i) => {
      const r = (i / dem.W) | 0;
      const c = i - r * dem.W;
      return [bb.north - (r + 0.5) * A, bb.west + (c + 0.5) * A];
    });
    // Objetivo do roteador (J): a energia acumulada no destino que o Dijkstra
    // minimizou — viaja no array do caminho (como o deckFlag) até a barra de
    // métricas, que a exibe ao lado da estimativa route-level.
    if (Number.isFinite(res.pathEnergy)) out.routedEnergyJ = res.pathEnergy;
    return out;
  } catch (e) {
    checkAbort();
    console.warn('[energy] worker falhou:', e.message);
    return straightPath(fromLatLng, toLatLng);
  }
}

async function osrmRoute(fromLatLng, toLatLng, profile = 'cycling') {
  // FOSSGIS (routing.openstreetmap.de) roda uma instância OSRM POR PERFIL —
  // o perfil real é escolhido pelo path (routed-bike / routed-foot); o
  // segmento /driving/ é ignorado pelo OSRM e fica só por convenção da API.
  // O demo antigo (router.project-osrm.org) só tem o perfil de CARRO e
  // ignorava silenciosamente o /cycling/ da URL — por isso a troca.
  const instance = profile === 'foot' ? 'routed-foot' : 'routed-bike';
  const url =
    `https://routing.openstreetmap.de/${instance}/route/v1/driving/` +
    `${fromLatLng.lng},${fromLatLng.lat};${toLatLng.lng},${toLatLng.lat}` +
    `?overview=full&geometries=geojson`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  if (data.code !== 'Ok' || !data.routes?.[0]) throw new Error(`OSRM ${data.code || 'no route'}`);
  return data.routes[0].geometry.coordinates.map(([lng, lat]) => [lat, lng]);
}

// Build the visual polyline from current marker positions + cached paths.
// During a drag the dragged waypoint's marker has moved, so the segment(s)
// touching it will look slightly off (the path interior is from the old
// position) — that gets corrected by refetch/straight-path on dragend.
function assembleLatLngs() {
  const latlngs = [];
  for (let i = 0; i < trackpoints.length; i++) {
    const tp = trackpoints[i];
    const wp = tp.marker.getLatLng();
    if (i === 0) {
      latlngs.push(wp);
    } else {
      const path = tp.pathFromPrev;
      if (path && path.length >= 2) {
        for (let j = 1; j < path.length - 1; j++) {
          latlngs.push(L.latLng(path[j][0], path[j][1]));
        }
      }
      latlngs.push(wp);
    }
  }
  return latlngs;
}

function redrawAndMetrics() {
  updateDraftPolyline();
  updateMetrics();
  scheduleElevationFetch();
}

function updateDraftPolyline() {
  const latlngs = assembleLatLngs();
  if (latlngs.length === 0) {
    if (draftPolyline) { map.removeLayer(draftPolyline); draftPolyline = null; }
    if (draftCasing)   { map.removeLayer(draftCasing);   draftCasing = null; }
    return;
  }
  // White line over a dark casing so the trace stays readable on top of any
  // base layer — same scheme as the rendered sidebar routes, for visual
  // consistency between the in-progress draft and the saved result.
  if (!draftPolyline) {
    // `bubblingMouseEvents: false` keeps mouse events ON the line from
    // bubbling up to the map's onMapClickInDrawing — otherwise grabbing the
    // line to insert an intermediate waypoint would ALSO append a stray
    // point at the end of the trace.
    draftCasing = L.polyline(latlngs, {
      color: tokens.map.route.casing,
      weight: 7,
      opacity: 0.55,
      lineCap: 'round',
      lineJoin: 'round',
      bubblingMouseEvents: false,
      className: 'draft-line',
    }).addTo(map);
    draftPolyline = L.polyline(latlngs, {
      color: tokens.map.route.line,
      weight: 3.5,
      opacity: 1,
      lineCap: 'round',
      lineJoin: 'round',
      bubblingMouseEvents: false,
      className: 'draft-line',
    }).addTo(map);
    // Press on the line to insert an intermediate waypoint into the segment
    // grabbed: a plain tap/click drops it where you pressed, or hold and drag
    // to place it wherever you release. Driven by Pointer Events (unified
    // mouse + touch + pen) bound natively on each <path> — Leaflet doesn't
    // surface 'pointerdown' as a layer event, and its synthesized
    // mousemove/mouseup don't fire during a touch drag. Bound on both casing
    // and top stroke since either may be the topmost element under the press.
    for (const layer of [draftPolyline, draftCasing]) {
      const el = layer.getElement();
      if (el) L.DomEvent.on(el, 'pointerdown', onLinePointerDown);
      // O Leaflet só considera a linha ALVO do click se ela escuta 'click' —
      // sem isto o `bubblingMouseEvents: false` nunca valia e o click de um
      // toque/clique na linha caía no onMapClickInDrawing (ponto extra no fim).
      layer.on('click', () => {});
    }
  } else {
    if (draftCasing) draftCasing.setLatLngs(latlngs);
    draftPolyline.setLatLngs(latlngs);
  }
}

// ─── Press the draft line → insert an intermediate waypoint ─────────────────
// A plain click drops the new waypoint where you pressed; holding and
// dragging places it wherever you release. The segment it lands in is fixed at
// press time (the segment grabbed); only the position follows the pointer. A
// dashed ghost previews the result during the drag. Pointer Events + pointer
// capture make this work identically for mouse and touch — capture routes
// every move/up to the original <path> even when the finger leaves the line.
// NO TOQUE o gesto só é tomado depois de SEGURAR parado (LINE_HOLD_MS dentro
// de LINE_HOLD_SLOP_PX): pan e pinça começam na linha o tempo todo (a faixa
// de 7 px cruza a tela) e antes viravam um ponto extra onde o dedo soltava,
// com o mapa travado. Mexeu antes do tempo = é pan, fica com o Leaflet; um
// segundo dedo cancela.
const LINE_HOLD_MS = 300;
const LINE_HOLD_SLOP_PX = 8;
let lineInsertActive = false; // set while a press-to-insert gesture is in flight
let _lineTapHintShown = false;
function onLinePointerDown(e) {
  if (!drawingMode || previewMode || trackpoints.length < 2) return;
  if (e.button != null && e.button > 0) return; // ignore right/middle click
  if (e.isPrimary === false) return;            // ignore extra touch points
  if (e.pointerType === 'touch') { armLineHold(e); return; }
  L.DomEvent.stop(e);
  startLineInsert(e, e.currentTarget, e.pointerId);
}

// Toque na linha: arma o "segurar". Não para o evento nem trava o mapa — se o
// dedo andar, o Leaflet já está com o pan.
function armLineHold(e) {
  const target = e.currentTarget;
  const pointerId = e.pointerId;
  const x0 = e.clientX, y0 = e.clientY;
  let last = e;
  const container = map.getContainer();
  let timer = 0;
  const disarm = () => {
    clearTimeout(timer);
    target.removeEventListener('pointermove', onMove);
    target.removeEventListener('pointerup', onUp);
    target.removeEventListener('pointercancel', disarm);
    container.removeEventListener('touchstart', onTouch, true);
  };
  const onMove = (ev) => {
    if (ev.pointerId !== pointerId) return;
    last = ev;
    if (Math.hypot(ev.clientX - x0, ev.clientY - y0) > LINE_HOLD_SLOP_PX) disarm();
  };
  const onUp = (ev) => {
    if (ev.pointerId !== pointerId) return;
    disarm();
    // Toque rápido na linha não insere mais — ensina o gesto, uma vez.
    if (!_lineTapHintShown) {
      _lineTapHintShown = true;
      showToast('Pra inserir um ponto na linha, segure o dedo nela (e arraste pra posicionar).', 4500);
    }
  };
  const onTouch = (ev) => { if (ev.touches && ev.touches.length > 1) disarm(); };
  timer = setTimeout(() => {
    disarm();
    if (!drawingMode || previewMode || trackpoints.length < 2) return;
    try { navigator.vibrate?.(12); } catch (_) { /* sem vibração */ }
    startLineInsert(last, target, pointerId);
  }, LINE_HOLD_MS);
  target.addEventListener('pointermove', onMove);
  target.addEventListener('pointerup', onUp);
  target.addEventListener('pointercancel', disarm);
  container.addEventListener('touchstart', onTouch, true);
}

function startLineInsert(e, target, pointerId) {
  const startLatLng = map.mouseEventToLatLng(e);
  const idx = findInsertIndex(startLatLng);
  // Vizinhos por REFERÊNCIA: o índice é resolvido de novo ao soltar.
  const prevTp = trackpoints[idx - 1] || null;
  const nextTp = trackpoints[idx] || null;
  lineInsertActive = true;
  // Suspend map panning so the drag moves the ghost, not the map.
  map.dragging.disable();
  const isTouch = e.pointerType === 'touch';
  const container = map.getContainer();

  try { target.setPointerCapture(pointerId); } catch (_) { /* ok without it */ }

  const ghost = L.marker(startLatLng, {
    icon: tpIcon(false, ''),
    interactive: false,
    keyboard: false,
    zIndexOffset: 2000,
  }).addTo(map);
  const preview = L.polyline([], {
    color: tokens.map.route.line,
    weight: 2,
    opacity: 0.8,
    dashArray: '4 5',
    interactive: false,
  }).addTo(map);

  const prevLatLng = prevTp?.marker.getLatLng();
  const nextLatLng = nextTp?.marker.getLatLng();
  const drawPreview = (latlng) => {
    const segs = [];
    if (prevLatLng) segs.push([prevLatLng, latlng]);
    if (nextLatLng) segs.push([latlng, nextLatLng]);
    preview.setLatLngs(segs);
  };
  drawPreview(startLatLng);

  let lastLatLng = startLatLng;
  const onMove = (ev) => {
    if (ev.pointerId !== pointerId) return;
    L.DomEvent.preventDefault(ev); // stop the page from scrolling under a touch
    lastLatLng = map.mouseEventToLatLng(ev);
    ghost.setLatLng(lastLatLng);
    drawPreview(lastLatLng);
  };
  const cleanup = () => {
    L.DomEvent.off(target, 'pointermove', onMove);
    L.DomEvent.off(target, 'pointerup', onUp);
    L.DomEvent.off(target, 'pointercancel', onCancel);
    container.removeEventListener('touchstart', onTouch, true);
    try { target.releasePointerCapture(pointerId); } catch (_) { /* already gone */ }
    map.removeLayer(ghost);
    map.removeLayer(preview);
    map.dragging.enable();
    // The trailing `click` from a mouse press lands on the map container (the
    // common ancestor when released off the line); swallow it next tick so
    // onMapClickInDrawing doesn't append a point at the end. (No toque o
    // click sintetizado vem mais tarde — janela maior.)
    setTimeout(() => { lineInsertActive = false; if (!_routesInFlight) scheduleRouteSweep(); }, isTouch ? 400 : 0);
  };
  const onUp = (ev) => {
    if (ev.pointerId !== pointerId) return;
    L.DomEvent.preventDefault(ev);
    const dropLatLng = map.mouseEventToLatLng(ev);
    cleanup();
    // Índice de agora (a lista pode ter mudado durante o gesto); se o par
    // agarrado deixou de ser vizinho, recalcula pelo ponto de soltura.
    let at = nextTp ? trackpoints.indexOf(nextTp) : trackpoints.length;
    if (at < 0 || (prevTp && trackpoints[at - 1] !== prevTp)) at = findInsertIndex(dropLatLng);
    insertWaypointAt(at, dropLatLng);
  };
  const onCancel = (ev) => { if (!ev || ev.pointerId === pointerId) cleanup(); };
  // Segundo dedo = pinça: cancela a inserção (o zoom segue com o Leaflet).
  const onTouch = (ev) => { if (ev.touches && ev.touches.length > 1) cleanup(); };
  L.DomEvent.on(target, 'pointermove', onMove);
  L.DomEvent.on(target, 'pointerup', onUp);
  L.DomEvent.on(target, 'pointercancel', onCancel);
  if (isTouch) container.addEventListener('touchstart', onTouch, true);
}

// Find the index where a new waypoint should be inserted: the segment whose
// drawn geometry (o caminho roteado/denso, não só a corda entre waypoints)
// passes closest to the press. Uses a simple flat-Earth approximation — fine
// at the scales the editor works at.
function findInsertIndex(latlng) {
  let bestIdx = trackpoints.length;
  let bestDist = Infinity;
  for (let i = 0; i < trackpoints.length - 1; i++) {
    const a = trackpoints[i].marker.getLatLng();
    const b = trackpoints[i + 1].marker.getLatLng();
    const path = trackpoints[i + 1].pathFromPrev;
    let d;
    if (Array.isArray(path) && path.length > 2) {
      d = Infinity;
      for (let k = 1; k < path.length; k++) {
        const dk = pointToSegmentDistance(latlng,
          { lat: path[k - 1][0], lng: path[k - 1][1] }, { lat: path[k][0], lng: path[k][1] });
        if (dk < d) d = dk;
      }
    } else {
      d = pointToSegmentDistance(latlng, a, b);
    }
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i + 1;
    }
  }
  return bestIdx;
}

function pointToSegmentDistance(p, a, b) {
  const dx = b.lng - a.lng;
  const dy = b.lat - a.lat;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ddx = p.lng - a.lng, ddy = p.lat - a.lat;
    return Math.sqrt(ddx * ddx + ddy * ddy);
  }
  const t = Math.max(
    0,
    Math.min(1, ((p.lng - a.lng) * dx + (p.lat - a.lat) * dy) / lenSq),
  );
  const cx = a.lng + t * dx;
  const cy = a.lat + t * dy;
  return Math.hypot(p.lng - cx, p.lat - cy);
}

async function insertWaypointAt(idx, latlng, init = {}) {
  // Plain trackpoint by default — same as a click-to-add. The user can
  // toggle the POI flag in the marker popup if they want. `init` lets a
  // caller pre-set name/POI (a busca de endereços rotula o ponto com o
  // endereço escolhido).
  const tp = createTrackpoint(latlng, init);
  trackpoints.splice(idx, 0, tp);

  // Wire pathFromPrev for the inserted waypoint, then rebuild the next one's
  // path (since its previous waypoint is now the inserted one, not its old
  // neighbor).
  if (idx > 0) {
    tp.pathFromPrev = straightPath(
      trackpoints[idx - 1].marker.getLatLng(),
      tp.marker.getLatLng(),
    );
  } else {
    tp.pathFromPrev = null;
  }
  const next = trackpoints[idx + 1] || null;
  if (next) {
    next.pathFromPrev = straightPath(
      tp.marker.getLatLng(),
      next.marker.getLatLng(),
    );
  }
  redrawAndMetrics();
  updateTraceControls();

  // Os dois segmentos novos em paralelo, por referência (ver onMarkerDragEnd).
  const jobs = [idx > 0 ? routeNewSegment(tp) : null, next ? routeNewSegment(next) : null]
    .filter(Boolean);
  pushHistory();   // na hora — ver onMapClickInDrawing
  if (jobs.length) {
    await Promise.all(jobs);
    redrawAndMetrics();
  }
}

// ─── Busca de endereços (geocoding) ──────────────────────────────────────────
// Botão 🔍 na coluna de controles do Leaflet (abaixo do zoom) abre um painel
// de busca com typeahead via Photon (komoot) — feito pra autocomplete, ao
// contrário do Nominatim, cuja política de uso PROÍBE typeahead. Se o Photon
// um dia sumir, o fallback é o Nominatim em modo buscar-ao-Enter
// (nominatim.openstreetmap.org/search?format=jsonv2&accept-language=pt-BR).
// Escolher um resultado:
//   • com o editor de traçado aberto → vira o PRÓXIMO waypoint da rota, com o
//     endereço como rótulo — dá pra montar partida → paradas → chegada só
//     buscando endereços em sequência;
//   • fora do editor → voa até o lugar e solta um pino temporário cujo popup
//     oferece "Rota da minha localização até aqui", "Rota do fim do traçado
//     até aqui" (ver "Traçar até aqui" abaixo) e "Traçar a partir daqui"
//     (entra no editor com o endereço como ponto de partida). O pino nunca
//     vira trackpoint nem persiste.
const geoSearchBtn = document.getElementById('geo-search-btn');
const geoSearchPanel = document.getElementById('geo-search-panel');
const geoSearchInput = document.getElementById('geo-search-input');
const geoSearchList = document.getElementById('geo-search-results');
const geoSearchStatus = document.getElementById('geo-search-status');
let geoSearchTimer = null;
let geoSearchAbort = null;     // AbortController da busca em voo (latest-wins)
let geoSearchResults = [];
let geoSearchLastQuery = '';   // query dos resultados exibidos (p/ Enter direto)
let geoSearchActiveIdx = -1;   // item destacado via ↑/↓
let geoSearchMarker = null;    // pino temporário do modo fora-do-editor
let geoSearchPickTs = 0;       // guarda anti-clique-fantasma (ver onMapClickInDrawing)

// O BOTÃO já foi estacionado na coluna top-left lá em cima, junto com o
// header-toggle (ver o comentário de "destino comum" naquele bloco) — aqui só
// resta blindar o PAINEL: em modo de desenho, um clique que vazasse pro mapa
// viraria trackpoint.
if (geoSearchPanel) {
  L.DomEvent.disableClickPropagation(geoSearchPanel);
  L.DomEvent.disableScrollPropagation(geoSearchPanel);
}

async function photonGeocode(query) {
  geoSearchAbort?.abort();
  const ctrl = new AbortController();
  geoSearchAbort = ctrl;
  const c = map.getCenter();
  // lat/lon + location_bias_scale puxam o ranking pro que está na tela (São
  // Paulo na prática) sem excluir o resto; sem `lang` — o Photon só tem
  // en/de/fr e resultados BR já vêm em português por padrão.
  const url = 'https://photon.komoot.io/api/?' + new URLSearchParams({
    q: query,
    limit: '6',
    lat: c.lat.toFixed(5),
    lon: c.lng.toFixed(5),
    location_bias_scale: '0.4',
    zoom: String(Math.min(16, Math.round(map.getZoom()))),
  });
  const resp = await fetch(url, { signal: ctrl.signal });
  if (!resp.ok) throw new Error(`Photon HTTP ${resp.status}`);
  const data = await resp.json();
  const seen = new Set();
  const items = [];
  for (const f of data.features || []) {
    const p = f.properties || {};
    const [lng, lat] = f.geometry?.coordinates || [];
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const key = p.osm_id != null ? `${p.osm_type || ''}/${p.osm_id}` : `${lat},${lng}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = p.name || [p.street, p.housenumber].filter(Boolean).join(', ');
    if (!label) continue;
    const detail = [p.district, p.city, p.state].filter(Boolean).join(', ');
    items.push({ label, detail, lat, lng });
  }
  return items;
}

// O painel é filho do container do mapa; ancora ele ao lado do botão na hora
// de abrir (a posição do botão varia com a topbar oculta, safe-area etc.).
function positionGeoSearchPanel() {
  const mapRect = map.getContainer().getBoundingClientRect();
  const btnRect = geoSearchBtn.getBoundingClientRect();
  if (window.innerWidth <= 600) {
    // Tela estreita: largura (quase) toda, no TOPO do mapa (cobre os botões
    // da coluna — o "Fechar" do painel fecha). Abaixo do 🔍 a lista caía atrás do
    // teclado do celular: sobravam ~2 resultados visíveis. width:auto libera
    // o esticamento left+right (o CSS fixa 320px pro desktop).
    geoSearchPanel.style.top = '8px';
    geoSearchPanel.style.left = '8px';
    geoSearchPanel.style.right = '8px';
    geoSearchPanel.style.width = 'auto';
  } else {
    geoSearchPanel.style.top = `${Math.round(btnRect.top - mapRect.top)}px`;
    geoSearchPanel.style.left = `${Math.round(btnRect.right - mapRect.left + 8)}px`;
    geoSearchPanel.style.right = 'auto';
    geoSearchPanel.style.width = '';
  }
  fitGeoSearchList();
}

// A lista cabe no que SOBRA da tela visível (visualViewport encolhe com o
// teclado virtual) — rolando dentro dela, em vez de continuar atrás do
// teclado.
function fitGeoSearchList() {
  if (!geoSearchList || geoSearchPanel.hidden) return;
  const vv = window.visualViewport;
  const visibleBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
  const top = geoSearchList.getBoundingClientRect().top;
  const avail = Math.floor(visibleBottom - top - 60);   // status + atribuição + folga
  geoSearchList.style.maxHeight = `${Math.max(96, avail)}px`;
}
window.visualViewport?.addEventListener('resize', () => fitGeoSearchList());

function setGeoSearchStatus(msg) {
  geoSearchStatus.textContent = msg;
  geoSearchStatus.hidden = !msg;
}

function openGeoSearch() {
  geoSearchPanel.hidden = false;
  positionGeoSearchPanel();
  geoSearchBtn.setAttribute('aria-pressed', 'true');
  geoSearchInput.focus();
  geoSearchInput.select();
}

function closeGeoSearch() {
  clearTimeout(geoSearchTimer);
  geoSearchAbort?.abort();
  geoSearchPanel.hidden = true;
  geoSearchBtn.setAttribute('aria-pressed', 'false');
  setGeoSearchStatus('');
  renderGeoSearchResults([]);
}

function renderGeoSearchResults(items) {
  geoSearchResults = items;
  geoSearchActiveIdx = -1;
  geoSearchInput.removeAttribute('aria-activedescendant');
  geoSearchList.textContent = '';
  items.forEach((item, i) => {
    const li = document.createElement('li');
    li.id = `geo-search-opt-${i}`;
    li.setAttribute('role', 'option');
    const label = document.createElement('span');
    label.className = 'geo-search-label';
    label.textContent = item.label;
    li.appendChild(label);
    if (item.detail) {
      const detail = document.createElement('span');
      detail.className = 'geo-search-detail';
      detail.textContent = item.detail;
      li.appendChild(detail);
    }
    li.addEventListener('click', () => pickGeoSearchResult(item));
    geoSearchList.appendChild(li);
  });
  fitGeoSearchList();
}

function setGeoSearchActive(idx) {
  const rows = geoSearchList.children;
  if (!rows.length) return;
  geoSearchActiveIdx = ((idx % rows.length) + rows.length) % rows.length;
  for (let i = 0; i < rows.length; i++) {
    rows[i].classList.toggle('is-active', i === geoSearchActiveIdx);
  }
  const active = rows[geoSearchActiveIdx];
  geoSearchInput.setAttribute('aria-activedescendant', active.id);
  active.scrollIntoView({ block: 'nearest' });
}

async function runGeoSearch() {
  const q = geoSearchInput.value.trim();
  if (q.length < 3) {
    geoSearchAbort?.abort();
    renderGeoSearchResults([]);
    setGeoSearchStatus('');
    return;
  }
  setGeoSearchStatus('Buscando…');
  try {
    const items = await photonGeocode(q);
    geoSearchLastQuery = q;
    renderGeoSearchResults(items);
    setGeoSearchStatus(items.length ? '' : 'Nenhum resultado — tente incluir bairro ou cidade');
  } catch (err) {
    if (err.name === 'AbortError') return; // superada por uma busca mais nova
    console.warn('[geo-search]', err);
    renderGeoSearchResults([]);
    setGeoSearchStatus('Erro de rede na busca');
  }
}

async function pickGeoSearchResult(item) {
  // Carimbo ANTES de mexer no DOM: o handler de clique do container (Leaflet)
  // roda logo depois deste, no mesmo dispatch — sem isto o clique no <li>
  // recém-removido virava clique no mapa e adicionava um ponto extra num
  // lugar aleatório (ver o guard em onMapClickInDrawing).
  geoSearchPickTs = Date.now();
  const latlng = L.latLng(item.lat, item.lng);
  const targetZoom = Math.max(map.getZoom(), 15);
  if (drawingMode && !previewMode) {
    // Vira o próximo waypoint; o painel fica aberto pro loop buscar→adicionar
    // de vários endereços em sequência (partida → paradas → chegada).
    geoSearchInput.value = '';
    renderGeoSearchResults([]);
    setGeoSearchStatus('');
    map.flyTo(latlng, targetZoom);
    await insertWaypointAt(trackpoints.length, latlng, { name: item.label });
    geoSearchInput.focus();
  } else {
    closeGeoSearch();
    map.flyTo(latlng, targetZoom);
    dropGeoSearchPin(item, latlng);
  }
}

function removeGeoSearchPin() {
  if (geoSearchMarker) {
    map.removeLayer(geoSearchMarker);
    geoSearchMarker = null;
  }
}

function dropGeoSearchPin(item, latlng) {
  removeGeoSearchPin();
  const marker = L.marker(latlng);
  const div = document.createElement('div');
  div.className = 'geo-search-popup';
  const title = document.createElement('strong');
  title.textContent = item.label;
  div.appendChild(title);
  if (item.detail) {
    const detail = document.createElement('span');
    detail.className = 'geo-search-detail';
    detail.textContent = item.detail;
    div.appendChild(detail);
  }
  // "Traçar até aqui": da minha localização / do fim do traçado (ver
  // routeToRowHtml — os cliques são tratados por delegação no documento).
  div.insertAdjacentHTML('beforeend', routeToRowHtml(latlng.lat, latlng.lng, item.label));
  const traceHere = document.createElement('button');
  traceHere.type = 'button';
  traceHere.textContent = '🗺︎ Traçar a partir daqui';
  traceHere.addEventListener('click', async () => {
    geoSearchPickTs = Date.now(); // o popup some sob o cursor — mesmo guard
    removeGeoSearchPin();
    // Entrar no editor começa um traçado NOVO — o endereço vira o ponto de
    // PARTIDA. O rascunho que havia fica guardado (↶ / Restaurar).
    let stashed = null;
    if (!drawingMode) stashed = prepareEditorReplace();
    else if (previewMode) exitPreviewMode();
    await insertWaypointAt(trackpoints.length, latlng, { name: item.label });
    if (stashed) announceStashedDraft('Traçado novo a partir daqui', stashed);
  });
  div.appendChild(traceHere);
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '✕ Remover pino';
  remove.addEventListener('click', () => removeGeoSearchPin());
  div.appendChild(remove);
  marker.bindPopup(div);
  marker.addTo(map).openPopup();
  // O flyTo em andamento fecha o popup quando a animação de zoom começa;
  // reabre quando o mapa assenta (no-op se já estiver aberto).
  map.once('moveend', () => {
    if (geoSearchMarker === marker) marker.openPopup();
  });
  geoSearchMarker = marker;
}

// ─── "Traçar até aqui" (popups de pontos clicáveis) ─────────────────────────
// O pino da busca de endereços, bicicletários, paraciclos, fotos, vídeos, Onde
// comer e estações ganham no popup uma fila com dois botões:
//   • "da minha localização até aqui" → traçado NOVO [onde estou → o ponto]
//     (o rascunho que havia sai do caminho guardado, como nos carregamentos);
//   • "do fim do traçado até aqui" → o ponto vira o PRÓXIMO waypoint do
//     traçado em andamento — o do editor aberto ou, com ele fechado, o
//     rascunho guardado (reaberto). Só aparece quando há um.
// O HTML é uma fila com data-lat/lng/name (routeToRowHtml), embutida por quem
// monta o popup; os cliques são tratados aqui, por delegação no documento —
// vale também pra cópia do popup de foto na folha (photo-fallback-modal).
// Traçado novo por atalho não nasce em "Reta": quem pede uma rota até um lugar
// quer um caminho — o de menor energia pelo viário, a especialidade da casa.
const ROUTE_TO_DEFAULT_MODE = 'energy_road';

function hasDraftRoute() {
  if (drawingMode) return trackpoints.length >= 1;
  return !!readStoredDraft(TRACE_DRAFT_KEY);
}

// `fixed`: popup montado UMA vez (fotos — e possivelmente antes de o editor
// existir): não lê estado; o botão "do fim" nasce oculto e syncRouteToRows
// acerta a cada abertura.
function routeToRowHtml(lat, lng, name, { fixed = false } = {}) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return '';
  const end = !fixed && hasDraftRoute();
  return `<div class="route-to" data-lat="${lat}" data-lng="${lng}" data-name="${escapeHtml(name || '')}">`
    + `<button type="button" class="route-to-btn" data-from="me">${uiIcon('location')} Rota da minha localização até aqui</button>`
    + `<button type="button" class="route-to-btn" data-from="end"${end ? '' : ' hidden'}>${uiIcon('trace')} Rota do fim do traçado até aqui</button>`
    + '</div>';
}
function syncRouteToRows(root) {
  const has = hasDraftRoute();
  for (const b of (root || document).querySelectorAll('.route-to-btn[data-from="end"]')) b.hidden = !has;
}
map.on('popupopen', (e) => syncRouteToRows(e.popup.getElement?.()));

// Onde estou AGORA: o último fix do "Mostrar minha localização" se ele está
// ligado; senão um pedido avulso ao navegador (o toque no botão é o gesto que
// autoriza a pergunta de permissão).
function getMyLatLng() {
  const live = locateControl?._active ? locateControl._event?.latlng : null;
  if (live) return Promise.resolve(L.latLng(live.lat, live.lng));
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) { reject(new Error('sem geolocalização')); return; }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve(L.latLng(pos.coords.latitude, pos.coords.longitude)),
      reject,
      { enableHighAccuracy: true, maximumAge: 15000, timeout: 15000 },
    );
  });
}
function myLocationErrorText(err) {
  if (err?.code === 1) return geoDeniedHelp();
  return 'Não consegui obter sua localização agora — tente de novo em céu aberto.';
}
function setTraceRoutingMode(mode) {
  routingMode = mode;
  traceRoutingMode.value = mode;
}

let _routeToBusy = false;   // um pedido de localização por vez (toque duplo)
async function routeFromMyLocationTo(latlng, name) {
  if (_routeToBusy) return;
  _routeToBusy = true;
  try {
    showToast('Buscando sua localização…', 15000);
    let me;
    try { me = await getMyLatLng(); }
    catch (err) { showToast(myLocationErrorText(err), 9000); return; }
    closePhotoPreview();
    removeGeoSearchPin();
    // Traçado NOVO: o que havia (editor aberto ou rascunho guardado) sai do
    // caminho guardado — ↶ / "↺ Restaurar" trazem de volta.
    const stashed = prepareEditorReplace();
    if (previewMode) exitPreviewMode();
    for (const t of trackpoints) map.removeLayer(t.marker);
    trackpoints = [];
    pendingRouteSeq++;
    currentSavedRouteId = null;
    defaultSaveName = '';
    if (routingMode === 'straight') setTraceRoutingMode(ROUTE_TO_DEFAULT_MODE);
    map.fitBounds(L.latLngBounds([me, latlng]).pad(0.15), { maxZoom: 16 });
    // "Partida", não "minha localização": o nome do ponto vai junto no GPX e
    // no link de quem compartilhar a rota.
    await insertWaypointAt(0, me, { name: 'Partida' });
    const routed = insertWaypointAt(trackpoints.length, latlng, name ? { name } : {});
    announceStashedDraft('Rota da sua localização até aqui', stashed);
    await routed;
  } finally {
    _routeToBusy = false;
  }
}

async function routeFromDraftEndTo(latlng, name) {
  if (!hasDraftRoute()) {
    showToast('Não há traçado em andamento — use “da minha localização” ou comece um no Traçar.', 6000);
    return;
  }
  closePhotoPreview();
  removeGeoSearchPin();
  if (!drawingMode) {
    enterDrawingMode();
    restoreTraceDraft();   // o rascunho guardado volta (com o modo dele)
  } else if (previewMode) {
    exitPreviewMode();
  }
  const end = trackpoints[trackpoints.length - 1]?.marker.getLatLng();
  // Só mexe na vista se o fim do traçado não está nela (o destino está: foi
  // clicado agora).
  if (end && !map.getBounds().contains(end)) {
    map.fitBounds(L.latLngBounds([end, latlng]).pad(0.15), { maxZoom: 16 });
  }
  await insertWaypointAt(trackpoints.length, latlng, name ? { name } : {});
}

document.addEventListener('click', (ev) => {
  const btn = ev.target.closest?.('.route-to-btn[data-from]');
  if (!btn) return;
  const row = btn.closest('.route-to');
  const lat = Number(row?.dataset.lat), lng = Number(row?.dataset.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
  ev.preventDefault();
  geoSearchPickTs = Date.now();   // o popup some sob o cursor — ver onMapClickInDrawing
  const latlng = L.latLng(lat, lng);
  const name = row.dataset.name || '';
  const run = btn.dataset.from === 'end' ? routeFromDraftEndTo : routeFromMyLocationTo;
  run(latlng, name).catch((err) => {
    problemToast('traçar até aqui', err);
  });
});

geoSearchBtn?.addEventListener('click', () => {
  if (geoSearchPanel.hidden) openGeoSearch();
  else closeGeoSearch();
});
geoSearchInput?.addEventListener('input', () => {
  clearTimeout(geoSearchTimer);
  geoSearchTimer = setTimeout(runGeoSearch, 350);
});
geoSearchInput?.addEventListener('keydown', (e) => {
  // Nada daqui deve vazar pro keydown global: Esc cancelaria o modo de
  // desenho e Cmd+Z desfaria um waypoint em vez do texto digitado.
  e.stopPropagation();
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    setGeoSearchActive(geoSearchActiveIdx + 1);
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    setGeoSearchActive(geoSearchActiveIdx - 1);
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const q = geoSearchInput.value.trim();
    if (isCoarsePointer()) {
      // No celular o "Buscar" do teclado é também o jeito de BAIXAR o
      // teclado — ele só busca (se precisar) e libera a tela pros
      // resultados; escolher é tocar num deles. (Escolher o 1º de cara
      // acrescentava um waypoint no editor sem o usuário ver a lista.)
      if (!(geoSearchResults.length && q === geoSearchLastQuery)) {
        clearTimeout(geoSearchTimer);
        runGeoSearch();
      }
      geoSearchInput.blur();
    } else if (geoSearchActiveIdx >= 0 && geoSearchResults[geoSearchActiveIdx]) {
      pickGeoSearchResult(geoSearchResults[geoSearchActiveIdx]);
    } else if (geoSearchResults.length && q === geoSearchLastQuery) {
      pickGeoSearchResult(geoSearchResults[0]);
    } else {
      clearTimeout(geoSearchTimer);
      runGeoSearch();
    }
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeGeoSearch();
  }
});
document.getElementById('geo-search-close')?.addEventListener('click', () => closeGeoSearch());
// Fora do editor, tocar no mapa fecha a busca (no editor o toque vira ponto
// e o painel segue aberto pro loop buscar → adicionar).
map.on('click', () => {
  if (drawingMode || !geoSearchPanel || geoSearchPanel.hidden) return;
  if (Date.now() - geoSearchPickTs < 700) return;
  closeGeoSearch();
});

// ─── FABDEM (1°×1° COG tiles hospedadas no R2, fabdem.pedalhidrografi.co) ────
// Range-fetch só dos tiles (512²) que cobrem cada ponto/bbox. geotiff.js
// (3.0.5, MIT) é VENDORADO em lib/geotiff/ e carregado sob demanda — do CDN,
// uma falha do jsdelivr (ou um bloqueador) deixava o relevo inteiro de fora;
// window.GeoTIFF expõe a API. Os tiles ficam na
// RAIZ do bucket (sem segmento /fabdem/) — nomes Bristol direto na base.
// A abertura/leitura de TODO DEM passa pela seção "Leitura de COGs" abaixo.
const FABDEM_BASE_URL = 'https://fabdem.pedalhidrografi.co/';
const FABDEM_ARCSEC   = 1 / 3600;            // ~30 m no equador
const GEOTIFF_URL     = './lib/geotiff/geotiff.js';

let _geoTiffPromise = null;
async function ensureGeoTIFF() {
  if (!_geoTiffPromise) {
    _geoTiffPromise = (async () => {
      if (!window.GeoTIFF) await loadScript(GEOTIFF_URL);
      return window.GeoTIFF;
    })();
    _geoTiffPromise.catch(() => { _geoTiffPromise = null; });
  }
  return _geoTiffPromise;
}

// Convenção do bucket: SW corner, hemisfério antes dos dígitos.
//   lat=-24, lon=-47  →  S24W047_FABDEM_V1-2.tif
function fabdemTileName(lat, lon) {
  const ns = lat >= 0 ? 'N' : 'S';
  const ew = lon >= 0 ? 'E' : 'W';
  const la = String(Math.abs(lat)).padStart(2, '0');
  const lo = String(Math.abs(lon)).padStart(3, '0');
  return `${ns}${la}${ew}${lo}_FABDEM_V1-2.tif`;
}

// Tile 1°×1° aberto (só o IFD — os pixels vêm por demTile). null = sem tile
// (404 no mar/fora da cobertura, definitivo) ou fora do ar agora (rede — nova
// tentativa em COG_RETRY_MS; ver openCogHandle).
function openFabdemTile(latLo, lonLo) {
  return openCogHandle(FABDEM_BASE_URL + fabdemTileName(latLo, lonLo), 'FABDEM');
}

// Interpolação BILINEAR em (u, v) — coords de pixel CENTRADAS (já descontado o
// 0.5 da borda: o valor da célula k mora em k e os vizinhos são floor(u) e
// floor(u)+1). `px(c, r)` devolve o pixel (ou undefined fora da imagem/janela).
// Cantos nodata / NaN / fora são descartados e os pesos renormalizados (degrada
// com graça nas bordas de cobertura); null se nenhum dos 4 cantos vale. A
// bilinear suaviza o serrilhado do nearest-neighbor — perfil de elevação mais
// fiel à rampa real da célula, sem saltos de ±meia-célula entre pontos.
function bilinearAt(px, u, v, nodata) {
  const c0 = Math.floor(u), r0 = Math.floor(v);
  const fu = u - c0, fv = v - r0;
  const corners = [
    [r0,     c0,     (1 - fu) * (1 - fv)],
    [r0,     c0 + 1, fu * (1 - fv)],
    [r0 + 1, c0,     (1 - fu) * fv],
    [r0 + 1, c0 + 1, fu * fv],
  ];
  let acc = 0, wsum = 0;
  for (const [r, c, w] of corners) {
    if (w <= 0) continue;
    const val = px(c, r);
    if (val === undefined || !Number.isFinite(val) || (nodata != null && val === nodata)) continue;
    acc += val * w; wsum += w;
  }
  return wsum > 0 ? acc / wsum : null;
}

// Muitos pontos: agrupa por tile 1°×1° e amostra só os tiles 512² do COG que
// CONTÊM pontos (sampleDemPoints). `out.unavailable` = algum tile estava fora
// do ar (rede) — quem cair pra fonte seguinte marca os valores como
// provisórios (ver fetchMissingElevations).
async function sampleFabdemBatch(points /* [[lat, lng], …] */, signal) {
  const out = new Array(points.length).fill(null);
  if (!points.length) return out;
  // Créditos públicos esgotados: o FABDEM não é lido. `unavailable` faz a
  // fonte seguinte responder como PROVISÓRIA — os pontos são refeitos quando
  // os créditos voltam (applyPool → onDemRecovered), como numa queda de rede.
  if (poolEmpty) {
    out.unavailable = true;
    notePoolElevation();
    return out;
  }
  const groups = new Map();   // "latLo_lonLo" → { latLo, lonLo, idxs: [origIdx,…] }
  points.forEach(([lat, lng], i) => {
    const latLo = Math.floor(lat);
    const lonLo = Math.floor(lng);
    const k = `${latLo}_${lonLo}`;
    if (!groups.has(k)) groups.set(k, { latLo, lonLo, idxs: [] });
    groups.get(k).idxs.push(i);
  });
  for (const { latLo, lonLo, idxs } of groups.values()) {
    const t = await openFabdemTile(latLo, lonLo);
    if (!t) {
      if (cogTemporarilyDown(FABDEM_BASE_URL + fabdemTileName(latLo, lonLo))) out.unavailable = true;
      continue;
    }
    const vals = await sampleDemPoints(t, idxs.map((i) => points[i]), signal);
    idxs.forEach((i, k) => { if (vals[k] != null) out[i] = vals[k]; });
  }
  return out;
}

// ─── DEM local de SP (sampa_geral): COG único EPSG:4326 (~5 m) ───────────────
// COG único hospedado em telhas.pedalhidrografi.co (IFD0 ~5,3 m + overviews
// AVERAGE de ~10,7/21/43/85/171 m); geotiff.js puxa só os tiles necessários
// por Range request. Mesma matemática de pixel do FABDEM (ambos EPSG:4326), só
// que UMA imagem em vez de tiles 1°×1°. Aberto sob demanda; ativo apenas
// quando params.useSampaDem está ligado.
const SAMPA_DEM_URL = 'https://telhas.pedalhidrografi.co/dem/sampa_geral.tif';

// Constrói o "handle" de DEM a partir de uma imagem geotiff.js já aberta:
// origin/resolution/bounds/nodata + `level0` (a grade de tiles da resolução
// cheia) + `key` (identidade no cache de tiles). Compartilhado entre o DEM de
// SP e o FABDEM (Range fetch de URL) e o DEM custom (GeoTIFF carregado de
// arquivo). A matemática de pixel assume EPSG:4326 (graus).
function demHandleFromImage(image, tiff = null, key = '') {
  const origin = image.getOrigin();         // [oX(west lon), oY(north lat)]
  const resolution = image.getResolution(); // [rX>0, rY<0]
  const W = image.getWidth();
  const H = image.getHeight();
  const nodataRaw = image.fileDirectory.getValue
    ? image.fileDirectory.getValue('GDAL_NODATA')
    : image.fileDirectory.GDAL_NODATA;
  const nodata = nodataRaw != null ? parseFloat(nodataRaw) : null;
  const bounds = {
    west:  origin[0],
    north: origin[1],
    east:  origin[0] + W * resolution[0],
    south: origin[1] + H * resolution[1],
  };
  const h = { image, tiff, key, origin, resolution, W, H, nodata, bounds, levels: null, _levelsP: null };
  h.level0 = demLevel(image, h, 0);
  return h;
}

function openSampaDem() {
  return openCogHandle(SAMPA_DEM_URL, 'DEM de SP');
}

// ─── DEM custom (GeoTIFF carregado de arquivo, EPSG:4326) ────────────────────
// Carregado em memória pelo modal "Fontes de dados"; tem PRIORIDADE sobre o DEM
// de SP e o FABDEM onde cobrir (na amostragem e no mosaico do roteamento). Mesmo
// handle/matemática do DEM de SP — só que a imagem vem de um ArrayBuffer
// (fromArrayBuffer) em vez de Range fetch. Efêmero: some ao recarregar a página.
let _customDem = null;   // { image, …, bounds, projected, name } | null
let _customDemSeq = 0;
async function setCustomDem(file) {
  const GeoTIFF = await ensureGeoTIFF();
  const buf = await file.arrayBuffer();
  const tiff = await GeoTIFF.fromArrayBuffer(buf);
  const h = demHandleFromImage(await tiff.getImage(), tiff, `custom#${++_customDemSeq}`);
  // Aviso de CRS: a matemática de pixel é em graus (EPSG:4326). Um DEM projetado
  // (UTM/Web Mercator…) amostraria errado. Detecta por DUAS vias: a geokey
  // ProjectedCSTypeGeoKey (presente ⇒ projetado, mesmo que a base seja 4326) E
  // a heurística da resolução — um DEM em metros tem |res| » 0.5° (um grau ≈
  // 111 km; FABDEM/DEM-SP têm res ~1e-4..1e-3°), pegando até GeoTIFF sem geokeys.
  // Não bloqueia (alguns COG 4326 não setam geokeys), só alerta.
  h.projected = Math.abs(h.resolution[0]) > 0.5;
  try {
    const keys = h.image.getGeoKeys ? h.image.getGeoKeys() : {};
    if (keys.ProjectedCSTypeGeoKey) h.projected = true;
  } catch { /* sem geokeys: vale a heurística de resolução acima */ }
  h.name = file.name;
  if (_customDem) demTilesDrop(_customDem.key);
  _customDem = h;
  return h;
}
function clearCustomDem() {
  if (_customDem) demTilesDrop(_customDem.key);
  _customDem = null;
}

function withinSampaDem(b, lat, lng) {
  return lat >= b.south && lat <= b.north && lng >= b.west && lng <= b.east;
}

async function sampleSampaDemBatch(points, signal) {
  const h = await openSampaDem();
  if (!h) {
    const out = new Array(points.length).fill(null);
    if (cogTemporarilyDown(SAMPA_DEM_URL)) out.unavailable = true;
    return out;
  }
  return sampleDemPoints(h, points, signal);
}
async function sampleCustomDemBatch(points, signal) { return sampleDemPoints(_customDem, points, signal); }

// ─── Leitura de COGs (DEM de SP, FABDEM, DEM custom) ─────────────────────────
// Toda leitura de DEM passa por aqui. Antes cada leitura era UMA janela na
// resolução cheia sobre a bbox inteira (10–45 MB por trecho do modo terreno,
// ~7 MB por perfil de rota, ~40 MB no "Estimar" da Câmera), decodificada no
// main thread, sem cache nem cancelamento, e uma falha de rede desligava o DEM
// até recarregar a página. Agora:
//  • ABRIR (openCogHandle): cliente HTTP próprio pro geotiff.js — erro HTTP
//    chega com o status: 4xx é definitivo (fica null a sessão toda), rede/5xx
//    é temporário (nova tentativa em COG_RETRY_MS, com toast avisando que a
//    precisão caiu); aberturas concorrentes são deduplicadas; timeout por
//    requisição.
//  • LER (demTile): por tile do COG (512²), decodificado e guardado num LRU com
//    orçamento em bytes — re-rotear, arrastar ou reabrir na mesma área não
//    baixa nem decodifica de novo. Um tile compartilhado só é cancelado quando
//    NENHUM leitor espera mais por ele (AbortSignal por leitor).
//  • PERFIL (sampleDemPoints): só os tiles que CONTÊM pontos, na resolução cheia
//    — os mesmos pixels e a mesma bilinear de antes, então os números são
//    idênticos.
//  • MOSAICO do roteamento/Câmera (loadDemHandleMosaic): o overview mais grosso
//    que ainda é ≤ a grade de 1″ (~30 m). No DEM de SP é o IFD2 (~21 m,
//    overview AVERAGE): 1/16 dos pixels do IFD0 que era lido.
const COG_RETRY_MS = 30 * 1000;
const COG_REQ_TIMEOUT_MS = 30 * 1000;
const DEM_MOSAIC_MAX_CELLS = 8e6;      // 1″: ~32 MB de Float32 — acima disso é pedido absurdo
const DEM_MOSAIC_MAX_TILES = 48;       // tiles do COG por mosaico (DEM custom denso sem overview)
const demStats = { requests: 0, bytes: 0 };   // diagnóstico (__phidroViario.demStats)

function demAbortError() { return new DOMException('leitura de DEM cancelada', 'AbortError'); }

// Promise que rejeita com AbortError quando ESTE chamador desiste (o trabalho
// por baixo pode seguir pra outros leitores).
function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(demAbortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(demAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

// Cliente do geotiff.js (fromCustomClient). O FetchClient padrão jogava fora o
// status ("Error fetching data.") — sem ele não dá pra separar um 404 (tile que
// não existe) de uma queda de rede. O corpo só é lido em getData(): uma
// resposta 200 a um pedido com Range (servidor/cache ignorando o Range) é
// cortada na hora em vez de baixar o arquivo inteiro.
function makeCogClient(url) {
  return {
    url,
    async request({ headers = {}, signal } = {}) {
      if (signal && signal.aborted) throw demAbortError();
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => ctrl.abort(), COG_REQ_TIMEOUT_MS);
      const done = () => { clearTimeout(timer); if (signal) signal.removeEventListener('abort', onAbort); };
      let res;
      try {
        res = await fetch(url, { headers, signal: ctrl.signal });
      } catch (e) {
        done();
        if (signal && signal.aborted) throw demAbortError();
        throw e;
      }
      if (!res.ok || (res.status === 200 && (headers.Range || headers.range))) {
        ctrl.abort(); done();
        const err = new Error(res.ok ? 'servidor ignorou o Range' : `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      demStats.requests++;
      return {
        status: res.status,
        ok: true,
        getHeader: (name) => res.headers.get(name) || undefined,
        async getData() {
          try {
            const data = await res.arrayBuffer();
            demStats.bytes += data.byteLength;
            return data;
          } catch (e) {
            if (signal && signal.aborted) throw demAbortError();
            throw e;
          } finally { done(); }
        },
      };
    },
  };
}

// url → { promise } (aberto ou abrindo) | { failedAt, until, permanent }
const _cogHandles = new Map();
const _demToastAt = new Map();
let _demRetryTimer = null;

function cogTemporarilyDown(url) {
  const e = _cogHandles.get(url);
  return !!(e && !e.promise && !e.permanent);
}

// Abre um COG remoto (só os IFDs; pixels via demTile). Deduplica aberturas
// concorrentes; falha 4xx = definitiva (null pra sessão toda), qualquer outra
// (rede, 5xx, timeout, geotiff.js que não carregou) = temporária: null até
// COG_RETRY_MS e aí tenta de novo — um tropeço de rede não desliga mais o DEM
// até a página recarregar. `label` identifica a fonte no toast.
function openCogHandle(url, label) {
  const hit = _cogHandles.get(url);
  if (hit) {
    if (hit.promise) return hit.promise;
    if (hit.permanent || Date.now() < hit.until) return Promise.resolve(null);
  }
  const wasDown = !!(hit && !hit.permanent);
  const entry = {};
  entry.promise = (async () => {
    try {
      const GeoTIFF = await ensureGeoTIFF();
      const tiff = await GeoTIFF.fromCustomClient(makeCogClient(url));
      const h = demHandleFromImage(await tiff.getImage(), tiff, url);
      if (wasDown) onDemRecovered(label);
      return h;
    } catch (e) {
      const permanent = e && e.status >= 400 && e.status < 500;
      _cogHandles.set(url, { failedAt: Date.now(), until: Date.now() + COG_RETRY_MS, permanent, label });
      console.info(`[dem] ${label} indisponível (${permanent ? 'definitivo' : 'nova tentativa em 30 s'}): ${e.message}`);
      // 404 de tile do FABDEM = mar/fora da cobertura: não é perda de precisão.
      if (!(permanent && label === 'FABDEM')) noteDemDegraded(label, permanent);
      if (!permanent) armDemRetry();
      return null;
    }
  })();
  _cogHandles.set(url, entry);
  return entry.promise;
}

function noteDemDegraded(label, permanent) {
  // Um aviso COM ação na tela (o "↺ Restaurar" depois de abrir um link/GPX)
  // não é atropelado — este volta na próxima leitura degradada (≤ 30 s).
  const t = document.getElementById('toast');
  if (t && !t.hidden && !t.classList.contains('fade') && t.querySelector('.toast-action')) return;
  const now = Date.now();
  if (now - (_demToastAt.get(label) || 0) < 60 * 1000) return;
  _demToastAt.set(label, now);
  showToast(permanent
    ? `${label} indisponível — relevo por uma fonte menos precisa.`
    : `Sem conexão com o ${label} — relevo menos preciso por enquanto (nova tentativa em 30 s).`, 5000);
}

// Com o editor aberto e elevações provisórias (vindas de uma fonte pior durante
// a queda), tenta reabrir as fontes caídas sozinho — o PWA fica aberto dias.
function armDemRetry() {
  if (_demRetryTimer) return;
  _demRetryTimer = setTimeout(() => {
    _demRetryTimer = null;
    if (!drawingMode || !elevationProvisional.size) return;
    for (const [url, e] of _cogHandles) {
      if (!e.promise && !e.permanent && Date.now() >= e.until) openCogHandle(url, e.label);
    }
  }, COG_RETRY_MS + 1000);
}

function onDemRecovered(label) {
  console.info(`[dem] ${label} de volta`);
  if (resampleProvisionalElevations()) showToast(`${label} de volta — recalculando o perfil.`, 2500);
}
// Os pontos que caíram pra fonte pior (queda de rede, créditos públicos
// esgotados) são reamostrados. Devolve false se não havia nenhum.
function resampleProvisionalElevations() {
  if (!elevationProvisional.size) return false;
  for (const k of elevationProvisional) elevationCache.delete(k);
  elevationProvisional.clear();
  scheduleElevationFetch();
  return true;
}

// Grade de tiles de um nível (IFD0 = resolução cheia; overviews = mais grossos).
// Overviews não têm georreferência própria: a resolução sai do IFD0 × razão de
// tamanhos (mesma conta do image.getResolution(referência) do geotiff.js).
function demLevel(image, h, index) {
  const W = image.getWidth(), H = image.getHeight();
  return {
    image, index, W, H,
    tw: image.getTileWidth(), th: image.getTileHeight(),
    rX: h.resolution[0] * h.W / W,
    rY: h.resolution[1] * h.H / H,
    offsets: null,
  };
}

// Níveis do COG (IFD0 + overviews; máscaras de fora), sob demanda — o perfil
// só usa o IFD0 e não paga o parse dos outros IFDs.
function demLevels(h) {
  if (!h._levelsP) {
    h._levelsP = (async () => {
      const out = [h.level0];
      const n = h.tiff ? await h.tiff.getImageCount() : 1;
      for (let i = 1; i < n; i++) {
        const im = await h.tiff.getImage(i);
        let nst = 0;
        try { nst = im.fileDirectory.getValue('NewSubfileType') || 0; } catch { /* ausente */ }
        if ((nst & 1) && !(nst & 4)) out.push(demLevel(im, h, i));
      }
      h.levels = out;
      return out;
    })();
    h._levelsP.catch(() => { h._levelsP = null; });
  }
  return h._levelsP;
}

// "Pool" pro readRasters do geotiff.js: decodifica no main thread como antes
// (o Pool de verdade cria workers de blob:, barrados pela CSP), mas começa
// cada tile numa macrotarefa própria — tiles que chegam juntos decodificavam
// em cadeia de microtarefas, um bloco só de vários segundos (CPU×4).
const DEM_YIELDING_POOL = {
  bindParameters(compression, params) {
    let decoder = null;
    return {
      async decode(buffer) {
        await yieldToEventLoop();
        if (!decoder) decoder = window.GeoTIFF.getDecoder(compression, params);
        return (await decoder).decode(buffer);
      },
    };
  },
};

// ── Cache de tiles decodificados (LRU com orçamento em bytes) ──
// Chave: handle | nível | tx,ty. Cada entrada conta quantos leitores esperam
// por ela: o download de um tile só é abortado quando o ÚLTIMO desiste.
const _demTiles = new Map();   // chave → { promise, ctrl, users, tile, bytes, hkey }
let _demTileBytes = 0;
function demTileBudget() { return (isCoarsePointer() ? 24 : 64) * 1024 * 1024; }

function demTilesEvict() {
  const budget = demTileBudget();
  if (_demTileBytes <= budget) return;
  for (const [k, e] of _demTiles) {
    if (_demTileBytes <= budget) break;
    if (!e.tile || e.users > 0) continue;
    _demTiles.delete(k);
    _demTileBytes -= e.bytes;
  }
}
// Solta os tiles (de um handle, ou todos) que ninguém está lendo agora.
function demTilesDrop(hkey = null) {
  for (const [k, e] of _demTiles) {
    if (hkey != null && e.hkey !== hkey) continue;
    if (e.users > 0) continue;
    _demTiles.delete(k);
    if (e.tile) _demTileBytes -= e.bytes;
  }
}

async function demTile(h, lv, tx, ty, signal, retried = false) {
  const key = `${h.key}|${lv.index}|${tx},${ty}`;
  let e = _demTiles.get(key);
  if (e) {
    _demTiles.delete(key); _demTiles.set(key, e);   // refresca a posição no LRU
  } else {
    const ctrl = new AbortController();
    e = { ctrl, users: 0, tile: null, bytes: 0, hkey: h.key };
    e.promise = (async () => {
      // As tabelas de offsets do nível numa leitura só (senão o geotiff.js
      // faz 2 ranges minúsculos por tile antes do tile).
      if (!lv.offsets) {
        const fd = lv.image.fileDirectory;
        const names = fd.hasTag && fd.hasTag('TileOffsets') ? ['TileOffsets', 'TileByteCounts'] : ['StripOffsets', 'StripByteCounts'];
        lv.offsets = Promise.all(names.map((n) => fd.loadValue(n)));
        lv.offsets.catch(() => { lv.offsets = null; });
      }
      await lv.offsets;
      const x0 = tx * lv.tw, y0 = ty * lv.th;
      const x1 = Math.min(x0 + lv.tw, lv.W), y1 = Math.min(y0 + lv.th, lv.H);
      const data = await lv.image.readRasters({
        window: [x0, y0, x1, y1], interleave: true, signal: ctrl.signal, pool: DEM_YIELDING_POOL,
      });
      return { data, x0, y0, w: x1 - x0, h: y1 - y0 };
    })();
    _demTiles.set(key, e);
    e.promise.then((tile) => {
      e.tile = tile;
      e.bytes = tile.data.byteLength;
      if (_demTiles.get(key) === e) { _demTileBytes += e.bytes; demTilesEvict(); }
    }, () => { if (_demTiles.get(key) === e) _demTiles.delete(key); });
  }
  touchRoutingMemory();
  e.users++;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    e.users--;
    // Este leitor desistiu e ninguém mais espera: corta o download (um tile
    // que já chegou fica no cache — é trabalho feito).
    if (e.users === 0 && !e.tile && signal && signal.aborted) e.ctrl.abort();
  };
  try {
    return await withAbort(e.promise, signal);
  } catch (err) {
    // O download compartilhado foi abortado por OUTRO leitor que desistiu
    // enquanto este ainda queria o tile: refaz uma vez.
    if (err && err.name === 'AbortError' && !(signal && signal.aborted) && !retried) {
      release();
      if (_demTiles.get(key) === e) _demTiles.delete(key);
      return demTile(h, lv, tx, ty, signal, true);
    }
    throw err;
  } finally {
    release();
  }
}

// Amostra pontos (bilinear, resolução cheia) lendo SÓ os tiles que contêm os
// pontos (e os vizinhos de borda que a bilinear toca). Mesma conta e mesmos
// pixels da janela única de antes — os valores saem idênticos — mas sem
// baixar a bbox inteira da rota. Fora da extensão/nodata → null (o chamador
// cai pra próxima fonte).
async function sampleDemPoints(h, points /* [[lat,lng], …] */, signal) {
  const out = new Array(points.length).fill(null);
  if (!h || !points.length) return out;
  const lv = h.level0;
  const [oX, oY] = h.origin;
  const [rX, rY] = h.resolution;
  const { W, H, tw, th } = lv;
  const groups = new Map();   // tile do canto (c0,r0) → [[i, u, v], …]
  points.forEach(([lat, lng], i) => {
    if (!withinSampaDem(h.bounds, lat, lng)) return;
    const u = (lng - oX) / rX - 0.5;
    const v = (lat - oY) / rY - 0.5;
    const c0 = Math.floor(u), r0 = Math.floor(v);
    if (c0 + 1 < 0 || c0 > W - 1 || r0 + 1 < 0 || r0 > H - 1) return;
    const k = Math.floor(Math.max(0, c0) / tw) * 65536 + Math.floor(Math.max(0, r0) / th);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = []));
    g.push([i, u, v]);
  });
  if (!groups.size) return out;
  const inImage = (c, r) => c >= 0 && r >= 0 && c < W && r < H;
  await mapConcurrent([...groups.values()], 4, async (grp) => {
    // Tiles dos cantos bilineares com peso > 0 dentro da imagem.
    const need = new Map();
    for (const [, u, v] of grp) {
      const c0 = Math.floor(u), r0 = Math.floor(v), fu = u - c0, fv = v - r0;
      for (const [r, c, w] of [[r0, c0, (1 - fu) * (1 - fv)], [r0, c0 + 1, fu * (1 - fv)],
                               [r0 + 1, c0, (1 - fu) * fv], [r0 + 1, c0 + 1, fu * fv]]) {
        if (w <= 0 || !inImage(c, r)) continue;
        const tx = Math.floor(c / tw), ty = Math.floor(r / th);
        need.set(tx * 65536 + ty, [tx, ty]);
      }
    }
    const tiles = new Map();
    try {
      await Promise.all([...need].map(async ([k, [tx, ty]]) => { tiles.set(k, await demTile(h, lv, tx, ty, signal)); }));
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      console.warn(`[dem] leitura de tile falhou: ${e.message}`);
      return;   // como a janela de antes: pontos do grupo ficam null
    }
    const px = (c, r) => {
      if (!inImage(c, r)) return undefined;
      const t = tiles.get(Math.floor(c / tw) * 65536 + Math.floor(r / th));
      return t ? t.data[(r - t.y0) * t.w + (c - t.x0)] : undefined;
    };
    for (const [i, u, v] of grp) {
      const z = bilinearAt(px, u, v, h.nodata);
      if (z != null) out[i] = z;
    }
  });
  return out;
}

// ─── Elevation (FABDEM por padrão; Open-Meteo como fallback) ─────────────────
// Cached by ~1m-rounded lat,lon so dragging/undo doesn't refetch the same
// point. Up to 100 coords per HTTP call; debounced 400ms after user activity.
const elevationCache = new Map();
let elevationDebounceTimer = null;
let elevationFetchSeq = 0;
// Geração da FONTE de elevação: só muda quando a fonte muda (toggle de DEM,
// DEM custom — ver recomputeAfterDemChange). Uma leitura que termina depois de
// uma edição continua valendo (o ponto é o mesmo); só a troca de fonte a
// descarta — e aborta as leituras em voo.
let elevationSourceGen = 0;
let elevationAbort = new AbortController();
// ponto → leitura em voo que vai preenchê-lo (uma busca mais nova espera por
// ela em vez de ler o mesmo ponto de novo).
const elevationInflight = new Map();
// Pontos preenchidos por uma fonte PIOR porque a melhor estava fora do ar
// (rede): voltam a ser lidos quando ela volta (onDemRecovered).
const elevationProvisional = new Set();

function elevKey(lat, lng) {
  return `${lat.toFixed(5)},${lng.toFixed(5)}`;
}

function pathLatLngArray() {
  return assembleLatLngs().map((ll) => [ll.lat, ll.lng]);
}

// Achata o perfil de elevação do DISPLAY nos vãos de tabuleiro. viarioGraphRoute
// marca os pontos interiores de ponte/túnel (path.deckFlag). Para cada trecho
// contíguo marcado, interpola a elevação dos interiores entre os dois apoios
// (pontos não-marcados vizinhos), usando a elevação que o PRÓPRIO display
// amostrou nos apoios — então ↑/↓/kJ refletem o tabuleiro plano sem o
// descasamento de fonte que haveria ao reusar o DEM grosseiro do roteamento.
// Roda depois do fetch de elevação e antes de updateMetrics.
function flattenDeckProfile() {
  const distM = (a, b) => {
    const M = 111320, dLat = (b[0] - a[0]) * M,
      dLng = (b[1] - a[1]) * M * Math.cos((a[0] + b[0]) / 2 * Math.PI / 180);
    return Math.hypot(dLat, dLng);
  };
  for (const tp of trackpoints) {
    const pts = tp && tp.pathFromPrev;
    const flags = pts && pts.deckFlag;
    if (!pts || !flags || flags.length !== pts.length) continue;
    let i = 0;
    while (i < flags.length) {
      if (!flags[i]) { i++; continue; }
      let a = i; while (i + 1 < flags.length && flags[i + 1]) i++;
      const b = i; i++;
      const lo = a - 1, hi = b + 1;        // âncoras = apoios (não-marcados)
      if (lo < 0 || hi >= pts.length) continue;
      const eLo = elevationCache.get(elevKey(pts[lo][0], pts[lo][1]));
      const eHi = elevationCache.get(elevKey(pts[hi][0], pts[hi][1]));
      if (!Number.isFinite(eLo) || !Number.isFinite(eHi)) continue;
      const arc = []; let total = 0;
      for (let k = lo; k <= hi; k++) { if (k > lo) total += distM(pts[k - 1], pts[k]); arc.push(total); }
      for (let k = a; k <= b; k++) {
        const f = total > 0 ? arc[k - lo] / total : 0;
        elevationCache.set(elevKey(pts[k][0], pts[k][1]), eLo + (eHi - eLo) * f);
      }
    }
  }
}

function scheduleElevationFetch() {
  clearTimeout(elevationDebounceTimer);
  elevationDebounceTimer = setTimeout(async () => {
    const path = pathLatLngArray();
    if (path.length === 0) return;
    const seq = ++elevationFetchSeq;
    await fetchMissingElevations(path, seq);
    if (seq === elevationFetchSeq) { flattenDeckProfile(); updateMetrics(); }
  }, 400);
}

// `seq` fica na assinatura por compatibilidade: uma busca superada NÃO joga
// mais fora o que já leu (o resultado vale pro mesmo ponto) — quem decide se
// redesenha é o scheduleElevationFetch. Pontos que uma busca anterior ainda
// está lendo não são pedidos de novo: esta espera a leitura dela terminar.
async function fetchMissingElevations(path, seq) {
  const gen = elevationSourceGen;
  const signal = elevationAbort.signal;
  // Collect unique cache keys we don't have.
  const seen = new Set();
  const missing = [];
  const waits = new Set();
  for (const [lat, lng] of path) {
    const k = elevKey(lat, lng);
    if (elevationCache.has(k) || seen.has(k)) continue;
    seen.add(k);
    const pending = elevationInflight.get(k);
    if (pending) { waits.add(pending); continue; }
    missing.push([lat, lng]);
  }
  if (missing.length) {
    const job = sampleElevationChain(missing, gen, signal);
    const keys = missing.map(([la, lo]) => elevKey(la, lo));
    for (const k of keys) elevationInflight.set(k, job);
    job.finally(() => {
      for (const k of keys) if (elevationInflight.get(k) === job) elevationInflight.delete(k);
    }).catch(() => {});
    waits.add(job);
  }
  if (waits.size) await Promise.allSettled([...waits]);
}

// Cadeia de fontes: DEM custom → DEM de SP (se ligado, alta-res dentro da
// RMSP) → FABDEM (se ligado) → Open-Meteo. Cada fonte só recebe o que sobrou
// null. Só a troca de FONTE (gen) cancela; se uma fonte melhor estava fora do
// ar, o que as seguintes preencherem fica marcado como provisório.
async function sampleElevationChain(missing, gen, signal) {
  const stale = () => gen !== elevationSourceGen;
  let stillMissing = missing;
  let provisional = false;
  const store = (la, lo, e) => {
    const k = elevKey(la, lo);
    elevationCache.set(k, e);
    if (provisional) elevationProvisional.add(k); else elevationProvisional.delete(k);
  };
  const drainSource = async (label, sampleFn) => {
    try {
      const elevs = await sampleFn(stillMissing, signal);
      if (stale()) return true; // fonte trocada: descarta
      const remaining = [];
      stillMissing.forEach(([la, lo], i) => {
        const e = elevs[i];
        if (Number.isFinite(e)) store(la, lo, e);
        else remaining.push([la, lo]);
      });
      stillMissing = remaining;
      if (elevs.unavailable) provisional = true;
    } catch (err) {
      if (stale() || (err && err.name === 'AbortError')) return true;
      console.warn(`${label} elevation fetch failed:`, err.message);
    }
    return false;
  };
  if (_customDem) {
    if (await drainSource('custom-dem', sampleCustomDemBatch)) return;
    if (stillMissing.length === 0) return;
  }
  if (params.useSampaDem) {
    if (await drainSource('sampa-dem', sampleSampaDemBatch)) return;
    if (stillMissing.length === 0) return;
  }
  if (params.useFabdem) {
    if (await drainSource('FABDEM', sampleFabdemBatch)) return;
  }
  if (stillMissing.length === 0) return;

  // Open-Meteo (fallback): 1 chamada a cada 100 coords.
  const BATCH = 100;
  for (let i = 0; i < stillMissing.length; i += BATCH) {
    if (stale()) return;
    const batch = stillMissing.slice(i, i + BATCH);
    const lats = batch.map(([la]) => la.toFixed(5)).join(',');
    const lons = batch.map(([, lo]) => lo.toFixed(5)).join(',');
    const url = `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`;
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (stale()) return;
      const elevs = Array.isArray(data.elevation) ? data.elevation : [];
      batch.forEach(([la, lo], j) => {
        const e = elevs[j];
        if (Number.isFinite(e)) store(la, lo, e);
      });
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      console.warn('Open-Meteo elevation fetch failed:', err.message);
      return;
    }
  }
}

// ─── Speed simulation ────────────────────────────────────────────────────────
// Solve  a·v³ + b·v + c = 0  for the positive real root, where
//   a = ½·ρ·CdA   b = m·g·(Crr + sin θ)   c = −P
// On flat/uphill this gives the rider's equilibrium speed. Newton from a
// sensible starting point converges in ~10 iterations.
function solveSpeedAtGradient(power, gradient, p) {
  const a = 0.5 * p.rho * p.cda;
  const b = p.mass * G * (p.crr + gradient);
  const c = -power;
  let v = 5;
  for (let i = 0; i < 60; i++) {
    const f = a * v * v * v + b * v + c;
    const fp = 3 * a * v * v + b;
    if (!Number.isFinite(fp) || Math.abs(fp) < 1e-12) break;
    const dv = f / fp;
    v -= dv;
    if (v < 0.1) v = 0.1;
    if (Math.abs(dv) < 1e-7) break;
  }
  return Math.max(0.5, v);
}

function segmentSpeed(gradient, p) {
  const power = powerFor(gradient, p);
  // Flat / uphill / gentle descent: rider holds the power for that terrain
  // category, solve cubic for equilibrium speed.
  if (gradient >= -p.slopeFlatThreshold) {
    return solveSpeedAtGradient(power, gradient, p);
  }
  // True descent (slope < −threshold): the rider would naturally exceed flat
  // speed. ε controls how much of that excess they actually let happen.
  const vFlat = solveSpeedAtGradient(p.powerFlat, 0, p);
  const vCoast = solveSpeedAtGradient(p.powerDescent, gradient, p);
  if (vCoast <= vFlat) return vFlat;
  return vFlat + p.epsilon * (vCoast - vFlat);
}

// Deadband (backlash) filter on an elevation profile: ignores moves smaller than
// `tau` and tracks larger ones (lagging by tau), rejecting sub-tau DEM jitter from
// h±/h₋ while preserving real climbs. NaN points (missing elevation) pass through
// and don't update the running reference. The v2 model's "right" smoothing for
// full-profile data (see bicycling-energy-model/notas.md). Mirrors sampasimu's
// deadband() / refEnergyKJ.
function deadbandElev(h, tau) {
  const out = new Array(h.length);
  let y = NaN;
  for (let i = 0; i < h.length; i++) {
    const hi = h[i];
    if (!Number.isFinite(hi)) { out[i] = NaN; continue; }
    if (!Number.isFinite(y)) { y = hi; out[i] = y; continue; }
    if (hi > y + tau) y = hi - tau;
    else if (hi < y - tau) y = hi + tau;
    out[i] = y;
  }
  return out;
}

// v2 cost bundle from the physics params — the SINGLE source for the routing
// engine (the vendored worker's v2Edge AND the inline vector router's edgeCost)
// and the energy estimate. v_f is derived from the flat-power equilibrium. The
// per-edge arithmetic must stay identical across all three (worker v2Edge, the
// inline edgeCost, sampasimu's Rust v2_edge). Keep epsOffset = 0.13.
function readCost(p) {
  const vf = solveSpeedAtGradient(p.powerFlat, 0, p);
  const kEff = Math.min(1, Math.max(0.1, p.kEff ?? 0.97));
  const aero = 0.5 * p.rho * p.cda * vf * vf;            // ½ρCdA·v_f² (J per ground metre)
  return {
    aRoll: (p.crr * p.mass * G) / kEff,                  // J per ground metre (always)
    aAero: aero / kEff,                                  // J per ground metre (off climbs)
    beta: (p.mass * G) / kEff,                           // J per metre climbed
    climbThr: p.slopeFlatThreshold,
    abRatio: p.crr + aero / (p.mass * G),                // = α/β, flat-resistance grade
    epsOffset: 0.13,
    vf, kEff,                                            // convenience for the estimate/tooltip
  };
}

// Perfil da receita de planejamento (bicycling-energy-model, paper 2 §3):
// reamostra o traçado a passo FIXO de 30 m de arco, lendo a série de elevação
// dos vértices (já com tabuleiros achatados pelo flattenDeckProfile) por
// interpolação linear na quilometragem. Regra 3 da receita: NÃO superamostrar
// a fonte — vértices densos (OSRM ~10 m, GPX, DEM-SP 5 m) sobre uma fonte
// grossa fabricam relevo sub-célula e inflam h₊ (FABDEM @5 m: +4,3 pp de viés
// vs +2,2 @30 m, Tabela 1 do paper) — e o ε₀ = 0,13 do estimador de descida
// foi calibrado exatamente a 30 m de amostragem (paper 1 §4.4.2). A
// quilometragem s é a do TRAÇADO real (arco), então distância/rolamento não
// mudam com a reamostragem. h = NaN onde algum vértice-suporte ainda não tem
// elevação (mesma semântica de "carregando" de antes).
const PROFILE_STEP_M = 30;
function buildRecipeProfile(latlngs) {
  const n = latlngs.length;
  const sV = new Float64Array(n);
  const eV = new Float64Array(n);
  const elevAt = (q) => {
    const e = elevationCache.get(elevKey(q.lat, q.lng));
    return Number.isFinite(e) ? e : NaN;
  };
  eV[0] = elevAt(latlngs[0]);
  let S = 0;
  for (let i = 1; i < n; i++) {
    S += latlngs[i - 1].distanceTo(latlngs[i]);
    sV[i] = S;
    eV[i] = elevAt(latlngs[i]);
  }
  // Nós a cada 30 m + o endpoint (um resto < 1 m é absorvido no último nó,
  // pra não criar um segmento-migalha no fim).
  const s = [];
  for (let x = 0; x < S; x += PROFILE_STEP_M) s.push(x);
  if (!s.length || S - s[s.length - 1] >= 1) s.push(S); else s[s.length - 1] = S;
  const h = new Float64Array(s.length);
  let j = 0;
  for (let k = 0; k < s.length; k++) {
    while (j < n - 2 && sV[j + 1] < s[k]) j++;
    const a = eV[j], b = eV[j + 1], span = sV[j + 1] - sV[j];
    const f = span > 0 ? (s[k] - sV[j]) / span : 0;
    h[k] = (Number.isFinite(a) && Number.isFinite(b)) ? a + (b - a) * f : NaN;
  }
  return { s, h, total: S };
}

// Walk the recipe profile summing distance, time, and the v2 leg energy.
// TIME stays the per-segment equilibrium-speed simulation (on raw Δh); ENERGY is
// the v2 closed form (bicycling-energy-model notas.md): rolling over all distance,
// aero charged only OFF the climbs at the flat speed v_f, gravity m·g·Δh with a
// per-grade descent recovery ε, all ÷ k_eff, on a 2 m-deadbanded profile —
// paper 2's eq. (L1) with paper 1 eq. (5)'s drop-weighted ε_d, on the 30 m
// resampled profile of buildRecipeProfile above.
// Returns null if there's no path yet.
function simulateRide(p) {
  const latlngs = assembleLatLngs();
  if (latlngs.length < 2) return null;

  const prof = buildRecipeProfile(latlngs);
  const elev = Array.from(prof.h);            // NaN onde falta elevação
  const elevS = deadbandElev(elev, p.deadbandM ?? 2);

  // v2 cost coefficients (Joules; ÷1000 for kJ at display) — shared with the
  // routing engine via readCost(). aero is dropped on segments steeper than climbThr.
  const { aRoll, aAero, beta, abRatio, climbThr, vf, kEff } = readCost(p);

  let totalDist = 0, totalTime = 0, elevMissing = 0;
  let tAscent = 0, tFlat = 0, tDescent = 0;
  // v2 accumulators (on the smoothed profile).
  let xTot = 0, xNonClimb = 0, hPlus = 0, hMinus = 0;
  let epsNum = 0, epsDen = 0;          // drop-weighted εcoast
  let wRollJ = 0, wAeroJ = 0, wClimbJ = 0;

  for (let i = 1; i < prof.s.length; i++) {
    const seg = prof.s[i] - prof.s[i - 1];
    if (seg < 0.5) continue;

    // Raw Δh → the (unchanged) speed/time simulation.
    const eA = elev[i - 1], eB = elev[i];
    let dh = 0;
    if (Number.isFinite(eA) && Number.isFinite(eB)) dh = eB - eA;
    else elevMissing++;
    const gradient = dh / seg;
    const v = segmentSpeed(gradient, p);
    const t = seg / v;

    totalDist += seg;
    totalTime += t;
    if (gradient > p.slopeFlatThreshold) tAscent += t;
    else if (gradient < -p.slopeFlatThreshold) tDescent += t;
    else tFlat += t;

    // Smoothed Δh → the v2 leg-energy accounting.
    const eAs = elevS[i - 1], eBs = elevS[i];
    const dhS = (Number.isFinite(eAs) && Number.isFinite(eBs)) ? eBs - eAs : 0;
    const gradS = dhS / seg;
    xTot += seg;
    wRollJ += aRoll * seg;
    if (dhS >= 0) {
      hPlus += dhS;
      wClimbJ += beta * dhS;
      if (gradS < climbThr) { xNonClimb += seg; wAeroJ += aAero * seg; } // aero off climbs
    } else {
      hMinus += -dhS;
      xNonClimb += seg; wAeroJ += aAero * seg;        // descents: full flat aero
      const s = -gradS;                                // descent grade > 0
      const epsCoast = Math.min(1, abRatio / s);
      epsNum += epsCoast * (-dhS);
      epsDen += (-dhS);
    }
  }

  // Drop-weighted ε with the empirical −0.13 offset, clamped to [0,1].
  let eps = epsDen > 0 ? epsNum / epsDen - 0.13 : 0;
  if (eps < 0) eps = 0; else if (eps > 1) eps = 1;
  const wDescentJ = -eps * beta * hMinus;             // ≤ 0 (energy gravity returns)
  const eLegJ = wRollJ + wAeroJ + wClimbJ + wDescentJ;
  const fPlus = xTot > 0 ? (xTot - xNonClimb) / xTot : 0;

  return {
    distMeters: totalDist,
    timeSec: totalTime,
    avgSpeedMps: totalDist / Math.max(1, totalTime),
    eLegJ,
    workRollJ: wRollJ,
    workAeroJ: wAeroJ,
    workGravUpJ: wClimbJ,
    workGravDownJ: wDescentJ,
    fPlus, epsUsed: eps, vf, kEff,
    timeAscentSec: tAscent,
    timeFlatSec: tFlat,
    timeDescentSec: tDescent,
    ascentM: hPlus,        // smoothed (matches the energy terms)
    descentM: hMinus,
    elevMissing,
    profile: { s: prof.s, h: elevS },   // perfil a 30 m, já com o deadband
  };
}

// Perfil de potência de 3 níveis do SUV — mesma lógica de powerFor() da bike,
// mas com o limiar e as potências próprios do carro. A potência em descida
// pode ser NEGATIVA (freio ativo): o SUV não deixa a gravidade acelerá-lo
// livre como a bike faz (que só reduz o pedal e deixa o ε de velocidade —
// tempo, não energia — abrir parte da diferença).
function powerForCar(gradient, p) {
  if (gradient > p.carSlopeFlatThreshold) return p.carPowerAscent;
  if (gradient < -p.carSlopeFlatThreshold) return p.carPowerDescent;
  return p.carPowerFlat;
}

// Velocidade de equilíbrio do SUV num gradiente — mesmo solver cúbico da
// bike (solveSpeedAtGradient), com a MESMA salvaguarda que segmentSpeed() usa
// pra descidas: perto do limiar (ou com potência de descida pequena/positiva),
// o Newton do solver parte de v=5 e pode ficar preso no piso (0,5 m/s) em vez
// de achar a raiz real — um artefato numérico, não uma velocidade física.
// vFlatRef (equilíbrio no plano, sempre bem-comportado) serve de piso: se a
// "velocidade de descida" resolvida vier menor ou igual a ela, é sinal de que
// o solver não convergiu (ou a potência de descida é baixa demais pra superar
// rolamento+arrasto), então usa vFlatRef em vez do valor quebrado.
function speedForCar(gradient, power, carP, vFlatRef) {
  const v = solveSpeedAtGradient(power, gradient, carP);
  return (gradient < 0 && v <= vFlatRef) ? vFlatRef : v;
}

// ─── Comparação "quantas vezes mais eficiente é a bike" vs. um SUV ───────────
// Caminha o MESMO traçado/perfil de elevação (deadbanded) que simulateRide()
// usa pra bike, segmento a segmento, com duas diferenças físicas do carro:
//   • arrasto SEMPRE cobrado (mesmo subindo) — a bike desacelera o bastante
//     numa subida pra zerar a contribuição aero; o SUV mantém a velocidade do
//     seu próprio perfil de potência o tempo todo (f=1, nunca cai fora).
//   • ε (recuperação na descida) é FIXO (p.carEpsilon), não estimado do
//     perfil da rota como o da bike.
// A velocidade de cada segmento vem do MESMO solver cúbico da bike
// (solveSpeedAtGradient), só que com o perfil de potência de 3 níveis e a
// massa/Crr/CdA do carro (powerForCar) — logo o termo aero varia por
// segmento (velocidade de subida ≠ plano ≠ descida), ao contrário do v_f
// único que o modelo fechado da bike usa.
function carEnergyJ(p) {
  const latlngs = assembleLatLngs();
  if (latlngs.length < 2) return { energyJ: 0, vAscent: 0, vFlat: 0, vDescent: 0 };

  // Mesmo perfil reamostrado a 30 m da bike (buildRecipeProfile) — a
  // comparação só é justa se os dois andam sobre a mesma elevação.
  const prof = buildRecipeProfile(latlngs);
  const elevS = deadbandElev(Array.from(prof.h), p.deadbandM ?? 2);

  const carP = { rho: p.rho, cda: p.carCda, mass: p.carMass, crr: p.carCrr };
  const alphaR = (p.carCrr * p.carMass * G) / p.carKEff;
  const beta = (p.carMass * G) / p.carKEff;
  const vFlatRef = solveSpeedAtGradient(p.carPowerFlat, 0, carP);

  let energyJ = 0;
  for (let i = 1; i < prof.s.length; i++) {
    const seg = prof.s[i] - prof.s[i - 1];
    if (seg < 0.5) continue;

    const eAs = elevS[i - 1], eBs = elevS[i];
    const dhS = (Number.isFinite(eAs) && Number.isFinite(eBs)) ? eBs - eAs : 0;
    const gradS = dhS / seg;

    const power = powerForCar(gradS, p);
    const v = speedForCar(gradS, power, carP, vFlatRef);
    const aeroJPerM = (0.5 * p.rho * p.carCda * v * v) / p.carKEff;

    energyJ += alphaR * seg + aeroJPerM * seg; // rolamento + arrasto (f=1, sempre)
    if (dhS >= 0) energyJ += beta * dhS;                          // subida
    else energyJ -= p.carEpsilon * beta * (-dhS);                 // descida (ε fixo)
  }

  // Velocidades de referência (só pra exibição): equilíbrio em cada nível do
  // perfil de potência, avaliado exatamente no limiar de plano configurado.
  const vAscent  = solveSpeedAtGradient(p.carPowerAscent, p.carSlopeFlatThreshold, carP);
  const vDescent = speedForCar(-p.carSlopeFlatThreshold, p.carPowerDescent, carP, vFlatRef);

  return { energyJ, vAscent, vFlat: vFlatRef, vDescent };
}

// Duração compacta pra barra de edição: uma unidade só (dias é a exceção,
// mostra d+h). 7d14h · 3h52 · 42m59 · 30s. Sem segundos a partir de 1 h.
function fmtDurCompact(sec) {
  sec = Math.max(0, Math.round(sec));
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (d > 0) return `${d}d${String(h).padStart(2, '0')}h`;
  if (h > 0) return `${h}h${String(m).padStart(2, '0')}`;
  if (m > 0) return `${m}m${String(s).padStart(2, '0')}`;
  return `${s}s`;
}
// Distância compacta: abaixo de 2 km mostra metros (1689m); senão km com 1
// casa (16,4 km).
function fmtDistCompact(meters) {
  if (meters < 2000) return `${Math.round(meters)}m`;
  return `${(meters / 1000).toFixed(1).replace('.', ',')} km`;
}

// Poder calorífico da gasolina — usado só pra converter a energia de
// combustível do SUV (carKJ) numa estimativa de litros consumidos.
const GASOLINE_KJ_PER_LITER = 32000;

function updateMetrics() {
  const sim = simulateRide(params);
  const fmt = (n, d = 1) => n.toFixed(d).replace('.', ',');

  if (!sim) {
    renderTraceHero(null);
    renderTraceProfile(null);
    _traceDetail = { rows: [], full: '' };
    refreshTraceInfoDetail();
    return;
  }

  const km = sim.distMeters / 1000;
  const avgKmh = (sim.avgSpeedMps * 3600) / 1000;
  const totalKJ = sim.eLegJ / 1000;
  const wRollKJ = sim.workRollJ / 1000;
  const wAeroKJ = sim.workAeroJ / 1000;
  const wGravUpKJ = sim.workGravUpJ / 1000;
  const wGravDownKJ = sim.workGravDownJ / 1000; // ≤ 0 (gravity returned on descent)
  const vfKmh = (sim.vf * 3600) / 1000;
  const fPlusPct = (sim.fPlus * 100).toFixed(0);
  const epsPct = (sim.epsUsed * 100).toFixed(0);
  const kEffPct = (sim.kEff * 100).toFixed(0);
  let carKJ = 0, carLiters = 0, carVAscentKmh = 0, carVFlatKmh = 0, carVDescentKmh = 0;
  let bikeMetabolicKJ = 0, bikeVsCarRatio = 0, carKEffPct = '0';
  if (params.suvCompareEnabled) {
    const carSim = carEnergyJ(params);
    carKJ = carSim.energyJ / 1000;
    carLiters = carKJ / GASOLINE_KJ_PER_LITER;
    carVAscentKmh = (carSim.vAscent * 3600) / 1000;
    carVFlatKmh = (carSim.vFlat * 3600) / 1000;
    carVDescentKmh = (carSim.vDescent * 3600) / 1000;
    bikeMetabolicKJ = totalKJ * params.bikeMetabolicFactor;
    bikeVsCarRatio = bikeMetabolicKJ > 0.01 ? carKJ / bikeMetabolicKJ : 0;
    carKEffPct = (params.carKEff * 100).toFixed(0);
  }
  // Energia da ROTA (objetivo do roteador): soma dos routedEnergyJ por
  // segmento — o custo v2 por aresta que o Dijkstra minimizou (grade
  // σ30-tratada ou grafo do viário), capturado no roteamento. É um número
  // DIFERENTE da estimativa acima (a receita route-level do paper 2 sobre o
  // perfil reamostrado): fonte de elevação e discretização divergem de
  // propósito. "≥" quando só parte dos segmentos foi roteada por energia
  // (reta/OSRM/sentido invertido não têm objetivo).
  let routedJ = 0, routedSegs = 0, totalSegs = 0;
  for (let i = 1; i < trackpoints.length; i++) {
    totalSegs++;
    const pp = trackpoints[i].pathFromPrev;
    if (pp && Number.isFinite(pp.routedEnergyJ)) { routedJ += pp.routedEnergyJ; routedSegs++; }
  }
  const routedKJ = routedJ / 1000;
  const routedPartial = routedSegs > 0 && routedSegs < totalSegs;

  const movingTimeSec = sim.timeSec;
  const totalTimeSec = movingTimeSec / Math.max(0.01, params.efficiency);
  const haveAllElev = sim.elevMissing === 0;
  const thrPct = (params.slopeFlatThreshold * 100).toFixed(1).replace('.', ',');
  const effPct = (params.efficiency * 100).toFixed(0);
  const carRatio = (params.suvCompareEnabled && totalKJ > 0.01) ? bikeVsCarRatio : 0;
  renderTraceHero({ distM: sim.distMeters, ascentM: sim.ascentM, kj: totalKJ, haveElev: haveAllElev, carRatio });
  renderTraceProfile(haveAllElev ? sim.profile : null);
  const rows = [
    ['Distância', `${fmt(km, 2)} km`],
    ['Subida', haveAllElev ? `${sim.ascentM.toFixed(0)} m` : 'lendo o relevo…'],
    ['Descida', haveAllElev ? `${sim.descentM.toFixed(0)} m` : 'lendo o relevo…'],
    ['Pedalando', fmtDurCompact(movingTimeSec)],
    ['Com as paradas', fmtDurCompact(totalTimeSec)],
    ['Velocidade média', `${fmt(avgKmh)} km/h`],
    ['Energia nas pernas', bandChipHtml(totalKJ)],
  ];
  if (routedSegs > 0) {
    rows.push(['Energia pelo roteador', `${routedPartial ? 'pelo menos ' : ''}${Math.round(routedKJ).toLocaleString('pt-BR')} kJ`]);
  }
  if (carRatio > 0) {
    rows.push(['De carro', `${fmt(carKJ / 1000, 1)} MJ · ${fmt(carLiters, 2)} L de gasolina · ${fmt(bikeVsCarRatio, 0)}× a energia da bike`]);
  }
  const full =
    `Simulação por segmento.\n` +
    `  Distância:        ${fmt(km, 2)} km\n` +
    `  Subida acumulada: ${sim.ascentM.toFixed(0)} m\n` +
    `  Descida acumulada:${sim.descentM.toFixed(0)} m\n` +
    `  Vel. média (mov): ${fmt(avgKmh)} km/h\n` +
    `\n` +
    `Tempo:\n` +
    `  Movimento:        ${formatHMS(movingTimeSec)}\n` +
    `  Total (efic. ${effPct}%): ${formatHMS(totalTimeSec)}\n` +
    `\n` +
    `Tempo de movimento por terreno (limiar de ±${thrPct}%):\n` +
    `  Subida (${params.powerAscent} W):   ${formatHMS(sim.timeAscentSec)}\n` +
    `  Plano  (${params.powerFlat} W):    ${formatHMS(sim.timeFlatSec)}\n` +
    `  Descida (${params.powerDescent} W): ${formatHMS(sim.timeDescentSec)}\n` +
    `\n` +
    `Energia (modelo v2, pernas, kJ — perfil reamostrado a 30 m + deadband ${params.deadbandM ?? 2} m,\n` +
    `a receita de planejamento do bicycling-energy-model, paper 2 §3):\n` +
    `  Rolamento (Crr=${params.crr}, m=${params.mass} kg, k_ef=${kEffPct}%):  ${fmt(wRollKJ)}\n` +
    `  Aero (CdA=${params.cda} m², ρ=${params.rho}, v_f=${fmt(vfKmh)} km/h, só fora das subidas): ${fmt(wAeroKJ)}\n` +
    `  Subida (m·g·Δh+ / k_ef, f+=${fPlusPct}%):                   ${fmt(wGravUpKJ)}\n` +
    `  Descida (−ε·m·g·Δh− / k_ef, ε=${epsPct}% estimado do perfil): ${fmt(wGravDownKJ)}\n` +
    `  ────────────────────────────────────\n` +
    `  Energia nas pernas:                                       ${fmt(totalKJ)} kJ\n` +
    (routedSegs > 0
      ? `\n` +
        `Energia da rota (objetivo do roteador): ${routedPartial ? '≥' : ''}${fmt(routedKJ)} kJ` +
        `${routedPartial ? ` — só ${routedSegs} de ${totalSegs} segmento(s) roteado(s) por energia` : ''}\n` +
        `  Soma dos custos de aresta v2 que o Dijkstra minimizou (grade σ30-tratada /\n` +
        `  grafo do viário). Difere da estimativa acima por fonte de elevação e\n` +
        `  discretização — a estimativa re-precifica o traçado pela receita route-level.\n` : '') +
    `\n` +
    `Modelo v2 (bicycling-energy-model). Energia metabólica ≈ ${params.bikeMetabolicFactor}× isto (eficiência humana ~25%).` +
    (params.suvCompareEnabled
      ? `\n\n` +
        `Comparação com um SUV (mesma rota, modelo v2 por segmento com m=${params.carMass} kg, ` +
        `Crr=${params.carCrr}, CdA=${params.carCda} m², k_ef=${carKEffPct}%, sem recuperação na ` +
        `descida (ε=${(params.carEpsilon * 100).toFixed(0)}%) e arrasto em 100% da distância mesmo ` +
        `subindo (f=1)):\n` +
        `  Potência/velocidade de equilíbrio (limiar ±${(params.carSlopeFlatThreshold * 100).toFixed(1).replace('.', ',')}%):\n` +
        `    Subida (${params.carPowerAscent} W):  ${fmt(carVAscentKmh)} km/h\n` +
        `    Plano  (${params.carPowerFlat} W):  ${fmt(carVFlatKmh)} km/h\n` +
        `    Descida (${params.carPowerDescent} W): ${fmt(carVDescentKmh)} km/h\n` +
        `  Energia do SUV (combustível):                             ${fmt(carKJ / 1000, 1)} MJ\n` +
        `  Gasolina (${GASOLINE_KJ_PER_LITER.toLocaleString('pt-BR')} kJ/L):                            ${fmt(carLiters, 2)} L\n` +
        `  Bike (metabólica, ${params.bikeMetabolicFactor}× a mecânica, eficiência humana ~25%): ${fmt(bikeMetabolicKJ)} kJ\n` +
        `  SUV usa ${fmt(bikeVsCarRatio, 0)}× mais energia que a bike (combustível vs. energia metabólica)`
      : '') +
    (sim.elevMissing > 0 ? `\n\n${sim.elevMissing} ponto(s) ainda sem elevação.` : '');
  _traceDetail = { rows, full };
  refreshTraceInfoDetail();
}

// ── Os três números da barra: distância, subida e energia (com a faixa) ─────
// Quando a energia muda, o número CONTA até o valor novo e a faixa dá um pulo
// se trocou — é o retorno de "a rota ficou pronta". Sem animação pra quem
// pediu menos movimento.
const prefersReducedMotion = () => !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
let _heroKj = null;      // kJ mostrado agora (pode estar no meio da contagem)
let _heroBand = '';
let _heroRaf = 0;
function renderTraceHero(v) {
  cancelAnimationFrame(_heroRaf);
  _heroRaf = 0;
  if (!v) {
    _heroKj = null; _heroBand = '';
    traceMetrics.innerHTML = `<span class="tm-hint">${isCoarsePointer() ? 'Toque' : 'Clique'} no mapa para começar</span>`;
    traceMetrics.setAttribute('aria-label', 'Nenhum ponto ainda. Toque no mapa para começar.');
    return;
  }
  const kmDigits = v.distM < 10000 ? 2 : 1;
  const kmTxt = (v.distM / 1000).toLocaleString('pt-BR', { minimumFractionDigits: kmDigits, maximumFractionDigits: kmDigits });
  const ascentTxt = v.haveElev ? v.ascentM.toFixed(0) : '…';
  const band = intensityForKj(v.kj) || '';
  const from = (_heroKj != null && Number.isFinite(_heroKj)) ? _heroKj : 0;
  const animate = v.haveElev && !prefersReducedMotion() && Math.abs(v.kj - from) >= 2;
  const popped = v.haveElev && band !== _heroBand && !prefersReducedMotion();
  const car = v.haveElev && v.carRatio >= 1.5
    ? `<span class="tm-car">De carro seriam ${Math.round(v.carRatio).toLocaleString('pt-BR')}× mais energia</span>` : '';
  traceMetrics.innerHTML =
    `<span class="tm-num"><b>${kmTxt}</b> km</span>` +
    `<span class="tm-num" title="Subida acumulada"><b>↑ ${ascentTxt}</b> m</span>` +
    (v.haveElev
      ? bandChipHtml(animate ? from : v.kj, { cls: popped ? 'pop' : '' })
      : '<span class="tm-wait">lendo o relevo…</span>') + car;
  traceMetrics.setAttribute('aria-label',
    `${kmTxt} quilômetros, ` + (v.haveElev
      ? `${ascentTxt} metros de subida, ${Math.round(v.kj)} quilojoules, ${band}.`
      : 'lendo o relevo.') + ' Ver os números desta rota.');
  if (!v.haveElev) return;
  _heroBand = band;
  const chip = traceMetrics.querySelector('.band-chip');
  const num = chip?.querySelector('b');
  if (!animate || !num) { _heroKj = v.kj; return; }
  const t0 = performance.now();
  const DUR = 520;
  const step = (now) => {
    const k = Math.min(1, (now - t0) / DUR);
    const eased = 1 - Math.pow(1 - k, 3);
    _heroKj = from + (v.kj - from) * eased;
    num.textContent = fmtKj(_heroKj);
    if (chip.dataset.band !== (intensityForKj(_heroKj) || '')) {
      const bnow = intensityForKj(_heroKj) || '';
      chip.dataset.band = bnow;
      if (chip.lastChild?.nodeType === 3) chip.lastChild.textContent = ` ${bnow}`;
    }
    if (k < 1) _heroRaf = requestAnimationFrame(step);
    else { _heroRaf = 0; _heroKj = v.kj; }
  };
  _heroRaf = requestAnimationFrame(step);
}

// ── Perfil de elevação, colorido pela inclinação ────────────────────────────
// Um canvas baixo na barra: a altura do traçado, pintada por faixa de
// inclinação (descida, plano, subida, subida forte, parede). O dedo (ou o
// mouse) sobre ele anda um marcador pelo mapa e diz km, altitude e inclinação
// daquele ponto.
const PROFILE_SLOPE_WINDOW = 2;   // nós de 30 m pra cada lado → inclinação em ~120 m
let _profile = null;              // { s, h, total, min, max }
let _profileGeo = null;           // { latlngs, cum } — montado no 1º toque de cada perfil
let _profileCursor = null;
let _profileCursorTimer = 0;
const profileCanvas = document.createElement('canvas');
profileCanvas.setAttribute('role', 'img');
const profileTip = document.createElement('span');
profileTip.className = 'trace-profile-tip';
traceProfile.append(profileCanvas, profileTip);

function profileSlopeAt(i) {
  const { s, h } = _profile;
  const a = Math.max(0, i - PROFILE_SLOPE_WINDOW), b = Math.min(s.length - 1, i + PROFILE_SLOPE_WINDOW);
  const run = s[b] - s[a];
  return run > 0 ? (h[b] - h[a]) / run : 0;
}
function profileSlopeColor(g) {
  if (g < -0.02) return tokens.map.profile.descent;
  if (g <= 0.02) return tokens.map.profile.flat;
  if (g <= 0.06) return tokens.map.profile.climb;
  if (g <= 0.10) return tokens.map.profile.steep;
  return tokens.map.profile.wall;
}
function renderTraceProfile(prof) {
  const ok = !!prof && prof.s.length >= 4 && prof.s[prof.s.length - 1] >= 90;
  if (ok) {
    let min = Infinity, max = -Infinity, finite = true;
    for (const v of prof.h) { if (!Number.isFinite(v)) { finite = false; break; } if (v < min) min = v; if (v > max) max = v; }
    _profile = finite ? { s: prof.s, h: prof.h, total: prof.s[prof.s.length - 1], min, max } : null;
  } else {
    _profile = null;
  }
  _profileGeo = null;
  if (!_profile) {
    traceProfile.hidden = true;
    hideProfileCursor();
    return;
  }
  traceProfile.hidden = false;
  drawTraceProfile();
  setProfileTip(null);
}
function drawTraceProfile() {
  if (!_profile || traceProfile.hidden) return;
  const cssW = Math.round(traceProfile.clientWidth);
  const cssH = Math.round(traceProfile.clientHeight);
  if (cssW < 20 || cssH < 10) return;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr);
  if (profileCanvas.width !== W || profileCanvas.height !== H) { profileCanvas.width = W; profileCanvas.height = H; }
  const ctx = profileCanvas.getContext('2d');
  ctx.clearRect(0, 0, W, H);
  const { s, h, total, min, max } = _profile;
  // Relevo quase plano não vira serra: a escala vertical nunca é menor que 30 m.
  const span = Math.max(30, max - min);
  const base = min - span * 0.08;
  const yOf = (v) => H - ((v - base) / (span * 1.16)) * H;
  let j = 0;
  for (let x = 0; x < W; x++) {
    const d = (x / (W - 1)) * total;
    while (j < s.length - 2 && s[j + 1] < d) j++;
    const seg = s[j + 1] - s[j];
    const f = seg > 0 ? (d - s[j]) / seg : 0;
    const v = h[j] + (h[j + 1] - h[j]) * f;
    ctx.fillStyle = profileSlopeColor(profileSlopeAt(f < 0.5 ? j : j + 1));
    const y = Math.max(0, Math.min(H - 1, yOf(v)));
    ctx.fillRect(x, y, 1, H - y);
  }
  profileCanvas.setAttribute('aria-label',
    `Perfil de elevação: de ${Math.round(min)} a ${Math.round(max)} metros de altitude em ${fmtDistCompact(total)}.`);
}
function setProfileTip(at) {
  if (!_profile) { profileTip.textContent = ''; return; }
  if (!at) {
    profileTip.textContent = `${Math.round(_profile.min)}–${Math.round(_profile.max)} m`;
    profileTip.style.left = ''; profileTip.classList.remove('is-live');
    return;
  }
  const pct = at.slope * 100;
  const sign = pct > 0.5 ? '+' : (pct < -0.5 ? '−' : '');
  profileTip.textContent =
    `${fmtDistCompact(at.dist)} · ${Math.round(at.elev)} m · ${sign}${Math.abs(pct).toFixed(0)} %`;
  profileTip.classList.add('is-live');
  profileTip.style.left = `${Math.max(0, Math.min(100, at.frac * 100))}%`;
}
function profileGeo() {
  if (_profileGeo) return _profileGeo;
  const latlngs = assembleLatLngs();
  const cum = new Float64Array(latlngs.length);
  for (let i = 1; i < latlngs.length; i++) cum[i] = cum[i - 1] + latlngs[i - 1].distanceTo(latlngs[i]);
  return (_profileGeo = { latlngs, cum });
}
function latLngAtDistance(d) {
  const { latlngs, cum } = profileGeo();
  if (latlngs.length < 2) return latlngs[0] || null;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= d) lo = mid; else hi = mid; }
  const seg = cum[hi] - cum[lo];
  const f = seg > 0 ? Math.max(0, Math.min(1, (d - cum[lo]) / seg)) : 0;
  const a = latlngs[lo], b = latlngs[hi];
  return L.latLng(a.lat + (b.lat - a.lat) * f, a.lng + (b.lng - a.lng) * f);
}
function hideProfileCursor() {
  clearTimeout(_profileCursorTimer);
  if (_profileCursor) { map.removeLayer(_profileCursor); _profileCursor = null; }
  traceProfile.style.removeProperty('--profile-x');
  traceProfile.classList.remove('is-scrubbing');
}
function scrubProfile(clientX) {
  if (!_profile) return;
  const rect = profileCanvas.getBoundingClientRect();
  if (rect.width < 2) return;
  const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  const dist = frac * _profile.total;
  const { s, h } = _profile;
  let lo = 0, hi = s.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (s[mid] <= dist) lo = mid; else hi = mid; }
  const seg = s[hi] - s[lo];
  const f = seg > 0 ? (dist - s[lo]) / seg : 0;
  const elev = h[lo] + (h[hi] - h[lo]) * f;
  setProfileTip({ frac, dist, elev, slope: profileSlopeAt(f < 0.5 ? lo : hi) });
  traceProfile.style.setProperty('--profile-x', `${frac * 100}%`);
  traceProfile.classList.add('is-scrubbing');
  const ll = latLngAtDistance(dist);
  if (!ll) return;
  clearTimeout(_profileCursorTimer);
  if (!_profileCursor) {
    _profileCursor = L.circleMarker(ll, {
      radius: 7, weight: 3, color: tokens.map.route.casing, opacity: 0.9,
      fillColor: tokens.map.profile.cursor, fillOpacity: 1, interactive: false,
    }).addTo(map);
  } else {
    _profileCursor.setLatLng(ll);
  }
  // Ponto fora da vista: o mapa acompanha (sem animação — o dedo segue andando).
  if (!map.getBounds().pad(-0.08).contains(ll)) map.panTo(ll, { animate: false });
}
let _profilePointer = null;
profileCanvas.addEventListener('pointerdown', (e) => {
  if (e.button != null && e.button > 0) return;
  _profilePointer = e.pointerId;
  try { profileCanvas.setPointerCapture(e.pointerId); } catch (_) { /* ok */ }
  scrubProfile(e.clientX);
  e.preventDefault();
});
profileCanvas.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse' || _profilePointer === e.pointerId) scrubProfile(e.clientX);
});
const endProfileScrub = (e) => {
  if (_profilePointer === e.pointerId) _profilePointer = null;
  // No toque o marcador fica um instante depois de soltar (dá pra olhar o mapa).
  clearTimeout(_profileCursorTimer);
  _profileCursorTimer = setTimeout(() => { hideProfileCursor(); setProfileTip(null); },
    e.pointerType === 'mouse' ? 0 : 1800);
};
profileCanvas.addEventListener('pointerup', endProfileScrub);
profileCanvas.addEventListener('pointercancel', endProfileScrub);
profileCanvas.addEventListener('pointerleave', (e) => { if (e.pointerType === 'mouse') endProfileScrub(e); });
if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => drawTraceProfile()).observe(traceProfile);
}

// ── "A rota ficou pronta": o trecho recém-roteado se desenha ────────────────
let _sweepsRunning = 0;
function celebrateSegment(path) {
  if (!drawingMode || previewMode || _sweepsRunning >= 2 || prefersReducedMotion()) return;
  if (!Array.isArray(path) || path.length < 3 || path.length > 6000) return;
  const line = L.polyline(path, {
    color: tokens.map.route.accent, weight: 6, opacity: 0.95,
    lineCap: 'round', lineJoin: 'round', interactive: false, className: 'draft-sweep',
  }).addTo(map);
  const el = line.getElement?.();
  let len = 0;
  try { len = el?.getTotalLength?.() || 0; } catch (_) { len = 0; }
  if (!el || !(len > 0)) { map.removeLayer(line); return; }
  _sweepsRunning++;
  el.style.strokeDasharray = `${len} ${len}`;
  el.style.strokeDashoffset = String(len);
  void el.getBoundingClientRect();
  el.style.transition = 'stroke-dashoffset 620ms cubic-bezier(0.2, 0.8, 0.2, 1), opacity 320ms ease 560ms';
  el.style.strokeDashoffset = '0';
  el.style.opacity = '0';
  const done = () => { if (map.hasLayer(line)) map.removeLayer(line); _sweepsRunning = Math.max(0, _sweepsRunning - 1); };
  const timer = setTimeout(done, 950);
  // Um zoom no meio invalida o comprimento medido: some na hora.
  map.once('zoomstart', () => { clearTimeout(timer); done(); });
}

// formatHMS() now imported from lib/utils.js

// ─── Params modal ────────────────────────────────────────────────────────────
const paramsBtn = document.getElementById('params-btn');
const paramsModal = document.getElementById('params-modal');
const paramsClose = document.getElementById('params-close');
const paramsReset = document.getElementById('params-reset');
const PARAM_INPUTS = {
  mass:               document.getElementById('param-mass'),
  crr:                document.getElementById('param-crr'),
  cda:                document.getElementById('param-cda'),
  rho:                document.getElementById('param-rho'),
  powerAscent:        document.getElementById('param-power-ascent'),
  powerFlat:          document.getElementById('param-power-flat'),
  powerDescent:       document.getElementById('param-power-descent'),
  epsilon:            document.getElementById('param-epsilon'),
  efficiency:         document.getElementById('param-efficiency'),
  slopeFlatThreshold: document.getElementById('param-slope-threshold'),
  kEff:               document.getElementById('param-keff'),
  deadbandM:          document.getElementById('param-deadband'),
  // FABDEM + energy-routing
  energySearchMarginPct: document.getElementById('param-energy-margin'),
  // Comparação com carro (SUV)
  carMass:            document.getElementById('param-car-mass'),
  carCrr:             document.getElementById('param-car-crr'),
  carCda:             document.getElementById('param-car-cda'),
  carKEff:            document.getElementById('param-car-keff'),
  carEpsilon:         document.getElementById('param-car-epsilon'),
  carPowerAscent:     document.getElementById('param-car-power-ascent'),
  carPowerFlat:       document.getElementById('param-car-power-flat'),
  carPowerDescent:    document.getElementById('param-car-power-descent'),
  carSlopeFlatThreshold: document.getElementById('param-car-slope-threshold'),
  bikeMetabolicFactor: document.getElementById('param-bike-metabolic-factor'),
};
const PARAM_CHECKBOXES = {
  useFabdem: document.getElementById('param-use-fabdem'),
  useSampaDem: document.getElementById('param-use-sampa-dem'),
  useViarioGpkg: document.getElementById('param-use-viario-gpkg'),
  useWaterMask: document.getElementById('param-use-water-mask'),
  usePortals: document.getElementById('param-use-portals'),
  suvCompareEnabled: document.getElementById('param-suv-compare-enabled'),
};
// Leitura (read-only) dos coeficientes de custo v2 derivados (kJ/m): α_r = custo
// horizontal de rolamento (m·g·Crr/k_ef); α_a = custo horizontal de arrasto no
// plano (½ρCdA·v_f²/k_ef, só fora das subidas); β = custo de subida (m·g/k_ef).
// É o que o roteamento por energia usa por aresta. Atualiza ao abrir o modal e a
// cada mudança de parâmetro.
const alpharReadout = document.getElementById('param-alphar-readout');
const alphaaReadout = document.getElementById('param-alphaa-readout');
const betaReadout   = document.getElementById('param-beta-readout');
function updateCostReadout() {
  const c = readCost(params);
  const fmt4 = (n) => n.toFixed(4).replace('.', ',');
  if (alpharReadout) alpharReadout.textContent = fmt4(c.aRoll / 1000);
  if (alphaaReadout) alphaaReadout.textContent = fmt4(c.aAero / 1000);
  if (betaReadout)   betaReadout.textContent   = fmt4(c.beta / 1000);
}

paramsBtn.addEventListener('click', () => {
  fillParamInputs();
  paramsModal.hidden = false;
});

// Explicações dos parâmetros: o texto vivia só no `title` de cada linha
// (tooltip de mouse — o iOS nunca mostra). Vira texto visível sob a linha,
// atrás de um "ⓘ Mostrar explicações" no topo de cada modal do editor.
function setupParamHelp(modal) {
  const body = modal?.querySelector('.params-body');
  if (!body) return;
  const rows = [...body.querySelectorAll('.param-row[title], .ds-open-btn[title]')];
  if (!rows.length) return;
  for (const row of rows) {
    const help = document.createElement('small');
    help.className = 'param-help';
    help.textContent = row.title;
    row.after(help);
  }
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'param-help-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.textContent = 'ⓘ Mostrar explicações';
  toggle.addEventListener('click', () => {
    const on = !body.classList.contains('show-param-help');
    body.classList.toggle('show-param-help', on);
    toggle.setAttribute('aria-expanded', String(on));
    toggle.textContent = on ? 'ⓘ Ocultar explicações' : 'ⓘ Mostrar explicações';
  });
  body.prepend(toggle);
}
for (const id of ['params-modal', 'datasources-modal', 'suv-compare-modal', 'camera-topo-modal']) {
  setupParamHelp(document.getElementById(id));
}
paramsClose.addEventListener('click', () => (paramsModal.hidden = true));
paramsModal.addEventListener('click', (e) => {
  if (e.target === paramsModal) paramsModal.hidden = true;
});
paramsReset.addEventListener('click', () => {
  params = { ...DEFAULT_PARAMS };
  saveParams();
  fillParamInputs();
  updateMetrics();
});
for (const [key, input] of Object.entries(PARAM_INPUTS)) {
  input.addEventListener('input', () => {
    const v = parseFloat(input.value);
    if (!Number.isFinite(v)) return;
    params[key] = PCT_PARAMS.has(key) ? Math.max(0, Math.min(1, v / 100)) : v;
    saveParams();
    updateMetrics();
    updateCostReadout();
  });
}
// Direções de movimento da grade: select próprio (fora do loop genérico de
// PARAM_INPUTS) porque mudar a vizinhança muda a GEOMETRIA roteada — precisa
// re-rotear o rascunho, como os toggles de viário/água.
const paramNDirs = document.getElementById('param-n-dirs');
paramNDirs.addEventListener('change', () => {
  const v = parseInt(paramNDirs.value, 10);
  if (![4, 8, 16, 32, 64, 128].includes(v)) return;
  params.nDirs = v;
  saveParams();
  updateMetrics();
  rerouteCurrentDraft();
});
// Tratamento σ do mapa: select próprio pelo mesmo motivo do nDirs — mudar a
// suavização do mosaico muda a geometria roteada, então re-roteia o rascunho.
const paramDemSmooth = document.getElementById('param-dem-smooth');
paramDemSmooth.addEventListener('change', () => {
  const v = parseFloat(paramDemSmooth.value);
  if (![0, 10, 20, 30].includes(v)) return;
  params.demSmoothSigmaM = v;
  saveParams();
  updateMetrics();
  rerouteCurrentDraft();
});

for (const [key, input] of Object.entries(PARAM_CHECKBOXES)) {
  input.addEventListener('change', () => {
    params[key] = !!input.checked;
    saveParams();
    if (key === 'useFabdem' || key === 'useSampaDem') {
      // Fonte de elevação: limpa o cache (senão os valores antigos persistiam e
      // o toggle não tinha efeito), reamostra e — no modo energia — re-roteia.
      recomputeAfterDemChange();
    } else if (key === 'suvCompareEnabled') {
      // Só liga/desliga um display — não afeta a geometria roteada.
      updateMetrics();
    } else {
      // Viário / máscara d'água / portais: afetam só a geometria roteada.
      updateMetrics();
      rerouteCurrentDraft();
    }
  });
}

function fillParamInputs() {
  PARAM_INPUTS.mass.value = params.mass;
  PARAM_INPUTS.crr.value = params.crr;
  PARAM_INPUTS.cda.value = params.cda;
  PARAM_INPUTS.rho.value = params.rho;
  PARAM_INPUTS.powerAscent.value = params.powerAscent;
  PARAM_INPUTS.powerFlat.value = params.powerFlat;
  PARAM_INPUTS.powerDescent.value = params.powerDescent;
  PARAM_INPUTS.epsilon.value = (params.epsilon * 100).toFixed(0);
  PARAM_INPUTS.efficiency.value = (params.efficiency * 100).toFixed(0);
  PARAM_INPUTS.slopeFlatThreshold.value = (params.slopeFlatThreshold * 100).toFixed(1);
  PARAM_INPUTS.kEff.value = (params.kEff * 100).toFixed(0);
  PARAM_INPUTS.deadbandM.value = params.deadbandM;
  PARAM_INPUTS.energySearchMarginPct.value = params.energySearchMarginPct;
  paramNDirs.value = String([4, 8, 16, 32, 64, 128].includes(params.nDirs | 0) ? params.nDirs : 16);
  paramDemSmooth.value = String([0, 10, 20, 30].includes(+params.demSmoothSigmaM) ? +params.demSmoothSigmaM : 30);
  PARAM_INPUTS.carMass.value = params.carMass;
  PARAM_INPUTS.carCrr.value = params.carCrr;
  PARAM_INPUTS.carCda.value = params.carCda;
  PARAM_INPUTS.carKEff.value = (params.carKEff * 100).toFixed(0);
  PARAM_INPUTS.carEpsilon.value = (params.carEpsilon * 100).toFixed(0);
  PARAM_INPUTS.carPowerAscent.value = params.carPowerAscent;
  PARAM_INPUTS.carPowerFlat.value = params.carPowerFlat;
  PARAM_INPUTS.carPowerDescent.value = params.carPowerDescent;
  PARAM_INPUTS.carSlopeFlatThreshold.value = (params.carSlopeFlatThreshold * 100).toFixed(1);
  PARAM_INPUTS.bikeMetabolicFactor.value = params.bikeMetabolicFactor;
  PARAM_CHECKBOXES.useFabdem.checked       = params.useFabdem !== false;
  PARAM_CHECKBOXES.useSampaDem.checked     = !!params.useSampaDem;
  PARAM_CHECKBOXES.useViarioGpkg.checked   = params.useViarioGpkg !== false;
  PARAM_CHECKBOXES.useWaterMask.checked    = params.useWaterMask !== false;
  PARAM_CHECKBOXES.usePortals.checked      = params.usePortals !== false;
  PARAM_CHECKBOXES.suvCompareEnabled.checked = params.suvCompareEnabled !== false;
  updateCostReadout();
}

// ─── Modal "Fontes de dados" (DEM + rede viária) ─────────────────────────────
// Aberto pelo botão na seção de elevação dos Parâmetros. Hospeda os 3 toggles de
// fonte (FABDEM / DEM de SP / FGB do viário — mesmos IDs, já ligados via
// PARAM_CHECKBOXES) + carregar/limpar DEM custom e rede viária custom. Os
// arquivos custom ficam só em memória (efêmeros) e têm prioridade sobre os
// built-ins na amostragem de elevação e no roteamento por energia.
const dsModal        = document.getElementById('datasources-modal');
const dsOpenBtn      = document.getElementById('open-datasources');
const dsCloseBtn     = document.getElementById('datasources-close');
const customDemFile  = document.getElementById('custom-dem-file');
const customDemLoad  = document.getElementById('custom-dem-load');
const customDemClear = document.getElementById('custom-dem-clear');
const customDemStatus= document.getElementById('custom-dem-status');
const customNetFile  = document.getElementById('custom-net-file');
const customNetLoad  = document.getElementById('custom-net-load');
const customNetClear = document.getElementById('custom-net-clear');
const customNetStatus= document.getElementById('custom-net-status');

function setDsStatus(el, clearBtn, name, emptyLabel) {
  if (!el) return;
  el.textContent = name || emptyLabel;
  el.title = name || '';
  el.classList.toggle('is-set', !!name);
  if (clearBtn) clearBtn.hidden = !name;
}
function refreshDataSourceStatus() {
  setDsStatus(customDemStatus, customDemClear, _customDem ? _customDem.name : '', 'nenhum');
  setDsStatus(customNetStatus, customNetClear, _customNetwork ? _customNetwork.name : '', 'nenhuma');
}
function fillDataSourceInputs() {
  PARAM_CHECKBOXES.useFabdem.checked     = params.useFabdem !== false;
  PARAM_CHECKBOXES.useSampaDem.checked   = !!params.useSampaDem;
  PARAM_CHECKBOXES.useViarioGpkg.checked = params.useViarioGpkg !== false;
  refreshDataSourceStatus();
}
// Retrato das configurações de DADOS que mudam a geometria roteada. Cada
// chamada de rerouteCurrentDraft compara com o retrato anterior pra saber o
// que mudou — os handlers dos toggles/fontes só chamam "re-roteie", e é aqui
// que se decide QUEM depende da mudança (ver segmentDependsOn). O useFabdem
// não entra: só vale pra elevação do perfil (o mosaico do roteamento cai no
// FABDEM de qualquer jeito).
function routingSettingsNow() {
  return {
    dem: `${params.useSampaDem ? 1 : 0}|${+params.demSmoothSigmaM || 0}`,
    customDem: _customDem,
    grid: params.nDirs | 0,
    water: `${params.useWaterMask !== false}|${params.usePortals !== false}`,
    viario: params.useViarioGpkg !== false,
    network: _customNetwork,
  };
}
let _routingSnap = routingSettingsNow();
function routingSettingsChanged() {
  const now = routingSettingsNow(), prev = _routingSnap;
  _routingSnap = now;
  return new Set(Object.keys(now).filter((k) => now[k] !== prev[k]));
}

// O trecho i (trackpoints[i-1] → trackpoints[i]) depende do que mudou? Devolve
// o modo em que ele deve ser refeito — o do PRÓPRIO trecho (proveniência
// path.mode), não o do seletor — ou null. Reta sem proveniência (roteamento
// que falhou; nada de exato a perder) vai pelo modo selecionado; geometria
// sem proveniência (restaurada de um arquivo) e reta de propósito ('straight')
// nunca são sobrescritas por um toggle. OSRM (Bicicleta/A pé) não lê nenhuma
// destas configurações. "Pelo terreno" lê DEM/σ/direções/água/portais. "Pelo
// viário" lê a fonte do viário (grafo/FGB/rede custom) — e DEM/σ/direções/
// água/portais SÓ nos trechos fora do grafo pré-cozido (FGB/grid raster).
function segmentDependsOn(i, changed) {
  const tp = trackpoints[i], prev = trackpoints[i - 1];
  const path = tp && tp.pathFromPrev;
  if (!tp || !prev) return null;
  let mode = path && path.mode;
  if (!mode) {
    if (path && path.length > 2) return null;
    mode = routingMode;
  }
  const terrainInputs = ['dem', 'customDem', 'grid', 'water'].some((k) => changed.has(k));
  if (mode === 'energy') return terrainInputs ? mode : null;
  if (mode === 'energy_road') {
    if (changed.has('viario') || changed.has('network')) return mode;
    if (!terrainInputs) return null;
    return (!!_customNetwork || params.useViarioGpkg === false ||
      !viarioGraphCovers(prev.marker.getLatLng(), tp.marker.getLatLng())) ? mode : null;
  }
  return null;
}

// Refaz os trechos do rascunho cuja GEOMETRIA depende de uma fonte de dados
// que acabou de mudar — a rede viária custom, ou os toggles de viário/DEM/
// água/grade —, cada um no SEU modo (segmentDependsOn). Trocar o modo no
// seletor NÃO passa por aqui: ele só vale pros trechos novos ou mexidos. Sem
// efeito fora do desenho. Acima do limiar pede confirmação (re-rotear
// centenas de trechos por energia é pesado). Ao terminar entra no histórico
// (desfazer volta pro traçado de antes).
const REROUTE_CONFIRM_THRESHOLD = 150;
async function rerouteCurrentDraft() {
  const changed = routingSettingsChanged();   // sempre atualiza o retrato
  if (!drawingMode || trackpoints.length < 2) return;
  const modeOf = new Map();
  for (let i = 1; i < trackpoints.length; i++) {
    const mode = segmentDependsOn(i, changed);
    if (mode) modeOf.set(trackpoints[i], mode);
  }
  if (!modeOf.size) return;
  if (modeOf.size > REROUTE_CONFIRM_THRESHOLD && !await confirmSheet({
    title: `Refazer ${modeOf.size} trechos com a nova configuração?`,
    text: 'Pode demorar bastante. Dá para desfazer depois.',
    confirmLabel: 'Refazer',
  })) return;
  showToast(`Re-roteando ${modeOf.size} trecho(s)…`, 2500);
  // routeSegmentsBatch marca os trechos pendentes, entra no histórico e
  // roteia por referência, sem invalidar o que está em voo nos outros.
  await routeSegmentsBatch([...modeOf.keys()], (t) => modeOf.get(t));
}

// Trocar a fonte de elevação exige limpar o cache (senão valores já amostrados
// de outra fonte permaneceriam) e reagendar o fetch — que recalcula o perfil e
// as métricas. As leituras em voo da fonte antiga são abortadas (a geração
// muda). No modo energia o DEM também muda a geometria roteada, então
// re-roteia o que depende dele.
function recomputeAfterDemChange() {
  elevationSourceGen++;
  elevationAbort.abort();
  elevationAbort = new AbortController();
  elevationInflight.clear();
  elevationProvisional.clear();
  elevationCache.clear();
  scheduleElevationFetch();
  rerouteCurrentDraft();
}
if (dsModal && dsOpenBtn) {
  dsOpenBtn.addEventListener('click', () => { fillDataSourceInputs(); dsModal.hidden = false; });
  dsCloseBtn?.addEventListener('click', () => { dsModal.hidden = true; });
  dsModal.addEventListener('click', (e) => { if (e.target === dsModal) dsModal.hidden = true; });

  customDemLoad?.addEventListener('click', () => customDemFile?.click());
  customDemFile?.addEventListener('change', async () => {
    const file = customDemFile.files && customDemFile.files[0];
    customDemFile.value = '';
    if (!file) return;
    try {
      showToast(`Carregando DEM ${file.name}…`);
      const h = await setCustomDem(file);
      refreshDataSourceStatus();
      if (h.projected) showToast('Atenção: o DEM parece projetado (não-4326) — a elevação pode sair errada.', 4500);
      else showToast(`DEM custom ativo: ${file.name}`);
      recomputeAfterDemChange();
    } catch (err) {
      console.warn('[custom-dem] falhou:', err);
      showToast('Não deu para ler esse arquivo de relevo.', 5000, 'problem');
    }
  });
  customDemClear?.addEventListener('click', () => {
    clearCustomDem();
    refreshDataSourceStatus();
    showToast('DEM custom removido.');
    recomputeAfterDemChange();
  });

  customNetLoad?.addEventListener('click', () => customNetFile?.click());
  customNetFile?.addEventListener('change', async () => {
    const file = customNetFile.files && customNetFile.files[0];
    customNetFile.value = '';
    if (!file) return;
    try {
      showToast(`Carregando rede ${file.name}…`);
      await setCustomNetwork(file);
      refreshDataSourceStatus();
      // A rede custom só é consultada nos trechos "Menor energia pelo viário".
      // Se o rascunho tem algum, refaz esses na hora; senão orienta.
      if (drawingMode && trackpoints.some((t) => t.pathFromPrev?.mode === 'energy_road')) {
        showToast(`Rede viária custom ativa: ${file.name}.`, 3000);
        rerouteCurrentDraft();
      } else {
        showToast(`Rede viária custom ativa: ${file.name}. Use o modo "Menor energia pelo viário" para roteá-la.`, 5000);
      }
    } catch (err) {
      console.warn('[custom-net] falhou:', err);
      showToast('Não deu para ler esse arquivo de ruas.', 5000, 'problem');
    }
  });
  customNetClear?.addEventListener('click', () => {
    clearCustomNetwork();
    refreshDataSourceStatus();
    showToast('Rede viária custom removida.');
    rerouteCurrentDraft();   // só os trechos "pelo viário" dependem dela
  });
}

// ─── Modal "Comparação com carro (SUV)" ──────────────────────────────────────
// Aberto pelo botão na seção "Comparação com carro (SUV)" dos Parâmetros. Os
// campos são os mesmos PARAM_INPUTS/PARAM_CHECKBOXES do modal principal — só
// hospedados aqui pra não lotar o modal de Parâmetros — então persistem e
// recalculam a métrica pela MESMA fiação genérica (loops acima), sem código
// extra de leitura/escrita.
const suvCompareModal    = document.getElementById('suv-compare-modal');
const suvCompareOpenBtn  = document.getElementById('open-suv-compare');
const suvCompareCloseBtn = document.getElementById('suv-compare-close');
if (suvCompareModal && suvCompareOpenBtn) {
  suvCompareOpenBtn.addEventListener('click', () => { fillParamInputs(); suvCompareModal.hidden = false; });
  suvCompareCloseBtn?.addEventListener('click', () => { suvCompareModal.hidden = true; });
  suvCompareModal.addEventListener('click', (e) => { if (e.target === suvCompareModal) suvCompareModal.hidden = true; });
}

// ─── Modal da Câmera Topográfica (engrenagem na camada) ──────────────────────
const ctopoModal    = document.getElementById('camera-topo-modal');
const ctopoMinElev  = document.getElementById('ctopo-min-elev');
const ctopoMaxElev  = document.getElementById('ctopo-max-elev');
const ctopoMaxSlope = document.getElementById('ctopo-max-slope');   // em %
const ctopoGamma    = document.getElementById('ctopo-gamma');
const ctopoCycles   = document.getElementById('ctopo-cycles');

function fillCameraTopoInputs() {
  const c = settings.cameraTopo;
  ctopoMinElev.value  = c.minElev  != null ? c.minElev : '';
  ctopoMaxElev.value  = c.maxElev  != null ? c.maxElev : '';
  ctopoMaxSlope.value = c.maxSlope != null ? +(c.maxSlope * 100).toFixed(1) : '';
  ctopoGamma.value    = c.slopeGamma ?? 1.2;
  ctopoCycles.value   = c.cycles ?? 1;
  syncCameraTopoPlaceholders();
}
function openCameraTopoModal() {
  fillCameraTopoInputs();
  ctopoModal.hidden = false;
}
function closeCameraTopoModal() { ctopoModal.hidden = true; }

function ctopoReadNum(input) {
  const v = input.value.trim();
  if (v === '') return null;
  const n = parseFloat(v.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
function applyCameraTopoInputs() {
  const c = settings.cameraTopo;
  const before = JSON.stringify([c.minElev, c.maxElev, c.maxSlope, c.slopeGamma, c.cycles]);
  c.minElev = ctopoReadNum(ctopoMinElev);
  c.maxElev = ctopoReadNum(ctopoMaxElev);
  const sl = ctopoReadNum(ctopoMaxSlope);
  c.maxSlope = sl != null ? sl / 100 : null;   // % → m/m
  const g = ctopoReadNum(ctopoGamma);
  c.slopeGamma = g != null && g > 0 ? g : 1.2;
  const cyc = ctopoReadNum(ctopoCycles);
  c.cycles = cyc != null && cyc >= 1 ? Math.min(16, Math.round(cyc)) : 1;
  // Nada mudou (campo re-confirmado) → não recarrega os tiles.
  if (JSON.stringify([c.minElev, c.maxElev, c.maxSlope, c.slopeGamma, c.cycles]) === before) return;
  saveSettings();
  refreshCameraTopo();
}
if (ctopoModal) {
  // `change` (Enter/OK/sair do campo, ou as setinhas no desktop), não `input`:
  // cada tecla virava uma URL de tiles nova — digitar "720" recarregava a
  // tela inteira de relevo pra 7, 72 e 720.
  for (const el of [ctopoMinElev, ctopoMaxElev, ctopoMaxSlope, ctopoGamma, ctopoCycles]) {
    el.addEventListener('change', applyCameraTopoInputs);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); el.blur(); } });
  }
  document.getElementById('ctopo-close')?.addEventListener('click', closeCameraTopoModal);
  ctopoModal.addEventListener('click', (e) => { if (e.target === ctopoModal) closeCameraTopoModal(); });
  document.getElementById('ctopo-reset')?.addEventListener('click', () => {
    const d = SETTINGS_DEFAULTS.cameraTopo;
    Object.assign(settings.cameraTopo, {
      minElev: d.minElev, maxElev: d.maxElev, maxSlope: d.maxSlope,
      slopeGamma: d.slopeGamma, cycles: d.cycles,
    });
    saveSettings();
    fillCameraTopoInputs();
    refreshCameraTopo();
  });
  document.getElementById('ctopo-estimate')?.addEventListener('click', async () => {
    // "Fixar os valores desta área": a MESMA medição do automático (/stats da
    // área visível), só que gravada nos campos — a faixa para de seguir o mapa.
    // Sem resposta do servidor, vale a medida dos tiles que estão na tela.
    const btn = document.getElementById('ctopo-estimate');
    if (poolEmpty) { poolNotice('o Relevo Colorido Câmera Topográfica volta'); return; }
    const prev = btn.textContent;
    btn.disabled = true; btn.textContent = 'Medindo…';
    try {
      const bbox = cameraTopoViewBbox();
      let got = null;
      try {
        got = bbox ? await fetchCameraTopoStats(bbox) : null;
      } catch (e) {
        got = cameraTopoRangeFromTiles();
        if (!got) throw e;
      }
      if (got) {
        Object.assign(settings.cameraTopo, { minElev: got.elevMin, maxElev: got.elevMax, maxSlope: got.slopeMax });
        saveSettings();
        fillCameraTopoInputs();
        refreshCameraTopo();
      } else {
        showToast('Sem dados de elevação nesta área.');
      }
    } catch (e) {
      console.warn('[camera] medir a área falhou:', e);
      showToast('Não deu para medir o relevo desta área. Tente de novo.', 5000, 'problem');
    } finally {
      btn.disabled = false; btn.textContent = prev;
    }
  });
}

// ─── Modal do Viário OSM (engrenagem na camada) ──────────────────────────────
const viarioModal = document.getElementById('viario-modal');
const viarioWidth = document.getElementById('viario-width');
const viarioMinPx = document.getElementById('viario-min-px');

function fillViarioInputs() {
  viarioWidth.value = settings.viario.widthM;
  viarioMinPx.value = settings.viario.minPx;
  syncViarioOutputs();
}
function syncViarioOutputs() {
  const fmt = (v) => String(v).replace('.', ',');
  document.getElementById('viario-width-out').textContent = `${fmt(settings.viario.widthM)} m`;
  document.getElementById('viario-min-px-out').textContent = `${fmt(settings.viario.minPx)} px`;
}
function openViarioModal() {
  fillViarioInputs();
  viarioModal.hidden = false;
}
if (viarioModal) {
  // `input` redesenha na hora (um desenho por quadro, sem baixar nada);
  // `change` grava.
  let raf = 0;
  const onInput = () => {
    settings.viario.widthM = Number(viarioWidth.value);
    settings.viario.minPx = Number(viarioMinPx.value);
    syncViarioOutputs();
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => viarioLayer.restyle());
  };
  for (const el of [viarioWidth, viarioMinPx]) {
    el.addEventListener('input', onInput);
    el.addEventListener('change', saveSettings);
  }
  document.getElementById('viario-close')?.addEventListener('click', () => { viarioModal.hidden = true; });
  viarioModal.addEventListener('click', (e) => { if (e.target === viarioModal) viarioModal.hidden = true; });
  document.getElementById('viario-reset')?.addEventListener('click', () => {
    Object.assign(settings.viario, SETTINGS_DEFAULTS.viario);
    saveSettings();
    fillViarioInputs();
    viarioLayer.restyle();
  });
}

// ─── Params serialization (JSON-LD with QUDT + schema.org) ───────────────────
// Each parameter is exported as a qudt:Quantity node with a quantityKind and
// unit IRI from the QUDT vocabulary. This makes the file genuine RDF (any
// JSON-LD processor will turn it into RDF triples) while staying valid JSON
// — so old plain-JSON files still load via the same import path.
//
// References:
//   QUDT      https://qudt.org/  (Quantities, Units, Dimensions, and Types)
//   JSON-LD   https://www.w3.org/TR/json-ld11/
//   schema.org for the surrounding provenance metadata.
const QUDT_PROFILE = {
  mass:               { iri: 'totalMass',                      kind: 'kind:Mass',                 unit: 'unit:KiloGM' },
  crr:                { iri: 'rollingResistanceCoefficient',   kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  cda:                { iri: 'dragArea',                       kind: 'kind:Area',                 unit: 'unit:M2' },
  rho:                { iri: 'airDensity',                     kind: 'kind:MassDensity',          unit: 'unit:KiloGM-PER-M3' },
  powerAscent:        { iri: 'powerAscent',                    kind: 'kind:Power',                unit: 'unit:W' },
  powerFlat:          { iri: 'powerFlat',                      kind: 'kind:Power',                unit: 'unit:W' },
  powerDescent:       { iri: 'powerDescent',                   kind: 'kind:Power',                unit: 'unit:W' },
  epsilon:            { iri: 'descentEnergyRecoveryFraction',  kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  efficiency:         { iri: 'movingEfficiency',               kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  slopeFlatThreshold: { iri: 'slopeFlatThreshold',             kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  kEff:               { iri: 'transmissionEfficiency',         kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  deadbandM:          { iri: 'elevationDeadband',               kind: 'kind:Length',                unit: 'unit:M' },
  demSmoothSigmaM:    { iri: 'demSmoothingSigma',               kind: 'kind:Length',                unit: 'unit:M' },
  nDirs:              { iri: 'gridMoveDirections',              kind: 'kind:Count',                 unit: 'unit:NUM' },
  energySearchMarginPct: { iri: 'energySearchMargin',           kind: 'kind:DimensionlessRatio',   unit: 'unit:PERCENT' },
  // Comparação com carro (SUV)
  carMass:            { iri: 'carTotalMass',                    kind: 'kind:Mass',                 unit: 'unit:KiloGM' },
  carCrr:             { iri: 'carRollingResistanceCoefficient',  kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  carCda:             { iri: 'carDragArea',                      kind: 'kind:Area',                 unit: 'unit:M2' },
  carKEff:            { iri: 'carEngineEfficiency',              kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  carEpsilon:         { iri: 'carDescentEnergyRecoveryFraction', kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  carPowerAscent:     { iri: 'carPowerAscent',                   kind: 'kind:Power',                unit: 'unit:W' },
  carPowerFlat:       { iri: 'carPowerFlat',                     kind: 'kind:Power',                unit: 'unit:W' },
  carPowerDescent:    { iri: 'carPowerDescent',                  kind: 'kind:Power',                unit: 'unit:W' },
  carSlopeFlatThreshold: { iri: 'carSlopeFlatThreshold',         kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
  bikeMetabolicFactor:{ iri: 'bikeMetabolicFactor',              kind: 'kind:DimensionlessRatio',   unit: 'unit:UNITLESS' },
};

function paramsToJsonLd(p) {
  const doc = {
    '@context': {
      '@vocab':       'https://pedalhidrografi.co/vocab/sim#',
      qudt:           'http://qudt.org/schema/qudt/',
      unit:           'http://qudt.org/vocab/unit/',
      kind:           'http://qudt.org/vocab/quantitykind/',
      schema:         'https://schema.org/',
      xsd:            'http://www.w3.org/2001/XMLSchema#',
      Quantity:       'qudt:Quantity',
      value:          { '@id': 'qudt:value',             '@type': 'xsd:double' },
      // Termo pro predicado qudt:unit — NÃO chamar de `unit` de novo: colidiria
      // com o prefixo `unit:` acima (chaves de objeto duplicadas em JS ficam
      // com a última — o prefixo sumiria do contexto emitido e todo valor
      // `unit:*` (ex. `unit:W`) deixaria de resolver como IRI compacta).
      qudtUnit:       { '@id': 'qudt:unit',              '@type': '@id' },
      quantityKind:   { '@id': 'qudt:hasQuantityKind',   '@type': '@id' },
    },
    '@type': 'CyclingSimulationParameters',
    'schema:dateCreated': new Date().toISOString(),
    'schema:creator': 'Cláudio · ajudante bicigeoenergético sampa',
  };
  for (const [key, prof] of Object.entries(QUDT_PROFILE)) {
    doc[prof.iri] = {
      '@type': 'Quantity',
      quantityKind: prof.kind,
      qudtUnit: prof.unit,
      value: p[key],
    };
  }
  return doc;
}

// Accept either a JSON-LD doc (detected by `@context`) or our older plain JSON.
// O que o arquivo traz é MESCLADO sobre `base` (os parâmetros atuais): antes
// partia dos padrões, então tudo que o arquivo não carrega — os liga/desliga
// de fontes de dados (DEM de SP, viário, água, portais), a comparação com SUV
// — voltava pro padrão em silêncio e era persistido (religava downloads que a
// pessoa tinha desligado no 4G).
function paramsFromAnyJson(obj, base = params) {
  if (!obj || typeof obj !== 'object') throw new Error('JSON inválido');
  const out = { ...DEFAULT_PARAMS, ...base };
  const accept = (key, v) => {
    if (!Number.isFinite(v)) return;
    if (key === 'nDirs' && ![4, 8, 16, 32, 64, 128].includes(v)) return;
    out[key] = v;
  };
  if (obj['@context']) {
    for (const [key, prof] of Object.entries(QUDT_PROFILE)) {
      const node = obj[prof.iri];
      if (node && typeof node === 'object') accept(key, node.value);
    }
    return out;
  }
  // JSON simples (formato antigo): aceita só chaves conhecidas com número
  // finito. O spread cru `{...obj}` deixava string/NaN escorrer pro
  // energyRoute e pro worker de energia.
  for (const key of Object.keys(DEFAULT_PARAMS)) accept(key, obj[key]);
  return out;
}

// Parâmetros físicos que diferem entre dois conjuntos (pro aviso do GPX).
function paramsDiffKeys(a, b) {
  return Object.keys(QUDT_PROFILE).filter((k) => Number.isFinite(a[k]) && Number.isFinite(b[k]) && Math.abs(a[k] - b[k]) > 1e-9);
}

const paramsExport = document.getElementById('params-export');
const paramsLoad = document.getElementById('params-load');
const paramsImport = document.getElementById('params-import');

paramsExport.addEventListener('click', async () => {
  const blob = new Blob([JSON.stringify(paramsToJsonLd(params), null, 2)], {
    type: 'application/ld+json',
  });
  const r = await saveFile(blob, `parametros-${new Date().toISOString().slice(0, 10)}.jsonld`);
  if (r === 'shared' || r === 'downloaded') showToast('Parâmetros exportados.');
});

paramsLoad.addEventListener('click', () => paramsImport.click());

paramsImport.addEventListener('change', () => {
  const file = paramsImport.files?.[0];
  paramsImport.value = ''; // allow re-loading the same file
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      params = paramsFromAnyJson(JSON.parse(reader.result));
      saveParams();
      fillParamInputs();
      updateMetrics();
    } catch (err) {
      console.warn('[params] arquivo recusado:', err);
      showToast('Não deu para ler esse arquivo de ajustes.', 5000, 'problem');
    }
  };
  reader.onerror = () => showToast('Não deu para ler esse arquivo de ajustes.', 5000, 'problem');
  reader.readAsText(file);
});


function snapshot() {
  return trackpoints.map((t) => ({
    lat: t.marker.getLatLng().lat,
    lng: t.marker.getLatLng().lng,
    // O array é COMPARTILHADO com o traçado vivo e os outros snapshots: os
    // caminhos são sempre SUBSTITUÍDOS (roteamento, reta, inverter criam
    // arrays novos), nunca mutados no lugar — então o desfazer não precisa de
    // uma cópia profunda da rota inteira a cada edição (com um GPX denso,
    // eram megabytes por toque e centenas de MB numa sessão).
    path: t.pathFromPrev || null,
    // deckFlag marca trechos de ponte/túnel (viarioGraphRoute) p/ o flattening
    // de elevação — precisa sobreviver ao undo/redo (não é reconstruído).
    deckFlag: t.pathFromPrev?.deckFlag || null,
    // Objetivo do roteador do segmento (J) — idem: capturado no roteamento,
    // não é reconstruível depois.
    routedEnergyJ: Number.isFinite(t.pathFromPrev?.routedEnergyJ) ? t.pathFromPrev.routedEnergyJ : null,
    // Modo de roteamento que produziu a geometria deste segmento
    // (proveniência; ver refetchPath) — sobrevive a undo/rascunho/GPX.
    mode: t.pathFromPrev?.mode || null,
    // Segmento ainda na reta provisória, esperando o roteamento neste modo
    // (restaurar um estado assim re-pede — ver sweepPendingRoutes).
    pending: t._routePending || null,
    name: t.name || '',
    isPoi: !!t.isPoi,
    sym: t.sym || 'Flag, Blue',
  }));
}

function pushHistory() {
  // Um handler assíncrono (roteamento) que termina depois de o editor fechar
  // não empilha nada — nem agenda uma gravação que apagaria o rascunho.
  if (!drawingMode) return;
  drawHistory = drawHistory.slice(0, historyIndex + 1);
  const snap = snapshot();
  snap.lineage = _draftLineage;
  _lineageMeta.set(_draftLineage, { sid: currentSavedRouteId || null, n: defaultSaveName || '', rm: routingMode });
  drawHistory.push(snap);
  if (drawHistory.length > HISTORY_MAX) drawHistory.splice(0, drawHistory.length - HISTORY_MAX);
  historyIndex = drawHistory.length - 1;
  updateTraceControls();
  scheduleTraceDraftSave();
}

function undo() {
  if (historyIndex <= 0) return;
  historyIndex--;
  restoreSnapshot(drawHistory[historyIndex]);
}

function redo() {
  if (historyIndex >= drawHistory.length - 1) return;
  historyIndex++;
  restoreSnapshot(drawHistory[historyIndex]);
}

// Inverte o SENTIDO da rota: a ordem dos trackpoints vira ao contrário e cada
// geometria de segmento em cache é revertida (com o deckFlag junto, ponto a
// ponto). Instantâneo e offline — NÃO re-roteia: é a MESMA linha percorrida
// ao contrário (num modo OSRM ela pode passar na contramão de uma via de mão
// única; re-rotear é só trocar o modo de roteamento, que já re-roteia tudo).
// As métricas/energia recalculam sozinhas pro novo sentido (redrawAndMetrics
// lê a geometria montada na ordem de percurso).
function reverseTraceDirection() {
  if (trackpoints.length < 2 || previewMode) return;
  pendingRouteSeq++; // invalida re-roteamentos OSRM em voo (indexam a ordem antiga)
  const old = trackpoints;
  const n = old.length;
  const reversed = old.slice().reverse();
  // Calcula todos os caminhos novos ANTES de atribuir — old/reversed
  // compartilham os mesmos objetos trackpoint.
  // old[i].pathFromPrev cobre old[i-1]→old[i]; o elemento na posição nova j
  // é old[n-1-j], cujo anterior novo é old[n-j] — o caminho entre eles é o
  // pathFromPrev de old[n-j], revertido.
  const newPaths = reversed.map((tp, j) => {
    if (j === 0) return null;
    const src = old[n - j].pathFromPrev;
    if (!src) {
      return straightPath(reversed[j - 1].marker.getLatLng(), tp.marker.getLatLng());
    }
    const path = src.map((p) => [p[0], p[1]]).reverse();
    if (src.deckFlag) path.deckFlag = [...src.deckFlag].reverse();
    if (src.mode) path.mode = src.mode;   // o trecho segue lembrando o modo
    // routedEnergyJ NÃO é copiado de propósito: o custo v2 é assimétrico
    // (subida ≠ descida), então o objetivo do sentido inverso é outro número
    // que só um re-roteamento produziria.
    return path;
  });
  reversed.forEach((tp, j) => { tp.pathFromPrev = newPaths[j]; });
  trackpoints = reversed;
  redrawAndMetrics();
  updateTraceControls();
  pushHistory();
}

function restoreSnapshot(snap) {
  if (_tpPopup) { _tpPopup._discard = true; map.closePopup(_tpPopup); }
  for (const t of trackpoints) map.removeLayer(t.marker);
  trackpoints = [];
  pendingRouteSeq++; // invalidate any in-flight OSRM calls
  const validModes = ['cycling', 'foot', 'energy', 'energy_road'];
  for (let k = 0; k < snap.length; k++) {
    const s = snap[k];
    const tp = createTrackpoint(L.latLng(s.lat, s.lng), {
      name: s.name || '',
      isPoi: !!s.isPoi,
      sym: s.sym || 'Flag, Blue',
    });
    // Array compartilhado (ver snapshot()); as propriedades só são postas
    // quando faltam — caso do rascunho/GPX vindo de JSON, onde o array não
    // carrega deckFlag/modo.
    const path = Array.isArray(s.path) && s.path.length >= 2 ? s.path : null;
    if (path) {
      if (s.deckFlag && !path.deckFlag && s.deckFlag.length === path.length) path.deckFlag = s.deckFlag;
      if (Number.isFinite(s.routedEnergyJ) && !Number.isFinite(path.routedEnergyJ)) path.routedEnergyJ = s.routedEnergyJ;
      if (s.mode && !path.mode) path.mode = s.mode;
    }
    tp.pathFromPrev = k > 0
      ? (path || straightPath(trackpoints[k - 1].marker.getLatLng(), tp.marker.getLatLng()))
      : null;
    if (k > 0 && validModes.includes(s.pending)) tp._routePending = s.pending;
    trackpoints.push(tp);
  }
  // Vínculo com o servidor + modo da linhagem deste snapshot (ver _lineageMeta).
  if (snap.lineage != null) {
    _draftLineage = snap.lineage;
    const meta = _lineageMeta.get(snap.lineage);
    if (meta) {
      currentSavedRouteId = meta.sid;
      defaultSaveName = meta.n;
      if (meta.rm && meta.rm !== routingMode) {
        routingMode = meta.rm;
        traceRoutingMode.value = meta.rm;
      }
    }
  }
  redrawAndMetrics();
  updateTraceControls();
  scheduleTraceDraftSave();
  scheduleRouteSweep();
}

function updateTraceControls() {
  traceUndo.disabled = historyIndex <= 0;
  traceRedo.disabled = historyIndex >= drawHistory.length - 1;
  if (traceTrash) traceTrash.disabled = trackpoints.length === 0;
  if (traceReverse) traceReverse.disabled = trackpoints.length < 2;
  const reroute = document.getElementById('trace-reroute');
  if (reroute) reroute.disabled = trackpoints.length < 2;
}

// ─── Rascunho persistente do traçado (localStorage) ─────────────────────────
// O traçado em edição sobrevive a fechar o navegador/aba: cada mutação agenda
// uma gravação (debounced — serializar uma rota longa a cada tecla sairia
// caro) e o botão Traçar restaura o rascunho ao entrar. Cancelar/Esc só
// fecham o editor; o descarte de verdade é o 🗑 (discardTrace). O formato
// espelha snapshot() (geometria roteada, deckFlag, energia e modo por
// segmento inclusos), mais o modo global, o nome e o vínculo com a rota
// salva no servidor.
const TRACE_DRAFT_KEY = 'phidro:traceDraft:v1';
// O rascunho que um carregamento tirou do caminho (link #st=/#rt=, rota
// salva, GPX, "Editar este traçado", "Traçar a partir daqui") — antes ele era
// sobrescrito sem aviso nem desfazer. Uma vaga; "Restaurar" troca os dois.
const TRACE_DRAFT_PREV_KEY = 'phidro:traceDraft:prev';
const ROUTED_MODES = ['cycling', 'foot', 'energy', 'energy_road'];
let _traceDraftTimer = null;
let _draftNudgeShown = false;
let _draftPersistAsked = false;

function scheduleTraceDraftSave() {
  if (_traceDraftTimer) clearTimeout(_traceDraftTimer);
  _traceDraftTimer = setTimeout(saveTraceDraft, 400);
}

// Grava AGORA a gravação debounced pendente (se houver).
function flushTraceDraft() {
  if (!_traceDraftTimer) return;
  clearTimeout(_traceDraftTimer);
  saveTraceDraft();
}
// Aba indo pro fundo (troca de app, tela bloqueada, descarte pelo iOS): o
// debounce de 400 ms perderia a última edição se a aba morresse no meio.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushTraceDraft();
});
window.addEventListener('pagehide', flushTraceDraft);

function saveTraceDraft() {
  _traceDraftTimer = null;
  // Fora do editor o rascunho não muda — e `trackpoints` vazio aqui (um
  // roteamento que terminou depois do Cancelar) APAGARIA o rascunho guardado.
  if (!drawingMode) return;
  // Tela vazia (desfazer até o começo, remover ponto a ponto) NÃO apaga o
  // rascunho guardado: o descarte de verdade é só o 🗑 (clearTraceDraft) — um
  // ↶ a mais e fechar o editor perdia a rota.
  if (!trackpoints.length) return;
  try {
    localStorage.setItem(TRACE_DRAFT_KEY, JSON.stringify({
      v: 1,
      rm: routingMode,
      n: defaultSaveName || '',
      sid: currentSavedRouteId || null,
      wp: snapshot(),
    }));
    askPersistentStorageOnce();
  } catch (err) {
    // Quota cheia (rota gigante) ou storage indisponível — segue sem persistir.
    console.warn('[draft] não persistiu:', err.message);
  }
}

// Pede armazenamento persistente uma vez por sessão, quando já há um
// rascunho que valha guardar. Chrome/Safari decidem em silêncio (o Safari
// fora da tela de início ainda pode apagar após 7 dias sem visita — daí o
// lembrete de salvar no servidor em exitDrawingMode). O Firefox abriria um
// pedido de permissão do nada, então fica de fora.
function askPersistentStorageOnce() {
  if (_draftPersistAsked || trackpoints.length < 2) return;
  _draftPersistAsked = true;
  try {
    if (/firefox/i.test(navigator.userAgent) || !navigator.storage?.persist) return;
    navigator.storage.persisted().then((p) => { if (!p) return navigator.storage.persist(); }).catch(() => {});
  } catch (_) { /* sem StorageManager */ }
}

function clearTraceDraft() {
  if (_traceDraftTimer) { clearTimeout(_traceDraftTimer); _traceDraftTimer = null; }
  try { localStorage.removeItem(TRACE_DRAFT_KEY); } catch {}
}

// Lê um rascunho guardado (formato do saveTraceDraft); null se não houver.
function readStoredDraft(key) {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(key) || 'null'); } catch {}
  if (!d || !Array.isArray(d.wp)) return null;
  const wp = d.wp.filter((s) => s && Number.isFinite(s.lat) && Number.isFinite(s.lng));
  return wp.length ? { ...d, wp } : null;
}

// Vínculo com o servidor da linhagem atual (ver _lineageMeta) — chamado
// quando o id/nome mudam FORA de um pushHistory (salvar, adotar a rota de um
// link), senão um desfazer dentro da mesma linhagem desvincularia a rota.
function syncLineageMeta() {
  _lineageMeta.set(_draftLineage, { sid: currentSavedRouteId || null, n: defaultSaveName || '', rm: routingMode });
}

// Rota densa (GPX de 1 Hz importado em Reta: milhares de waypoints, um
// marcador DOM arrastável cada — ~10 mil travavam a aba por segundos e cada
// pan depois) → no máximo `target` waypoints editáveis, com a geometria
// EXATA entre eles no pathFromPrev de cada um (o formato que os segmentos
// roteados já usam). Pontas e pontos com nome/POI sempre ficam; os demais
// entram por importância (Douglas–Peucker: o que mais desvia da corda entre
// os já escolhidos entra primeiro). `wps` no formato do snapshot().
const DENSE_WAYPOINT_TARGET = 150;
function compactDenseWaypoints(wps, target = DENSE_WAYPOINT_TARGET) {
  const n = wps.length;
  if (n <= target || n < 3) return wps;
  const lat0 = wps[0].lat * Math.PI / 180;
  const kx = Math.cos(lat0);
  const xs = new Float64Array(n), ys = new Float64Array(n);
  for (let i = 0; i < n; i++) { xs[i] = wps[i].lng * kx; ys[i] = wps[i].lat; }
  const keep = new Uint8Array(n);
  keep[0] = 1; keep[n - 1] = 1;
  let count = 2;
  for (let i = 1; i < n - 1; i++) {
    if (wps[i].isPoi || wps[i].name) { keep[i] = 1; count++; }
  }
  // Maior desvio da corda a→b entre os waypoints estritamente dentro.
  const best = (a, b) => {
    let idx = -1, d = -1;
    const ax = xs[a], ay = ys[a], dx = xs[b] - ax, dy = ys[b] - ay;
    const len = Math.hypot(dx, dy);
    for (let i = a + 1; i < b; i++) {
      const di = len > 0
        ? Math.abs(dx * (ys[i] - ay) - dy * (xs[i] - ax)) / len
        : Math.hypot(xs[i] - ax, ys[i] - ay);
      if (di > d) { d = di; idx = i; }
    }
    return { a, b, idx, d };
  };
  const intervals = [];
  let prevKept = 0;
  for (let i = 1; i < n; i++) {
    if (!keep[i]) continue;
    intervals.push(best(prevKept, i));
    prevKept = i;
  }
  while (count < target) {
    let bi = -1, bd = 0;
    for (let k = 0; k < intervals.length; k++) {
      if (intervals[k].d > bd) { bd = intervals[k].d; bi = k; }
    }
    if (bi < 0) break;   // o resto é colinear — nada a ganhar
    const { a, b, idx } = intervals[bi];
    keep[idx] = 1; count++;
    intervals.splice(bi, 1, best(a, idx), best(idx, b));
  }
  // Remonta: cada waypoint mantido recebe a geometria concatenada desde o
  // mantido anterior (interiores dos caminhos + os waypoints descartados).
  const out = [];
  let acc = null, modes = null, energy = 0, energyOk = true, flags = [], flagsOk = true;
  for (let i = 0; i < n; i++) {
    const w = wps[i];
    if (i > 0) {
      const p = Array.isArray(w.path) && w.path.length >= 2 ? w.path : null;
      if (p) { for (let k = 1; k < p.length - 1; k++) acc.push([p[k][0], p[k][1]]); }
      acc.push([w.lat, w.lng]);
      modes.add(w.mode || null);
      if (Number.isFinite(w.routedEnergyJ)) energy += w.routedEnergyJ; else energyOk = false;
      if (p && Array.isArray(w.deckFlag) && w.deckFlag.length === p.length) {
        for (let k = 1; k < p.length; k++) flags.push(w.deckFlag[k] ? 1 : 0);
      } else flagsOk = false;
    }
    if (!keep[i]) continue;
    const entry = { lat: w.lat, lng: w.lng, name: w.name || '', isPoi: !!w.isPoi, sym: w.sym || 'Flag, Blue',
      path: null, deckFlag: null, routedEnergyJ: null, mode: null, pending: null };
    if (i > 0) {
      entry.path = acc;
      entry.mode = modes.size === 1 ? [...modes][0] : null;
      entry.routedEnergyJ = energyOk ? energy : null;
      entry.deckFlag = flagsOk && flags.length === acc.length - 1 ? [0, ...flags] : null;
    }
    out.push(entry);
    acc = [[w.lat, w.lng]]; modes = new Set(); energy = 0; energyOk = true; flags = []; flagsOk = true;
  }
  return out;
}
const DENSE_DRAFT_MAX = 1000;   // acima disso um rascunho é importação, não desenho à mão

// Restaura o rascunho persistido (se houver) na sessão de desenho recém-
// aberta pelo botão Traçar. Retorna true se restaurou. Os DEMAIS caminhos de
// entrada (carregar GPX/rota salva/link) NÃO restauram — eles trazem a
// própria rota, que vira o novo rascunho no pushHistory deles (o rascunho
// que sai do caminho vai pra TRACE_DRAFT_PREV_KEY — ver prepareEditorReplace).
function restoreTraceDraft() {
  const draft = readStoredDraft(TRACE_DRAFT_KEY);
  if (!draft) return false;
  let wp = draft.wp;
  const routed = ROUTED_MODES.includes(draft.rm);
  if (draft.rm && (routed || draft.rm === 'straight')) {
    routingMode = draft.rm;
    traceRoutingMode.value = draft.rm;
  }
  // Rascunho de uma importação densa antiga (milhares de marcadores): compacta.
  const dense = wp.length > DENSE_DRAFT_MAX;
  if (dense) wp = compactDenseWaypoints(wp);
  // Segmento reto sem proveniência num rascunho roteado = sobra de um
  // roteamento que se perdeu (a corrida do contador global, ou o roteador
  // fora do ar): vira pendente e a varredura roteia de novo.
  if (routed) {
    for (let k = 1; k < wp.length; k++) {
      const s = wp[k];
      if (!s.mode && !s.pending && (!Array.isArray(s.path) || s.path.length <= 2)) s.pending = draft.rm;
    }
  }
  restoreSnapshot(wp);
  defaultSaveName = draft.n || '';
  currentSavedRouteId = draft.sid || null;
  pushHistory();   // baseline do undo: [vazio, rascunho] — desfazer limpa a tela
  const bounds = L.latLngBounds(trackpoints.map((t) => t.marker.getLatLng()));
  if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40] });
  showToast(dense
    ? `Rascunho restaurado · ${draft.wp.length} pontos viraram ${trackpoints.length} editáveis (o traçado completo continua)`
    : `Rascunho restaurado · ${trackpoints.length} pontos`);
  return true;
}

// Antes de um carregamento SUBSTITUIR o traçado: guarda o rascunho que vai
// sair do caminho (o do editor aberto ou, com ele fechado, o persistido) em
// TRACE_DRAFT_PREV_KEY, entra no editor e — se ele estava fechado — semeia o
// desfazer com esse rascunho (↶ volta pra ele). Abre uma linhagem nova (o que
// entra é outra rota, com outro vínculo no servidor). Devolve o rascunho
// guardado (ou null) pro chamador mencioná-lo no aviso.
function prepareEditorReplace() {
  const wasDrawing = drawingMode;
  let prev = null;
  if (wasDrawing) {
    syncLineageMeta();   // o histórico que fica pra trás leva o vínculo atual
    if (trackpoints.length >= 2) {
      prev = { v: 1, rm: routingMode, n: defaultSaveName || '', sid: currentSavedRouteId || null, wp: snapshot() };
    }
  } else {
    prev = readStoredDraft(TRACE_DRAFT_KEY);
  }
  if (prev && prev.wp.length >= 2) {
    try {
      localStorage.setItem(TRACE_DRAFT_PREV_KEY, JSON.stringify({ ...prev, at: Date.now() }));
    } catch (err) {
      console.warn('[draft] não guardou o rascunho anterior:', err.message);
    }
  } else {
    prev = null;
  }
  if (!drawingMode) enterDrawingMode();
  if (!wasDrawing && prev) {
    const seed = prev.wp.slice();
    seed.lineage = _draftLineage;
    _lineageMeta.set(_draftLineage, { sid: prev.sid || null, n: prev.n || '', rm: prev.rm || routingMode });
    drawHistory = [seed];
    historyIndex = 0;
  }
  if (_tpPopup) map.closePopup(_tpPopup);
  _draftLineage = ++_lineageCounter;
  return prev;
}

// Aviso depois do carregamento: o que entrou + botão pra trazer o anterior.
function announceStashedDraft(msg, prev) {
  if (!prev) { showToast(msg); return; }
  showToastWithAction(
    `${msg} — seu rascunho anterior (${prev.wp.length} pontos${prev.n ? ` · ${prev.n}` : ''}) ficou guardado.`,
    '↺ Restaurar', restorePrevDraft, 9000,
  );
}

// Toast com um botão de ação (o #toast é pointer-events:none; o botão não).
function showToastWithAction(msg, label, onAction, ms = 8000) {
  showToast(msg, ms);
  const el = document.getElementById('toast');
  if (!el) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'toast-action';
  btn.textContent = label;
  btn.addEventListener('click', () => { el.hidden = true; onAction(); });
  el.append(' ', btn);
}

// "Restaurar": traz o rascunho guardado em TRACE_DRAFT_PREV_KEY pro editor —
// e o que estava no editor passa a ocupar a vaga (troca), então nada se perde.
function restorePrevDraft() {
  const prev = readStoredDraft(TRACE_DRAFT_PREV_KEY);
  if (!prev) { showToast('Não há rascunho anterior guardado.'); return; }
  const cur = drawingMode && trackpoints.length >= 2
    ? { v: 1, rm: routingMode, n: defaultSaveName || '', sid: currentSavedRouteId || null, wp: snapshot() }
    : readStoredDraft(TRACE_DRAFT_KEY);
  if (!drawingMode) enterDrawingMode();
  else if (previewMode) exitPreviewMode();
  _draftLineage = ++_lineageCounter;
  if (ROUTED_MODES.includes(prev.rm) || prev.rm === 'straight') {
    routingMode = prev.rm;
    traceRoutingMode.value = prev.rm;
  }
  restoreSnapshot(prev.wp.length > DENSE_DRAFT_MAX ? compactDenseWaypoints(prev.wp) : prev.wp);
  defaultSaveName = prev.n || '';
  currentSavedRouteId = prev.sid || null;
  pushHistory();
  try {
    if (cur && cur.wp.length >= 2) localStorage.setItem(TRACE_DRAFT_PREV_KEY, JSON.stringify({ ...cur, at: Date.now() }));
    else localStorage.removeItem(TRACE_DRAFT_PREV_KEY);
  } catch (_) { /* segue */ }
  const bounds = L.latLngBounds(trackpoints.map((t) => t.marker.getLatLng()));
  if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40] });
  showToast(`Rascunho anterior restaurado · ${trackpoints.length} pontos${cur ? ' (o que estava aberto ficou guardado no lugar dele)' : ''}`);
}

// 🗑 Descartar: joga fora o traçado atual E o rascunho persistido — o único
// caminho que apaga de verdade. Continua no modo de desenho, com tela limpa.
async function discardTrace() {
  if (!trackpoints.length || previewMode) return;
  const ok = await confirmSheet({
    title: 'Descartar este traçado?',
    text: 'O rascunho guardado neste aparelho some. As rotas que você já salvou continuam lá.',
    confirmLabel: 'Descartar',
    danger: true,
  });
  if (!ok || !trackpoints.length) return;
  clearTraceDraft();
  pendingRouteSeq++;   // invalida roteamentos em voo do traçado descartado
  for (const t of trackpoints) map.removeLayer(t.marker);
  trackpoints = [];
  drawHistory = [[]];
  historyIndex = 0;
  defaultSaveName = '';
  currentSavedRouteId = null;
  redrawAndMetrics();
  updateTraceControls();
  showToast('Traçado descartado.');
}

// Opens the save-name modal; the modal's confirm button does the actual save.
function saveAndExit() {
  if (trackpoints.length < 2) {
    showToast('Ponha pelo menos dois pontos no mapa antes de salvar.', 5000, 'problem');
    return;
  }
  openSaveModal();
}

function performSave(name) {
  const latlngs = assembleLatLngs().map((ll) => [ll.lat, ll.lng]);
  const pois = trackpoints
    .filter((t) => t.isPoi)
    .map((t) => {
      const ll = t.marker.getLatLng();
      return {
        lat: ll.lat,
        lon: ll.lng,
        name: t.name || 'POI',
        sym: t.sym || 'Flag, Blue',
      };
    });
  // Snapshot of the user's editable waypoints (lat/lng + name/POI/sym),
  // independent from the routed track. Embedded in extensions so re-editing
  // round-trips cleanly without inflating the visible marker count.
  const userWaypoints = trackpoints.map((t) => {
    const ll = t.marker.getLatLng();
    return {
      lat: ll.lat,
      lng: ll.lng,
      name: t.name || '',
      isPoi: !!t.isPoi,
      sym: t.sym || 'Flag, Blue',
      // Geometria roteada do segmento que CHEGA neste ponto (precisão cheia —
      // arquivo não tem limite de tamanho). Sem isto, reabrir o GPX perdia o
      // traçado exato e re-roteava do zero (lento/divergente no modo energia).
      path: t.pathFromPrev ? t.pathFromPrev.map((p) => [p[0], p[1]]) : null,
      // deckFlag marca trechos de ponte/túnel (viarioGraphRoute) p/ o
      // flattening de elevação — sem isto, reabrir o GPX perdia a marcação e
      // o perfil voltava a mostrar o vale/fundo do DEM sob o tabuleiro.
      deckFlag: t.pathFromPrev?.deckFlag ? [...t.pathFromPrev.deckFlag] : null,
      // Objetivo do roteador do segmento (J) — pra barra de métricas seguir
      // mostrando a energia da rota depois de reabrir o GPX.
      routedEnergyJ: Number.isFinite(t.pathFromPrev?.routedEnergyJ) ? t.pathFromPrev.routedEnergyJ : null,
      // Modo de roteamento que produziu ESTE segmento (proveniência, ver
      // refetchPath) — reabrir o GPX devolve a opção de roteamento por
      // waypoint, não só a geometria.
      mode: t.pathFromPrev?.mode || null,
    };
  });
  const ts = new Date();
  const gpx = buildGpx(latlngs, name, pois, {
    paramsJsonLd: paramsToJsonLd(params),
    userWaypoints,
    routingMode,
  });
  const blob = new Blob([gpx], { type: 'application/gpx+xml' });
  // Exportar é um checkpoint, não um fim: o traçado continua aberto pra
  // seguir editando (era exitDrawingMode() aqui — a rota "sumia do mapa"
  // na hora que era salva). Esc ou ✕ Cancelar saem quando o usuário quiser.
  defaultSaveName = name;
  syncLineageMeta();
  // saveFile chama o navigator.share AINDA dentro do toque (o Blob acima é
  // síncrono) — no iPhone é a folha de compartilhar (Garmin, Komoot,
  // WhatsApp, Salvar em Arquivos). O aviso só sai depois que deu certo.
  const hint = isCoarsePointer() ? '' : ' (Esc sai)';
  saveFile(blob, filenameFromName(name, ts)).then((r) => {
    if (r === 'shared') showToast(`GPX pronto — o traçado segue aberto pra edição${hint}.`);
    else if (r === 'downloaded') showToast(`GPX salvo — o traçado segue aberto pra edição${hint}.`);
  });
}

function filenameFromName(name, ts) {
  const slug = (name || 'tracado')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // strip accents
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'tracado';
  return `${slug}-${ts.toISOString().slice(0, 10)}.gpx`;
}

// Custom XML namespace for our GPX extensions block. Other tools (Garmin,
// Strava, RWGPS) will silently ignore unknown namespaces per the GPX spec.
const PHIDRO_NS = 'https://pedalhidrografi.co/ns/gpx/1.0';

// ─── Sharable-URL state (gzipped JSON in the hash fragment) ──────────────────
// Encodes the current trackpoints + routing mode into a tiny URL that, when
// opened, repopulates the editor with the same draft. Hash fragment so it
// stays client-side (no server logs, no CDN caching).
// v2: além dos waypoints, embute a GEOMETRIA roteada de cada segmento
// (polyline5 simplificada, ver abaixo) — quem abre o link vê EXATAMENTE a
// rota de quem compartilhou, sem re-rotear via OSRM (reprodutível, abre mais
// rápido e funciona offline). Links v1 (sem `sg`) seguem funcionando: caem
// no caminho antigo de re-roteamento.
// `sm` (aditivo, ainda v2): o MODO de roteamento de cada trecho, uma letra por
// trecho na ordem do `sg` — a rota salva / o link lembram o modo por waypoint,
// como o GPX. `rm` continua sendo o modo SELECIONADO na barra ao salvar.
const SHARE_STATE_VERSION = 2;

// ── modos por trecho: início (puro — test/route-modes.test.mjs lê este bloco) ──
// sm[k] = modo do trecho que CHEGA em wp[k+1]. '-' = sem proveniência
// (geometria importada de um arquivo, ou roteamento que falhou).
const SEG_MODE_CODE = { straight: 's', cycling: 'c', foot: 'f', energy: 'e', energy_road: 'r' };
const SEG_MODE_OF_CODE = { s: 'straight', c: 'cycling', f: 'foot', e: 'energy', r: 'energy_road' };
function segModesToString(modes) {
  return modes.map((m) => SEG_MODE_CODE[m] || '-').join('');
}
// Modo do trecho `k` de uma rota guardada: o gravado em `sm`; num estado
// ANTIGO (sem `sm` — um modo só, o do seletor `rm`, pra rota toda), o que dá
// pra deduzir: com `rm` roteado, todo trecho que TEM geometria guardada veio
// dele (inclusive o que é uma reta de dois pontos — uma quadra reta, depois
// de simplificada; sem o modo ele passaria por roteamento que falhou e seria
// refeito ao reabrir o editor); numa rota em 'straight', toda reta é reta de
// propósito e geometria com mais de dois pontos é traçado importado. `points`
// = nº de pontos da geometria guardada do trecho (0 se não há). null = sem
// proveniência.
function segModeFromState(sm, rm, k, points) {
  if (typeof sm === 'string') return SEG_MODE_OF_CODE[sm[k]] || null;
  if (rm === 'straight') return points > 2 ? null : 'straight';
  return SEG_MODE_OF_CODE[SEG_MODE_CODE[rm]] && points >= 2 ? rm : null;
}
// ── modos por trecho: fim ──

// Tolerância do Douglas-Peucker (em graus, ~5 m) aplicada à geometria antes
// de codificar — invisível nos zooms de uso e corta 50–70% dos pontos.
const SHARE_SIMPLIFY_TOLERANCE = 5e-5;

// Hash maior que isso → refaz o link sem geometria embutida (formato v1):
// browsers aguentam bem mais, mas QR codes ficam densos e messengers feios.
const SHARE_HASH_MAX_CHARS = 12000;

// Codec polyline5 (algoritmo Google/OSRM): deltas entre pontos consecutivos
// em inteiros de 1e-5 grau, varint base-32 deslocado de 63. ~2 bytes/ponto
// em geometria urbana — muito menor que floats em JSON, mesmo após gzip.
function encodePolylineValue(v) {
  v = v < 0 ? ~(v << 1) : v << 1;
  let out = '';
  while (v >= 0x20) {
    out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  return out + String.fromCharCode(v + 63);
}

function encodePolyline(latlngs) {
  let out = '';
  let prevLat = 0;
  let prevLng = 0;
  for (const pt of latlngs) {
    // Aceita [lat,lng] (pathFromPrev) ou L.LatLng, por robustez.
    const iLat = Math.round((pt.lat ?? pt[0]) * 1e5);
    const iLng = Math.round((pt.lng ?? pt[1]) * 1e5);
    out += encodePolylineValue(iLat - prevLat) + encodePolylineValue(iLng - prevLng);
    prevLat = iLat;
    prevLng = iLng;
  }
  return out;
}

// Retorna null em vez de lançar — segmento corrompido degrada pra reta.
function decodePolylineSafe(str) {
  if (typeof str !== 'string' || str.length < 2) return null;
  const pts = [];
  let i = 0;
  let lat = 0;
  let lng = 0;
  while (i < str.length) {
    for (const axis of ['lat', 'lng']) {
      let shift = 0;
      let result = 0;
      let b;
      do {
        if (i >= str.length) return null;
        b = str.charCodeAt(i++) - 63;
        if (b < 0) return null;
        result |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20);
      const delta = result & 1 ? ~(result >> 1) : result >> 1;
      if (axis === 'lat') lat += delta;
      else lng += delta;
    }
    pts.push([lat / 1e5, lng / 1e5]);
  }
  if (pts.length < 2) return null;
  for (const [a, b] of pts) {
    if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180) {
      return null;
    }
  }
  return pts;
}

function simplifyForShare(path) {
  if (path.length <= 2) return path;
  const pts = path.map((pt) => L.point(pt.lat ?? pt[0], pt.lng ?? pt[1]));
  return L.LineUtil.simplify(pts, SHARE_SIMPLIFY_TOLERANCE).map((p) => [p.x, p.y]);
}

// Geometria + modo POR TRECHO do estado de compartilhamento, a partir de
// `segs` = [{ path, mode }] (o trecho que CHEGA em cada waypoint depois do
// primeiro): `sg[k]` = polyline do caminho ('' = reta entre os dois pontos) e
// `sm` = uma letra por trecho (segModesToString). A geometria vai SEMPRE que
// existe — até a v443 só ia com o seletor num modo roteado, e salvar com ele
// em "Reta" jogava fora a rota inteira (o traçado voltava em linhas retas).
// Com o seletor (`rm`) roteado o `sg` vai mesmo todo vazio: um app.js antigo
// trata "sem sg" como link v1 e re-rotearia a rota inteira ao abrir.
function shareSegments(segs, rm) {
  const out = {};
  const sg = segs.map(({ path }) => (Array.isArray(path) && path.length > 2
    ? encodePolyline(simplifyForShare(path)) : ''));
  if (sg.some(Boolean) || ROUTED_MODES.includes(rm)) out.sg = sg;
  const sm = segModesToString(segs.map(({ mode }) => mode));
  if (/[^-]/.test(sm)) out.sm = sm;
  return out;
}

function snapshotForShare(name) {
  const state = {
    v: SHARE_STATE_VERSION,
    rm: routingMode,
    n: name || '',
    wp: trackpoints.map((t) => {
      const ll = t.marker.getLatLng();
      const lat = +ll.lat.toFixed(5);
      const lng = +ll.lng.toFixed(5);
      const out = [lat, lng];
      // Append name/POI/sym only if non-default to keep the payload small.
      if (t.name || t.isPoi) {
        out.push(t.name || '');
        out.push(t.isPoi ? 1 : 0);
        if (t.isPoi && t.sym && t.sym !== 'Flag, Blue') out.push(t.sym);
      }
      return out;
    }),
  };
  // Geometria e modo por trecho: sg[k]/sm[k] são do caminho que CHEGA em
  // wp[k+1]. Trecho em reta (de propósito, fallback de roteamento que falhou
  // ou ainda em voo na hora do share) vai como reta — o que o remetente vê é
  // o que vale.
  Object.assign(state, shareSegments(
    trackpoints.slice(1).map((t) => ({ path: t.pathFromPrev, mode: t.pathFromPrev?.mode })),
    routingMode));
  return state;
}

async function gzipB64Url(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  let bin = '';
  // String.fromCharCode in chunks to avoid call-stack overflow on large arrays.
  const CHUNK = 0x8000;
  for (let i = 0; i < buf.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, buf.subarray(i, i + CHUNK));
  }
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function gzipB64UrlDecode(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

// `maxChars`: teto do hash — o QR usa um bem menor (ver QR_MAX_HASH_CHARS).
async function buildShareUrl(name, maxChars = SHARE_HASH_MAX_CHARS) {
  const state = snapshotForShare(name);
  let compressed = await gzipB64Url(JSON.stringify(state));
  // Rota muito longa → hash gigante: refaz sem a geometria embutida (vira um
  // link estilo v1 — quem abrir refaz cada trecho no modo dele, o `sm`).
  if (state.sg && compressed.length > maxChars) {
    delete state.sg;
    compressed = await gzipB64Url(JSON.stringify(state));
  }
  const base = location.href.split('#')[0];
  return `${base}#st=${compressed}`;
}

// Aplica um estado de rota no formato de compartilhamento ({wp, sg, rm, n})
// ao editor: restaura waypoints, geometria roteada por segmento (sg), modo de
// roteamento e nome. Reusado pelo link `#st=` E pelas rotas salvas no servidor
// (mesmo formato persistido). Retorna false se o estado não tem waypoints
// válidos; senão `{ stashed }` — o rascunho que saiu do caminho (guardado em
// TRACE_DRAFT_PREV_KEY, ou null). NÃO mexe na URL/toast — quem chama cuida
// disso (announceStashedDraft).
async function applyShareState(state) {
  if (!state || !Array.isArray(state.wp) || state.wp.length === 0) return false;
  // Valida ANTES de desmontar o traçado atual — sem isto, um estado
  // compartilhado corrompido (todo lat/lng não-numérico) só falhava depois
  // de já ter apagado a rota em edição do usuário à toa.
  if (!state.wp.some((w) => Array.isArray(w) && Number.isFinite(w[0]) && Number.isFinite(w[1]))) {
    return false;
  }

  const stashed = prepareEditorReplace();
  for (const t of trackpoints) map.removeLayer(t.marker);
  trackpoints = [];
  pendingRouteSeq++;

  if (state.rm && ['straight', 'cycling', 'foot', 'energy', 'energy_road'].includes(state.rm)) {
    routingMode = state.rm;
    traceRoutingMode.value = state.rm;
  }

  // sg[i-1] = geometria roteada que CHEGA no waypoint original i. Decodifica
  // direto e pula o re-roteamento lá embaixo — a rota fica idêntica à salva.
  // sm[i-1] = o modo desse trecho (segModeFromState deduz o dos estados
  // antigos, que só guardavam o modo do seletor).
  const segs = Array.isArray(state.sg) ? state.sg : null;
  const toRoute = new Map();   // trecho sem geometria guardada → modo em que refazer
  let prevOriginalIdx = -1; // índice ORIGINAL do último waypoint adicionado
  for (let i = 0; i < state.wp.length; i++) {
    const wp = state.wp[i];
    const [lat, lng, name = '', isPoi = 0, sym] = wp;
    // Valida coords antes de criar o marker — um estado corrompido com
    // lat/lng não-numérico geraria L.latLng(NaN,NaN), bounds inválido e
    // métricas quebradas. Pula o waypoint inválido.
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const tp = createTrackpoint(L.latLng(lat, lng), {
      name: name || '',
      isPoi: !!isPoi,
      sym: sym || 'Flag, Blue',
    });
    // Usa o último trackpoint REALMENTE adicionado (não índice i) — um
    // waypoint inválido pulado acima deixaria trackpoints[i-1] desalinhado.
    if (trackpoints.length > 0) {
      // A geometria embutida só vale se o waypoint anterior não foi pulado
      // (senão o segmento ligaria outro par de pontos). Decodificação
      // falha/corrompida degrada pra reta.
      const aligned = prevOriginalIdx === i - 1;
      const embedded = segs && aligned ? decodePolylineSafe(segs[i - 1]) : null;
      tp.pathFromPrev =
        embedded ||
        straightPath(
          trackpoints[trackpoints.length - 1].marker.getLatLng(),
          tp.marker.getLatLng(),
        );
      let mode = aligned ? segModeFromState(state.sm, state.rm, i - 1, embedded ? embedded.length : 0) : null;
      if (!segs && aligned) {
        // Sem geometria embutida (link v1, ou longo demais pro hash): o
        // trecho é refeito no modo dele — sem `sm`, no do seletor salvo.
        if (!mode && ROUTED_MODES.includes(state.rm)) mode = state.rm;
        if (ROUTED_MODES.includes(mode)) { toRoute.set(tp, mode); mode = null; }
      }
      if (mode) tp.pathFromPrev.mode = mode;
    }
    prevOriginalIdx = i;
    trackpoints.push(tp);
  }

  if (state.n) defaultSaveName = state.n;
  redrawAndMetrics();
  updateTraceControls();

  const bounds = L.latLngBounds(trackpoints.map((t) => t.marker.getLatLng()));
  if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40] });

  // Todos os waypoints podem ter sido pulados por coords inválidas (lat/lng
  // não-numérico) — sem trackpoints não há o que desfazer/compartilhar.
  if (!trackpoints.length) return false;
  // Só re-roteia quando NÃO há geometria embutida (formato v1) — com sg os
  // caminhos já foram restaurados acima.
  if (toRoute.size) await routeSegmentsBatch([...toRoute.keys()], (t) => toRoute.get(t));
  else pushHistory();
  return { stashed };
}

// Lote de roteamento (link v1, GPX sem geometria): marca os segmentos como
// pendentes JÁ — o snapshot empilhado agora fica coerente e o
// patchPendingHistory o completa conforme as rotas chegam — e roteia até 4
// por vez (fair use do FOSSGIS), POR REFERÊNCIA: um índice resolvido tarde
// apontaria pro segmento errado se o usuário inserir um ponto no meio do lote.
// `modeOf(tp)`: o modo de cada trecho (rota carregada sem geometria, toggle de
// fonte de dados); sem ele, o selecionado. Trecho cujo modo é 'straight' já
// sai resolvido (reta). Um trecho refeito pelo usuário no meio do lote (o
// pendente dele muda) não é pedido de novo aqui.
async function routeSegmentsBatch(tps, modeOf) {
  const jobs = tps.map((t) => [t, (modeOf && modeOf(t)) || routingMode]);
  for (const [t, mode] of jobs) {
    if (ROUTED_MODES.includes(mode)) t._routePending = mode;
    else refetchPath(t, mode);   // reta: resolve na hora
  }
  pushHistory();
  await mapConcurrent(jobs.filter(([, mode]) => ROUTED_MODES.includes(mode)), 4,
    ([t, mode]) => (t._routePending === mode ? refetchPath(t, mode) : false));
  redrawAndMetrics();
}

async function tryLoadFromShareHash() {
  if (!('CompressionStream' in window)) return false;
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const encoded = hashParams.get('st');
  if (!encoded) return false;

  try {
    const json = await gzipB64UrlDecode(encoded);
    const state = JSON.parse(json);
    const applied = await applyShareState(state);
    if (!applied) return false;
    // Strip the #st=… so a later page reload doesn't clobber edits with the
    // original shared route. The state lives in localStorage / drawing
    // session memory now; the URL has done its job.
    window.history.replaceState(null, '', location.pathname + location.search);
    announceStashedDraft(`Link compartilhado carregado · ${trackpoints.length} pontos`, applied.stashed);
    return true;
  } catch (err) {
    console.warn('Share hash decode failed:', err);
    showToast('Este link de rota não abre: veio incompleto ou foi alterado.', 6000, 'problem');
    return false;
  }
}

// Deep link de rota salva no servidor, POR NOME: /route/<slug> → o backend
// responde 303 pra /#rt=<slug> (FRAGMENTO, como o #st= — nunca é comido pelo
// strip de query da Cloudflare nem pelo cache do service worker) e aqui o
// slug vira GET /saved-route/<slug>. Depois de carregar, tira o #rt= da URL
// (um reload não clobbera as edições) e ADOTA id/nome da rota — re-salvar
// com o mesmo nome atualiza a MESMA rota no servidor; com a unicidade de
// nome, criar uma cópia = salvar com outro nome. (O suporte antigo a
// ?route=<id> foi removido junto com os links por id.)
async function tryLoadSavedRouteFromHash() {
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const slug = hashParams.get('rt');
  if (!slug) return false;
  try {
    const res = await fetch(`./saved-route/${encodeURIComponent(slug)}`, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(res.status === 404 ? 'rota não encontrada no servidor' : `HTTP ${res.status}`);
    }
    const state = await res.json();
    const applied = await applyShareState(state);
    if (!applied) throw new Error('estado sem waypoints');
    if (state.id) currentSavedRouteId = state.id;
    syncLineageMeta();
    window.history.replaceState(null, '', location.pathname + location.search);
    announceStashedDraft(`Rota "${state.n || slug}" carregada · ${trackpoints.length} pontos`, applied.stashed);
    return true;
  } catch (err) {
    console.warn(`[route] deep link /route/${slug} falhou:`, err);
    showToast('Não deu para abrir a rota do link. Confira o link ou tente de novo daqui a pouco.', 6000, 'problem');
    return false;
  }
}

function buildGpx(latlngs, name, pois = [], extras = {}) {
  const isoNow = new Date().toISOString();
  const wpts = pois
    .map(
      (p) =>
        `  <wpt lat="${p.lat}" lon="${p.lon}">\n` +
        `    <name>${escapeXml(p.name)}</name>\n` +
        `    <sym>${escapeXml(p.sym)}</sym>\n` +
        `    <type>POI</type>\n` +
        `  </wpt>`,
    )
    .join('\n');
  // Inclui <ele> quando a elevação está no cache (FABDEM ou Open-Meteo).
  const trkpts = latlngs.map(([lat, lon]) => {
    const e = elevationCache.get(elevKey(lat, lon));
    if (Number.isFinite(e)) {
      return `      <trkpt lat="${lat}" lon="${lon}"><ele>${e.toFixed(2)}</ele></trkpt>`;
    }
    return `      <trkpt lat="${lat}" lon="${lon}"/>`;
  }).join('\n');

  // Embed our JSON-LD params + user waypoint snapshot as CDATA in extensions.
  let extensions = '';
  if (extras.paramsJsonLd || extras.userWaypoints) {
    const parts = [];
    if (extras.paramsJsonLd) {
      parts.push(
        `      <phidro:params>${cdata(JSON.stringify(extras.paramsJsonLd))}</phidro:params>`,
      );
    }
    if (extras.userWaypoints) {
      parts.push(
        `      <phidro:userWaypoints>${cdata(JSON.stringify(extras.userWaypoints))}</phidro:userWaypoints>`,
      );
    }
    if (extras.routingMode) {
      parts.push(`      <phidro:routingMode>${escapeXml(extras.routingMode)}</phidro:routingMode>`);
    }
    extensions =
      `  <extensions>\n` +
      `    <phidro:meta>\n` +
      parts.join('\n') + '\n' +
      `    </phidro:meta>\n` +
      `  </extensions>\n`;
  }

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<gpx version="1.1" creator="pedalhidrografico"\n` +
    `     xmlns="http://www.topografix.com/GPX/1/1"\n` +
    `     xmlns:phidro="${PHIDRO_NS}">\n` +
    `  <metadata><name>${escapeXml(name)}</name><time>${isoNow}</time></metadata>\n` +
    (wpts ? wpts + '\n' : '') +
    extensions +
    `  <trk>\n` +
    `    <name>${escapeXml(name)}</name>\n` +
    `    <trkseg>\n${trkpts}\n    </trkseg>\n` +
    `  </trk>\n` +
    `</gpx>\n`
  );
}

function cdata(s) {
  // CDATA cannot contain "]]>". JSON values shouldn't, but split defensively.
  return `<![CDATA[${String(s).replace(/]]>/g, ']]]]><![CDATA[>')}]]>`;
}

// ─── Baixar todas as rotas como GPX (ZIP) ────────────────────────────────────
// Exporta cada rota cadastrada como .gpx. Os metadados vão nos campos PADRÃO do
// GPX (name/cmt/desc/number/type/src/link), que o QGIS/OGR lê como colunas de
// atributo SEM opção nenhuma, E num bloco <extensions> phidro:* (colunas extras
// pra quem abre com GPX_USE_EXTENSIONS=YES). Além dos arquivos por rota, o ZIP
// traz um `pedal-hidrografico-rotas.gpx` com TODAS juntas — ideal pro QGIS, que
// o lê como uma única camada "tracks" (uma feição por rota).
const GPX_README =
  'Rotas do Pedal Hidrográfico — exportação GPX\n' +
  'https://amora.pedalhidrografi.co/\n\n' +
  'CONTEÚDO\n' +
  '  pedal-hidrografico-rotas.gpx   Todas as rotas num arquivo só (melhor pro QGIS).\n' +
  '  rotas/*.gpx                    Uma rota por arquivo (bom pra Garmin/Strava/apps).\n\n' +
  'ABRINDO NO QGIS (rotas como vetores)\n' +
  '  Arraste "pedal-hidrografico-rotas.gpx" pro QGIS. Ele vira várias camadas —\n' +
  '  use "tracks" (as rotas como linhas) e "waypoints" (os POIs). Cada rota é uma\n' +
  '  feição com atributos: name, cmt (narrativa), desc (resumo), number, type,\n' +
  '  src e link (abre o passeio no site).\n' +
  '  A coluna "desc" traz o resumo (data, número(s), distância, energia em kJ,\n' +
  '  duração, participantes). Pra campos SEPARADOS (energyKj, distanceKm…), abra\n' +
  '  com a opção GPX_USE_EXTENSIONS=YES (Fonte de dados › Opções abertas), que\n' +
  '  expõe as tags <phidro:*> como colunas.\n';

async function downloadAllRoutesGpx() {
  const entries = [...routes.values()]
    .map((r) => r.entry)
    .filter((e) => e && Array.isArray(e.latlngs) && e.latlngs.length >= 2);
  if (!entries.length) { showToast('Nenhuma rota com traçado pra exportar.'); return; }

  showToast(`Preparando ${entries.length} rotas…`, 4000);
  let JSZip;
  try { JSZip = await ensureJSZip(); }
  catch (e) { problemToast('preparar o arquivo', e); return; }

  // Enriquecimento: metadados dos passeios (energia, narrativa, duração…),
  // join por tourIri. Best-effort — sem tours.ttl, exporta só o que routes.json
  // já traz (nome, data, números, distância, links, id RWGPS).
  let meta = new Map();
  try {
    const [t, i] = await Promise.all([
      fetch('./data/tours.ttl', { cache: 'no-cache' }).then((r) => (r.ok ? r.text() : '')),
      fetch('./data/identities.ttl', { cache: 'no-cache' }).then((r) => (r.ok ? r.text() : '')),
    ]);
    meta = await collectTourMeta(`${t}\n\n${i}`);
  } catch (_) { /* segue sem enriquecimento */ }

  const zip = new JSZip();
  const trkFrags = [];
  const wptFrags = [];
  const isoNow = new Date().toISOString();
  for (const entry of entries) {
    const built = buildRouteGpxParts(entry, meta.get(entry.tourIri) || {});
    trkFrags.push(built.trk);
    if (built.wpts) wptFrags.push(built.wpts);
    zip.file(
      `rotas/${routeGpxFilename(entry)}`,
      wrapGpx(built.trk, built.wpts, built.name, built.desc, entry.tourIri, isoNow),
    );
  }
  zip.file(
    'pedal-hidrografico-rotas.gpx',
    wrapGpx(trkFrags.join('\n'), wptFrags.join('\n'),
      `Rotas do Pedal Hidrográfico (${entries.length})`,
      `Exportado em ${isoNow.slice(0, 10)}`, null, isoNow),
  );
  zip.file('LEIA-ME.txt', GPX_README);

  showToast('Compactando…', 4000);
  const blob = await zip.generateAsync({ type: 'blob' });
  const r = await saveFile(blob, `pedal-hidrografico-rotas-${isoNow.slice(0, 10)}.zip`);
  if (r === 'shared' || r === 'downloaded') showToast(`${entries.length} rotas exportadas.`);
}

// Envelope GPX 1.1 em volta de um ou mais <trk> + <wpt> já montados.
function wrapGpx(trk, wpts, name, desc, link, isoNow) {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<gpx version="1.1" creator="Pedal Hidrográfico"\n' +
    '     xmlns="http://www.topografix.com/GPX/1/1"\n' +
    `     xmlns:phidro="${PHIDRO_NS}">\n` +
    '  <metadata>\n' +
    `    <name>${escapeXml(name)}</name>\n` +
    (desc ? `    <desc>${escapeXml(desc)}</desc>\n` : '') +
    (link ? `    <link href="${escapeXml(link)}"><text>Passeio no Pedal Hidrográfico</text></link>\n` : '') +
    `    <time>${isoNow}</time>\n` +
    '  </metadata>\n' +
    (wpts ? `${wpts}\n` : '') +
    `${trk}\n` +
    '</gpx>\n'
  );
}

// Monta o <trk> (+ <wpt> dos POIs) de uma rota, empacotando os metadados nos
// campos padrão do GPX + num bloco <extensions>. Devolve as partes pra serem
// usadas tanto no arquivo individual quanto no arquivo único (todas as rotas).
function buildRouteGpxParts(entry, m) {
  const name = buildLabel(entry);
  const nums = entryNumbers(entry);
  const numbersStr = nums.map((n) => `${n.source} ${n.value}`).join(' · ');
  const distKm = routeDistanceKm(entry.latlngs);
  const desc = packRouteDesc(entry, m, distKm, numbersStr);

  const trkpts = entry.latlngs
    .map(([lat, lon]) => `      <trkpt lat="${lat}" lon="${lon}"/>`)
    .join('\n');

  // <number> exige xsd:nonNegativeInteger — só emite se houver número inteiro
  // puro (ex.: "98"; ignora "3-5" de colisão de edição, que fica só no cmt/ext).
  const intNum = nums.map((n) => n.value).find((v) => /^\d+$/.test(v));

  const ext = [];
  const addExt = (tag, v) => {
    if (v != null && v !== '') ext.push(`        <phidro:${tag}>${escapeXml(String(v))}</phidro:${tag}>`);
  };
  addExt('date', entry.date);
  addExt('numbers', numbersStr);
  addExt('distanceKm', distKm != null ? distKm.toFixed(2) : null);
  addExt('energyKj', m.energyKj);
  addExt('intensity', m.intensity);
  addExt('measuredEnergyKj', m.measuredKj);
  addExt('movingDuration', m.moving);
  addExt('attendees', m.attendees);
  addExt('newcomers', m.newcomers);
  addExt('authors', (m.authors || []).join(', '));
  addExt('tourIri', entry.tourIri);
  addExt(entry.provider === 'amora' ? 'amoraRoute' : 'rwgpsId', entry.id);
  addExt('instagram', entry.igPost);

  const links =
    (entry.tourIri ? `    <link href="${escapeXml(entry.tourIri)}"><text>Passeio</text></link>\n` : '') +
    (entry.igPost ? `    <link href="${escapeXml(entry.igPost)}"><text>Instagram</text></link>\n` : '');

  const trk =
    '  <trk>\n' +
    `    <name>${escapeXml(name)}</name>\n` +
    (m.description ? `    <cmt>${escapeXml(m.description)}</cmt>\n` : '') +
    (desc ? `    <desc>${escapeXml(desc)}</desc>\n` : '') +
    '    <src>Pedal Hidrográfico</src>\n' +
    links +
    (intNum ? `    <number>${intNum}</number>\n` : '') +
    '    <type>cycling</type>\n' +
    (ext.length ? `    <extensions>\n${ext.join('\n')}\n    </extensions>\n` : '') +
    `    <trkseg>\n${trkpts}\n    </trkseg>\n` +
    '  </trk>';

  const wpts = (entry.pois || [])
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng))
    .map((p) =>
      `  <wpt lat="${p.lat}" lon="${p.lng}">\n` +
      `    <name>${escapeXml(p.name || 'POI')}</name>\n` +
      (p.sym ? `    <sym>${escapeXml(p.sym)}</sym>\n` : '') +
      '    <type>POI</type>\n' +
      `    <cmt>${escapeXml(name)}</cmt>\n` +
      '  </wpt>')
    .join('\n');

  return { trk, wpts, name, desc };
}

// Resumo de uma linha (vira a coluna `desc` no QGIS) — só os campos presentes.
function packRouteDesc(entry, m, distKm, numbersStr) {
  const parts = [];
  if (entry.date) parts.push(`Data: ${entry.date}`);
  if (numbersStr) parts.push(`Nº: ${numbersStr}`);
  if (distKm != null) parts.push(`Distância: ${distKm.toFixed(1)} km`);
  if (m.energyKj) parts.push(`Energia: ${m.energyKj} kJ${m.intensity ? ` (${m.intensity})` : ''}`);
  if (m.moving) parts.push(`Duração: ${fmtIsoDur(m.moving)}`);
  if (m.attendees) parts.push(`Participantes: ${m.attendees}`);
  if (entry.id) parts.push(`RWGPS: ${entry.id}`);
  if (entry.tourIri) parts.push(`Passeio: ${entry.tourIri}`);
  return parts.join(' | ');
}

// ISO 8601 duration compacta: "PT1H51M" → "1h51", "PT18M" → "18min".
function fmtIsoDur(iso) {
  const mt = /^PT(?:(\d+)H)?(?:(\d+)M)?/.exec(iso || '');
  if (!mt) return iso || '';
  const h = mt[1] ? +mt[1] : 0;
  const mn = mt[2] ? +mt[2] : 0;
  if (h && mn) return `${h}h${String(mn).padStart(2, '0')}`;
  if (h) return `${h}h`;
  if (mn) return `${mn}min`;
  return iso || '';
}

function routeDistanceKm(latlngs) {
  if (!Array.isArray(latlngs) || latlngs.length < 2) return null;
  let m = 0;
  for (let i = 1; i < latlngs.length; i++) {
    m += haversine(latlngs[i - 1][0], latlngs[i - 1][1], latlngs[i][0], latlngs[i][1]);
  }
  return m / 1000;
}

// Nome de arquivo humano-amigável e único: "2026-07-04-PH98-<slug>.gpx".
function routeGpxFilename(entry) {
  const slug = (entry.tourIri || '').split('/').pop() || `rota-${entry.id}`;
  const nums = entryNumbers(entry).map((n) => `${n.source}${n.value}`).join('-');
  const base = [entry.date || '', nums, slug].filter(Boolean).join('-');
  return `${base.replace(/[^\w.-]/g, '_')}.gpx`;
}

// Parseia tours.ttl (+ identities.ttl pros nomes) → Map tourIri → metadados.
// Só passeios (pas:<slug>), pula edições de série (pas:<ES>/<seq>).
async function collectTourMeta(text) {
  const map = new Map();
  let Parser;
  try { Parser = await ensureN3(); } catch (_) { return map; }
  const PH = PH_NS, PAS = PAS_NS;
  let quads;
  try { quads = new Parser().parse(text); } catch (_) { return map; }
  const subjBy = new Map();
  const names = new Map();
  for (const q of quads) {
    const s = q.subject.value;
    const p = q.predicate.value;
    if (p === SCHEMA + 'name') names.set(s, q.object.value);
    else if (p === SCHEMA + 'alternateName' && !names.has(s)) names.set(s, q.object.value);
    if (!subjBy.has(s)) subjBy.set(s, []);
    subjBy.get(s).push(q);
  }
  for (const [s, qs] of subjBy) {
    if (!s.startsWith(PAS) || s.slice(PAS.length).includes('/')) continue;  // pula edições
    const lit = (pred) => {
      for (const q of qs) {
        if (q.predicate.value === pred && q.object.termType === 'Literal') return q.object.value;
      }
      return null;
    };
    const iris = (pred) => qs
      .filter((q) => q.predicate.value === pred && q.object.termType === 'NamedNode')
      .map((q) => q.object.value);
    const energy = lit(PH + 'energyEstimate');
    map.set(s, {
      description: lit(DCT + 'description'),
      energyKj: energy,
      intensity: energy != null ? intensityForKj(parseFloat(energy)) : null,
      measuredKj: lit(PH + 'measuredEnergy'),
      moving: lit(PH + 'movingDuration'),
      departed: lit(PH + 'departedAt'),
      arrived: lit(PH + 'arrivedAt'),
      attendees: lit(PH + 'countAttendee'),
      newcomers: lit(PH + 'countNewcomer'),
      authors: iris(PROV + 'wasAttributedTo').map((iri) => names.get(iri) || iri.replace(/^.*[#/]/, '')),
    });
  }
  return map;
}

// ─── Save GPX modal ──────────────────────────────────────────────────────────
const saveModal = document.getElementById('save-modal');
const saveClose = document.getElementById('save-close');
const saveCancel = document.getElementById('save-cancel');
const saveConfirm = document.getElementById('save-confirm');
const saveNameInput = document.getElementById('save-name');
const saveFilenamePreview = document.getElementById('save-filename-preview');

let _saveNameSelectOnFocus = false;
// Nome sugerido: dos pontos que já têm nome (a busca e "da minha localização"
// nomeiam os seus) — "Largo da Batata até Parque Villa-Lobos". Sem nomes, o
// dia em palavras. A data ISO não entra no nome: o arquivo .gpx já leva a
// dele, uma vez só (filenameFromName).
function suggestedRouteName() {
  const named = (tp) => (tp?.name || '').trim();
  const a = named(trackpoints[0]);
  const b = trackpoints.length > 1 ? named(trackpoints[trackpoints.length - 1]) : '';
  if (a && b && a !== b) return `${a} até ${b}`.slice(0, 120);
  if (b) return `Até ${b}`.slice(0, 120);
  if (a) return `Saindo de ${a}`.slice(0, 120);
  return `Traçado de ${fmtDateShort(Date.now(), { weekday: false, time: false, year: false })}`;
}
// "Sugerir um nome pelos lugares": pergunta ao Photon (o mesmo serviço da
// busca) o que há na partida e na chegada. Só no toque do botão — as pontas
// de uma rota podem ser a casa de alguém, e nada sai do aparelho sem pedir.
async function reverseGeocodeLabel(ll) {
  const url = 'https://photon.komoot.io/reverse?' + new URLSearchParams({
    lat: ll.lat.toFixed(5), lon: ll.lng.toFixed(5), limit: '1',
  });
  const resp = await fetch(url, {
    signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(6000) : undefined,
  });
  if (!resp.ok) throw new Error(`Photon HTTP ${resp.status}`);
  const p = (await resp.json()).features?.[0]?.properties || {};
  // Rua sem número: o nome da rota não precisa do endereço de ninguém.
  return p.name || p.street || p.district || p.city || '';
}
const saveSuggestBtn = document.getElementById('save-suggest');
saveSuggestBtn?.addEventListener('click', async () => {
  if (trackpoints.length < 2) { showToast('Ponha pelo menos dois pontos no mapa.'); return; }
  const label = saveSuggestBtn.textContent;
  saveSuggestBtn.disabled = true;
  saveSuggestBtn.textContent = 'Procurando os lugares…';
  try {
    const [a, b] = await Promise.all([
      reverseGeocodeLabel(trackpoints[0].marker.getLatLng()),
      reverseGeocodeLabel(trackpoints[trackpoints.length - 1].marker.getLatLng()),
    ]);
    const name = a && b && a !== b ? `${a} até ${b}` : (a || b ? `Volta por ${a || b}` : '');
    if (name) {
      saveNameInput.value = name.slice(0, 120);
      updateFilenamePreview();
    } else {
      showToast('Não achei nomes para esses lugares.');
    }
  } catch (_) {
    showToast('Não deu para buscar os nomes agora. Escreva o seu.');
  } finally {
    saveSuggestBtn.disabled = false;
    saveSuggestBtn.textContent = label;
  }
});

const saveForm = document.getElementById('save-form');
const saveDone = document.getElementById('save-done');
function openSaveModal() {
  saveNameInput.value = defaultSaveName || suggestedRouteName();
  updateFilenamePreview();
  if (saveDone) { saveDone.hidden = true; saveDone.innerHTML = ''; }
  if (saveForm) saveForm.hidden = false;
  // Desktop: o nome já vem focado e selecionado — `autofocus` porque o
  // controlador de a11y dos modais foca o [autofocus] (senão focava o título
  // por cima deste foco e o nome padrão ficava sem seleção). No toque NÃO: o
  // teclado subiria cobrindo os botões da folha; tocar no campo seleciona o
  // nome inteiro pra trocar.
  const coarse = isCoarsePointer();
  saveNameInput.toggleAttribute('autofocus', !coarse);
  _saveNameSelectOnFocus = coarse;
  saveModal.hidden = false;
  if (!coarse) {
    setTimeout(() => {
      saveNameInput.focus();
      saveNameInput.select();
    }, 0);
  }
}
function closeSaveModal() { saveModal.hidden = true; }

saveClose.addEventListener('click', closeSaveModal);
saveCancel?.addEventListener('click', closeSaveModal);
saveModal.addEventListener('click', (e) => {
  if (e.target === saveModal) closeSaveModal();
});
saveNameInput.addEventListener('input', updateFilenamePreview);
saveNameInput.addEventListener('focus', () => {
  if (!_saveNameSelectOnFocus) return;
  _saveNameSelectOnFocus = false;
  setTimeout(() => { try { saveNameInput.setSelectionRange(0, saveNameInput.value.length); } catch (_) {} }, 0);
});
saveNameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    // No celular o return/"OK" do teclado é o jeito de BAIXAR o teclado — só
    // isso (antes exportava um GPX e fechava a folha). No desktop, Enter
    // segue exportando (é o botão primário).
    if (isCoarsePointer()) saveNameInput.blur();
    else doSave();
  }
});
saveConfirm.addEventListener('click', doSave);

// "Copiar link" / "QR" — salvam a rota no servidor (upsert com o nome do
// modal) e compartilham o link POR NOME (/route/<slug>): curto, estável e
// legível. Sem backend alcançável (host estático / kit local), degradam pro
// link #st= com o estado inteiro embutido — funciona offline, só que longo.
const saveCopyLink = document.getElementById('save-copy-link');
const saveQrBtn = document.getElementById('save-qr');

// Enquanto o POST do servidor roda, os três botões que salvam ficam
// travados (e o tocado diz "Salvando…"): um segundo toque mandava outro POST
// sem id, que batia no nome recém-criado e voltava 409 ("Já existe uma rota
// chamada…" sobre a própria rota).
let _saveBusy = false;
function setSaveBusy(btn) {
  _saveBusy = !!btn;
  for (const id of ['save-copy-link', 'save-qr']) {
    const b = document.getElementById(id);
    if (!b) continue;
    b.disabled = !!btn;
    // innerHTML, não textContent: o botão tem ícone.
    if (btn === b) { b._label = b.innerHTML; b.textContent = 'Salvando…'; }
    else if (!btn && b._label != null) { b.innerHTML = b._label; b._label = null; }
  }
}
async function withSaveBusy(btn, job) {
  setSaveBusy(btn);
  try { return await job(); } finally { setSaveBusy(null); }
}

// Checagens síncronas antes de começar (e antes de pedir o clipboard).
function checkShareable() {
  if (trackpoints.length < 2) {
    showToast('Ponha pelo menos dois pontos no mapa antes de salvar.', 5000, 'problem');
    return false;
  }
  if (!saveNameInput.value.trim()) {
    showToast('Dê um nome à rota: é ele que vira o link.', 5000, 'problem');
    return false;
  }
  return true;
}

// Teto do hash #st= pro QR: acima de ~1,1 mil caracteres o QR fica denso
// demais pra escanear de outro celular — o link sai sem a geometria embutida
// (quem abrir re-roteia).
const QR_MAX_HASH_CHARS = 1000;

// Devolve { url, server } — ou null quando não dá pra compartilhar agora
// (sem pontos, sem nome, nome já usado: o usuário já foi avisado).
async function shareableRouteUrl({ forQr = false } = {}) {
  if (trackpoints.length < 2) {
    showToast('Ponha pelo menos dois pontos no mapa antes de salvar.', 5000, 'problem');
    return null;
  }
  try {
    const saved = await saveRouteToServer();
    if (!saved) return null;   // 409 (nome em uso) ou sem nome — já alertado
    return { url: savedRouteShareUrl(saved.slug), server: true, slug: saved.slug };
  } catch (err) {
    console.warn('[save-route] servidor indisponível, caindo pro link #st=:', err);
  }
  if (!('CompressionStream' in window)) {
    showToast('Não deu para salvar no amora agora, e este navegador não consegue gerar o link de outro jeito. Tente de novo daqui a pouco.', 5000, 'problem');
    return null;
  }
  const name = saveNameInput.value.trim();
  return { url: await buildShareUrl(name, forQr ? QR_MAX_HASH_CHARS : SHARE_HASH_MAX_CHARS), server: false };
}

saveCopyLink?.addEventListener('click', () => {
  if (_saveBusy || !checkShareable()) return;
  const job = withSaveBusy(saveCopyLink, () => shareableRouteUrl());
  // O link só existe depois do POST, mas o WebKit só deixa escrever no
  // clipboard DENTRO do gesto — que se perde depois de um await de rede (o
  // writeText caía SEMPRE no prompt() no iPhone). Então o pedido de cópia sai
  // AGORA, no toque, com um ClipboardItem cujo conteúdo é a promessa do link.
  let clipWrite = null;
  if (navigator.clipboard?.write && typeof ClipboardItem === 'function') {
    try {
      const item = new ClipboardItem({
        'text/plain': job.then((s) => {
          if (!s) throw new Error('sem link');
          return new Blob([s.url], { type: 'text/plain' });
        }),
      });
      clipWrite = navigator.clipboard.write([item]);
      clipWrite.catch(() => {});   // tratado abaixo
    } catch (_) { clipWrite = null; }
  }
  (async () => {
    let share = null;
    try {
      share = await job;
    } catch (err) {
      console.warn('[link] falhou:', err);
      showToast('Não deu para gerar o link. Tente de novo.', 5000, 'problem');
      return;
    }
    if (!share) return;
    let copied = false;
    if (clipWrite) { try { await clipWrite; copied = true; } catch (_) { /* cai no writeText */ } }
    if (!copied && navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(share.url); copied = true; } catch (_) { /* prompt */ }
    }
    // A rota salva vira um cartão na própria folha: prévia do link (a imagem
    // que o WhatsApp mostra), o link, o QR e o que fazer em seguida.
    showSaveDone(share, copied);
  })();
});

// SVG do QR de um link — '' quando a biblioteca não carregou ou não coube.
function qrSvgFor(url) {
  if (typeof qrcode === 'undefined' || !url || url.length > 1100) return '';
  try {
    const qr = qrcode(0, url.length > 700 ? 'M' : (url.length > 350 ? 'Q' : 'H'));
    qr.addData(url);
    qr.make();
    return qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
  } catch (_) { return ''; }
}
function showSaveDone(share, copied) {
  if (!saveDone || !saveForm) {
    showToast(copied ? 'Rota salva. O link está copiado.' : 'Rota salva.');
    return;
  }
  const name = saveNameInput.value.trim();
  let facts = '';
  try {
    const sim = simulateRide(params);
    if (sim) {
      facts = `<span class="fact">${fmtDistCompact(sim.distMeters)}</span>` +
        (sim.elevMissing === 0
          ? `<span class="fact">↑ ${sim.ascentM.toFixed(0)} m</span>${bandChipHtml(sim.eLegJ / 1000, { cls: 'pop' })}` : '');
    }
  } catch (_) { /* segue sem os números */ }
  const og = share.server && share.slug ? `./route/${encodeURIComponent(share.slug)}/og.png` : '';
  const qr = qrSvgFor(share.url);
  const title = share.server
    ? (copied ? 'Rota salva. O link já está copiado.' : 'Rota salva.')
    : 'Sem conexão com o servidor. Este link carrega a rota inteira dentro dele.';
  saveDone.innerHTML =
    `<p class="save-done-title" data-kind="${share.server ? 'done' : 'note'}">${uiIcon('check')}<span>${escapeHtml(title)}</span></p>` +
    (og ? `<img class="save-done-preview" src="${escapeHtml(og)}" width="1200" height="630" alt="Como o link aparece numa conversa">` : '') +
    `<p class="save-done-name"><strong>${escapeHtml(name)}</strong></p>` +
    (facts ? `<p class="ride-facts save-done-facts">${facts}</p>` : '') +
    '<div class="save-done-link">' +
      `<input type="text" readonly aria-label="Link da rota" value="${escapeHtml(share.url)}">` +
      `<button type="button" class="secondary-btn" data-act="copy">Copiar</button>` +
    '</div>' +
    (qr ? `<div class="save-done-qr" role="img" aria-label="QR do link da rota">${qr}</div>` : '') +
    '<div class="save-actions">' +
      (navigator.share ? `<button type="button" class="primary-btn" data-act="share">${uiIcon('share')} Compartilhar</button>` : '') +
      `<button type="button" class="secondary-btn" data-act="gpx">${uiIcon('export')} Baixar GPX</button>` +
      '<button type="button" class="secondary-btn" data-act="close">Continuar editando</button>' +
    '</div>';
  saveDone.dataset.url = share.url;
  // A prévia é gerada pelo servidor depois do salvamento: se ainda não saiu
  // (ou não há servidor), o cartão fica sem ela.
  saveDone.querySelector('.save-done-preview')?.addEventListener('error', (e) => e.currentTarget.remove());
  saveForm.hidden = true;
  saveDone.hidden = false;
  saveDone.querySelector('[data-act]')?.focus({ preventScroll: true });
}
saveDone?.addEventListener('click', async (e) => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act) return;
  const url = saveDone.dataset.url || '';
  if (act === 'close') { closeSaveModal(); return; }
  if (act === 'gpx') { doSave(); return; }
  if (act === 'share') {
    try { await navigator.share({ title: saveNameInput.value.trim() || 'Rota', url }); } catch (_) { /* fechou a folha */ }
    return;
  }
  if (act === 'copy') {
    try { await navigator.clipboard.writeText(url); showToast('Link copiado.'); }
    catch (_) { saveDone.querySelector('input')?.select(); showToast('Selecione o link e copie.', 3500, 'problem'); }
  }
});
saveDone?.addEventListener('focusin', (e) => { if (e.target.matches('input[readonly]')) e.target.select(); });

// ─── QR-code modal ───────────────────────────────────────────────────────────
const qrModal = document.getElementById('qr-modal');
const qrClose = document.getElementById('qr-close');
const qrImage = document.getElementById('qr-image');
const qrWarning = document.getElementById('qr-warning');
const qrUrlInput = document.getElementById('qr-url');
const qrCopyBtn = document.getElementById('qr-copy');
const qrDownloadSvgBtn = document.getElementById('qr-download-svg');
const qrDownloadPngBtn = document.getElementById('qr-download-png');

let qrCurrentSvg = null;
let qrCurrentUrl = '';
let qrPngBlob = null;       // PNG pré-renderizado ao abrir o QR (ver showQrModal)
let qrPngPromise = null;

saveQrBtn?.addEventListener('click', async () => {
  if (typeof qrcode === 'undefined') {
    showToast('Não deu para montar o QR. Confira a conexão e tente de novo.', 5000, 'problem');
    return;
  }
  if (_saveBusy || !checkShareable()) return;
  let share = null;
  try {
    share = await withSaveBusy(saveQrBtn, () => shareableRouteUrl({ forQr: true }));
  } catch (err) {
    console.warn('[link] falhou:', err);
      showToast('Não deu para gerar o link. Tente de novo.', 5000, 'problem');
    return;
  }
  if (!share) return;
  if (share.server) showToast('Rota salva.');
  if (!showQrModal(share.url)) {
    showToast('O link desta rota é grande demais para um QR. Com conexão, "Salvar e copiar link" gera um link curto, que cabe.', 7000, 'problem');
  }
});

qrClose?.addEventListener('click', () => (qrModal.hidden = true));
qrModal?.addEventListener('click', (e) => {
  if (e.target === qrModal) qrModal.hidden = true;
});
qrCopyBtn?.addEventListener('click', async () => {
  if (!qrCurrentUrl) return;
  try {
    await navigator.clipboard.writeText(qrCurrentUrl);
    showToast('URL copiada');
  } catch {
    window.prompt('Copie o URL:', qrCurrentUrl);
  }
});
const saveQrFile = (blob, ext) => saveFile(blob, `qr-${qrFilenameSlug()}.${ext}`).then((r) => {
  if (r === 'shared' || r === 'downloaded') showToast('QR salvo.');
});
qrDownloadSvgBtn?.addEventListener('click', () => {
  if (!qrCurrentSvg) return;
  saveQrFile(new Blob([qrCurrentSvg], { type: 'image/svg+xml' }), 'svg');
});
qrDownloadPngBtn?.addEventListener('click', () => {
  if (!qrCurrentSvg) return;
  // O PNG já foi rasterizado ao abrir o modal: com ele pronto, o compartilhar
  // sai ainda DENTRO do toque (o iOS exige o gesto — é o caminho pro
  // Instagram/Fotos). Se ainda não ficou pronto (raro), espera.
  if (qrPngBlob) saveQrFile(qrPngBlob, 'png');
  else (qrPngPromise || svgToPngBlob(qrCurrentSvg, 1024)).then((b) => saveQrFile(b, 'png'))
    .catch((err) => problemToast('gerar a imagem do QR', err));
});

// Monta o QR e abre o modal. Devolve false (sem abrir) se o link não cabe
// num QR — o qrcode.js lança "code length overflow" acima de ~2,9 mil
// caracteres, e antes isso virava uma rejeição silenciosa no meio do toque.
function showQrModal(url) {
  // Pick error correction by URL length: shorter URLs can afford H (more
  // robust to camera blur), longer ones need L just to fit.
  let ec = 'H';
  if (url.length > 350) ec = 'Q';
  if (url.length > 700) ec = 'M';
  if (url.length > 1100) ec = 'L';

  // typeNumber=0 → auto-pick smallest version that fits.
  let qr;
  try {
    qr = qrcode(0, ec);
    qr.addData(url);
    qr.make();
  } catch (err) {
    console.warn('[qr] não coube:', err.message || err);
    return false;
  }
  qrCurrentUrl = url;
  qrUrlInput.value = url;

  // 4-px cells with 4-cell quiet zone, scalable so the SVG fills the box.
  qrCurrentSvg = qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
  qrImage.innerHTML = qrCurrentSvg;
  qrPngBlob = null;
  const svgForPng = qrCurrentSvg;
  qrPngPromise = svgToPngBlob(svgForPng, 1024).then((b) => {
    if (qrCurrentSvg === svgForPng) qrPngBlob = b;
    return b;
  });
  qrPngPromise.catch(() => {});

  if (url.length > 1500) {
    qrWarning.textContent =
      `URL longa (${url.length} chars) — o QR fica denso e pode falhar ao escanear. Considere reduzir o número de waypoints.`;
    qrWarning.hidden = false;
  } else {
    qrWarning.hidden = true;
  }

  qrModal.hidden = false;
  return true;
}

function qrFilenameSlug() {
  const name = (saveNameInput.value || 'rota').trim();
  return name
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
    .slice(0, 50) || 'rota';
}

// (O antigo downloadBlob() virou saveFile() em lib/utils.js — compartilhado.)

// SVG string → PNG blob via Canvas. Used for the "Baixar PNG" button so the
// QR can be pasted into apps that don't render SVG (some chat clients, IG).
function svgToPngBlob(svgString, size) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = tokens.ui.surface.paper;
      ctx.fillRect(0, 0, size, size);
      ctx.drawImage(img, 0, 0, size, size);
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('PNG conversion failed'));
      }, 'image/png');
    };
    img.onerror = () => reject(new Error('SVG load failed'));
    // Embed the SVG via data URL — base64 encode to handle UTF-8 safely.
    img.src = 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(svgString)));
  });
}

function updateFilenamePreview() {
  saveFilenamePreview.textContent = filenameFromName(saveNameInput.value, new Date());
}
function doSave() {
  const name = (saveNameInput.value || '').trim() || suggestedRouteName();
  closeSaveModal();
  performSave(name);
}

// ─── Instructions modal ──────────────────────────────────────────────────────
const helpModal = document.getElementById('help-modal');
const helpClose = document.getElementById('help-close');
function setHelpOpen(open) {
  if (!helpModal) return;
  helpModal.hidden = !open;
}
helpClose?.addEventListener('click', () => setHelpOpen(false));
// "Créditos e licenças" (Mais, pé do painel de camadas): a Ajuda aberta já na
// seção das fontes — o lugar onde a licença do OpenStreetMap fica achável
// quando o crédito do mapa está recolhido.
function openCredits() {
  if (typeof closeSubirModal === 'function') closeSubirModal();
  closeOtherMobileDialogs('help');
  // O foco de quem abre um diálogo é do controlador de a11y, que tenta três
  // vezes (até 80 ms) e prefere o que tiver `autofocus`: marcar o título dos
  // créditos é o jeito de o foco cair nele, e não no título da Ajuda.
  const h = document.getElementById('help-credits');
  if (h) { h.setAttribute('tabindex', '-1'); h.setAttribute('autofocus', ''); }
  setHelpOpen(true);
  if (!h) return;
  const show = () => h.scrollIntoView({ block: 'start' });
  show();
  setTimeout(() => { show(); h.removeAttribute('autofocus'); }, 160);
}
document.addEventListener('click', (ev) => {
  if (ev.target.closest?.('[data-open-credits]')) openCredits();
});
helpModal?.addEventListener('click', (e) => {
  if (e.target === helpModal) setHelpOpen(false);
});
// Novidades: o histórico mora em changelog.html (fora do shell — era mais da
// metade do index.html); baixa na primeira abertura. Offline vem do precache.
const helpChangelog = document.getElementById('help-changelog');
helpChangelog?.addEventListener('toggle', async () => {
  if (!helpChangelog.open || helpChangelog.dataset.loaded) return;
  helpChangelog.dataset.loaded = '1';
  const slot = helpChangelog.querySelector('.help-changelog-slot');
  try {
    const res = await fetch('./changelog.html');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
    const dl = doc.querySelector('dl.changelog');
    if (!dl) throw new Error('changelog.html sem <dl class="changelog">');
    slot?.replaceWith(document.adoptNode(dl));
  } catch (err) {
    console.warn('[ajuda] changelog:', err);
    delete helpChangelog.dataset.loaded;   // tenta de novo na próxima abertura
    if (slot) slot.innerHTML = 'Não deu pra carregar agora — '
      + '<a href="./changelog.html" target="_blank" rel="noopener">abrir o histórico</a>.';
  }
});

// ─── Edit GPX (load a .gpx into the drawing tool) ────────────────────────────
const editGpxInput = document.getElementById('edit-gpx-input');

// "Carregar" (na barra de edição #trace-controls) abre o modal de carregar
// rota (do servidor ou do computador) — o picker de .gpx fica dentro do modal
// ("Carregar GPX do computador"). Carregar com a edição já aberta só troca o
// traçado (os caminhos de load fazem `if (!drawingMode) enterDrawingMode()`).
document.getElementById('trace-load')?.addEventListener('click', () => openSavedRoutesModal());
// O `accept` do input inclui application/octet-stream (sem ele o seletor do
// iOS deixava o .gpx cinza — o iOS não tem tipo de sistema pra GPX), então
// qualquer arquivo pode chegar aqui: o tamanho barra antes de ler, e o
// loadGpxIntoEditor já recusa XML inválido / sem pontos.
const GPX_MAX_BYTES = 60 * 1024 * 1024;
editGpxInput.addEventListener('change', () => {
  const file = editGpxInput.files?.[0];
  editGpxInput.value = '';
  if (!file) return;
  if (file.size > GPX_MAX_BYTES) {
    showToast(`"${file.name}" tem ${(file.size / 1048576).toFixed(0)} MB, grande demais para ser uma rota. Escolha o arquivo .gpx.`, 5000, 'problem');
    return;
  }
  closeSavedRoutesModal();
  const reader = new FileReader();
  reader.onload = () => loadGpxIntoEditor(String(reader.result), file.name);
  reader.onerror = () => showToast('Não deu para ler esse arquivo.', 5000, 'problem');
  reader.readAsText(file);
});

// ─── Modal: como conectar os pontos de um GPX de terceiros ───────────────────
// Carregar um GPX de terceiros pergunta como ligar os pontos. Espelha as opções
// da barra de edição (#trace-routing-mode) e usa os mesmos `params`. 'straight'
// preserva TODOS os pontos (geometria exata do traço); os modos roteados
// reamostram p/ ~100 e recalculam o caminho (rotear centenas de pontos densos
// seria inviável). Promessa: resolve com o modo escolhido ou null se cancelar.
const gpxConnectModal = document.getElementById('gpx-connect-modal');
const gpxConnectClose = document.getElementById('gpx-connect-close');
const gpxConnectMode = document.getElementById('gpx-connect-mode');
const gpxConnectConfirm = document.getElementById('gpx-connect-confirm');
const gpxConnectCount = document.getElementById('gpx-connect-count');
const GPX_CONNECT_MODES = ['straight', 'cycling', 'foot', 'energy', 'energy_road'];
let _gpxConnectResolve = null;

function askGpxConnectMode(pointCount) {
  // Um segundo GPX carregado enquanto o modal ainda está aberto sobrescreveria
  // o resolver pendente e travaria o primeiro loadGpxIntoEditor pra sempre —
  // libera quem estava esperando (com null, como um cancelamento) antes.
  if (_gpxConnectResolve) { const prev = _gpxConnectResolve; _gpxConnectResolve = null; prev(null); }
  return new Promise((resolve) => {
    _gpxConnectResolve = resolve;
    if (gpxConnectCount) gpxConnectCount.textContent = String(pointCount);
    const cur = traceRoutingMode.value || routingMode || 'straight';
    gpxConnectMode.value = GPX_CONNECT_MODES.includes(cur) ? cur : 'straight';
    gpxConnectModal.hidden = false;
  });
}
function settleGpxConnect(mode) {
  if (!gpxConnectModal.hidden) gpxConnectModal.hidden = true;
  const r = _gpxConnectResolve;
  _gpxConnectResolve = null;
  if (r) r(mode);
}
gpxConnectConfirm?.addEventListener('click', () => settleGpxConnect(gpxConnectMode.value || 'straight'));
gpxConnectClose?.addEventListener('click', () => settleGpxConnect(null));
gpxConnectModal?.addEventListener('click', (e) => { if (e.target === gpxConnectModal) settleGpxConnect(null); });

// ─── Rotas salvas no servidor ────────────────────────────────────────────────
// Persistem o MESMO estado dos links de compartilhamento (snapshotForShare:
// waypoints + geometria roteada por segmento + modo) no backend. O salvar
// acontece pelos botões Copiar link / QR do modal Salvar (que compartilham o
// link por nome) — sem backend same-origin eles degradam pro link #st=.

// Id da rota carregada/salva do servidor — re-salvar atualiza ela no lugar.
let currentSavedRouteId = null;

// Link compartilhável de uma rota salva — POR NOME: /route/<slug>, que o
// backend resolve com um 303 pra /#rt=<slug> (tryLoadSavedRouteFromHash).
// Curto, estável e legível, ao contrário do #st= que embute o estado inteiro.
function savedRouteShareUrl(slug) {
  return `${location.origin}/route/${encodeURIComponent(slug)}`;
}

async function copySavedRouteLink(slug) {
  const url = savedRouteShareUrl(slug);
  try {
    if (!navigator.clipboard) throw new Error('sem clipboard');
    await navigator.clipboard.writeText(url);
    showToast('Link da rota copiado');
  } catch {
    // Fallback: prompt com a URL pré-selecionada pra copiar na mão.
    window.prompt('Copie o link:', url);
  }
}

// ── Garmin ─────────────────────────────────────────────────────────────────
// O ⌚ de um passeio ('t') ou rota salva ('r'):
//   • sem aparelho pareado → baixa o percurso em .fit (o Garmin Connect
//     importa; serve pra qualquer pessoa) e oferece "Parear aparelho";
//   • com aparelho pareado → manda pra lista "enviadas por você" do app Amora
//     do relógio/ciclocomputador (garmin/amora), que baixa o percurso e
//     entrega à navegação nativa.
// O pareamento é por CÓDIGO: o aparelho sorteia 6 caracteres e mostra na tela
// de início; a pessoa digita aqui uma vez (localStorage). Backend:
// backend/garmin.py; o SW deixa /garmin/ passar direto pra rede.
const GARMIN_CODE_KEY = 'phidro:garminCode';

let _garminEm = 0;   // último toque no ⌚ (contagem de uso)
function garminAction(kind, id) {
  _garminEm = Date.now();
  const code = storage.get(GARMIN_CODE_KEY) || '';
  if (code) sendToGarmin(kind, id, code);
  else exportGarminFit(kind, id);
}

async function exportGarminFit(kind, id) {
  const fname = `${id}.fit`;
  const type = 'application/vnd.ant.fit';
  let blob;
  try {
    const res = await fetch(`./garmin/course/${kind}/${encodeURIComponent(id)}.fit`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    blob = await res.blob();
  } catch (err) {
    problemToast('gerar o arquivo para o Garmin', err);
    return;
  }
  const done = () => showToastWithAction('Percurso .fit pronto: abra com o Garmin Connect.',
    'Parear aparelho', () => pairGarmin(kind, id), 10000);
  // No toque, o arquivo ficou pronto DEPOIS do gesto (fetch): a folha de
  // compartilhar só abre dentro de um toque — mesmo padrão do .zip de fotos.
  if (needsShareTap(blob, fname, type)) {
    showActionToast({
      id: 'garmin-fit',
      text: 'Percurso pronto.',
      action: '💾 Salvar .fit',
      onAction: () => {
        hideActionToast('garmin-fit');
        saveFile(blob, fname, { type })    // síncrono no toque
          .then((r) => { if (r !== 'cancelled') done(); });
      },
    });
    return;
  }
  const r = await saveFile(blob, fname, { type });
  if (r !== 'cancelled') done();
}

// Pede o código do aparelho e envia. Vazio = esquece o pareamento (o ⌚ volta
// a baixar o .fit).
function pairGarmin(kind, id) {
  const typed = window.prompt(
    'Código do aparelho: abra o app Amora no Garmin e digite os 6 caracteres da tela de início.\n'
    + 'Deixe vazio pra desparear (o ⌚ volta a baixar o arquivo .fit).',
    storage.get(GARMIN_CODE_KEY) || '');
  if (typed === null) return;
  const code = typed.replace(/[\s-]/g, '').toLowerCase();   // "ABC 234" → "abc234"
  if (!code) {
    storage.remove(GARMIN_CODE_KEY);
    showToast('Aparelho despareado.');
    return;
  }
  sendToGarmin(kind, id, code);
}

async function sendToGarmin(kind, id, code) {
  const retype = () => pairGarmin(kind, id);
  try {
    const res = await fetch('./garmin/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, k: kind, id }),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 400) {
      showToastWithAction('Esse código não parece o do aparelho (são 6 letras e números).', 'Digitar de novo', retype);
      return;
    }
    if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
    storage.set(GARMIN_CODE_KEY, code);
    const label = code.toUpperCase();
    if (body.seen) {
      showToastWithAction(`Enviado pro Garmin ${label}: abra o app Amora no aparelho.`, 'Trocar código', retype);
    } else {
      showToastWithAction(`Guardado, mas nenhum aparelho abriu o app Amora com o código ${label} ainda.`, 'Trocar código', retype, 12000);
    }
  } catch (err) {
    problemToast('enviar para o Garmin', err);
  }
}

// ─── Prévia do link: as camadas ligadas como fundo ──────────────────────────
// O card do /route/<slug> (og.png) é desenhado no servidor; o FUNDO dele sai
// daqui: o mapa de verdade vira um palco de 1200×630 fora da tela, enquadra a
// rota, espera as camadas e é composto num JPEG (o composeMap da Arte de
// anúncio). Só entram camadas de MAPA: marcadores, localização, pessoas ao vivo
// e rascunho moram em panes que ficam de fora, e as linhas de rotas e o mosaico
// também — o traçado quem desenha é o servidor, por cima. Qualquer falha →
// null, e o servidor usa o fundo de sempre (Morros e Águas).
const PREVIEW_W = 1200, PREVIEW_H = 630;
// Margens do enquadramento (= _ROUTE_OG_PAD/_PAD_TOP do backend: em cima vai o
// nome da rota).
const PREVIEW_PAD = 90, PREVIEW_PAD_TOP = 130;
const PREVIEW_SKIP_LAYERS = new Set(['routes', 'route-highlight', 'saved-routes', 'mosaic']);
const PREVIEW_WAIT_MS = 9000;      // camadas carregando
const PREVIEW_TOTAL_MS = 15000;    // a prévia inteira não segura o save além disto
// Salvar uma rota não pode custar centenas de MB: acima destas áreas a camada
// de FGB não é carregada pra prévia (fica de fora dela).
const PREVIEW_VIARIO_MAX_KM2 = 1500;
const PREVIEW_OSM_MAX_KM2 = 8000;
// O mapa da prévia gira pra rota sair maior — só quando o ganho passa disto
// (senão fica o norte pra cima, mais fácil de ler).
const PREVIEW_MIN_GAIN = 1.15;

// Enquadramento da prévia: o rumo (−90°…90°, de 5 em 5; nunca de cabeça pra
// baixo) em que a rota sai maior dentro das margens, e o centro/zoom do mapa
// nele. Conta sobre os pixels do zoom 0, girados como o leaflet-rotate gira
// (rumo positivo = horário na tela).
function previewFrame(pts) {
  const xy = pts.map((p) => map.project(p, 0));
  const availW = PREVIEW_W - 2 * PREVIEW_PAD;
  const availH = PREVIEW_H - PREVIEW_PAD_TOP - PREVIEW_PAD;
  const fit = (deg) => {
    const c = Math.cos(deg * Math.PI / 180), s = Math.sin(deg * Math.PI / 180);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of xy) {
      const x = p.x * c - p.y * s, y = p.x * s + p.y * c;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    // Teto no zoom 16: rota minúscula não ganha nada girando.
    const k = Math.min(availW / (x1 - x0), availH / (y1 - y0), 2 ** 16);
    return { deg, c, s, k, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
  };
  const north = fit(0);
  let best = north;
  for (let a = 5; a <= 90; a += 5) {
    for (const f of [fit(a), fit(-a)]) if (f.k > best.k * 1.02) best = f;
  }
  if (best.k < north.k * PREVIEW_MIN_GAIN) best = north;
  const zoom = Math.floor(Math.log2(best.k) * 4) / 4;   // zoomSnap 0,25
  // O centro do mapa fica um pouco acima do da rota (a margem de cima é maior).
  const x = best.cx, y = best.cy - (PREVIEW_PAD_TOP - PREVIEW_PAD) / 2 / 2 ** zoom;
  const center = map.unproject(L.point(x * best.c + y * best.s, y * best.c - x * best.s), 0);
  return { bearing: best.deg, center, zoom };
}

function previewFgbLayers() {
  return [
    ['osm-viario', viarioLayer, PREVIEW_VIARIO_MAX_KM2],
    ['osm-cicloinfra', cicloinfraLayer, PREVIEW_OSM_MAX_KM2],
    ['osm-overpass', hidroLayer, PREVIEW_OSM_MAX_KM2],
  ];
}

async function composeRoutePreview() {
  const pts = trackpoints.flatMap((t) => {
    if (t.pathFromPrev?.length) return t.pathFromPrev;
    const ll = t.marker.getLatLng();
    return [[ll.lat, ll.lng]];
  });
  if (pts.length < 2 || navigator.connection?.saveData) return null;
  let poster;
  try { poster = await import('./lib/poster.js'); } catch { return null; }
  const mapEl = map.getContainer();
  const before = {
    css: mapEl.style.cssText, center: map.getCenter(), zoom: map.getZoom(),
    bearing: map.getBearing?.() || 0, zoomSnap: map.options.zoomSnap, animated: map._zoomAnimated,
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), PREVIEW_TOTAL_MS);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Retrato do mapa como está, no lugar dele, enquanto o mapa de verdade vai pro
  // palco fora da tela (senão a folha de salvar ficava sobre um buraco).
  const rect = mapEl.getBoundingClientRect();
  const still = document.createElement('canvas');
  still.width = Math.round(rect.width);
  still.height = Math.round(rect.height);
  still.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;`;
  const held = [];
  try {
    await poster.composeMap(map, still.getContext('2d'), ctrl.signal);
    mapEl.before(still);
    map.options.zoomSnap = 0.25;
    map._zoomAnimated = false;
    mapEl.style.cssText += `;position:fixed;left:-20000px;top:0;width:${PREVIEW_W}px;height:${PREVIEW_H}px;`;
    map.invalidateSize({ animate: false, pan: false });
    const frame = previewFrame(pts);
    map.setBearing?.(frame.bearing);
    map.setView(frame.center, frame.zoom, { animate: false });
    const view = map.getBounds();
    const km2 = bboxAreaKm2({
      south: view.getSouth(), west: view.getWest(), north: view.getNorth(), east: view.getEast(),
    });
    for (const [id, layer, maxKm2] of previewFgbLayers()) {
      if (km2 > maxKm2) { layer.hold(true); held.push([id, layer]); }
    }
    const t0 = performance.now();
    await sleep(900);   // o debounce das camadas de FGB
    const busyFgb = () => previewFgbLayers().filter(([, l]) => l.busy()).map(([id]) => id);
    const tilesLoading = () => {
      let busy = false;
      map.eachLayer((l) => { if (typeof l.isLoading === 'function' && l.isLoading()) busy = true; });
      return busy;
    };
    while ((busyFgb().length || tilesLoading()) && performance.now() - t0 < PREVIEW_WAIT_MS) await sleep(200);
    // Tiles que não chegaram a tempo deixariam buracos: melhor o fundo de sempre.
    if (tilesLoading()) return null;
    await sleep(300);   // o fade dos tiles recém-chegados
    // Camada de FGB que não terminou (ou foi segurada) fica de fora: viria pela
    // metade ou da vista antiga.
    const skipIds = new Set([...PREVIEW_SKIP_LAYERS, ...busyFgb(), ...held.map(([id]) => id)]);
    const allowed = DEFAULT_LAYER_ORDER.filter((id) => !skipIds.has(id))
      .map((id) => `leaflet-${LAYER_PANE(id)}-pane`);
    const skip = (el) => el.classList.contains('leaflet-pane') &&
      !el.classList.contains('leaflet-map-pane') && !el.classList.contains('leaflet-rotate-pane') &&
      !allowed.some((c) => el.classList.contains(c));
    const canvas = document.createElement('canvas');
    canvas.width = PREVIEW_W;
    canvas.height = PREVIEW_H;
    const g = canvas.getContext('2d');
    g.fillStyle = getComputedStyle(mapEl).backgroundColor || tokens.map.road.viario;
    g.fillRect(0, 0, PREVIEW_W, PREVIEW_H);
    // Algo mexeu no mapa no meio (a localização seguindo a pessoa…): a rota
    // sairia cortada.
    const inside = pts.every((p) => {
      const q = map.latLngToContainerPoint(p);
      return q.x >= 0 && q.x <= PREVIEW_W && q.y >= 0 && q.y <= PREVIEW_H;
    });
    if (!inside) return null;
    // Onde caem os cantos (sup. esq., sup. dir., inf. esq.): com eles o servidor
    // projeta a rota, girada ou não. Lidos ANTES de compor, como o desenho.
    const corners = [[0, 0], [PREVIEW_W, 0], [0, PREVIEW_H]].map((p) => {
      const ll = map.containerPointToLatLng(p);
      return [ll.lat, ll.lng];
    });
    const { drawn } = await poster.composeMap(map, g, ctrl.signal, skip);
    if (!drawn || ctrl.signal.aborted) return null;
    const image = canvas.toDataURL('image/jpeg', 0.85);
    return { image, corners };
  } catch (err) {
    console.warn('[prévia] não deu para compor o fundo:', err);
    return null;
  } finally {
    clearTimeout(timer);
    for (const [, layer] of held) layer.hold(false);   // antes de voltar a vista
    mapEl.style.cssText = before.css;
    map.options.zoomSnap = before.zoomSnap;
    map.invalidateSize({ animate: false, pan: false });
    map.setView(before.center, before.zoom, { animate: false });
    map.setBearing?.(before.bearing);
    map._zoomAnimated = before.animated;
    still.remove();
  }
}

// Salva/atualiza a rota atual no servidor. Devolve {id, slug} em caso de
// sucesso; null quando o usuário precisa agir (sem nome, ou recusou
// sobrescrever a homônima); LANÇA em erro de rede/servidor, pra quem chama
// decidir o fallback (#st=). Nome é a identidade pública da rota: colisão
// com OUTRA rota devolve 409 com o id dela, e aqui perguntamos se o usuário
// quer ATUALIZÁ-LA (re-salva adotando esse id — o link continua o mesmo) ou
// voltar e trocar o nome.
async function saveRouteToServer() {
  const name = saveNameInput.value.trim();
  if (!name) {
    showToast('Dê um nome à rota: é ele que vira o link.', 5000, 'problem');
    return null;
  }
  const state = snapshotForShare(name);
  // Stats do editor pro card do modal Carregar e pro card OG de
  // compartilhamento (badge de kJ + faixa de intensidade). O estado salvo
  // não carrega elevação, então subida e energia só existem se gravadas
  // AGORA — e só quando o perfil está completo (senão gravaria valores
  // subcontados).
  let stats;
  try {
    const sim = simulateRide(params);
    if (sim && sim.elevMissing === 0) {
      stats = { ascentM: sim.ascentM, descentM: sim.descentM, energyKj: sim.eLegJ / 1000 };
    }
  } catch { /* segue sem stats */ }
  const preview = await composeRoutePreview() || undefined;
  const post = async (id) => {
    const res = await fetch('./save-route', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, state, stats, preview, id: id || undefined }),
      // No 4G fraco o POST podia pendurar até o timeout do sistema, com os
      // botões travados; estourou → erro de rede → quem chama cai no #st=.
      signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15000) : undefined,
    });
    return { res, data: await res.json().catch(() => ({})) };
  };
  let { res, data } = await post(currentSavedRouteId);
  if (res.status === 409 && data.id) {
    const ok = await confirmSheet({
      title: `Já existe uma rota chamada "${data.name || name}". Atualizar ela?`,
      text: 'O traçado dela passa a ser este. O link continua o mesmo.',
      confirmLabel: 'Atualizar a rota',
    });
    if (!ok) return null;
    ({ res, data } = await post(data.id));   // re-salva EM CIMA da existente
  }
  if (res.status === 409) {
    showToast(data.error || 'Já existe uma rota com esse nome. Escolha outro.', 5000, 'problem');
    return null;
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  currentSavedRouteId = data.id;
  defaultSaveName = name;
  syncLineageMeta();          // desfazer na mesma linhagem mantém o vínculo
  scheduleTraceDraftSave();   // o rascunho passa a apontar pra rota salva
  refreshSavedRoutesLayer();
  return data;
}

const savedRoutesModal = document.getElementById('saved-routes-modal');
const savedRoutesClose = document.getElementById('saved-routes-close');
const savedRoutesList = document.getElementById('saved-routes-list');
const savedRoutesEmpty = document.getElementById('saved-routes-empty');
const savedRoutesLocal = document.getElementById('saved-routes-local');

// Botão "Carregar GPX do computador" — dispara o mesmo picker do antigo Editar.
savedRoutesLocal?.addEventListener('click', () => editGpxInput.click());

// "↺ Rascunho anterior": o rascunho que um carregamento tirou do caminho
// (TRACE_DRAFT_PREV_KEY) — sobrevive a recarregar a página, ao contrário do
// desfazer.
const savedRoutesPrev = document.createElement('button');
savedRoutesPrev.type = 'button';
savedRoutesPrev.id = 'saved-routes-prev';
savedRoutesPrev.className = 'secondary-btn';
savedRoutesPrev.hidden = true;
savedRoutesLocal?.after(savedRoutesPrev);
savedRoutesPrev.addEventListener('click', () => { closeSavedRoutesModal(); restorePrevDraft(); });
function refreshPrevDraftButton() {
  const prev = readStoredDraft(TRACE_DRAFT_PREV_KEY);
  savedRoutesPrev.hidden = !prev;
  if (!prev) return;
  let when = '';
  try {
    if (prev.at) when = fmtDateShort(prev.at, { year: false });
  } catch (_) { /* sem data */ }
  savedRoutesPrev.textContent =
    `↺ Restaurar rascunho anterior (${prev.wp.length} pontos${prev.n ? ` · ${prev.n}` : ''}${when ? ` · ${when}` : ''})`;
}

// Geração da grade: cada abertura/fechamento incrementa — o que estava em
// voo de uma geração velha (a listagem, as miniaturas) não pinta nem começa
// mais nada.
let _savedRoutesGen = 0;
let _thumbObserver = null;

async function openSavedRoutesModal() {
  const gen = ++_savedRoutesGen;
  savedRoutesModal.hidden = false;
  savedRoutesEmpty.hidden = true;
  refreshPrevDraftButton();
  savedRoutesList.innerHTML = '<li class="muted">Carregando…</li>';
  try {
    const res = await fetch('./saved-routes', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (gen !== _savedRoutesGen) return;
    renderSavedRoutes(data.routes || []);
  } catch (err) {
    if (gen !== _savedRoutesGen) return;
    console.warn('[amora] não carregou as rotas salvas:', err);
    savedRoutesList.innerHTML =
      '<li class="muted">Não deu para carregar as rotas salvas. Tente de novo daqui a pouco.</li>';
  }
}
function closeSavedRoutesModal() {
  savedRoutesModal.hidden = true;
  _savedRoutesGen++;
  _thumbObserver?.disconnect();
  _thumbObserver = null;
}

// Faixas fixas de intensidade por kJ — espelho do intensityFor do censo.html
// (fonte canônica; o backend repete as mesmas faixas no badge do card OG).
// null sem número.
function intensityForKj(kj) {
  if (!Number.isFinite(kj)) return null;
  if (kj < 150) return 'De boa';
  if (kj < 300) return 'Ok';
  if (kj < 500) return 'Endorfinado';
  if (kj < 1000) return 'Frito';
  return 'Insano';
}

// Miniatura SVG do traçado (polyline `preview` da listagem) — projeção
// equiretangular com correção de longitude por cos(lat média), centrada na
// viewBox. Pontos verde/laranja marcam início/fim. O fundo é a "Morros e
// Águas" (águas + cristas do FGB de hidrografia), preenchido DEPOIS,
// assíncrono, por fillThumbHidro — o card aparece na hora com o traçado e
// as águas pingam quando as range requests voltam.
const THUMB_W = 100, THUMB_H = 64, THUMB_PAD = 7;

// Projeção da miniatura + bbox GEO da viewBox INTEIRA (não só da rota) —
// é essa bbox que a consulta de hidrografia usa, pra água preencher o
// thumbnail até as bordas.
function thumbProjection(pts) {
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity;
  for (const [la, lo] of pts) {
    if (la < minLat) minLat = la;
    if (la > maxLat) maxLat = la;
    if (lo < minLng) minLng = lo;
    if (lo > maxLng) maxLng = lo;
  }
  const kx = Math.cos(((minLat + maxLat) / 2) * Math.PI / 180);
  const spanX = Math.max((maxLng - minLng) * kx, 1e-6);
  const spanY = Math.max(maxLat - minLat, 1e-6);
  const s = Math.min((THUMB_W - 2 * THUMB_PAD) / spanX, (THUMB_H - 2 * THUMB_PAD) / spanY);
  const ox = (THUMB_W - spanX * s) / 2;
  const oy = (THUMB_H - spanY * s) / 2;
  const xy = (la, lo) => [
    (ox + (lo - minLng) * kx * s).toFixed(1),
    (oy + (maxLat - la) * s).toFixed(1),
  ];
  return {
    xy,
    bb: {   // inversa da projeção nos 4 cantos da viewBox
      west:  minLng - ox / (kx * s),
      east:  minLng + (THUMB_W - ox) / (kx * s),
      north: maxLat + oy / s,
      south: maxLat - (THUMB_H - oy) / s,
    },
  };
}

function routePreviewSvg(pts, proj) {
  if (!proj) return '<div class="saved-route-thumb-empty">sem traçado</div>';
  const coords = pts.map(([la, lo]) => proj.xy(la, lo).join(',')).join(' ');
  const [x0, y0] = proj.xy(pts[0][0], pts[0][1]);
  const [x1, y1] = proj.xy(pts[pts.length - 1][0], pts[pts.length - 1][1]);
  return (
    `<svg viewBox="0 0 ${THUMB_W} ${THUMB_H}" aria-hidden="true">` +
    `<g class="thumb-hidro"></g>` +
    `<polyline class="thumb-casing" points="${coords}"/>` +
    `<polyline class="thumb-line" points="${coords}"/>` +
    `<circle class="thumb-start" cx="${x0}" cy="${y0}" r="3"/>` +
    `<circle class="thumb-end" cx="${x1}" cy="${y1}" r="3"/>` +
    `</svg>`
  );
}

// Fundo "Morros e Águas" de uma miniatura: consulta o FGB de hidrografia na
// bbox da viewBox e desenha as linhas no <g> de fundo,
// com o MESMO estilo da camada do mapa (hidroStyleFor) em traço fino. Cache
// por rota (id+updated) — reabrir o modal na sessão não re-consulta.
const _thumbHidroCache = new Map();
const THUMB_HIDRO_MAIN_KM2 = 150;   // acima disso, só rio/canal/crista (legibilidade)
const THUMB_HIDRO_MAX_LINES = 400;  // teto de <polyline> por miniatura
const THUMB_STROKE_SCALE = 0.33;    // pesos da camada (px de mapa) → unidades da viewBox

async function fillThumbHidro(svgEl, proj, cacheKey, gen = _savedRoutesGen) {
  const g = svgEl?.querySelector('.thumb-hidro');
  if (!g) return;
  if (_thumbHidroCache.has(cacheKey)) {
    g.innerHTML = _thumbHidroCache.get(cacheKey);
    return;
  }
  // Modal fechado/re-renderizado enquanto esta miniatura esperava a vez.
  const stale = () => gen !== _savedRoutesGen || !g.isConnected;
  if (stale()) return;
  // Créditos públicos esgotados: a miniatura fica sem o fundo d'água (uma
  // leitura do FGB por cartão). Nada entra no cache: reabrir depois o desenha.
  if (poolEmpty) return;
  const bb = proj.bb;
  const areaKm2 = bboxAreaKm2(bb);
  if (areaKm2 > OSM_FGB_MAX_BBOX_KM2) return;   // rota continental — sem fundo
  const detail = areaKm2 > THUMB_HIDRO_MAIN_KM2 ? DETAIL_MAIN : DETAIL_FULL;
  // Fora do LRU do viário pela mesma razão da camada (encheria os 10 slots).
  // `null` = fetch FALHOU (timeout/offline) — diferente de lista vazia
  // ("não há água aqui"): falha desenha o que deu e NÃO entra no cache da
  // sessão, senão um timeout envenenaria a miniatura até recarregar a página.
  // O 4º argumento ({isStale, maxParts}, a convenção do streamFgbPackedLines)
  // corta o DOWNLOAD quando o modal fecha — no-op enquanto a leitura FGB não
  // o aceitar.
  const hidro = await streamFgbFeatures(HIDRO_FGB_URL, bb, false,
    { isStale: stale, maxParts: THUMB_HIDRO_MAX_LINES * 5 }).catch(() => null);
  if (stale()) return;   // nem pinta nem guarda (pode ter vindo cortado)
  const lines = [];
  const pushFeature = (f, style) => {
    if (!style) return;
    const geom = f.geometry || {};
    const parts = geom.type === 'LineString' ? [geom.coordinates]
      : geom.type === 'MultiLineString' ? geom.coordinates : [];
    for (const coords of parts) {
      if (!Array.isArray(coords) || coords.length < 2) continue;
      if (lines.length >= THUMB_HIDRO_MAX_LINES) return;
      // FGB guarda [lng,lat].
      const points = coords.map(([lo, la]) => proj.xy(la, lo).join(',')).join(' ');
      const w = (style.weight || 2) * THUMB_STROKE_SCALE;
      const dash = style.dashArray
        ? ` stroke-dasharray="${style.dashArray.split(/\s+/).map((n) => n * THUMB_STROKE_SCALE * 2).join(' ')}"`
        : '';
      lines.push(`<polyline points="${points}" stroke="${style.color}" stroke-width="${w.toFixed(2)}"${dash}/>`);
    }
  };
  for (const f of hidro || []) pushFeature(f, hidroStyleFor(f.properties || {}, detail));
  const html = lines.join('');
  if (hidro !== null) _thumbHidroCache.set(cacheKey, html);
  // O modal pode ter sido fechado/re-renderizado durante o fetch — só pinta
  // se o <g> ainda está no documento.
  if (g.isConnected) g.innerHTML = html;
}

function renderSavedRoutes(routes) {
  savedRoutesList.innerHTML = '';
  _thumbObserver?.disconnect();
  _thumbObserver = null;
  if (!routes.length) { savedRoutesEmpty.hidden = false; return; }
  savedRoutesEmpty.hidden = true;
  const hidroFills = [];   // (svg, proj, key) — preenchidos conforme aparecem
  for (const r of routes) {
    const li = document.createElement('li');
    li.className = 'saved-route-card';

    // Miniatura clicável = Carregar (a ação primária do card).
    const thumb = document.createElement('button');
    thumb.type = 'button';
    thumb.className = 'saved-route-thumb';
    thumb.title = 'Carregar esta rota no editor';
    thumb.setAttribute('aria-label', `Carregar ${r.name || r.id}`);
    const proj = Array.isArray(r.preview) && r.preview.length >= 2
      ? thumbProjection(r.preview) : null;
    thumb.innerHTML = routePreviewSvg(r.preview, proj);
    if (proj) {
      hidroFills.push([thumb.querySelector('svg'), proj, `${r.id}:${r.updated || r.created || ''}`]);
    }
    thumb.addEventListener('click', () => loadSavedRoute(r.id, r.name));

    const nameEl = document.createElement('div');
    nameEl.className = 'saved-route-name';
    nameEl.textContent = r.name || '(sem nome)';
    nameEl.title = r.name || '';

    // km · ↑subida (se o editor gravou) · última modificação.
    const bits = [];
    if (Number.isFinite(r.distMeters)) bits.push(fmtDistCompact(r.distMeters));
    const asc = r.stats?.ascentM;
    if (Number.isFinite(asc)) bits.push(`↑${Math.round(asc)} m`);
    const mod = r.updated || r.created;
    if (mod) bits.push(fmtDateShort(mod, { weekday: false, time: false }) || String(mod).slice(0, 10));
    const statsEl = document.createElement('div');
    statsEl.className = 'saved-route-stats';
    statsEl.textContent = bits.join(' · ') || `${r.points || 0} pontos`;
    // kJ com a faixa do Censo, no mesmo chip da lista de passeios (quando o
    // save gravou a energia).
    const kj = r.stats?.energyKj;
    const chip = Number.isFinite(kj) ? bandChipHtml(kj, { cls: 'saved-route-band' }) : '';
    if (chip) statsEl.insertAdjacentHTML('beforeend', ` ${chip}`);

    const actions = document.createElement('div');
    actions.className = 'saved-route-actions';
    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'saved-route-load';
    // Ícone, não "Carregar" por extenso: com o ⌚ do Garmin são quatro botões
    // e o texto empurrava o 🗑 pra fora do card (19 px no desktop, 69 px num
    // celular estreito). A miniatura, logo acima, também carrega.
    loadBtn.innerHTML = uiIcon('folder-open');
    loadBtn.title = 'Carregar esta rota no editor';
    loadBtn.setAttribute('aria-label', `Carregar ${r.name || r.id}`);
    loadBtn.addEventListener('click', () => loadSavedRoute(r.id, r.name));
    const linkBtn = document.createElement('button');
    linkBtn.type = 'button';
    linkBtn.innerHTML = uiIcon('share');
    linkBtn.setAttribute('aria-label', `Copiar o link de ${r.name || r.id}`);
    // O link é POR NOME (/route/<slug>) — rota legada sem nome não tem link;
    // carregá-la e salvá-la com um nome resolve.
    if (r.slug) {
      linkBtn.title = 'Copiar o link';
      linkBtn.addEventListener('click', () => copySavedRouteLink(r.slug));
    } else {
      linkBtn.disabled = true;
      linkBtn.title = 'Sem nome. Salve a rota com um nome para ela ter link.';
    }
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger';
    delBtn.innerHTML = uiIcon('trash');
    delBtn.title = 'Apagar esta rota';
    delBtn.setAttribute('aria-label', `Apagar a rota ${r.name || r.id}`);
    delBtn.addEventListener('click', () => deleteSavedRoute(r.id, r.name));
    actions.append(loadBtn, linkBtn);
    if (r.slug) {
      const garminBtn = document.createElement('button');
      garminBtn.type = 'button';
      garminBtn.innerHTML = uiIcon('watch');
      garminBtn.title = 'Garmin: baixar o percurso em .fit, ou mandar pro app Amora do aparelho';
      garminBtn.setAttribute('aria-label', `Percurso de ${r.name || r.slug} pro Garmin`);
      garminBtn.addEventListener('click', () => garminAction('r', r.slug));
      actions.append(garminBtn);
    }
    actions.append(delBtn);

    li.append(thumb, nameEl, statsEl, actions);
    savedRoutesList.appendChild(li);
  }
  // Fundos "Morros e Águas" só das miniaturas que APARECEM (a lista não tem
  // paginação e cada fundo são range requests no FGB de 1,7 GB), 3 por vez
  // — best-effort (offline/timeout deixam o card só com o traçado). Fechar o
  // modal muda a geração: nada novo começa, nada velho pinta.
  const gen = _savedRoutesGen;
  const queue = [];
  let running = 0;
  const pump = () => {
    while (running < 3 && queue.length && gen === _savedRoutesGen) {
      const [svg, proj, key] = queue.shift();
      running++;
      fillThumbHidro(svg, proj, key, gen)
        .catch((e) => console.warn('[thumb-hidro]', e.message))
        .finally(() => { running--; pump(); });
    }
  };
  const byThumb = new Map(hidroFills.map((f) => [f[0].closest('.saved-route-thumb'), f]));
  if (typeof IntersectionObserver !== 'function') {
    queue.push(...hidroFills);
    pump();
    return;
  }
  _thumbObserver = new IntersectionObserver((entries, obs) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      obs.unobserve(en.target);
      const f = byThumb.get(en.target);
      if (f) queue.push(f);
    }
    pump();
  }, { rootMargin: '120px 0px' });   // raiz = viewport, recortada pelos contêineres de rolagem
  for (const el of byThumb.keys()) if (el) _thumbObserver.observe(el);
}

async function loadSavedRoute(id, name) {
  try {
    const res = await fetch(`./saved-route/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const state = await res.json();
    const applied = await applyShareState(state);
    if (!applied) throw new Error('estado sem waypoints');
    currentSavedRouteId = id;
    if (name) defaultSaveName = name;
    syncLineageMeta();
    closeSavedRoutesModal();
    announceStashedDraft(`Rota carregada · ${trackpoints.length} pontos`, applied.stashed);
  } catch (err) {
    console.warn('[rota] carregar falhou:', err);
    showToast('Não deu para abrir essa rota. Confira a conexão e tente de novo.', 5000, 'problem');
  }
}

async function deleteSavedRoute(id, name) {
  const ok = await confirmSheet({
    title: `Apagar a rota "${name || id}" para todo mundo?`,
    text: 'O link dela para de funcionar. Não dá para desfazer.',
    confirmLabel: 'Apagar',
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await fetch(`./delete-route/${encodeURIComponent(id)}`, { method: 'POST' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    if (currentSavedRouteId === id) currentSavedRouteId = null;
    openSavedRoutesModal(); // refresh a lista
    refreshSavedRoutesLayer();
  } catch (err) {
    problemToast('apagar a rota', err);
  }
}

savedRoutesClose?.addEventListener('click', closeSavedRoutesModal);
savedRoutesModal?.addEventListener('click', (e) => {
  if (e.target === savedRoutesModal) closeSavedRoutesModal();
});

// Pull a sidebar route's polyline straight into the drawing tool so the
// user can edit it without round-tripping through a file. The route's
// stored latlngs are already downsampled to ≤400 points by the build
// script; we further sample them down to ≤MAX_EDIT_WAYPOINTS so the user
// gets a manageable number of draggable handles.
const MAX_EDIT_WAYPOINTS = 100;
async function editEntryInDrawingTool(entry) {
  // Passeio cuja rota é uma rota salva do amora: abre a PRÓPRIA rota — os
  // waypoints de quem a traçou, a geometria e o modo de cada trecho —, ligada
  // à rota do servidor (salvar atualiza ela, e o passeio junto). Até a v443
  // caía no caminho de baixo: ~100 pontos reamostrados do routes.json,
  // ligados em reta, sem nada do que a rota salva guarda.
  if (entry?.provider === 'amora' && entry.id) {
    try {
      const res = await fetch(`./saved-route/${encodeURIComponent(entry.id)}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const state = await res.json();
      const applied = await applyShareState(state);
      if (!applied) throw new Error('estado sem waypoints');
      if (state.id) currentSavedRouteId = state.id;
      syncLineageMeta();
      announceStashedDraft(`Rota "${state.n || entry.id}" carregada · ${trackpoints.length} pontos`, applied.stashed);
      return;
    } catch (err) {
      // Rota apagada/renomeada, ou sem rede: segue pelo traçado do routes.json.
      console.warn(`[route] rota salva "${entry.id}" não abriu (${err.message}) — usando o traçado do passeio`);
    }
  }
  if (!entry || !Array.isArray(entry.latlngs) || entry.latlngs.length < 2) {
    showToast('Esta rota não tem pontos suficientes para editar.', 5000, 'problem');
    return;
  }

  const stashed = prepareEditorReplace();
  for (const t of trackpoints) map.removeLayer(t.marker);
  trackpoints = [];
  pendingRouteSeq++;

  let sampled = entry.latlngs;
  if (entry.latlngs.length > MAX_EDIT_WAYPOINTS) {
    sampled = [];
    const stride = (entry.latlngs.length - 1) / (MAX_EDIT_WAYPOINTS - 1);
    for (let i = 0; i < MAX_EDIT_WAYPOINTS; i++) {
      sampled.push(entry.latlngs[Math.round(i * stride)]);
    }
  }

  // Build the editable list as { lat, lng, name, isPoi, sym }.
  const editable = sampled.map(([lat, lng]) => ({
    lat, lng, name: '', isPoi: false, sym: 'Flag, Blue',
  }));

  // Splice in the route's POIs at the cheapest insertion point so each
  // ends up between the two waypoints it sits closest to on the path.
  for (const poi of entry.pois || []) {
    const wp = {
      lat: poi.lat,
      lng: poi.lng,
      name: poi.name || '',
      isPoi: true,
      sym: rwgpsToGarminSym(poi),
    };
    let bestIdx = editable.length; // default: append at end
    let bestCost = Infinity;
    for (let i = 0; i < editable.length - 1; i++) {
      const a = editable[i], b = editable[i + 1];
      const cost =
        haversine(a.lat, a.lng, wp.lat, wp.lng) +
        haversine(wp.lat, wp.lng, b.lat, b.lng) -
        haversine(a.lat, a.lng, b.lat, b.lng);
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i + 1;
      }
    }
    editable.splice(bestIdx, 0, wp);
  }

  for (let i = 0; i < editable.length; i++) {
    const wp = editable[i];
    const tp = createTrackpoint(L.latLng(wp.lat, wp.lng), {
      name: wp.name,
      isPoi: wp.isPoi,
      sym: wp.sym,
    });
    if (i > 0) {
      // Reta de propósito (os pontos amostrados SÃO o traçado): com a
      // proveniência, pra não passar por roteamento que falhou.
      tp.pathFromPrev = straightSegment(
        trackpoints[i - 1].marker.getLatLng(),
        tp.marker.getLatLng(),
      );
    }
    trackpoints.push(tp);
  }
  redrawAndMetrics();
  updateTraceControls();

  const bounds = L.latLngBounds(trackpoints.map((t) => t.marker.getLatLng()));
  if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40] });

  // Pre-fill the save name with the route's display label.
  defaultSaveName = (
    [entry.date, entry.name].filter(Boolean).join(' — ') || `Route ${entry.id}`
  );
  pushHistory();

  const poiCount = (entry.pois || []).length;
  const poiTag = poiCount
    ? ` (${poiCount} POI${poiCount === 1 ? '' : 's'})`
    : ' · sem POIs no routes.json — rode `python scripts/build-routes.py`';
  announceStashedDraft(
    `Editando "${entry.name || entry.date || `Route ${entry.id}`}" ` +
      `· ${trackpoints.length} pontos${poiTag}`,
    stashed,
  );
}

// Distance between two lat/lng pairs in meters (haversine, no Leaflet dep).
// haversine() now imported from lib/utils.js

// Rótulos dos parâmetros físicos pro aviso de "GPX traz outros parâmetros".
const PARAM_DIFF_LABELS = {
  mass: ['massa', 'kg'], powerAscent: ['potência na subida', 'W'], powerFlat: ['potência no plano', 'W'],
  powerDescent: ['potência na descida', 'W'], crr: ['Crr', ''], cda: ['CdA', 'm²'], rho: ['ρ', 'kg/m³'],
};

async function loadGpxIntoEditor(gpxText, fileName = '') {
  let doc;
  try {
    doc = new DOMParser().parseFromString(gpxText, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error('XML inválido');
  } catch (err) {
    console.warn('[gpx] não leu:', err);
    showToast('Não deu para ler esse arquivo. Ele é mesmo um .gpx?', 5000, 'problem');
    return;
  }

  // 0) Default save name from <metadata><name> if present (senão, o nome do
  //    arquivo). Só é aplicado depois de guardar o rascunho atual (o nome
  //    dele vai junto pro "anterior").
  const metaName = (doc.querySelector('metadata > name')?.textContent || '').trim() ||
    String(fileName || '').replace(/\.[^.]+$/, '').trim();

  // 1) Extensions (our own format) — restores user waypoints + params
  //    cleanly when the file came from this app.
  const metaEls = doc.getElementsByTagNameNS(PHIDRO_NS, 'meta');
  let savedUserWaypoints = null;
  let savedRoutingMode = null;
  let chosenConnectMode = null;   // modo escolhido no modal p/ GPX de terceiros
  let embeddedParams = null;
  let appliedParams = false;
  if (metaEls.length > 0) {
    const meta = metaEls[0];
    const wpEl = meta.getElementsByTagNameNS(PHIDRO_NS, 'userWaypoints')[0];
    const paramsEl = meta.getElementsByTagNameNS(PHIDRO_NS, 'params')[0];
    const rmEl = meta.getElementsByTagNameNS(PHIDRO_NS, 'routingMode')[0];
    try {
      if (wpEl) savedUserWaypoints = JSON.parse(wpEl.textContent || 'null');
    } catch (e) { console.warn('userWaypoints parse failed:', e); }
    try {
      if (paramsEl) {
        const obj = JSON.parse(paramsEl.textContent || 'null');
        // Mesclado sobre os SEUS parâmetros (as fontes de dados e o SUV ficam).
        if (obj) embeddedParams = paramsFromAnyJson(obj);
      }
    } catch (e) { console.warn('embedded params parse failed:', e); }
    if (rmEl) savedRoutingMode = (rmEl.textContent || '').trim();
  }

  // 2) Either restore the user waypoints verbatim, or fall back to sampling
  //    the trkpt list (capped) for third-party GPX files.
  let waypointsToCreate;
  if (savedUserWaypoints && Array.isArray(savedUserWaypoints) && savedUserWaypoints.length > 0) {
    waypointsToCreate = savedUserWaypoints.filter((w) => w && Number.isFinite(w.lat) && Number.isFinite(w.lng));
    // GPX exportado de um rascunho denso antigo (um waypoint por trkpt).
    if (waypointsToCreate.length > DENSE_DRAFT_MAX) waypointsToCreate = compactDenseWaypoints(waypointsToCreate);
  } else {
    const coords = [];
    for (const tag of ['trkpt', 'rtept']) {
      const els = doc.getElementsByTagName(tag);
      for (const p of els) {
        const lat = parseFloat(p.getAttribute('lat'));
        const lng = parseFloat(p.getAttribute('lon'));
        if (Number.isFinite(lat) && Number.isFinite(lng)) coords.push([lat, lng]);
      }
      if (coords.length > 0) break;
    }
    if (coords.length === 0) {
      showToast('Esse arquivo não tem nenhum ponto de rota.', 5000, 'problem');
      return;
    }

    // GPX de terceiros: pergunta como conectar os pontos. Cancelar aborta.
    chosenConnectMode = await askGpxConnectMode(coords.length);
    if (chosenConnectMode === null) return;

    // 'straight' preserva TODOS os pontos (geometria exata). Os modos roteados
    // reamostram p/ ~100 antes de recalcular o caminho — rotear centenas de
    // pontos densos seria inviável (centenas de chamadas a DEM/viário).
    const MAX = 100;
    let sampled = coords;
    if (chosenConnectMode !== 'straight' && coords.length > MAX) {
      sampled = [];
      const stride = (coords.length - 1) / (MAX - 1);
      for (let i = 0; i < MAX; i++) sampled.push(coords[Math.round(i * stride)]);
    }
    waypointsToCreate = sampled.map(([lat, lng]) => ({
      lat, lng, name: '', isPoi: false, sym: 'Flag, Blue',
    }));

    // Promote any <wpt> to a POI on the nearest waypoint.
    const wpts = doc.getElementsByTagName('wpt');
    for (const w of wpts) {
      const wlat = parseFloat(w.getAttribute('lat'));
      const wlng = parseFloat(w.getAttribute('lon'));
      if (!Number.isFinite(wlat) || !Number.isFinite(wlng)) continue;
      const nm = w.getElementsByTagName('name')[0]?.textContent || 'POI';
      const sm = w.getElementsByTagName('sym')[0]?.textContent || 'Flag, Blue';
      let bestIdx = -1, bestD = Infinity;
      for (let i = 0; i < waypointsToCreate.length; i++) {
        const wp = waypointsToCreate[i];
        const d = (wp.lat - wlat) ** 2 + (wp.lng - wlng) ** 2;
        if (d < bestD) { bestD = d; bestIdx = i; }
      }
      if (bestIdx >= 0 && bestD < 1e-4) { // ~10m
        waypointsToCreate[bestIdx].isPoi = true;
        waypointsToCreate[bestIdx].name = nm;
        waypointsToCreate[bestIdx].sym = sm;
      } else {
        waypointsToCreate.push({ lat: wlat, lng: wlng, name: nm, isPoi: true, sym: sm });
      }
    }
    // Reta com traço denso (GPX de 1 Hz: milhares de pontos) → ~150 pontos
    // editáveis e a geometria EXATA entre eles no pathFromPrev — um marcador
    // DOM arrastável por trkpt travava a aba (~10 mil: 6,6 s de tarefa longa
    // e cada pan/zoom depois).
    if (chosenConnectMode === 'straight' && waypointsToCreate.length > 200) {
      waypointsToCreate = compactDenseWaypoints(waypointsToCreate);
    }
  }

  if (waypointsToCreate.length === 0) {
    showToast('Esse arquivo não tem nenhum ponto de rota.', 5000, 'problem');
    return;
  }

  // Parâmetros embutidos (GPX exportado pelo amora, talvez por OUTRA pessoa):
  // aplicar troca a SUA massa/potência — pergunta quando diferem.
  if (embeddedParams) {
    const diff = paramsDiffKeys(embeddedParams, params);
    if (diff.length) {
      const fmtV = (k, v) => {
        const [label, unit] = PARAM_DIFF_LABELS[k] || [k, ''];
        return `${label} ${String(+(+v).toFixed(3)).replace('.', ',')}${unit ? ` ${unit}` : ''}`;
      };
      const shown = diff.filter((k) => PARAM_DIFF_LABELS[k]).slice(0, 4);
      const lines = shown.map((k) => `• ${fmtV(k, embeddedParams[k])} (o seu: ${String(+(+params[k]).toFixed(3)).replace('.', ',')})`);
      const more = diff.length - shown.length;
      if (await confirmSheet({
        title: 'Usar os ajustes de corpo e bike que vieram no arquivo?',
        text: 'Este GPX foi feito com ajustes diferentes dos seus:\n' +
          (lines.length ? lines.join('\n') + '\n' : '') +
          (more > 0 ? `• e mais ${more}\n` : '') +
          'Se você mantiver os seus, os números da rota são recalculados com eles.',
        confirmLabel: 'Usar os do arquivo',
        cancelLabel: 'Manter os meus',
      })) {
        params = embeddedParams;
        saveParams();
        fillParamInputs();
        appliedParams = true;
      }
    }
  }

  // 3) Enter drawing mode and instantiate the loaded waypoints. O rascunho
  //    atual sai do caminho guardado (↶ / Restaurar).
  const stashed = prepareEditorReplace();
  for (const t of trackpoints) map.removeLayer(t.marker);
  trackpoints = [];
  pendingRouteSeq++;
  // GPX de arquivo é uma rota nova — desvincula de qualquer rota do servidor
  // pra um "Salvar no servidor" seguinte não sobrescrever a errada (e o nome
  // do rascunho anterior não vaza pra ela).
  currentSavedRouteId = null;
  defaultSaveName = metaName;

  if (savedRoutingMode && ['straight', 'cycling', 'foot', 'energy', 'energy_road'].includes(savedRoutingMode)) {
    routingMode = savedRoutingMode;
    traceRoutingMode.value = savedRoutingMode;
  } else if (chosenConnectMode) {
    routingMode = chosenConnectMode;
    traceRoutingMode.value = chosenConnectMode;
  }

  // Modo por waypoint: o GPX do amora grava o de cada trecho (`mode`). Arquivo
  // de antes disso — ou de terceiros, ligado em Reta — só tem o modo geral:
  // segModeFromState deduz o que dá (como nas rotas salvas antigas).
  const fileHasModes = waypointsToCreate.some((w) => w.mode);
  const fileMode = savedRoutingMode || chosenConnectMode;
  for (let i = 0; i < waypointsToCreate.length; i++) {
    const wp = waypointsToCreate[i];
    const tp = createTrackpoint(L.latLng(wp.lat, wp.lng), {
      name: wp.name || '',
      isPoi: !!wp.isPoi,
      sym: wp.sym || 'Flag, Blue',
    });
    if (i > 0) {
      // Restaura a geometria exata salva (path por waypoint); só cai pra reta
      // quando o arquivo não a traz (GPX de terceiros ou versão antiga).
      tp.pathFromPrev = (wp.path && wp.path.length >= 2)
        ? wp.path.map((p) => [p[0], p[1]])
        : straightPath(trackpoints[i - 1].marker.getLatLng(), tp.marker.getLatLng());
      // Restaura a marcação de ponte/túnel salva junto — sem ela,
      // flattenDeckProfile() não teria como achatar o perfil sobre o
      // tabuleiro depois do reload (ver snapshot()/restoreSnapshot() acima,
      // que já preservam isso no undo/redo).
      if (wp.deckFlag && wp.deckFlag.length === tp.pathFromPrev.length) {
        tp.pathFromPrev.deckFlag = wp.deckFlag;
      }
      if (Number.isFinite(wp.routedEnergyJ)) tp.pathFromPrev.routedEnergyJ = wp.routedEnergyJ;
      // Proveniência do segmento (modo de roteamento que o produziu). Num
      // trecho SEM geometria no arquivo e com o modo geral roteado, ela vem
      // do roteamento lá embaixo.
      const hasPath = !!(wp.path && wp.path.length >= 2);
      const mode = ['straight', ...ROUTED_MODES].includes(wp.mode) ? wp.mode
        : fileHasModes || (!hasPath && ROUTED_MODES.includes(fileMode)) ? null
          : segModeFromState(null, fileMode, i - 1, tp.pathFromPrev.length);
      if (mode) tp.pathFromPrev.mode = mode;
    }
    trackpoints.push(tp);
  }
  redrawAndMetrics();
  updateTraceControls();

  const bounds = L.latLngBounds(trackpoints.map((t) => t.marker.getLatLng()));
  if (bounds.isValid()) map.fitBounds(bounds, { padding: [40, 40] });

  // Re-route em segundo plano só os segmentos SEM geometria salva (GPX de
  // terceiros / antigos). Segmentos com path restaurado ficam intactos — não
  // re-roteamos por cima da rota exata que o usuário salvou.
  const todo = [];
  if (routingMode !== 'straight') {
    for (let i = 1; i < trackpoints.length; i++) {
      const wp = waypointsToCreate[i];
      if (!(wp.path && wp.path.length >= 2)) todo.push(trackpoints[i]);
    }
  }
  if (todo.length) await routeSegmentsBatch(todo);
  else pushHistory();

  const bits = [`${trackpoints.length} pontos`];
  if (appliedParams) bits.push('parâmetros do arquivo aplicados');
  if (savedUserWaypoints) bits.push('waypoints originais restaurados');
  announceStashedDraft(`GPX carregado · ${bits.join(' · ')}`, stashed);
}

// ─── Acessibilidade centralizada dos modais ─────────────────────────────────
// Todos os modais são `<div class="modal" hidden>`. Em vez de reescrever as ~12
// funções open/close, um MutationObserver no atributo `hidden` de cada modal
// aplica a semântica de diálogo + gestão de foco quando ele abre/fecha:
//   • role="dialog" / aria-modal / aria-labelledby (do <h2>/<h3> do cabeçalho);
//   • guarda e devolve o foco (volta pro elemento que abriu o modal);
//   • foca o 1º controle ao abrir e prende o Tab dentro do modal (focus trap);
//   • inerta o fundo (topbar/mapa/sidebar) enquanto há modal aberto;
//   • trava o scroll do body e desliga o zoom-por-scroll do Leaflet.
// ESC fecha o modal do topo clicando no seu `.close` (reaproveita a limpeza das
// funções close* existentes; idempotente com os listeners já presentes). Modais
// com <iframe> (Enviar/Cadastrar/Censo) não recebem focus trap — o foco entra no
// documento filho e não dá pra gerenciar daqui.
let _syncModalBackdrop = null;   // setupModalA11y expõe o seu syncBackdrop aqui
// ─── Folhas do celular: puxar a alça pra baixo fecha ────────────────────────
// Toda folha do toque (modais, Passeios, Camadas) tem uma alça no topo — e
// alça que não se puxa é mentira. O gesto começa na faixa do topo da folha
// (fora de botões) com o conteúdo rolado até o início; soltar depois de
// SHEET_CLOSE_DY (ou num puxão rápido) fecha pelo MESMO caminho do ✕ (a
// bolinha .close-dot — os formulários seguem perguntando antes de fechar).
// Eventos de toque, não de ponteiro: com o pan nativo o navegador cancela os
// pointermove; aqui o touchmove é não-passivo e segura o gesto.
(function setupSheetDrag() {
  const HANDLE_ZONE_PX = 44;
  const SHEET_CLOSE_DY = 96;
  let drag = null;
  const sheetOf = (t) => t?.closest?.('.modal > .modal-content:not(.maximized), #sidebar, .layer-panel');
  document.addEventListener('touchstart', (e) => {
    drag = null;
    if (e.touches.length !== 1 || !isMobileViewport()) return;
    const sheet = sheetOf(e.target);
    if (!sheet || sheet.scrollTop > 0) return;
    const y = e.touches[0].clientY;
    if (y - sheet.getBoundingClientRect().top > HANDLE_ZONE_PX) return;
    if (e.target.closest('button, a, input, select, textarea, summary, [role="button"]')) return;
    drag = { sheet, y0: y, t0: performance.now(), dy: 0, moved: false };
  // Na captura: o painel de Camadas é um controle do Leaflet, que segura o
  // touchstart ali (disableClickPropagation) — borbulhando ele nunca chega.
  }, { passive: true, capture: true });
  document.addEventListener('touchmove', (e) => {
    if (!drag) return;
    if (e.touches.length !== 1) { settle(false); return; }
    drag.dy = e.touches[0].clientY - drag.y0;
    if (drag.dy <= 0) { if (drag.moved) drag.sheet.style.transform = 'translateY(0px)'; return; }
    if (e.cancelable) e.preventDefault();
    drag.moved = true;
    drag.sheet.style.transition = 'none';
    drag.sheet.style.transform = `translateY(${drag.dy}px)`;
  }, { passive: false, capture: true });
  function settle(close) {
    const d = drag;
    drag = null;
    if (!d || !d.moved) return;
    const { sheet } = d;
    const clear = () => { sheet.style.transition = ''; sheet.style.transform = ''; };
    if (!close) {
      sheet.style.transition = 'transform 160ms ease-out';
      sheet.style.transform = 'translateY(0px)';
      setTimeout(clear, 180);
      return;
    }
    const dot = sheet.querySelector(':scope > .close-dot');
    const modal = sheet.closest('.modal');
    if (dot) dot.click();
    else if (modal) { const fn = _modalClosers.get(modal); if (fn) fn(); else modal.click(); }
    // Fechou: solta o estilo (a classe da folha fechada assume). Um formulário
    // que perguntou e ficou aberto volta pro lugar.
    setTimeout(clear, 0);
  }
  const onEnd = () => {
    if (!drag) return;
    const dt = Math.max(1, performance.now() - drag.t0);
    settle(drag.dy > SHEET_CLOSE_DY || (drag.dy > 36 && drag.dy / dt > 0.6));
  };
  document.addEventListener('touchend', onEnd, { passive: true, capture: true });
  document.addEventListener('touchcancel', () => settle(false), { passive: true, capture: true });
})();

(function setupModalA11y() {
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), ' +
    'select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
  const openStack = [];        // modais abertos, na ordem de abertura
  let returnFocusEl = null;    // pra onde devolver o foco quando tudo fechar
  let inerted = [];            // elementos de fundo inertados

  const focusablesIn = (root) => Array.from(root.querySelectorAll(FOCUSABLE))
    .filter((el) => el.offsetParent !== null || el === document.activeElement);

  const bgEls = () => Array.from(document.body.children).filter((el) =>
    !el.classList.contains('modal') &&
    !el.classList.contains('photo-nav-arrow') &&   // setas de navegação de foto ficam ativas sobre o preview
    !el.classList.contains('creditos-dialog') &&   // a recarga (<dialog> nativo) abre POR CIMA de uma folha: inerte, ninguém digitava o Pix
    el.id !== 'toast' && el.id !== 'route-tooltip' &&
    el.tagName !== 'SCRIPT' && el.tagName !== 'TEMPLATE');

  // Foca já e de novo num macrotask — não via rAF: requestAnimationFrame não
  // dispara de forma confiável em aba sem pintura (headless/segundo plano), e o
  // foco não pode depender de um frame de pintura.
  const focusSoon = (el) => {
    if (!el || typeof el.focus !== 'function') return;
    const go = () => { try { el.focus({ preventScroll: true }); } catch (_) {} };
    go(); setTimeout(go, 0);
  };

  // Ao abrir, foca o CABEÇALHO do diálogo (ou o autofocus/conteúdo), não o 1º
  // controle interativo — é o padrão WAI-ARIA (o leitor de tela anuncia o título
  // do diálogo) e evita o caso em que o 1º focável é um <a>: no macOS, com
  // "navegação por teclado" desligada (padrão), o Chrome NÃO foca <a> via
  // .focus() — só controles de formulário. Damos tabindex=-1 ao alvo (fica fora
  // da ordem de Tab, mas focável por código). Recalcula a cada tentativa porque
  // o layout do bottom-sheet pode não estar pronto no microtask do observer.
  const focusModalSoon = (modal) => {
    const pick = () => {
      const t = modal.querySelector('[autofocus]') ||
        modal.querySelector('.modal-content header h2, .modal-content h2, .modal-content h3, h2, h3') ||
        modal.querySelector('.modal-content') || modal;
      if (t !== modal && t.tabIndex < 0 && !t.hasAttribute('tabindex')) t.setAttribute('tabindex', '-1');
      try { t.focus({ preventScroll: true }); } catch (_) {}
    };
    pick(); setTimeout(pick, 0); setTimeout(pick, 80);
  };

  // Dica de rolagem nas folhas do celular: o iOS esconde a barra de rolagem até
  // a pessoa rolar, e o corte da folha (40–70vh) costuma cair ENTRE dois botões
  // — o ☰ Ações parecia completo sem Ajustes/Ajuda. `.has-more` liga um
  // "mais ↓" grudado no pé da folha (CSS, só ≤760px) enquanto há conteúdo
  // abaixo. Folhas de iframe não rolam por fora — ficam de fora.
  const updateCue = (c) => {
    c.classList.toggle('has-more', c.scrollHeight - c.scrollTop - c.clientHeight > 8);
  };
  const cueRO = window.ResizeObserver
    ? new ResizeObserver((entries) => { for (const en of entries) updateCue(en.target); })
    : null;
  const wireScrollCue = (modal) => {
    const c = modal.querySelector(':scope > .modal-content');
    if (!c || c.classList.contains('upload-modal-content')) return;
    if (!c._cueScroll) {
      c._cueScroll = true;
      c.addEventListener('scroll', () => updateCue(c), { passive: true });
    }
    cueRO?.observe(c);   // a folha cresce até o teto enquanto o conteúdo chega
    updateCue(c);
    setTimeout(() => updateCue(c), 350);
  };

  function onShown(modal) {
    if (openStack.includes(modal)) return;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    const heading = modal.querySelector('.modal-content header h2, .modal-content h2, .modal-content h3, h2, h3');
    if (heading) {
      if (!heading.id) heading.id = (modal.id || 'modal') + '-title';
      modal.setAttribute('aria-labelledby', heading.id);
    }
    if (openStack.length === 0) returnFocusEl = document.activeElement;
    openStack.push(modal);
    syncBackdrop();
    focusModalSoon(modal);
    wireScrollCue(modal);
  }

  // A folha do passeio ANCORADA (desktop, body.ride-docked) não é um diálogo
  // modal: fica ao lado do mapa, que segue vivo. Ela entra na pilha (Esc a
  // fecha, o foco vai pro título) mas não torna o fundo inerte nem prende o Tab.
  const isBlocking = (m) =>
    !(m.id === 'route-modal' && document.body.classList.contains('ride-docked'));
  function syncBackdrop() {
    const blocked = openStack.some(isBlocking);
    const isOn = document.body.classList.contains('modal-open');
    if (blocked && !isOn) {
      document.body.classList.add('modal-open');
      try { map.scrollWheelZoom.disable(); } catch (_) {}
      // Só o que ainda NÃO estava inerte — e é só isso que volta no fim: a
      // sidebar fechada no celular é inerte por conta própria (syncSheetsInert)
      // e não pode "reviver" quando o modal fecha.
      inerted = bgEls().filter((el) => !el.inert);
      inerted.forEach((el) => { el.inert = true; });
    } else if (!blocked && isOn) {
      document.body.classList.remove('modal-open');
      try { map.scrollWheelZoom.enable(); } catch (_) {}
      inerted.forEach((el) => { el.inert = false; });
      inerted = [];
    }
  }
  _syncModalBackdrop = syncBackdrop;

  function onHidden(modal) {
    const c = modal.querySelector(':scope > .modal-content');
    if (c) cueRO?.unobserve(c);
    const i = openStack.indexOf(modal);
    if (i === -1) return;
    openStack.splice(i, 1);
    syncBackdrop();
    if (openStack.length === 0) {
      const el = returnFocusEl;
      returnFocusEl = null;
      if (el && document.contains(el)) focusSoon(el);
    } else {
      // Modal aninhado fechou (ex.: QR sobre Salvar): devolve o foco pro modal
      // que ficou por baixo em vez de largar no <body> — num controle de
      // conteúdo, não nas bolinhas de fechar/maximizar (agora as 1ªs da folha).
      const top = openStack[openStack.length - 1];
      const f = focusablesIn(top);
      focusSoon(f.find((el) => !el.matches('.close, .close-dot, .maximize-dot')) || f[0]);
    }
  }

  function watch(modal) {
    if (!modal._a11yWatched) {
      modal._a11yWatched = true;
      new MutationObserver(() => {
        if (!modal.hidden && modal.isConnected) onShown(modal); else onHidden(modal);
      }).observe(modal, { attributes: true, attributeFilter: ['hidden'] });
    }
    if (!modal.hidden) onShown(modal);   // raro: modal já aberto no boot
  }

  document.querySelectorAll('.modal').forEach(watch);
  // Modais criados em runtime (ex.: photo-fallback) também entram no esquema.
  // E um modal ABERTO removido do DOM (remove() sem hidden=true antes) conta
  // como fechado — senão ficava na pilha e o fundo inteiro seguia inerte (o app
  // "congelava" até recarregar; era o que o editor de Listas fazia).
  new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType === 1 && n.classList && n.classList.contains('modal')) watch(n);
      }
      for (const n of m.removedNodes) {
        // isConnected: um modal só MOVIDO (reanexado) segue aberto.
        if (n.nodeType === 1 && n.classList && n.classList.contains('modal') && !n.isConnected) onHidden(n);
      }
    }
  }).observe(document.body, { childList: true });

  // Focus trap: prende o Tab no modal do topo (exceto modais com <iframe>, onde
  // o foco vai pro documento filho). Capture pra rodar antes de outros handlers.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || openStack.length === 0) return;
    const modal = openStack[openStack.length - 1];
    if (modal.querySelector('iframe') || !isBlocking(modal)) return;
    const f = focusablesIn(modal);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    const active = document.activeElement;
    if (!modal.contains(active)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
  }, true);

  // ESC fecha SÓ o modal do topo: pelo fechador registrado (_modalClosers — os
  // forms perguntam antes se há pendência), senão pelo seu `.close`, senão
  // escondendo. É o ÚNICO Esc de modal do app — modal novo não precisa de
  // listener próprio (os antigos fechavam o seu e, como este rodava depois,
  // ele fechava também o de baixo: Esc no QR aberto do Salvar fechava os dois).
  // O guard do modo de edição (ver onMapClickInDrawing) já ignora ESC quando há
  // `.modal:not([hidden])`. Um listener que já tratou o Esc marca
  // preventDefault — aí este não fecha por cima.
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    // O do topo é o ÚLTIMO ABERTO (openStack), não o último no HTML: o
    // #qr-modal vem antes do #save-modal no DOM e fica por cima via z-index.
    const modal = openStack[openStack.length - 1];
    if (!modal) return;
    const closer = _modalClosers.get(modal);
    if (closer) { e.preventDefault(); closer(); return; }
    const btn = modal.querySelector('.close');
    if (btn) { e.preventDefault(); btn.click(); } else { modal.hidden = true; }
  });
})();

// ─── Tela de boas-vindas ─────────────────────────────────────────────────────
// Pergunta o que a pessoa veio fazer (como o busao.bicisampa.info) e arruma o
// mapa pra isso. Abre a cada visita enquanto "Mostrar esta tela novamente"
// (settings.welcome.everyVisit) estiver marcado; NÃO abre com deep link
// (_bootHasDeepLink — o link já diz o que a pessoa quer), no reload/descarte da
// MESMA aba (a sessão já foi recebida — ver SESSION_STATE_KEY) nem com
// `?welcome=0` (automação/testes). Reabre pelo logo da barra de cima
// (#title-home) e por Ajustes › Padrões do mapa.
//
// Intenções:
//   trace   → editor num traçado NOVO, em "Menor energia pelo viário";
//   tour    → liga "Pessoas ao vivo", destaca e enquadra o passeio vigente
//             (currentTourRoute: ±12 h do horário dele; fora disso não há —
//             a vista fica onde está) e, num 2º passo, pergunta se a pessoa
//             quer transmitir a própria posição (opt-in, pelo modal de sempre);
//   parking → liga Bicicletários, Paraciclos e Onde comer;
//   none    → não mexe em nada: o mapa abre como estava.
// trace/tour/parking ligam também as camadas de WELCOME_PRESETS e UM relevo a
// 50 % (applyWelcomeTopo): a "Topografia Colorida Grande Sampa" SEMPRE que o
// lugar em foco está dentro da cobertura dela — a localização (com "Ir para
// minha localização"), o centro da rota do passeio vigente ou, sem nenhum dos
// dois, o centro de onde o mapa está olhando; só fora dela entra o "Relevo
// Colorido Câmera Topográfica" em modo auto, que cobre qualquer lugar.
// O preset é EXCLUSIVO (como o do busão): só as camadas da intenção ficam
// ligadas; as outras do painel saem (ver WELCOME_PRESET_KEEP pras exceções).
// Tudo passa pelos checkboxes/sliders do painel de camadas, então persiste
// como um clique — o "sem intenção" da próxima visita reabre com o que ficou.

// Cobertura dos tiles rmsampa-v2: um retângulo cheio (conferido tile a tile no
// z12: 221 de 221; bordas medidas no z14). É a camada da casa — vale pra
// qualquer ponto DENTRO do retângulo, sem folga: até a v448 só valia o miolo
// (15 % de folga) e só com a localização em mãos, e quase toda abertura caía
// na Câmera Topográfica. Re-medir se o rmsampa for re-renderizado.
const RMSAMPA_EXTENT = { west: -47.20, south: -24.11, east: -45.77, north: -23.08 };
function inRmsampa(latlng) {
  if (!latlng) return false;
  const e = RMSAMPA_EXTENT;
  return latlng.lng >= e.west && latlng.lng <= e.east
    && latlng.lat >= e.south && latlng.lat <= e.north;
}

const WELCOME_TOPO_PCT = 50;
// Viário OSM + OpenStreetMap. "Morros e Águas" (osm-overpass) saiu daqui na
// v450 por decisão do coletivo — e, como o preset é exclusivo, as três
// intenções a DESLIGAM.
const WELCOME_BASE_LAYERS = ['osm-viario', 'osm'];
// O preset é EXCLUSIVO, como o do busão: ficam ligadas SÓ as camadas da
// intenção (estas + o relevo escolhido) e todas as outras do painel saem.
const WELCOME_PRESETS = {
  trace:   [...WELCOME_BASE_LAYERS],
  tour:    [...WELCOME_BASE_LAYERS, 'live-people'],
  parking: [...WELCOME_BASE_LAYERS, 'bicicletarios', 'paraciclos', 'onde-comer'],
};
// As cenas do painel de camadas: as três intenções acima + duas que só o
// painel oferece. "Passeios" é o mapa do acervo (rotas do censo, fotos, quem
// está ao vivo); "Relevo" é a topografia inteira com os rios e os divisores.
const SCENE_LAYERS = {
  ...WELCOME_PRESETS,
  rides:  ['osm', 'routes', 'photos', 'live-people'],
  relief: ['osm-overpass'],
};
const SCENE_TOPO_PCT = { relief: 100 };   // as outras: WELCOME_TOPO_PCT
// Fora do preset — não são camadas do MAPA: a "Rota destacada" só existe
// enquanto há destaque (o passeio vigente é desenhado nela), e "Vídeo animado"
// / "Loop de áudio" são as chaves de reprodução da Animação.
const WELCOME_PRESET_KEEP = new Set(['route-highlight', 'clips-ghost', 'audio-loop']);
const WELCOME_GOTO_ZOOM = 15;          // rua a rua; paraciclos aparecem a partir do 14
const WELCOME_LOCATE_WAIT_MS = 8000;   // espera pelo 1º fix antes de escolher o relevo
const WELCOME_ROUTES_WAIT_MS = 15000;

// Liga/desliga e ajusta a opacidade pelo PAINEL (mesmo caminho de um clique:
// show/hide da camada + persistência). Só dispara quando muda.
function setLayerOn(id, on) {
  const cb = document.querySelector(`.layer-panel .layer-row[data-id="${CSS.escape(id)}"] input[type="checkbox"]`);
  if (!cb || cb.checked === !!on) return;
  cb.checked = !!on;
  cb.dispatchEvent(new Event('change', { bubbles: true }));
}
function setLayerPct(id, pct) {
  const slider = document.querySelector(`.layer-panel input.opacity-slider[data-id="${CSS.escape(id)}"]`);
  if (!slider || Number(slider.value) === pct) return;
  slider.value = String(pct);
  slider.dispatchEvent(new Event('input', { bubbles: true }));
}

// UM relevo a 50 %: rmsampa (Grande Sampa) ou a Câmera Topográfica em modo
// auto — min/max de elevação e declividade máxima voltam a `null`, e a faixa
// passa a sair da área visível (ver "Auto que segue a tela").
function applyWelcomeTopo(useRmsampa, pct = WELCOME_TOPO_PCT) {
  const on = useRmsampa ? 'rmsampa' : 'camera-topo';
  const off = useRmsampa ? 'camera-topo' : 'rmsampa';
  if (!useRmsampa) {
    const c = settings.cameraTopo;
    if (c.minElev != null || c.maxElev != null || c.maxSlope != null) {
      c.minElev = null; c.maxElev = null; c.maxSlope = null;
      saveSettings();
      refreshCameraTopo();
    }
  }
  setLayerOn(off, false);
  setLayerPct(on, pct);
  setLayerOn(on, true);
}
// ── Cena ativa: o chip no mapa que desfaz ───────────────────────────────────
// Uma cena (as intenções da tela de início e as do painel de camadas) troca o
// conjunto de camadas ligadas — e a pessoa não tinha como voltar ao mapa que
// tinha montado. Antes de aplicar guardamos um retrato das camadas; um chip no
// alto do mapa ("Bicicletários ✕") o devolve. O retrato vai pra sessão da aba:
// o chip sobrevive a um reload/descarte.
const SCENE_LABELS = { trace: 'Traçar', tour: 'Passeio de agora', parking: 'Onde deixar a bike', rides: 'Passeios', relief: 'Relevo' };
let _sceneActive = null;   // { label, prev: { on: {id: bool}, pct: {id: n}, cam } }
function snapshotLayers() {
  const on = {};
  for (const l of [...BASE_LAYERS, ...OVERLAY_LAYERS]) {
    const cb = document.querySelector(`.layer-panel .layer-row[data-id="${CSS.escape(l.id)}"] input[type="checkbox"]`);
    if (cb) on[l.id] = cb.checked;
  }
  const pct = {};
  for (const id of ['rmsampa', 'camera-topo']) {
    const sl = document.querySelector(`.layer-panel input.opacity-slider[data-id="${CSS.escape(id)}"]`);
    if (sl) pct[id] = Number(sl.value);
  }
  const c = settings.cameraTopo || {};
  return { on, pct, cam: { minElev: c.minElev ?? null, maxElev: c.maxElev ?? null, maxSlope: c.maxSlope ?? null } };
}
function beginScene(key) {
  // Cena sobre cena: o retrato que vale é o de ANTES da primeira.
  const prev = _sceneActive?.prev || snapshotLayers();
  _sceneActive = { key, label: SCENE_LABELS[key] || key, prev };
  saveSessionState({ scene: _sceneActive });
  renderSceneChip();
}
function endScene({ restore = true } = {}) {
  const sc = _sceneActive;
  _sceneActive = null;
  saveSessionState({ scene: null });
  renderSceneChip();
  if (!sc || !restore) return;
  const { on, pct, cam } = sc.prev;
  const c = settings.cameraTopo;
  if (c && cam && (c.minElev !== cam.minElev || c.maxElev !== cam.maxElev || c.maxSlope !== cam.maxSlope)) {
    c.minElev = cam.minElev; c.maxElev = cam.maxElev; c.maxSlope = cam.maxSlope;
    saveSettings();
    refreshCameraTopo();
  }
  for (const [id, v] of Object.entries(pct || {})) setLayerPct(id, v);
  // Primeiro sai o que a cena ligou, depois volta o que estava.
  for (const [id, v] of Object.entries(on || {})) if (!v) setLayerOn(id, false);
  for (const [id, v] of Object.entries(on || {})) if (v) setLayerOn(id, true);
  showToast('Camadas de volta como estavam.');
}
function renderSceneChip() {
  let chip = document.getElementById('scene-chip');
  if (!_sceneActive) { chip?.remove(); document.dispatchEvent(new CustomEvent('phidro:scene')); return; }
  if (!chip) {
    chip = document.createElement('div');
    chip.id = 'scene-chip';
    chip.className = 'map-chip scene-chip';
    chip.setAttribute('role', 'status');
    // Dentro do #map: sem isto o toque viraria clique no mapa (um ponto novo,
    // no editor de traçado).
    L.DomEvent.disableClickPropagation(chip);
    L.DomEvent.disableScrollPropagation(chip);
    chip.addEventListener('click', (e) => { if (e.target.closest('button')) endScene(); });
    document.getElementById('map').appendChild(chip);
  }
  chip.innerHTML = `<span>${escapeHtml(_sceneActive.label)}</span>` +
    `<button type="button" aria-label="Voltar às camadas de antes" title="Voltar às camadas de antes">${uiIcon('close')}</button>`;
  document.dispatchEvent(new CustomEvent('phidro:scene'));
}

// Cena pelo painel de camadas: tocar na cena ativa a desfaz.
function applyScene(key) {
  if (_sceneActive?.key === key) { endScene(); return; }
  applyWelcomePreset(key, inRmsampa(map.getCenter()));
}
function applyWelcomePreset(intent, useRmsampa) {
  const on = SCENE_LAYERS[intent];
  if (!on) return;
  beginScene(intent);
  const keep = new Set([...on, useRmsampa ? 'rmsampa' : 'camera-topo', ...WELCOME_PRESET_KEEP]);
  // Primeiro sai o que não é da intenção (fotos, rotas do censo, mapas
  // históricos…), depois entra o que é.
  for (const l of [...BASE_LAYERS, ...OVERLAY_LAYERS]) {
    if (!keep.has(l.id)) setLayerOn(l.id, false);
  }
  applyWelcomeTopo(useRmsampa, SCENE_TOPO_PCT[intent] ?? WELCOME_TOPO_PCT);
  for (const id of on) setLayerOn(id, true);
}

// O passeio VIGENTE (definição do coletivo): o que começa em até 12 h ou
// começou há até 12 h — horário do passeio − 12 h < agora < horário + 12 h.
// Se mais de um cabe na janela, o mais perto de agora. Fora dela NÃO há
// passeio vigente (nada de cair no próximo ou no último). Só entre os que têm
// rota (passeio sem rota não está em `routes`). Devolve { key, r } ou null.
const TOUR_CURRENT_WINDOW_MS = 12 * 3600 * 1000;
function currentTourRoute(now = Date.now()) {
  let best = null;
  for (const [key, r] of routes) {
    if (!r.bounds || !Number.isFinite(r.dateMs)) continue;
    const gap = Math.abs(r.dateMs - now);
    if (gap < TOUR_CURRENT_WINDOW_MS && (!best || gap < best.gap)) best = { key, r, gap };
  }
  return best;
}

// O 2º cartão da tela de início acompanha o calendário. Com um passeio VIGENTE
// (currentTourRoute, ±12 h) ele é a intenção 'tour' de sempre; fora da janela
// não há passeio vigente — aí o cartão é OUTRO: abre a folha do próximo passeio
// marcado ou, sem nenhum à frente, a do último. Sem rotas carregadas, abre a
// lista. Devolve { kind: 'tour'|'next'|'last', key, r } ou null.
function welcomeRide(now = Date.now()) {
  const cur = currentTourRoute(now);
  if (cur) return { kind: 'tour', key: cur.key, r: cur.r };
  let next = null, last = null;
  for (const [key, r] of routes) {
    if (!Number.isFinite(r.dateMs)) continue;
    if (r.dateMs > now) { if (!next || r.dateMs < next.r.dateMs) next = { key, r }; }
    else if (!last || r.dateMs > last.r.dateMs) last = { key, r };
  }
  if (next) return { kind: 'next', ...next };
  if (last) return { kind: 'last', ...last };
  return null;
}
// "PH 122 está rolando agora" / "é hoje, 20h" / "é amanhã, 8h" / "foi hoje".
function rideNowWords(r, now = Date.now()) {
  const p = dateParts(r.dateMs), n = dateParts(now);
  const dayOf = (q) => Date.UTC(q.y, q.mo - 1, q.d) / DAY_MS;
  const diff = dayOf(p) - dayOf(n);
  const timed = !(p.h === 0 && p.mi === 0);   // meia-noite = só o dia é conhecido
  const day = diff === 0 ? 'hoje' : diff === 1 ? 'amanhã' : diff === -1 ? 'ontem' : fmtDateShort(r.dateMs, { time: false, year: false });
  if (timed && now >= r.dateMs && now - r.dateMs <= 5 * 3600 * 1000) return 'está rolando agora';
  if (now < r.dateMs || (!timed && diff >= 0)) return `é ${day}${timed ? `, ${fmtHour(p)}` : ''}`;
  return `foi ${day}`;
}
function renderWelcomeRide() {
  const btn = document.getElementById('welcome-ride');
  if (!btn) return;
  const title = document.getElementById('welcome-ride-title');
  const sub = document.getElementById('welcome-ride-sub');
  const w = welcomeRide();
  if (!w) {
    btn.dataset.intent = 'rides';
    delete btn.dataset.key;
    title.textContent = 'Passeios do coletivo';
    sub.textContent = 'A lista de todos os pedais';
    return;
  }
  const e = w.r.entry;
  const code = formatNumbers(e);
  btn.dataset.key = w.key;
  // Ao vivo só com passeio vigente; fora dele o cartão é do calendário.
  const svg = btn.querySelector('svg');
  if (svg) {
    svg.outerHTML = w.kind === 'tour' ? uiIcon('live') : uiIcon('rides');
    btn.querySelector('svg')?.classList.add('icon-lg');
  }
  if (w.kind === 'tour') {
    btn.dataset.intent = 'tour';
    title.textContent = `${code || rideName(e)} ${rideNowWords(w.r)}`;
    sub.textContent = `${code ? `${rideName(e)} — ` : ''}ver a rota e quem está no mapa ao vivo`;
  } else {
    btn.dataset.intent = 'ride';
    title.textContent = `${w.kind === 'next' ? 'Próximo passeio' : 'Último passeio'}: ${code || rideName(e)}`;
    sub.textContent = `${code ? `${rideName(e)} · ` : ''}${fmtDateShort(w.r.dateMs, { year: false })}`;
  }
}
// A conta do coletivo numa linha: o mesmo que o Censo soma.
function renderWelcomeTotals() {
  const el = document.getElementById('welcome-totals');
  if (!el) return;
  const t = rideTotals;
  if (!t || !t.tours) { el.hidden = true; return; }
  const n = (v) => Math.round(v).toLocaleString('pt-BR');
  el.innerHTML = [
    `<b class="data">${n(t.tours)}</b> passeios`,
    t.attendances ? `<b class="data">${n(t.attendances)}</b> participações` : '',
    t.kj ? `<b class="data">${n(t.kj)}</b> kJ juntos` : '',
  ].filter(Boolean).join(' · ');
  el.hidden = false;
}
document.addEventListener('phidro:ride-stats', renderWelcomeTotals);

// Liga o "Mostrar minha localização" (o ponto azul) e devolve o 1º fix como
// { latlng } — ou { denied: true } se a pessoa negou a permissão, ou {} sem
// geolocalização. Tem que ser chamada DENTRO do toque: é o gesto que autoriza
// o pedido.
function welcomeLocate() {
  if (!locateControl) return Promise.resolve({});
  const live = locateControl._active ? locateControl._event?.latlng : null;
  if (live) return Promise.resolve({ latlng: live });
  return new Promise((resolve) => {
    const finish = (v) => {
      map.off('locationfound', onFound);
      map.off('locationerror', onErr);
      resolve(v);
    };
    const onFound = (e) => finish({ latlng: e.latlng });
    // Só a permissão negada encerra; "sem fix por enquanto" (code 2/3) segue tentando.
    const onErr = (e) => { if (e.code === 1) finish({ denied: true }); };
    map.on('locationfound', onFound);
    map.on('locationerror', onErr);
    try { locateControl.start(); } catch (_) { finish({}); }
  });
}
const welcomeSleep = (ms, value) => new Promise((resolve) => setTimeout(() => resolve(value), ms));

// Permissão de localização negada com "Levar o mapa até onde eu estou" ligada
// (ela nasce ligada): a chave se desliga — senão o aviso voltaria em toda
// visita — e uma faixa diz onde liberar. Em faixa, porque o toast do controle
// é coberto na hora pelos toasts de carga das camadas.
function welcomeGeoDenied() {
  setWelcomeSetting('gotoLocation', false);
  welcomeNotice('welcome-geo', {
    text: `${geoDeniedHelp()} Por isso desliguei “Levar o mapa até onde eu estou” na tela de início.`,
    action: 'Entendi', onAction: () => {},
  });
}

async function runWelcomeIntent(intent) {
  // "Levar o mapa até onde eu estou" não vale pro passeio vigente (a vista é a rota).
  const goto = intent !== 'tour' && !!settings.welcome?.gotoLocation;
  const locating = goto ? welcomeLocate() : null;   // síncrono, ainda dentro do toque
  // Resposta que chega DEPOIS da espera (o pedido de permissão do navegador
  // fica aberto o tempo que a pessoa levar): com fix o mapa voa pra lá — e,
  // nas intenções que escolhem relevo, ele acompanha o lugar novo (o que foi
  // escolhido antes valia pra vista de abertura); negada, o aviso.
  const flyWhenFound = (res) => {
    if (res?.denied) { welcomeGeoDenied(); return; }
    if (!res?.latlng) return;
    map.flyTo(res.latlng, Math.max(map.getZoom(), WELCOME_GOTO_ZOOM));
    if (intent !== 'none') applyWelcomeTopo(inRmsampa(res.latlng));
  };
  if (intent === 'none') {
    locating?.then(flyWhenFound);
    return;
  }

  // 1) Onde o mapa vai olhar — ANTES de ligar camadas (o Viário consulta a
  //    vista: não vale buscar a de abertura pra jogar fora).
  let focus = null;       // ponto que decide o relevo
  let tour = null;
  let geoDenied = false;
  if (goto) {
    showToast('Buscando sua localização…', WELCOME_LOCATE_WAIT_MS);
    const res = await Promise.race([locating, welcomeSleep(WELCOME_LOCATE_WAIT_MS, null)]);
    if (res?.latlng) {
      map.setView(res.latlng, Math.max(map.getZoom(), WELCOME_GOTO_ZOOM), { animate: false });
      focus = res.latlng;
    } else if (res?.denied) {
      geoDenied = true;
    } else if (res === null) {
      // O GPS ainda não respondeu: segue com a vista que há e voa pra lá
      // quando o fix chegar (flyWhenFound reescolhe o relevo).
      showToast('Ainda sem sinal de GPS — o mapa vai até você quando ele chegar.', 5000);
      locating.then(flyWhenFound);
    }
  }
  if (intent === 'tour') {
    await Promise.race([routesReady, welcomeSleep(WELCOME_ROUTES_WAIT_MS)]);
    tour = currentTourRoute();
    if (tour) {
      map.fitBounds(tour.r.bounds, { padding: [40, 40], animate: false });
      focus = tour.r.bounds.getCenter();
    }
  } else if (intent === 'trace') {
    // enterDrawingMode esmaece/desarma as rotas que já estão no mapa — espera
    // elas chegarem (sem travar o editor se a rede estiver fora).
    await Promise.race([routesReady, welcomeSleep(4000)]);
  }

  // 2) Camadas da intenção + o relevo do lugar em foco. Sem localização nem
  //    rota, o foco é o centro de onde o mapa está olhando.
  applyWelcomePreset(intent, inRmsampa(focus || map.getCenter()));
  // Permissão de localização negada: onde liberar — em faixa, porque o toast
  // do controle é coberto na hora pelos toasts de carga das camadas.
  if (geoDenied) welcomeGeoDenied();

  // 3) O que é só da intenção.
  if (intent === 'trace') {
    const stashed = prepareEditorReplace();   // editor num traçado NOVO; o rascunho fica guardado
    if (previewMode) exitPreviewMode();
    for (const t of trackpoints) map.removeLayer(t.marker);
    trackpoints = [];
    pendingRouteSeq++;
    currentSavedRouteId = null;
    defaultSaveName = '';
    setTraceRoutingMode(ROUTE_TO_DEFAULT_MODE);
    redrawAndMetrics();
    updateTraceControls();
    // Avisos em FAIXA (showActionToast), não no toast comum: ligar o Viário
    // dispara os toasts de carga dele logo em seguida, que cobririam o aviso
    // na hora.
    if (stashed) {
      welcomeNotice('welcome-draft', {
        text: `Traçado novo — seu rascunho anterior (${stashed.wp.length} pontos${stashed.n ? ` · ${stashed.n}` : ''}) ficou guardado.`,
        action: '↺ Restaurar',
        onAction: restorePrevDraft,
      });
    } else {
    }
  } else if (intent === 'tour') {
    if (tour) {
      addRouteHighlight(tour.key);
      const e = tour.r.entry;
      const code = formatNumbers(e);
      welcomeNotice('welcome-tour', {
        text: `${code || rideName(e)} ${rideNowWords(tour.r)}${code ? ` — ${rideName(e)}` : ''}`,
        action: 'Abrir passeio',
        onAction: () => openRouteModal(tour.key),
      });
    } else {
      welcomeNotice('welcome-tour', {
        text: 'Nenhum passeio rolando agora. Quem estiver transmitindo aparece no mapa.',
        action: 'Ver os passeios',
        onAction: openRoutesSidebar,
      });
    }
  }
}
// Faixa com ação que some sozinha (ou no toque da ação).
function welcomeNotice(id, { text, action, onAction, ms = 20000 }) {
  showActionToast({ id, text, action, onAction: () => { hideActionToast(id); onAction(); } });
  setTimeout(() => hideActionToast(id), ms);
}

const welcomeModal = document.getElementById('welcome-modal');
const welcomeStepIntent = document.getElementById('welcome-step-intent');
const welcomeStepShare = document.getElementById('welcome-step-share');
const welcomeGoto = document.getElementById('welcome-goto');
const welcomeEvery = document.getElementById('welcome-every');

function openWelcome() {
  if (!welcomeModal) return;
  if (!settings.welcome) settings.welcome = { ...SETTINGS_DEFAULTS.welcome };
  welcomeStepIntent.hidden = false;
  welcomeStepShare.hidden = true;
  welcomeGoto.checked = !!settings.welcome.gotoLocation;
  welcomeEvery.checked = settings.welcome.everyVisit !== false;
  // O cartão do passeio acompanha o calendário; as rotas podem chegar depois
  // de a tela abrir. Os totais saem do catálogo (loadPhotos), sem bloquear.
  renderWelcomeRide();
  routesReady.then(renderWelcomeRide);
  renderWelcomeTotals();
  loadPhotos().catch(() => {});
  closeOtherMobileDialogs('welcome');
  welcomeModal.hidden = false;
  saveSessionState({ welcomed: true });
}
function closeWelcome() {
  if (welcomeModal) welcomeModal.hidden = true;
}
function setWelcomeSetting(key, value) {
  if (!settings.welcome) settings.welcome = { ...SETTINGS_DEFAULTS.welcome };
  settings.welcome[key] = value;
  // Daqui em diante vale o que a pessoa escolheu (ver migrateWelcomeSettings).
  if (key === 'gotoLocation') settings.welcome.gotoLocationChosen = true;
  saveSettings();
  // O espelho em Ajustes › Padrões do mapa.
  const mirror = settingsModal?.querySelector(`[data-setting="welcome.${key}"]`);
  if (mirror) syncSettingsControl(mirror);
}
function startWelcomeIntent(intent, { share = false } = {}) {
  closeWelcome();
  runWelcomeIntent(intent).catch((err) => {
    problemToast('arrumar o mapa', err);
  });
  if (share) openShareNameModal();
}
if (welcomeModal) {
  welcomeGoto.addEventListener('change', () => setWelcomeSetting('gotoLocation', welcomeGoto.checked));
  welcomeEvery.addEventListener('change', () => setWelcomeSetting('everyVisit', welcomeEvery.checked));
  // Fechar sem escolher (fora da folha, bolinha, Esc) = "sem intenção" — menos
  // no 2º passo: ali a intenção (passeio vigente) já foi escolhida, e fechar
  // só responde "agora não" à pergunta de compartilhar.
  const dismissWelcome = () => {
    if (!welcomeStepShare.hidden) startWelcomeIntent('tour');
    else closeWelcome();
  };
  document.getElementById('welcome-close')?.addEventListener('click', dismissWelcome);
  welcomeModal.addEventListener('click', (e) => {
    if (e.target === welcomeModal) { dismissWelcome(); return; }
    const share = e.target.closest('button[data-share]')?.dataset.share;
    if (share) { startWelcomeIntent('tour', { share: share === 'yes' }); return; }
    const choice = e.target.closest('button[data-intent]');
    const intent = choice?.dataset.intent;
    if (!intent) return;
    // Fora da janela do passeio vigente o 2º cartão não arruma o mapa: abre a
    // folha do próximo (ou do último) passeio, ou a lista.
    if (intent === 'ride') { closeWelcome(); openRouteModal(choice.dataset.key); return; }
    if (intent === 'rides') { closeWelcome(); openRoutesSidebar(); return; }
    // Passeio vigente: antes, a pergunta sobre transmitir a própria posição
    // (dispensada pra quem já está transmitindo).
    if (intent === 'tour' && !settings.liveLocation?.enabled) {
      welcomeStepIntent.hidden = true;
      welcomeStepShare.hidden = false;
      welcomeStepShare.querySelector('button[data-share]')?.focus();
      return;
    }
    startWelcomeIntent(intent);
  });
  // ↑/↓ andam entre as opções (o Tab e o Esc são do controlador de modais).
  welcomeModal.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const buttons = [...welcomeModal.querySelectorAll('.welcome-choices button')].filter((b) => b.offsetParent !== null);
    const i = buttons.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    buttons[(i + (e.key === 'ArrowDown' ? 1 : buttons.length - 1)) % buttons.length].focus();
  });
  document.getElementById('welcome-again')?.addEventListener('click', () => {
    closeSettings();
    openWelcome();
  });
  // O logo da barra de cima é o "início": abre a tela a qualquer momento.
  document.getElementById('title-home')?.addEventListener('click', openWelcome);
  // Cena ativa antes de um reload/descarte da aba: o chip volta com ela.
  {
    const sc = readSessionState().scene;
    if (sc?.prev?.on && sc.label) { _sceneActive = sc; renderSceneChip(); }
  }
  const skip = _bootHasDeepLink
    || settings.welcome?.everyVisit === false
    || readSessionState().welcomed
    || new URLSearchParams(location.search).get('welcome') === '0';
  if (!skip) openWelcome();
}

// ── Contagem de uso ─────────────────────────────────────────────────────────
// Uma atividade por vez, a da janela aberta por cima; sem nenhuma, o mapa.
// `parado` = segundos desde o último toque. Com a localização ao vivo ligada, o
// mapa conta como LIVE, e também qualquer janela esquecida aberta (o LIVE não
// tem limite de tempo parado: a pessoa está pedalando). O resto da regra mora em
// lib/atencao-amora.js.
function atividadeAtual(parado) {
  const aberta = (el) => !!el && !el.hidden;
  const { daPagina, PARADO } = window.amoraAtencao;
  let code = 'BROWSE';
  if (aberta(uploadModal) || aberta(tourModal)) code = 'UPLOAD';
  else if (aberta(censoModal)) code = daPagina(censoIframe.contentWindow) || 'CENSO';   // o Censo abre o form de passeio por dentro
  else if (aberta(imagensModal)) code = daPagina(imagensIframe.contentWindow) || 'BROWSE';
  else if (drawingMode || Date.now() - _garminEm < 60000) code = 'PLANROUTE';
  else if (aberta(routeModal) || photoPreviewMarker) code = 'VIEWRIDE';
  if (_liveSharing && (code === 'BROWSE' || parado > (PARADO[code] ?? 60))) code = 'LIVE';
  return code;
}
window.amoraAtencao?.contar(atividadeAtual);

// ── Créditos públicos da Abirutolândia ──────────────────────────────────────
// (O estado, a regra e a lista das travas estão no topo do arquivo.) O
// lib/creditos.js desenha o aviso (.creditos-bar; o lugar dele é do style.css),
// o saldo (no poolBadgeSlot, junto do crédito do mapa) e a recarga por Pix, e
// chama o applyPool quando o nível é conhecido e a cada mudança — inclusive
// quando um Pix é confirmado, que é quando tudo volta.
//
// Faixa com o motivo e o botão da recarga, pra quem toca em algo que está em
// espera: "Créditos da Abirutolândia esgotados: <o quê> volta quando alguém
// recarregar." Uma só (o mesmo id), que some sozinha.
function poolNotice(what, after = '') {
  const bar = showActionToast({
    id: 'pool',
    text: `Créditos da Abirutolândia esgotados: ${what} quando alguém recarregar.${after ? ` ${after}` : ''}`,
    action: 'Recarregar com Pix',
    onAction: () => { hideActionToast('pool'); creditos?.open(); },
  });
  window.Creditos?.link?.(bar);   // "Abirutolândia" leva à página dela
  clearTimeout(_poolNoticeTimer);
  _poolNoticeTimer = setTimeout(() => hideActionToast('pool'), 12000);
}
// Trava dos envios (openUploadModal, openTourModal, "Enviar fotos" da Galeria).
function poolBlocksSending(what = 'o envio de fotos e vídeos volta') {
  if (!poolEmpty) return false;
  poolNotice(what);
  return true;
}
// O FABDEM ficou de fora de uma leitura de altitude (sampleFabdemBatch).
function notePoolElevation() {
  if (_poolElevNoted) return;
  _poolElevNoted = true;
  poolNotice('o relevo mais preciso do traçado volta');
}
function applyPool(level) {
  const empty = level === 'empty';
  document.body.classList.toggle('pool-empty', empty);
  if (empty === poolEmpty) return;   // o boot já tinha decidido pelo último estado visto
  poolEmpty = empty;
  _poolElevNoted = false;
  // Relevo da Câmera Topográfica: sai do mapa, ou volta se a pessoa o tinha ligado.
  if (empty) { if (cameraTopoOn) dropCameraTopo(); } else if (cameraTopoWanted) showCameraTopo();
  // Camadas de FGB: as ligadas limpam o desenho, ou recarregam a vista.
  for (const l of [hidroLayer, cicloinfraLayer, viarioLayer]) l.refresh();
  // Fotos e vídeos à vista: o preview e a Galeria abertos fecham; as bolinhas, o
  // mosaico e a tira do passeio aberto saem ou voltam, conforme o que está ligado.
  if (empty) { if (photosOnHold() && photoPreviewMarker) closePhotoPreview(); closeImagensModal(); }
  applyPhotoVisibility();
  mosaicCtl.applyPool();
  if (_routePhotosEntry) renderRoutePhotos(_routePhotosEntry);
  // Clipes: o vídeo animado (pela suspensão de sempre) e o loop de áudio.
  reconcileGhostSuspension();
  if (empty) { if (audioLoopActive) stopAudioLoop(); } else applyAudioLoopSettings();
  if (!empty) {
    hideActionToast('pool');
    resampleProvisionalElevations();   // altitudes que vieram de uma fonte pior
    showToast('Créditos da Abirutolândia recarregados: está tudo de volta.', 4000, 'done');
    const toast = document.getElementById('toast');
    if (toast) window.Creditos?.link?.(toast);
  }
}
// A recarga é um <dialog> nativo aberto com showModal(): fica por cima de tudo,
// folha aberta inclusive (é de dentro do "+ Novo" que se chega nela pelo aviso).
// Enquanto está aberta o teclado é dela — sem isto o Esc fecharia também a
// folha (ou o Traçar) de baixo e o focus trap dos modais puxaria o Tab pra
// fora. Na janela e na captura: roda antes de todo keydown do documento. O que
// o navegador faz sozinho (fechar no Esc, andar o foco, escrever) não depende
// de listener, e o lib/creditos.js não escuta teclado.
window.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog.creditos-dialog[open]')) e.stopPropagation();
}, true);
document.body.classList.toggle('pool-empty', poolEmpty);
creditos = window.Creditos?.start({ badge: poolBadgeSlot, onLevel: applyPool }) ?? null;
// Pro console e pros testes de navegador (app.js é módulo: nada disto é global).
// Ex.: __phidroCreditos.refresh(true) relê a caixa; .state() é a última leitura.
window.__phidroCreditos = creditos;
