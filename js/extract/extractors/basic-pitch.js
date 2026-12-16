// Basic Pitch (Spotify, 2022): a small trained network that finds notes in any
// instrument's audio, several at once. Bittner et al., "A Lightweight
// Instrument-Agnostic Model for Polyphonic Note Transcription and Multipitch
// Estimation", ICASSP 2022. Apache-2.0; vendored in js/vendor/ (see the README
// there), run with TensorFlow.js in the browser.
//
// Steps:
//   1. Resample to 22050 Hz, the rate the model was trained at.
//   2. The model reads 2 s windows (overlapping) and gives, every 11.6 ms and
//      for each of 88 piano keys, how likely a note is sounding (frames) and
//      starting (onsets), plus a finer pitch contour.
//   3. Notes: peaks in the onset map over `onsetThreshold` start a note, which
//      lasts while the frame map stays over `frameThreshold` (through dips of up
//      to `bridgeSeconds`); with `melodia`,
//      notes are also traced from the strongest remaining frames (Basic Pitch's
//      own app does; off here, as it turns overtones into notes). Notes shorter
//      than `minNoteSeconds` are dropped.
//
// The model and TensorFlow.js (about 2 MB) are only fetched when this extractor
// is first used.

import { resampleFast } from '../dsp.js';

const MODEL_RATE = 22050;
const FRAMES_PER_SECOND = Math.floor(MODEL_RATE / 256);

const defaults = {
    onsetThreshold: 0.5,   // how sure a note start must be
    frameThreshold: 0.3,   // how sure a note must be to keep sounding
    minNoteSeconds: 0.127, // drop notes shorter than this (Basic Pitch's default, 11 frames)
    melodia: false,        // also trace notes with no clear start from the strongest frames (Basic Pitch's app: on; it adds overtones as notes)
    bridgeSeconds: 0.05,   // a note carries on through a dip this short (Basic Pitch's default: 11 frames, 0.128 s)
};

const settings = [
    {
        key: 'onsetThreshold', label: 'Note start', min: 0.05, max: 0.95, step: 0.05,
        format: (v) => v.toFixed(2),
        help: 'How sure the model must be that a note starts. Lower it to find more notes (and more mistakes).',
    },
    {
        key: 'frameThreshold', label: 'Note length', min: 0.05, max: 0.95, step: 0.05,
        format: (v) => v.toFixed(2),
        help: 'How sure the model must be that a note is still sounding. Lower = longer notes, and more of them.',
    },
    {
        key: 'bridgeSeconds', label: 'Bridge gaps', min: 0.01, max: 0.2, step: 0.01,
        format: (v) => `${Math.round(v * 1000)} ms`,
        help: 'A note carries on through a dip this short. Lower it if the same note played twice comes out as one.',
    },
    {
        key: 'minNoteSeconds', label: 'Shortest note', min: 0.03, max: 0.5, step: 0.01,
        format: (v) => `${Math.round(v * 1000)} ms`,
        help: 'Drop notes shorter than this.',
    },
];

const abortError = () => new DOMException('Extraction was cancelled', 'AbortError');

let loaded = null;
/** TensorFlow.js, the model and the note decoder, fetched once. */
function load() {
    loaded ??= (async () => {
        const [{ BasicPitch }, decode] = await Promise.all([
            import('../../vendor/basic-pitch/inference.js'),
            import('../../vendor/basic-pitch/notes.js'),
        ]);
        const model = new BasicPitch(new URL('../../vendor/basic-pitch/model/model.json', import.meta.url).href);
        await model.model;
        return { model, decode };
    })();
    loaded.catch(() => { loaded = null; });
    return loaded;
}

/** The model's maps for a clip: frames, onsets and contours, one row per model frame. */
export async function basicPitchMaps(samples, { onProgress, signal } = {}) {
    const { model } = await load();
    const frames = [], onsets = [], contours = [];
    await model.evaluateModel(samples, (f, o, c) => {
        if (signal?.aborted) throw abortError();
        frames.push(...f);
        onsets.push(...o);
        contours.push(...c);
    }, (p) => onProgress?.(0.1 + 0.85 * p));
    return { frames, onsets, contours };
}

export default {
    id: 'basic-pitch',
    name: 'Basic Pitch (polyphonic, trained)',
    description: 'Spotify\'s small neural network for notes from any instrument, several at once.',
    defaults,
    settings,

    async extract(clip, { minMidi, maxMidi, options, onProgress, signal }) {
        if (signal?.aborted) throw abortError();
        const [{ decode }, x] = await Promise.all([load(), resampleFast(clip.samples, clip.sampleRate, MODEL_RATE)]);
        onProgress?.(0.1);
        const { frames, onsets, contours } = await basicPitchMaps(x, { onProgress, signal });
        if (signal?.aborted) throw abortError();
        const minFrames = Math.max(1, Math.round(options.minNoteSeconds * FRAMES_PER_SECOND));
        const midiHz = (m) => 440 * 2 ** ((m - 69) / 12);
        const events = decode.noteFramesToTime(decode.addPitchBendsToNoteEvents(contours,
            decode.outputToNotesPoly(frames, onsets, options.onsetThreshold, options.frameThreshold, minFrames,
                true, midiHz(maxMidi + 0.5), midiHz(minMidi - 0.5), options.melodia,
                Math.max(1, Math.round(options.bridgeSeconds * FRAMES_PER_SECOND)))));
        const notes = events
            .map((e) => ({
                midi: e.pitchMidi,
                start: Math.max(0, e.startTimeSeconds),
                duration: e.durationSeconds + Math.min(0, e.startTimeSeconds),
                velocity: Math.max(0, Math.min(1, e.amplitude)),
                confidence: Math.max(0, Math.min(1, e.amplitude)),
            }))
            .filter((n) => n.duration > 0);
        onProgress?.(1);
        return { notes, stats: { frames: frames.length, notes: notes.length } };
    },
};
