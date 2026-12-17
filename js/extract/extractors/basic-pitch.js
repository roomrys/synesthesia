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
//   4. A piece that starts right where the same pitch ends, at an onset the model
//      isn't sure of (under `mergeOnset`), continues it: a swelling held note
//      isn't played again (mergePieces).
//   5. Guitar-friendly (`guitar`): notes fold by octaves into E2–E6, and at most
//      `maxNotes` sound at once, the top line first (guitarFriendly).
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
    bridgeSeconds: 0.128,  // a note carries on through a dip this short (Basic Pitch's default, 11 frames)
    mergeOnset: 0.7,       // a note right after the same note, starting less surely than this, continues it (0 = off)
    guitar: true,          // fold notes into a guitar's range (E2–E6) by octaves
    maxNotes: 2,           // at most this many notes at once (6 = a guitar's strings)
};

const settings = [
    {
        key: 'maxNotes', label: 'Notes at once', min: 1, max: 6, step: 1,
        format: (v) => `${v}`,
        help: 'The most notes sounding at once. The highest note sounding always stays; the others are the loudest.',
    },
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
        key: 'mergeOnset', label: 'Join pieces', min: 0, max: 0.95, step: 0.05,
        format: (v) => (v === 0 ? 'off' : v.toFixed(2)),
        help: 'A note that starts right where the same note ends, less surely than this, continues it. Raise it if held notes come out in pieces; lower it if quick re-plucks of one note merge.',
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

/**
 * Basic Pitch starts a note at every onset peak, so a held note whose level
 * swells (a pumping pad, a vowel) comes out in pieces. A piece that starts
 * where the same pitch's last note ends (within `bridge` frames), at an onset
 * under `mergeOnset`, continues that note. A re-plucked string has a sure onset.
 */
export function mergePieces(notes, onsets, bridge, mergeOnset) {
    if (!(mergeOnset > 0)) return notes;
    const sure = (n) => {
        let best = 0;
        for (let f = Math.max(0, n.startFrame - 1); f <= Math.min(onsets.length - 1, n.startFrame + 1); f++) best = Math.max(best, onsets[f][n.pitchMidi - 21] ?? 0);
        return best;
    };
    const sorted = [...notes].sort((a, b) => a.pitchMidi - b.pitchMidi || a.startFrame - b.startFrame);
    const out = [];
    for (const n of sorted) {
        const prev = out[out.length - 1];
        const prevEnd = prev ? prev.startFrame + prev.durationFrames : -Infinity;
        if (prev && prev.pitchMidi === n.pitchMidi && n.startFrame <= prevEnd + bridge && sure(n) < mergeOnset) {
            const end = Math.max(prevEnd, n.startFrame + n.durationFrames);
            const total = prev.durationFrames + n.durationFrames;
            out[out.length - 1] = { ...prev, durationFrames: end - prev.startFrame, amplitude: (prev.amplitude * prev.durationFrames + n.amplitude * n.durationFrames) / total };
        } else out.push({ ...n });
    }
    return out.sort((a, b) => a.startFrame - b.startFrame);
}

const GUITAR = { low: 40, high: 88 };   // E2 (open low string) to E6 (24th fret, high string)

/**
 * Guitar-friendly notes:
 *  1. Range: a note below E2 or above E6 moves by octaves into it (a synth bass
 *     at C2 is played at C3), unless that note is already sounding there.
 *  2. At most `maxNotes` at once, taken in time order. A new note joins if
 *     there's room. If not, it's compared with the weakest of the notes still
 *     sounding: the highest note sounding (the top line, where a melody usually
 *     is) always counts as strongest, the rest by loudness. The weaker one gives
 *     way: a new note is dropped, a sounding one is cut short where the new one
 *     starts (a string stopped to play another).
 */
export function guitarFriendly(notes, { maxNotes = 2 } = {}) {
    const moved = [];
    for (const n of [...notes].sort((a, b) => a.start - b.start)) {
        let midi = n.midi;
        while (midi < GUITAR.low) midi += 12;
        while (midi > GUITAR.high) midi -= 12;
        if (midi !== n.midi && moved.some((m) => m.midi === midi && m.start <= n.start + 0.03 && m.start + m.duration > n.start)) continue;
        moved.push(midi === n.midi ? n : { ...n, midi });
    }
    const kept = [];
    for (const n of moved) {
        const sounding = kept.filter((k) => k.start + k.duration > n.start + 1e-6);
        if (sounding.length < maxNotes) { kept.push(n); continue; }
        const top = Math.max(n.midi, ...sounding.map((k) => k.midi));
        const strength = (x) => (x.midi === top ? Infinity : x.velocity);
        const weakest = sounding.reduce((a, b) => (strength(b) < strength(a) ? b : a));
        if (strength(n) <= strength(weakest)) continue;
        const cut = n.start - weakest.start;
        const i = kept.indexOf(weakest);
        if (cut > 0.03) kept[i] = { ...weakest, duration: cut };
        else kept.splice(i, 1);
        kept.push(n);
    }
    return kept;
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
        const bridge = Math.max(1, Math.round(options.bridgeSeconds * FRAMES_PER_SECOND));
        const onsetMap = onsets.map((row) => row.slice());   // the decoder zeroes parts of its inputs
        const decoded = decode.outputToNotesPoly(frames, onsets, options.onsetThreshold, options.frameThreshold, minFrames,
            true, midiHz(maxMidi + 0.5), midiHz(minMidi - 0.5), options.melodia, bridge);
        const events = decode.noteFramesToTime(decode.addPitchBendsToNoteEvents(contours, mergePieces(decoded, onsetMap, bridge, options.mergeOnset)));
        const notes = events
            .map((e) => ({
                midi: e.pitchMidi,
                start: Math.max(0, e.startTimeSeconds),
                duration: e.durationSeconds + Math.min(0, e.startTimeSeconds),
                velocity: Math.max(0, Math.min(1, e.amplitude)),
                confidence: Math.max(0, Math.min(1, e.amplitude)),
            }))
            .filter((n) => n.duration > 0);
        const playable = options.guitar ? guitarFriendly(notes, options) : notes;
        onProgress?.(1);
        return { notes: playable, stats: { frames: frames.length, found: notes.length, notes: playable.length } };
    },
};
