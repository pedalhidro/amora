// Quais vias o "Menor energia pelo viário" deixa de fora, a partir das tags do
// OpenStreetMap. Funções puras (test/road-filter.test.mjs). A MESMA regra vive
// em scripts/build-viario.py (_road_class), que assa o tipo de cada aresta do
// grafo de SP em geo/sampa-viario-vias.bin; as duas passam pelos casos de
// test/road-filter-cases.json — mude-as juntas.
//
// ROAD_FAST — vias rápidas: motorway, trunk e primary, com os acessos (_link),
//   SEM cicloinfra. É a regra do simujaules (lib/road-filter.js de lá): ficam
//   as que têm ciclovia/ciclofaixa/faixa compartilhada ou bicycle=designated
//   (bicycle=yes só diz que é permitido).
// ROAD_FOOT — caminhos a pé: path, footway, steps, bridleway e corridor, menos
//   os sinalizados pra bicicleta (bicycle=designated: boa parte das ciclovias
//   de parque é mapeada assim). Escada fica de fora sempre. Calçadão
//   (pedestrian) e estrada de terra (track) não entram aqui.
// ROAD_CLOSED — vias particulares ou fechadas: access, vehicle ou bicycle =
//   private/no/permit/residents, menos quando a bicicleta é aceita de forma
//   explícita (bicycle=yes/designated/permissive). motor_vehicle=no não conta:
//   é rua sem carro. PORTÕES são pontos do OSM, não vias: só o grafo de SP os
//   conhece (o build-viario.py marca com este tipo as arestas que encostam num
//   portão); nas vias do FGB este tipo é só o acesso da via.

export const ROAD_FAST = 1;
export const ROAD_FOOT = 2;
export const ROAD_CLOSED = 4;
export const ROAD_ALL = ROAD_FAST | ROAD_FOOT | ROAD_CLOSED;

const MAIN = /^(motorway|trunk|primary)(_link)?$/;
const FOOT = new Set(['path', 'footway', 'steps', 'bridleway', 'corridor']);
const LANES = new Set(['lane', 'track', 'opposite_lane', 'opposite_track', 'shared_lane', 'share_busway']);
const CLOSED = new Set(['private', 'no', 'permit', 'residents']);
const BIKE_OK = new Set(['yes', 'designated', 'permissive']);
const CYCLEWAY_KEYS = ['cycleway', 'cycleway:left', 'cycleway:right', 'cycleway:both'];

// Todas as chaves que a regra lê (o GDAL grava "cycleway:left" como "cycleway_left").
export const ROAD_TAG_COLUMNS = [...new Set(['highway', 'bicycle', 'access', 'vehicle', ...CYCLEWAY_KEYS]
  .flatMap((k) => [k, k.replace(':', '_')]))];

// `tag(chave)`: o valor da via, ou null. Devolve a soma dos tipos
// (0 = via comum, ou via sem tipo — uma rede custom sem a coluna passa inteira).
export function roadClass(tag) {
  const get = (k) => tag(k) ?? tag(k.replace(':', '_'));
  // O OSM junta vários valores numa tag com ";".
  const values = (k) => String(get(k) ?? '').split(';').map((v) => v.trim());
  const hw = values('highway');
  const main = hw.some((v) => MAIN.test(v)), foot = hw.some((v) => FOOT.has(v));
  const bike = values('bicycle');
  let c = 0;
  if (!bike.some((v) => BIKE_OK.has(v))
    && [bike, values('vehicle'), values('access')].some((vs) => vs.some((v) => CLOSED.has(v)))) c |= ROAD_CLOSED;
  if (!main && !foot) return c;
  const signed = bike.includes('designated');
  if (main && !signed && !CYCLEWAY_KEYS.some((k) => values(k).some((v) => LANES.has(v)))) c |= ROAD_FAST;
  if (foot && (!signed || hw.includes('steps'))) c |= ROAD_FOOT;
  return c;
}
