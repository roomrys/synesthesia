# Vendored third-party code

Copied in so the site keeps working with no build step and no network fetches
from other sites. Each folder holds its upstream licence.

| folder | what | upstream | licence | changes |
|---|---|---|---|---|
| `tfjs/` | TensorFlow.js 4.22.0, the single-file ES module build (`dist/tf.fesm.min.js`) | [@tensorflow/tfjs](https://www.npmjs.com/package/@tensorflow/tfjs) | Apache-2.0 | source-map comment removed |
| `basic-pitch/` | Basic Pitch 1.0.1: the model (`model/`), `esm/inference.js` and `esm/toMidi.js` (as `notes.js`) | [@spotify/basic-pitch](https://www.npmjs.com/package/@spotify/basic-pitch) | Apache-2.0 | imports point at `../tfjs/`; `notes.js` drops the MIDI file writer (`generateFileData`, also from `testables`) and its `@tonejs/midi` import; `argRelMax` keeps the first frame of a two-frame plateau (strictly, neither was a peak, so a note whose start reads the same in two frames was lost); source-map comments removed |

Used by `js/extract/extractors/basic-pitch.js`, and only fetched when that extractor is chosen.
