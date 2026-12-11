// Worker (módulo) do mosaico de fotos: só o ENCAIXE — ~0,4 s num notebook pras
// ~10 mil mídias de 12/2026, alguns segundos num celular; fora da thread do
// mapa. Atratores e tamanhos chegam prontos (prepareMosaic roda na página, que
// é quem tem as rotas). Sem worker de módulo, lib/mosaic.js roda o mesmo código
// na própria página.
import { layoutMosaic } from './mosaic-layout.js';

self.onmessage = (ev) => {
  const { id, input } = ev.data;
  try {
    const out = layoutMosaic(input);
    self.postMessage({ id, out }, [out.x.buffer, out.y.buffer, out.placed.buffer]);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
