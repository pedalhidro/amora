/*
 * Worker do mosaico de fotos (lib/mosaic.js): baixa o catálogo de mídia
 * (data/images.ttl, o mesmo dump que a galeria lê), parseia o Turtle FORA da
 * thread da página e devolve só o que o mosaico usa de cada mídia.
 *
 * Protocolo: página → {id, url}; worker → {id, media, tours} | {id, error}.
 *   tours — IRIs de passeio citados;
 *   media — [hash, tipo (0 foto, 1 vídeo), lat|null, lng|null,
 *            índice em tours (-1 = sem passeio), miniatura do vídeo|null],
 *           em ordem de hash. Vídeo sem miniatura fica de fora.
 * Script clássico (importScripts) porque o n3.min.js é um script clássico.
 */
'use strict';
importScripts('./n3.min.js');

var PH = 'https://id.pedalhidrografi.co/terms#';
var SCHEMA = 'https://schema.org/';
var RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
var HASH_RE = /^[0-9a-f]{8,32}$/;

function extract(text) {
  var kind = new Map();      // mídia → 0 | 1
  var geoNode = new Map();   // mídia → nó da coordenada
  var lat = new Map(), lng = new Map();
  var tour = new Map(), thumb = new Map();
  return new Promise(function (resolve, reject) {
    new self.N3.Parser().parse(text, function (err, q) {
      if (err) { reject(err); return; }
      if (!q) { resolve(); return; }
      var s = q.subject.value, p = q.predicate.value, o = q.object.value;
      if (p === RDF_TYPE) {
        if (o === PH + 'StillImage') kind.set(s, 0);
        else if (o === PH + 'MotionImage') kind.set(s, 1);
      } else if (p === SCHEMA + 'locationCreated') geoNode.set(s, o);
      else if (p === SCHEMA + 'latitude') lat.set(s, parseFloat(o));
      else if (p === SCHEMA + 'longitude') lng.set(s, parseFloat(o));
      else if (p === PH + 'capturedDuring') tour.set(s, o);
      else if (p === SCHEMA + 'thumbnail') thumb.set(s, o);
    });
  }).then(function () {
    var tours = [], tourIdx = new Map(), media = [], seen = new Set();
    kind.forEach(function (k, iri) {
      var h = iri.slice(iri.lastIndexOf('/') + 1).replace(/^(image_|video_)/, '');
      if (!HASH_RE.test(h) || seen.has(h)) return;
      var t = null;
      if (k === 1) {
        t = thumb.get(iri);
        if (typeof t !== 'string' || !t) return;
      }
      seen.add(h);
      var la = null, ln = null, node = geoNode.get(iri);
      if (node !== undefined && Number.isFinite(lat.get(node)) && Number.isFinite(lng.get(node))) {
        la = lat.get(node); ln = lng.get(node);
        if (Math.abs(la) < 1e-6 && Math.abs(ln) < 1e-6) { la = null; ln = null; }   // GPS 0/0 não é lugar
      }
      var ti = -1, tr = tour.get(iri);
      if (tr) {
        if (!tourIdx.has(tr)) { tourIdx.set(tr, tours.length); tours.push(tr); }
        ti = tourIdx.get(tr);
      }
      media.push([h, k, la, ln, ti, t]);
    });
    media.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    return { media: media, tours: tours };
  });
}

self.onmessage = function (e) {
  var id = e.data && e.data.id;
  fetch(e.data.url)
    .then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.text();
    })
    .then(extract)
    .then(
      function (out) { self.postMessage({ id: id, media: out.media, tours: out.tours }); },
      function (err) { self.postMessage({ id: id, error: String((err && err.message) || err) }); }
    );
};
