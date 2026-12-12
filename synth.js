/* Bird Sound Generator: the synthesis engine.
 *
 * Six basic call types (first written in Python), extended with more call types, global shaping
 * parameters and an effects chain. It has no DOM code, so it also loads in Node for testing:
 *
 *   const BirdSynth = require('./synth.js');
 *   const r = BirdSynth.render('tweet', {}, 1234);   // { samples: Float32Array, sampleRate, ... }
 *
 * Everything random comes from a seeded generator, so the same call type, parameters and seed always
 * give exactly the same samples.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BirdSynth = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TAU = Math.PI * 2;
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);

  // ---------------------------------------------------------------- random numbers

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  class Rng {
    constructor(seed) { this.next = mulberry32(seed); }
    random() { return this.next(); }
    uniform(a, b) { return a + (b - a) * this.next(); }
    /** Integer in [a, b), like numpy's integers(a, b). */
    int(a, b) { return a + Math.floor(this.next() * (b - a)); }
    chance(p) { return this.next() < p; }
    choice(list) { return list[Math.floor(this.next() * list.length)]; }
  }

  /** A seed from a number or any text (FNV-1a hash), as an unsigned 32-bit integer. */
  function hashSeed(value) {
    const s = String(value).trim();
    if (/^\d+$/.test(s)) return Number(BigInt(s) % 4294967296n);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return h >>> 0;
  }

  // ---------------------------------------------------------------- buffers

  function cat(list) {
    let n = 0;
    for (const a of list) n += a.length;
    const out = new Float32Array(n);
    let o = 0;
    for (const a of list) { out.set(a, o); o += a.length; }
    return out;
  }

  /** Python's envelope: fast attack, then a smooth fall to zero. t runs 0..1 over the note. */
  function env(t, attack, shape) {
    const a = Math.pow(clamp(t / attack, 0, 1), 1.5);
    const d = Math.pow(clamp((1 - t) / (1 - attack), 0, 1), shape);
    return Math.sin(a * Math.PI / 2) * Math.sin(d * Math.PI / 2);
  }

  /** Topology-preserving state-variable filter; bandpass output normalised to unity gain at fc. */
  class SVF {
    constructor() { this.ic1 = 0; this.ic2 = 0; }
    bp(x, fc, q, sr) {
      const g = Math.tan(Math.PI * fc / sr), k = 1 / q;
      const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
      const v3 = x - this.ic2;
      const v1 = a1 * this.ic1 + a2 * v3;
      const v2 = this.ic2 + a2 * this.ic1 + a3 * v3;
      this.ic1 = 2 * v1 - this.ic1;
      this.ic2 = 2 * v2 - this.ic2;
      return k * v1;
    }
  }

  // ---------------------------------------------------------------- parameters

  /* Every parameter shapes every call type. Multipliers (×) are 1 at their neutral value, so a preset
   * with no overrides sounds like the Python original. `wild` is the range the Wild button draws from;
   * a third number is the chance it is left at its neutral value. */
  const PARAMS = [
    { key: 'pitch', group: 'Pitch', label: 'Pitch', min: -24, max: 24, step: 0.1, def: 0, unit: 'st', wild: [-9, 9],
      desc: 'Transposes the whole call, in semitones.' },
    { key: 'range', group: 'Pitch', label: 'Pitch range', min: 0, max: 3, step: 0.01, def: 1, unit: 'x', wild: [0.5, 1.8],
      desc: 'Stretches or flattens every sweep and interval around the call\'s centre pitch. 0 is a monotone.' },
    { key: 'variation', group: 'Pitch', label: 'Note jitter', min: 0, max: 4, step: 0.01, def: 1, unit: 'x', wild: [0.3, 2.2],
      desc: 'How much each note is randomly nudged in pitch and length.' },

    { key: 'speed', group: 'Rhythm', label: 'Tempo', min: 0.25, max: 3, step: 0.01, def: 1, unit: 'x', wild: [0.65, 1.6],
      desc: 'Plays everything faster or slower: notes and gaps.' },
    { key: 'noteLen', group: 'Rhythm', label: 'Note length', min: 0.3, max: 3, step: 0.01, def: 1, unit: 'x', wild: [0.6, 1.6],
      desc: 'Longer or shorter notes, gaps unchanged.' },
    { key: 'gap', group: 'Rhythm', label: 'Gaps', min: 0, max: 4, step: 0.01, def: 1, unit: 'x', wild: [0.5, 1.8],
      desc: 'Longer or shorter silences between notes.' },
    { key: 'notes', group: 'Rhythm', label: 'Note count', min: 0.3, max: 3, step: 0.01, def: 1, unit: 'x', wild: [0.6, 1.7],
      desc: 'More or fewer notes in each phrase.' },
    { key: 'repeats', group: 'Rhythm', label: 'Phrase repeats', min: 1, max: 6, step: 1, def: 1, unit: 'int', wild: [1, 2.4],
      desc: 'Sings the whole call this many times, each one freshly varied.' },
    { key: 'phraseGap', group: 'Rhythm', label: 'Phrase gap', min: 0.05, max: 2, step: 0.01, def: 0.45, unit: 's', wild: [0.25, 0.8],
      desc: 'Silence between repeated phrases.' },

    { key: 'bright', group: 'Tone', label: 'Brightness', min: 0, max: 3, step: 0.01, def: 1, unit: 'x', wild: [0.4, 1.8],
      desc: 'Strength of the overtones. 0 is a pure sine whistle.' },
    { key: 'vibAmount', group: 'Tone', label: 'Vibrato depth', min: 0, max: 6, step: 0.01, def: 1, unit: 'x', wild: [0, 3],
      desc: 'Scales the vibrato the call type already has.' },
    { key: 'vibSpeed', group: 'Tone', label: 'Vibrato speed', min: 0.2, max: 4, step: 0.01, def: 1, unit: 'x', wild: [0.5, 2],
      desc: 'Scales the vibrato rate.' },
    { key: 'warble', group: 'Tone', label: 'Warble', min: 0, max: 0.1, step: 0.001, def: 0, unit: '%', wild: [0, 0.035, 0.65],
      desc: 'Extra pitch wobble on every note. Fast rates sound buzzy or metallic.' },
    { key: 'warbleRate', group: 'Tone', label: 'Warble rate', min: 2, max: 90, step: 0.5, def: 25, unit: 'Hz', wild: [5, 60],
      desc: 'Speed of the warble.' },
    { key: 'attack', group: 'Tone', label: 'Attack', min: 0.2, max: 4, step: 0.01, def: 1, unit: 'x', wild: [0.6, 1.6],
      desc: 'How slowly each note fades in.' },
    { key: 'decay', group: 'Tone', label: 'Decay shape', min: 0.2, max: 4, step: 0.01, def: 1, unit: 'x', wild: [0.6, 1.6],
      desc: 'Higher values make notes fall away sooner after their peak.' },
    { key: 'breath', group: 'Tone', label: 'Breathiness', min: 0, max: 1, step: 0.01, def: 0, unit: '%', wild: [0, 0.3, 0.4],
      desc: 'Mixes in noise that follows the note\'s pitch.' },
    { key: 'rasp', group: 'Tone', label: 'Rasp', min: 0, max: 1, step: 0.01, def: 0, unit: '%', wild: [0, 0.35, 0.6],
      desc: 'Fast amplitude flutter for rough, croaky or buzzy calls.' },
    { key: 'raspRate', group: 'Tone', label: 'Rasp rate', min: 0.25, max: 4, step: 0.01, def: 1, unit: 'x', wild: [0.5, 2],
      desc: 'Scales the flutter speed (90 Hz, or the call type\'s own rate).' },

    { key: 'room', group: 'Space', label: 'Room taps', min: 0, max: 2, step: 0.01, def: 1, unit: 'x', wild: [0.4, 1.5],
      desc: 'The original script\'s three short reflections.' },
    { key: 'roomSize', group: 'Space', label: 'Room size', min: 0.3, max: 4, step: 0.01, def: 1, unit: 'x', wild: [0.6, 2.2],
      desc: 'Spacing of those reflections.' },
    { key: 'reverb', group: 'Space', label: 'Reverb', min: 0, max: 1, step: 0.01, def: 0, unit: '%', wild: [0, 0.5, 0.3],
      desc: 'A diffuse forest-like reverb tail.' },
    { key: 'reverbTime', group: 'Space', label: 'Reverb time', min: 0.2, max: 6, step: 0.05, def: 1.2, unit: 's', wild: [0.6, 2.5],
      desc: 'How long the reverb takes to die away (RT60).' },
    { key: 'echo', group: 'Space', label: 'Echo', min: 0, max: 0.9, step: 0.01, def: 0, unit: '%', wild: [0, 0.4, 0.7],
      desc: 'A repeating echo, like a call bouncing off a hillside.' },
    { key: 'echoTime', group: 'Space', label: 'Echo time', min: 0.05, max: 1.2, step: 0.005, def: 0.3, unit: 's', wild: [0.15, 0.5],
      desc: 'Delay between echoes.' },
    { key: 'distance', group: 'Space', label: 'Distance', min: 0, max: 1, step: 0.01, def: 0, unit: '%', wild: [0, 0.5, 0.4],
      desc: 'Dulls the high frequencies and adds reverb, like a bird far away.' },

    { key: 'maxLen', group: 'Output', label: 'Max length', min: 0.3, max: 8, step: 0.05, def: 2, unit: 's', noWild: true,
      desc: 'Longer sounds are cut here, with a short fade.' },
    { key: 'peak', group: 'Output', label: 'Peak level', min: -24, max: 0, step: 0.5, def: -3, unit: 'dB', noWild: true,
      desc: 'Level the sound is normalised to.' },
    { key: 'sampleRate', group: 'Output', label: 'Sample rate', type: 'select', options: [22050, 32000, 44100, 48000], def: 44100, unit: 'Hz', noWild: true,
      desc: '44100 Hz is the usual choice.' },
    { key: 'normalize', group: 'Output', label: 'Normalise', type: 'bool', def: true, noWild: true,
      desc: 'Scale every sound to the peak level. Off keeps relative loudness (clipping is still prevented).' },
    { key: 'trim', group: 'Output', label: 'Trim silence', type: 'bool', def: true, noWild: true,
      desc: 'Cut the silent end of the file.' },
  ];

  /* Call-shape settings: each call type's own numbers, shown only while that type is selected and
   * stored under '<type>.<name>'. Defaults are the values the call was designed with, so a preset that
   * leaves them alone sounds exactly as before. Pitches and lengths are the centre of the range the
   * call picks from at random (the seed still varies them); 'x' scales an amount; '%' is a chance;
   * 'st' is an interval downwards. Rows: [name, label, default, min, max, step, unit, description]. */
  const SHAPE = {
    tweet: [
      ['pitch', 'Base pitch', 4250, 1000, 9000, 10, 'Hz', 'Centre pitch of the notes.'],
      ['bend', 'Note bend', 1, 0, 3, 0.01, 'x', 'How far each note bends up and back down.'],
      ['len', 'Note length', 72.5, 20, 300, 0.5, 'ms', 'Average length of one note.'],
      ['over', 'Overtones', 1, 0, 4, 0.01, 'x', 'Strength of the overtones: 0 is a pure whistle.'],
    ],
    two_note: [
      ['high', 'High note', 3600, 1500, 8000, 10, 'Hz', 'Pitch of the high note.'],
      ['low', 'Low note', 2400, 800, 6000, 10, 'Hz', 'Pitch of the low note.'],
      ['hiFirst', 'High note first', 0.5, 0, 1, 0.01, '%', 'Chance the call goes high-low rather than low-high.'],
      ['vib', 'Vibrato', 1, 0, 5, 0.01, 'x', 'Depth of the slight vibrato.'],
    ],
    trill: [
      ['pitch', 'Base pitch', 3900, 1000, 9000, 10, 'Hz', 'Centre pitch of the trill.'],
      ['pulse', 'Pulse length', 51, 15, 150, 0.5, 'ms', 'Time per pulse: lower is a faster trill.'],
      ['arch', 'Pitch arch', 1, 0, 4, 0.01, 'x', 'How far the pitch rises or falls across the trill.'],
      ['chirp', 'Pulse chirp', 1, 0, 3, 0.01, 'x', 'Pitch sweep inside each pulse.'],
      ['swell', 'Swell', 1, 0, 1, 0.01, 'x', 'Louder in the middle, softer at the ends. 0 is flat.'],
    ],
    desc_whistle: [
      ['top', 'Start pitch', 4500, 1500, 9000, 10, 'Hz', 'Where the whistle starts.'],
      ['bottom', 'End pitch', 2650, 800, 8000, 10, 'Hz', 'Where the whistle ends.'],
      ['len', 'Length', 950, 200, 3000, 1, 'ms', 'Average length of the whistle.'],
      ['lead', 'Lead-in chance', 0.5, 0, 1, 0.01, '%', 'Chance of a short rising note before the whistle.'],
      ['vib', 'Vibrato', 1, 0, 4, 0.01, 'x', 'Depth of the vibrato.'],
    ],
    rising_chirp: [
      ['pitch', 'Start pitch', 2800, 800, 7000, 10, 'Hz', 'Where each chirp starts.'],
      ['rise', 'Rise', 1, 0, 3, 0.01, 'x', 'How far each chirp sweeps up.'],
      ['len', 'Chirp length', 160, 40, 600, 1, 'ms', 'Average length of one chirp.'],
    ],
    cuckoo: [
      ['pitch', 'High note', 700, 300, 1600, 1, 'Hz', 'Pitch of the first, higher note.'],
      ['drop', 'Drop to low note', 3.44, 0, 12, 0.01, 'st', 'Interval down to the second note.'],
      ['again', 'Second call chance', 0.5, 0, 1, 0.01, '%', 'Chance the "cu-ckoo" is repeated.'],
    ],
    owl_hoot: [
      ['pitch', 'Pitch', 450, 150, 1200, 1, 'Hz', 'Pitch of the hoots.'],
      ['len', 'Hoot length', 1, 0.3, 3, 0.01, 'x', 'Length of the long first and last hoots.'],
      ['full', 'Full call chance', 0.75, 0, 1, 0.01, '%', 'Chance of the short "hu"s and final hoot after the first.'],
      ['quaver', 'Quaver', 1, 0, 2, 0.01, 'x', 'Tremble of the final hoot.'],
      ['breath', 'Breath', 1, 0, 8, 0.01, 'x', 'Breathy noise in the long hoots.'],
    ],
    dove_coo: [
      ['pitch', 'High coo pitch', 500, 250, 1200, 1, 'Hz', 'Pitch of the accented "coo-COOO-coo".'],
      ['drop', 'Low coos drop', 4.98, 0, 12, 0.01, 'st', 'How much lower the "coo-coo" pair sits.'],
      ['tremRate', 'Tremolo speed', 9.5, 2, 30, 0.1, 'Hz', 'Speed of the throaty pulsing.'],
      ['tremDepth', 'Tremolo depth', 1, 0, 2.2, 0.01, 'x', 'Depth of the throaty pulsing. 0 is a smooth tone.'],
      ['open', 'Opening chance', 0.5, 0, 1, 0.01, '%', 'Chance of the "coo-coo" opening.'],
      ['close', 'Closing chance', 0.7, 0, 1, 0.01, '%', 'Chance of the single long closing coo.'],
    ],
    triple_coo: [
      ['pitch', 'Pitch', 520, 250, 1200, 1, 'Hz', 'Pitch of the long middle coo.'],
      ['tremRate', 'Tremolo speed', 9.5, 2, 30, 0.1, 'Hz', 'Speed of the throaty pulsing.'],
      ['tremDepth', 'Tremolo depth', 1, 0, 2.2, 0.01, 'x', 'Depth of the throaty pulsing. 0 is a smooth tone.'],
      ['pause', 'Pause', 675, 100, 3000, 1, 'ms', 'Silence between the three-note phrases.'],
    ],
    crow_caw: [
      ['pitch', 'Pitch', 580, 200, 1500, 1, 'Hz', 'Pitch of the first caw.'],
      ['len', 'Caw length', 320, 80, 1000, 1, 'ms', 'Average length of one caw.'],
      ['fall', 'Fall', 1, 0, 3, 0.01, 'x', 'How far each caw falls at the end.'],
      ['harsh', 'Harshness', 1, 0, 3, 0.01, 'x', 'Amount of noise in the caw.'],
      ['rasp', 'Rasp speed', 47.5, 5, 150, 0.5, 'Hz', 'Speed of the rattle in the caw.'],
    ],
    fee_bee: [
      ['pitch', 'First note', 3950, 1500, 8000, 10, 'Hz', 'Pitch of the "fee".'],
      ['drop', 'Drop to "bee"', 2.61, 0, 12, 0.01, 'st', 'Interval down to the second note.'],
      ['break', 'Break in "bee"', 1, 0, 4, 0.01, 'x', 'Flutter in the second note.'],
    ],
    chick_a_dee: [
      ['click', 'Click pitch', 7150, 3000, 10000, 10, 'Hz', 'Pitch of the two opening clicks.'],
      ['pitch', '"Dee" pitch', 3600, 1500, 7000, 10, 'Hz', 'Pitch of the buzzy "dee" notes.'],
      ['buzzRate', 'Buzz speed', 145, 30, 300, 1, 'Hz', 'Speed of the buzz in the "dee"s.'],
      ['buzz', 'Buzz depth', 1, 0, 1.5, 0.01, 'x', 'Depth of the buzz in the "dee"s.'],
    ],
    woodpecker: [
      ['rate', 'Knocks per second', 19.5, 4, 40, 0.1, 'Hz', 'Speed of the drumming.'],
      ['tone', 'Knock tone', 1200, 200, 4000, 10, 'Hz', 'Resonance of the wood.'],
      ['slow', 'Slow-down', 1, 0, 5, 0.01, 'x', 'How much the drumming slows towards the end.'],
      ['fade', 'Fade out', 1, 0, 2.2, 0.01, 'x', 'How much quieter the last knocks are.'],
    ],
    thin_seep: [
      ['pitch', 'Pitch', 7500, 3000, 10000, 10, 'Hz', 'Pitch of the "see" notes.'],
      ['len', 'Note length', 55, 15, 300, 0.5, 'ms', 'Average length of one "see".'],
      ['trill', 'Trill chance', 0.6, 0, 1, 0.01, '%', 'Chance of a tiny trill at the end.'],
      ['tDrop', 'Trill drop', 0, 0, 14, 0.01, 'st', 'How much lower the end trill sits than the "see" notes.'],
      ['tLen', 'Trill note length', 1, 0.5, 4, 0.01, 'x', 'Length of each trill note: higher is a slower trill.'],
      ['tNotes', 'Trill notes', 1, 0.3, 3, 0.01, 'x', 'Number of notes in the end trill.'],
    ],
    accel_trill: [
      ['pitch', 'Pitch', 4400, 1500, 9000, 10, 'Hz', 'Pitch of the trill.'],
      ['start', 'Start pulse', 120, 30, 400, 1, 'ms', 'Time per pulse at the start.'],
      ['end', 'End pulse', 36, 10, 200, 0.5, 'ms', 'Time per pulse at the end: lower is a faster finish.'],
      ['buzz', 'Final buzz chance', 0.7, 0, 1, 0.01, '%', 'Chance of the buzzy shimmer at the end.'],
    ],
    buzzard_mew: [
      ['pitch', 'Pitch', 2450, 800, 6000, 10, 'Hz', 'Peak pitch of the mew.'],
      ['len', 'Mew length', 800, 200, 2500, 1, 'ms', 'Average length of one mew.'],
      ['fall', 'Fall', 1, 0, 1.8, 0.01, 'x', 'How far the mew falls.'],
    ],
    duck_quack: [
      ['pitch', 'Pitch', 300, 100, 900, 1, 'Hz', 'Pitch of the first quack.'],
      ['formant', 'Nasal formant', 1250, 400, 3500, 10, 'Hz', 'The resonance that makes it nasal.'],
      ['len', 'Quack length', 160, 50, 500, 1, 'ms', 'Average length of one quack.'],
    ],
    chatter: [
      ['pitch', 'Pitch', 1900, 600, 5000, 10, 'Hz', 'Pitch of the chacks.'],
      ['spacing', 'Pulse spacing', 75, 25, 300, 0.5, 'ms', 'Time from one chack to the next.'],
      ['noise', 'Noisiness', 1, 0, 1.8, 0.01, 'x', 'How dry and noisy each chack is.'],
    ],
    warble_song: [
      ['pitch', 'Low pitch', 1900, 600, 5000, 10, 'Hz', 'Bottom of the song\'s pitch range.'],
      ['span', 'Pitch span', 1, 0, 3, 0.01, 'x', 'Width of the song\'s pitch range.'],
      ['fresh', 'New motif chance', 0.35, 0, 1, 0.01, '%', 'Chance each phrase is new rather than a repeat.'],
      ['twitter', 'Twitter chance', 0.6, 0, 1, 0.01, '%', 'Chance of the high twitter at the end.'],
    ],
    churr: [
      ['pitch', 'Pitch', 900, 250, 3000, 1, 'Hz', 'Main pitch of the churr.'],
      ['step', 'Pitch step', 1, 0, 3, 0.01, 'x', 'How far it drops when it shifts pitch.'],
      ['rate', 'Purr speed', 35, 5, 120, 0.5, 'Hz', 'Speed of the purr.'],
      ['depth', 'Purr depth', 1, 0, 1.08, 0.01, 'x', 'Depth of the purr.'],
    ],
    phrase_song: [
      ['pitch', 'Low pitch', 2100, 600, 5000, 10, 'Hz', 'Bottom of the song\'s pitch range.'],
      ['span', 'Pitch span', 1, 0, 3, 0.01, 'x', 'Width of the song\'s pitch range.'],
      ['repeat', 'Repeats', 1, 0.3, 3, 0.01, 'x', 'How often each phrase is repeated before the next.'],
      ['crescendo', 'Crescendo', 0.3, 0, 1, 0.01, 'x', 'How much louder each repeat of a phrase gets.'],
      ['rattle', 'Rattles', 1, 0, 4, 0.01, 'x', 'How often phrases have rattles and harsh notes.'],
      ['low', 'Low notes', 1, 0, 6, 0.01, 'x', 'How often phrases have deep "chook" notes.'],
      ['pause', 'Pause', 400, 50, 2000, 1, 'ms', 'Silence between different phrases.'],
    ],
    cascade: [
      ['pitch', 'Start pitch', 5700, 1500, 9000, 10, 'Hz', 'Pitch of the first notes.'],
      ['steps', 'Steps', 1, 0.3, 3, 0.01, 'x', 'Number of pitch steps on the way down.'],
      ['repeat', 'Notes per step', 1, 0.2, 3, 0.01, 'x', 'How many times each note repeats before stepping down.'],
      ['drop', 'Step drop', 3, 0, 12, 0.01, 'st', 'How far each step falls.'],
      ['period', 'Note spacing', 130, 30, 500, 1, 'ms', 'Time from one note to the next at the start.'],
      ['accel', 'Speed-up', 0.85, 0.5, 1.3, 0.01, 'x', 'Spacing multiplier per step: below 1 speeds up.'],
      ['flourish', 'Flourish chance', 0.85, 0, 1, 0.01, '%', 'Chance of the up-and-down flourish at the end.'],
      ['twitter', 'Twitter chance', 0.1, 0, 1, 0.01, '%', 'Chance of a scratchy twitter at the end (instead of the flourish).'],
    ],
    rolled_chirp: [
      ['pitch', 'Pitch', 3400, 1000, 8000, 10, 'Hz', 'Centre pitch of the chirps.'],
      ['len', 'Chirp length', 65, 20, 300, 0.5, 'ms', 'Average length of one chirp.'],
      ['roll', 'Roll depth', 1, 0, 1.4, 0.01, 'x', 'Depth of the "prrt" roll in each chirp.'],
      ['rollRate', 'Roll speed', 75, 10, 200, 0.5, 'Hz', 'Speed of the roll.'],
    ],
    gull_call: [
      ['pitch', 'Pitch', 1050, 500, 2000, 10, 'Hz', 'Peak pitch of the cries.'],
      ['formant', 'Nasal formant', 2800, 1200, 5000, 10, 'Hz', 'The resonance that gives the cry its piercing, nasal edge.'],
      ['long', 'Wail length', 620, 200, 1500, 1, 'ms', 'Average length of one long opening wail.'],
      ['short', 'Laugh note length', 210, 80, 600, 1, 'ms', 'Average length of one "kyow" in the laugh.'],
      ['fall', 'Fall', 1, 0, 2, 0.01, 'x', 'How far each cry drops at the end.'],
      ['wail', 'Wail chance', 0.85, 0, 1, 0.01, '%', 'Chance of the long wails before the laugh.'],
    ],
  };
  const SHAPE_DEF = {};
  const shapeParams = [];
  for (const [type, rows] of Object.entries(SHAPE)) {
    for (const [name, label, def, min, max, step, unit, desc] of rows) {
      const key = type + '.' + name;
      SHAPE_DEF[key] = def;
      // Wild draws around the default, never across the whole slider.
      const wild = unit === '%' ? [0.1, 0.9] : unit === 'st' ? [def * 0.6, def * 1.5]
        : unit === 'x' ? [Math.max(min, def * 0.5), Math.min(max, def * 1.7)] : [Math.max(min, def * 0.75), Math.min(max, def * 1.35)];
      shapeParams.push({ key, group: 'Call shape', forType: type, label, min, max, step, def, unit, wild, desc });
    }
  }
  PARAMS.unshift(...shapeParams);

  const DEFAULTS = {};
  for (const p of PARAMS) DEFAULTS[p.key] = p.def;

  // ---------------------------------------------------------------- the voice

  /** One rendering pass: the seeded randomness plus helpers that apply the global parameters. */
  class Voice {
    constructor(P, sr, seed) {
      this.P = P;
      this.sr = sr;
      this.rng = new Rng(seed);                           // structure: pitches, counts, lengths
      this.nrng = new Rng((seed ^ 0x9e3779b9) >>> 0);     // breath noise, so it never moves the structure
      this.krng = new Rng((seed ^ 0x85ebca6b) >>> 0);     // knock noise
      this.ref = 3000;                                    // centre pitch that `range` stretches around
      this.type = 'tweet';                                // whose call-shape settings k() reads
      this.pitchMul = Math.pow(2, P.pitch / 12);
      this.noteScale = P.noteLen / P.speed;
      this.restScale = P.gap / P.speed;
    }

    u(a, b) { return this.rng.uniform(a, b); }
    chance(p) { return this.rng.chance(p); }
    /** x with a little random spread (fraction, scaled by Note jitter). */
    j(x, spread = 0.08) { return x * (1 + this.rng.uniform(-spread, spread) * this.P.variation); }
    /** A random note count in [a, b), scaled by Note count. */
    count(a, b) { return Math.max(1, Math.round(this.rng.int(a, b) * this.P.notes)); }

    /* Call-shape settings for this.type. None of them draw random numbers, so the seed's sequence,
     * and with it the sound at default settings, never changes. */
    /** The setting's value. */
    k(name) { const key = this.type + '.' + name; return key in this.P ? this.P[key] : SHAPE_DEF[key]; }
    /** The setting relative to its default: exactly 1 at the default. */
    kx(name) { return this.k(name) / SHAPE_DEF[this.type + '.' + name]; }
    /** Frequency factor for an 'st' interval setting: exactly 1 at the default, lower for a larger drop. */
    ki(name) { return Math.pow(2, (SHAPE_DEF[this.type + '.' + name] - this.k(name)) / 12); }
    /** A ratio x (like 1.2 or 0.8) moved further from or closer to 1 by an 'x' setting. */
    bend(x, name) { const a = this.k(name); return a === 1 ? x : 1 + (x - 1) * a; }
    /** Overtone weights with everything above the fundamental scaled by an 'x' setting. */
    over(harm, name) { const a = this.k(name); return a === 1 ? harm : harm.map((h, i) => (i ? h * a : h)); }

    /** Frequency contour from f0 to f1 over dur seconds; curve < 1 moves early, > 1 late. */
    sweep(f0, f1, dur, curve = 1) {
      const n = Math.max(1, Math.round(dur * this.noteScale * this.sr));
      const c = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = n > 1 ? i / (n - 1) : 0;
        c[i] = f0 + (f1 - f0) * Math.pow(t, curve);
      }
      return c;
    }

    rest(sec) { return new Float32Array(Math.max(0, Math.round(sec * this.restScale * this.sr))); }

    /**
     * A voiced note along a frequency contour.
     * o: harm (partial weights), vibHz/vibDepth, attack (fraction of note), shape (decay), amp,
     *    noise (0..1 mix), noiseMul (noise centre / pitch), noiseQ, am (flutter depth), amRate (Hz).
     */
    note(freq, o = {}) {
      const P = this.P, sr = this.sr, rng = this.rng, n = freq.length;
      const vibPh = rng.uniform(0, TAU), warPh = rng.uniform(0, TAU), amPh = rng.uniform(0, TAU);
      const out = new Float32Array(n);
      if (!n) return out;

      const harm = o.harm || [1, 0.25, 0.08];
      const tilt = P.bright > 0 ? Math.log2(P.bright) : 0;
      const w = harm.map((h, k) => (k === 0 ? h : P.bright > 0 ? h * Math.pow(k + 1, tilt) : 0));
      let wsq = 0;
      for (const x of w) wsq += x * x;
      const toneNorm = 1 / Math.sqrt(Math.max(wsq, 1e-9));
      const K = w.length;

      const vibW = TAU * (o.vibHz || 0) * P.vibSpeed / sr, vibD = (o.vibDepth || 0) * P.vibAmount;
      const warW = TAU * P.warbleRate / sr, warD = P.warble;
      const attack = clamp((o.attack ?? 0.15) * P.attack, 0.005, 0.95);
      const shape = Math.max(0.05, (o.shape ?? 1) * P.decay);
      const noise = clamp((o.noise || 0) + P.breath, 0, 1);
      const noiseMul = o.noiseMul || 1, noiseQ = o.noiseQ || 4;
      const amD = clamp((o.am || 0) + P.rasp, 0, 1);
      const amW = TAU * (o.amRate || 90) * P.raspRate / sr;
      const amp = o.amp ?? 1;
      const ref = this.ref, rexp = P.range, pm = this.pitchMul, nyq = sr / 2;
      const svf = new SVF(), nrng = this.nrng;

      let ph = 0;
      for (let i = 0; i < n; i++) {
        let f = freq[i];
        if (rexp !== 1) f = ref * Math.pow(Math.max(f, 1) / ref, rexp);
        f *= pm;
        if (vibD) f *= 1 + vibD * Math.sin(vibW * i + vibPh);
        if (warD) f *= 1 + warD * Math.sin(warW * i + warPh);
        ph = (ph + TAU * f / sr) % TAU;

        let y = 0;
        for (let k = 0; k < K; k++) {
          const fk = f * (k + 1);
          if (fk >= nyq * 0.92) break;
          let g = w[k];
          if (fk > nyq * 0.8) g *= (nyq * 0.92 - fk) / (nyq * 0.12);
          y += g * Math.sin(ph * (k + 1));
        }
        y *= toneNorm;

        if (noise > 0) {
          const fc = clamp(f * noiseMul, 80, nyq * 0.9);
          const bw = Math.min(1, (1.5708 * fc / noiseQ) / nyq);
          const nz = svf.bp(nrng.uniform(-1, 1), fc, noiseQ, sr) * (0.9 / Math.sqrt(bw / 3));
          y = y * (1 - noise) + nz * noise;
        }
        if (amD > 0) y *= 1 - amD * (0.5 + 0.5 * Math.sin(amW * i + amPh));
        out[i] = y * env(n > 1 ? i / (n - 1) : 0, attack, shape) * amp;
      }
      return out;
    }

    /** A percussive knock (woodpecker): a decaying noise burst through two wood-like resonances. */
    knock(fc, dur, decay, level = 1) {
      const sr = this.sr, n = Math.max(1, Math.round(dur * this.noteScale * sr));
      const out = new Float32Array(n);
      const f1 = clamp(fc * this.pitchMul, 60, sr * 0.45), f2 = clamp(f1 * 2.4, 60, sr * 0.45);
      const a = new SVF(), b = new SVF();
      const dec = Math.max(0.001, decay * this.noteScale);
      for (let i = 0; i < n; i++) {
        const e = Math.exp(-i / sr / dec);
        const x = this.krng.uniform(-1, 1) * e + (i < 2 ? 1 : 0);
        out[i] = (a.bp(x, f1, 9, sr) + 0.5 * b.bp(x, f2, 6, sr)) * level * 4;
      }
      return out;
    }
  }

  // ---------------------------------------------------------------- call types

  /** A dove's coo: nearly a pure sine with an 8-11 Hz tremolo, along a pitch path.
   *  coo(dur, startHz, [[toHz, fractionOfDur, curve], ...], attack, decayShape, amp) */
  function cooVoice(v) {
    return (d, f0, path, attack, shape, amp) => {
      const segs = [];
      let f = f0;
      for (const [to, frac, curve] of path) { segs.push(v.sweep(f, to, d * frac, curve ?? 1)); f = to; }
      const rate = v.u(8, 11) * v.kx('tremRate');
      return v.note(cat(segs), { harm: [1, 0.003, 0.001], attack, shape, am: 0.45 * v.kx('tremDepth'), amRate: rate, vibHz: rate, vibDepth: 0.008, amp });
    };
  }

  const TYPES = {
    // ---- the six basic calls
    tweet(v) {
      const base = v.u(3300, 5200) * v.kx('pitch'); v.ref = base;
      const parts = [];
      for (let i = 0, c = v.count(3, 6); i < c; i++) {
        const d = v.u(0.05, 0.095) * v.kx('len');
        const a = v.j(base, 0.06), b = v.j(base * v.bend(v.u(0.85, 1.25), 'bend'), 0.05);
        const ct = cat([v.sweep(a, b, d * 0.5, 0.8), v.sweep(b, a * v.bend(v.u(0.9, 1.1), 'bend'), d * 0.5, 1.3)]);
        parts.push(v.note(ct, { harm: v.over([1, 0.2, 0.05], 'over'), attack: 0.2 }), v.rest(v.u(0.04, 0.09)));
      }
      return cat(parts);
    },

    two_note(v) {
      const hi = v.u(3000, 4200) * v.kx('high'), lo = v.u(2000, 2800) * v.kx('low'); v.ref = (hi + lo) / 2;
      const [first, second] = v.chance(v.k('hiFirst')) ? [hi, lo] : [lo, hi];
      const parts = [];
      for (let i = 0, c = v.count(1, 3); i < c; i++) {
        const d1 = v.u(0.14, 0.25), d2 = v.u(0.18, 0.3);
        const o = { harm: [1, 0.12], vibHz: 6, vibDepth: 0.006 * v.k('vib'), attack: 0.12 };
        parts.push(v.note(v.sweep(v.j(first), v.j(first * 0.97), d1), o), v.rest(v.u(0.05, 0.1)),
          v.note(v.sweep(v.j(second), v.j(second * v.u(0.93, 1.04)), d2), o), v.rest(v.u(0.14, 0.26)));
      }
      parts.pop();
      return cat(parts);
    },

    trill(v) {
      const base = v.u(3200, 4600) * v.kx('pitch'); v.ref = base;
      const count = v.count(14, 26), period = v.u(0.04, 0.062) * v.kx('pulse');
      const swell = v.k('swell'), arch = 0.18 * v.k('arch');
      const parts = [];
      for (let i = 0; i < count; i++) {
        const p = count > 1 ? i / (count - 1) : 0.5;
        const level = Math.pow(Math.sin(Math.PI * p), 0.7) * 0.8 * swell + 0.2 + 0.8 * (1 - swell);
        const pitch = base * (1 + arch * Math.sin(Math.PI * p) * (v.chance(0.5) ? 1 : -1) * 0.5);
        const up = v.j(pitch, 0.03);
        const lo = v.bend(0.9, 'chirp'), hi = v.bend(1.1, 'chirp'), end = v.bend(0.92, 'chirp');
        const c = cat([v.sweep(up * lo, up * hi, period * 0.35), v.sweep(up * hi, up * end, period * 0.3)]);
        parts.push(v.note(c, { harm: [1, 0.3, 0.1], attack: 0.3, amp: level }), v.rest(period * 0.35));
      }
      return cat(parts);
    },

    desc_whistle(v) {
      const top = v.u(4000, 5000) * v.kx('top'), bottom = v.u(2300, 3000) * v.kx('bottom'); v.ref = (top + bottom) / 2;
      const y = v.note(v.sweep(top, bottom, v.u(0.7, 1.2) * v.kx('len'), v.u(0.7, 1.4)),
        { harm: [1, 0.08], vibHz: v.u(5, 9), vibDepth: 0.012 * v.k('vib'), attack: 0.18, shape: 1.5 });
      if (v.chance(v.k('lead'))) {
        const lead = v.note(v.sweep(top * 0.8, top, 0.1), { harm: [1, 0.1], attack: 0.3 });
        return cat([lead, v.rest(0.06), y]);
      }
      return y;
    },

    rising_chirp(v) {
      const base = v.u(2300, 3300) * v.kx('pitch'); v.ref = base * 1.3;
      const parts = [];
      for (let i = 0, c = v.count(1, 4); i < c; i++) {
        const d = v.u(0.1, 0.22) * v.kx('len');
        parts.push(v.note(v.sweep(v.j(base), v.j(base * v.bend(v.u(1.5, 2.0), 'rise')), d, v.u(0.6, 1.0)),
          { harm: [1, 0.22, 0.06], attack: 0.1, shape: 0.7 }), v.rest(v.u(0.08, 0.2)));
      }
      parts.pop();
      return cat(parts);
    },

    cuckoo(v) {
      const hi = v.u(640, 760) * v.kx('pitch'), lo = hi * v.u(0.78, 0.86) * v.ki('drop'); v.ref = (hi + lo) / 2;
      const one = () => v.note(v.sweep(v.j(hi, 0.02), v.j(hi * 0.97, 0.02), v.u(0.15, 0.22)),
        { harm: [1, 0.35, 0.1, 0.03], attack: 0.25 });
      const two = () => v.note(v.sweep(v.j(lo, 0.02), v.j(lo * 0.97, 0.02), v.u(0.26, 0.36)),
        { harm: [1, 0.3, 0.08, 0.02], attack: 0.2 });
      const parts = [one(), v.rest(v.u(0.05, 0.1)), two()];
      if (v.chance(v.k('again'))) parts.push(v.rest(v.u(0.35, 0.5)), one(), v.rest(v.u(0.05, 0.1)), two());
      return cat(parts);
    },

    // ---- new types
    owl_hoot(v) {
      const base = v.u(380, 520) * v.kx('pitch'); v.ref = base;
      const quaver = v.k('quaver');
      const hoot = (d, wobble) => {
        const c = cat([v.sweep(base * 0.9, base, d * 0.18, 0.6), v.sweep(base, base * 0.97, d * 0.62),
          v.sweep(base * 0.97, base * 0.86, d * 0.2, 1.5)]);
        const rate = v.u(9, 13);
        return v.note(c, { harm: [1, 0.16, 0.05, 0.02], attack: 0.22, shape: 1.2, noise: 0.06 * v.k('breath'), noiseQ: 3,
          vibHz: wobble ? rate : 0, vibDepth: wobble ? 0.012 * quaver : 0, am: wobble ? 0.45 * quaver : 0, amRate: rate });
      };
      const parts = [hoot(v.u(0.55, 0.85) * v.k('len'), false)];
      if (v.chance(v.k('full'))) {
        parts.push(v.rest(v.u(0.9, 1.4)));
        for (let i = 0, c = v.count(1, 4); i < c; i++) {
          parts.push(v.note(v.sweep(base * 0.97, base * 0.9, v.u(0.1, 0.14)), { harm: [1, 0.16, 0.05], attack: 0.3 }),
            v.rest(v.u(0.1, 0.16)));
        }
        parts.push(hoot(v.u(1.0, 1.4) * v.k('len'), true));
      }
      return cat(parts);
    },

    /* Wood pigeon, measured from a recording: "coo-COOO-coo, coo-coo", repeated, often with a two-coo
     * opening and a single long closing coo. Each coo is close to a pure sine (overtones ~50 dB down,
     * no breath noise); the throaty quality is an 8-11 Hz tremolo of about ±30%. Accented notes sit
     * near 500 Hz, the low pair near 375 Hz. */
    dove_coo(v) {
      const hi = v.u(470, 530) * v.kx('pitch'), lo = hi * v.u(0.72, 0.78) * v.ki('drop'); v.ref = Math.sqrt(hi * lo);
      const coo = cooVoice(v);
      const J = (f) => v.j(f, 0.015), D = (d) => v.j(d, 0.06);
      const parts = [];
      const add = (note, gap) => { parts.push(note); if (gap) parts.push(v.rest(v.j(gap, 0.12))); };
      if (v.chance(v.k('open'))) {   // opening "coo-coo"
        add(coo(D(0.5), J(lo * 1.22), [[J(lo * 1.3), 1, 0.8]], 0.7, 0.8, 0.8), 0.09);
        add(coo(D(0.4), J(lo * 1.2), [[J(lo * 1.22), 0.35], [J(lo * 0.92), 0.65, 0.9]], 0.3, 1, 0.9), 0.31);
      }
      for (let p = 0, c = v.count(1, 3); p < c; p++) {
        add(coo(D(0.24), J(hi * 0.93), [[J(hi * 1.04), 1, 0.5]], 0.3, 1, 0.5), 0.16);
        add(coo(D(0.57), J(hi * 0.9), [[hi, 0.2], [J(hi * 1.08), 0.45], [J(hi * 0.83), 0.35, 1.3]], 0.85, 0.6, 0.85), 0.11);
        add(coo(D(0.44), J(hi * 0.96), [[J(hi * 0.68), 1, 0.9]], 0.35, 1, 1), 0.33);
        add(coo(D(0.29), J(lo * 0.88), [[J(lo * 1.03), 1, 0.5]], 0.4, 1, 0.7), 0.1);
        add(coo(D(0.57), J(lo * 1.2), [[J(lo * 1.17), 0.3], [J(lo * 0.84), 0.7, 1.2]], 0.5, 1, 0.95), 0.23);
      }
      if (v.chance(v.k('close'))) {   // closing long coo
        parts.push(v.rest(v.u(0.7, 1.1)));
        add(coo(D(0.82), J(lo * 0.92), [[J(lo * 1.04), 0.4], [J(lo * 0.88), 0.6, 1.3]], 0.55, 0.9, 0.9));
      }
      return cat(parts);
    },

    /* A three-note "coo-COOO-coo" with the same pure, trembling tone as the wood pigeon. Timing and
     * pitch are estimated, not measured from a recording. */
    triple_coo(v) {
      const f = v.u(480, 560) * v.kx('pitch'); v.ref = f;
      const coo = cooVoice(v);
      const J = (x) => v.j(x, 0.015), D = (d) => v.j(d, 0.06);
      const parts = [];
      for (let p = 0, c = v.count(2, 4); p < c; p++) {
        parts.push(coo(D(0.26), J(f * 0.95), [[J(f), 1, 0.6]], 0.35, 1, 0.7), v.rest(v.j(0.1, 0.15)),
          coo(D(0.62), J(f), [[J(f * 1.06), 0.55, 0.8], [J(f * 0.92), 0.45, 1.3]], 0.55, 0.8, 1), v.rest(v.j(0.14, 0.15)),
          coo(D(0.34), J(f * 0.84), [[J(f * 0.76), 1, 1.1]], 0.3, 1, 0.75), v.rest(v.u(0.55, 0.8) * v.kx('pause')));
      }
      parts.pop();
      return cat(parts);
    },

    crow_caw(v) {
      let f = v.u(480, 680) * v.kx('pitch'); v.ref = f;
      const fall = v.bend(0.8, 'fall');
      const harm = [1, 0.85, 0.75, 0.65, 0.55, 0.45, 0.36, 0.28, 0.2, 0.14, 0.1];
      const parts = [];
      for (let i = 0, c = v.count(2, 5); i < c; i++) {
        const d = v.u(0.24, 0.4) * v.kx('len');
        const ct = cat([v.sweep(f * 0.9, f * 1.06, d * 0.22, 0.6), v.sweep(f * 1.06, f * fall, d * 0.78, 1.2)]);
        parts.push(v.note(ct, { harm, attack: 0.06, shape: 0.6, noise: 0.3 * v.k('harsh'), noiseMul: 2.2, noiseQ: 1.4,
          am: 0.4, amRate: v.u(35, 60) * v.kx('rasp'), amp: 1 - i * 0.05 }), v.rest(v.u(0.16, 0.32)));
        f *= v.u(0.94, 1.0);
      }
      parts.pop();
      return cat(parts);
    },

    fee_bee(v) {
      const f1 = v.u(3600, 4300) * v.kx('pitch'), f2 = f1 * v.u(0.83, 0.89) * v.ki('drop'); v.ref = (f1 + f2) / 2;
      const parts = [];
      for (let i = 0, c = v.count(1, 3); i < c; i++) {
        const d1 = v.u(0.24, 0.34), d2 = v.u(0.22, 0.32);
        parts.push(v.note(v.sweep(v.j(f1, 0.02), v.j(f1 * 0.99, 0.02), d1), { harm: [1, 0.05], attack: 0.15, shape: 1.3 }),
          v.rest(v.u(0.04, 0.08)),
          v.note(cat([v.sweep(f2 * 1.01, f2, d2 * 0.45), v.sweep(f2, f2 * 0.97, d2 * 0.55, 1.4)]),
            { harm: [1, 0.06], attack: 0.12, shape: 1.1, am: 0.25 * v.k('break'), amRate: v.u(14, 20) }),
          v.rest(v.u(0.5, 0.8)));
      }
      parts.pop();
      return cat(parts);
    },

    chick_a_dee(v) {
      const top = v.u(6500, 7800) * v.kx('click'), dee = v.u(3300, 3900) * v.kx('pitch'); v.ref = dee * 1.3;
      const click = { harm: [1, 0.2], attack: 0.1, shape: 0.6 };
      const parts = [v.note(v.sweep(top, top * 0.6, 0.045, 0.7), click), v.rest(0.035),
        v.note(v.sweep(top * 0.85, top * 0.55, 0.035, 0.7), click), v.rest(0.04)];
      for (let i = 0, c = v.count(2, 6); i < c; i++) {
        const d = v.u(0.13, 0.18);
        parts.push(v.note(v.sweep(v.j(dee, 0.02), v.j(dee * 0.97, 0.02), d),
          { harm: [1, 0.7, 0.5, 0.35, 0.22, 0.12], attack: 0.12, shape: 0.9, am: 0.65 * v.k('buzz'), amRate: v.u(120, 170) * v.kx('buzzRate'), noise: 0.1, noiseQ: 2 }),
          v.rest(v.u(0.04, 0.07)));
      }
      return cat(parts);
    },

    woodpecker(v) {
      const rate = v.u(15, 24) * v.kx('rate'), fc = v.u(900, 1500) * v.kx('tone'), slow = v.u(0, 0.012) * v.k('slow'); v.ref = fc;
      const fade = 0.45 * v.k('fade');
      const parts = [];
      for (let i = 0, c = v.count(14, 28); i < c; i++) {
        const period = (1 / rate) * (1 + slow * i);
        const level = Math.max(0, 1 - fade * (i / c)) * v.j(1, 0.15);
        parts.push(v.knock(v.j(fc, 0.04), 0.03, 0.006, level), v.rest(Math.max(0.004, period - 0.03)));
      }
      return cat(parts);
    },

    thin_seep(v) {
      const f = v.u(6800, 8200) * v.kx('pitch'); v.ref = f;
      const parts = [];
      for (let i = 0, c = v.count(3, 7); i < c; i++) {
        parts.push(v.note(v.sweep(v.j(f * 1.02, 0.02), v.j(f * 0.96, 0.02), v.u(0.04, 0.07) * v.kx('len')), { harm: [1, 0.03], attack: 0.3, shape: 1.2 }),
          v.rest(v.u(0.04, 0.08)));
      }
      if (v.chance(v.k('trill'))) {
        const tf = v.ki('tDrop'), tl = v.k('tLen');
        for (let i = 0, c = Math.max(1, Math.round(v.count(4, 8) * v.k('tNotes'))); i < c; i++) {
          const g = (i % 2 ? f * 0.84 : f * 1.03) * tf;
          parts.push(v.note(v.sweep(g, g * 0.95, 0.025 * tl), { harm: [1], attack: 0.25 }), v.rest(0.012 * tl));
        }
      }
      return cat(parts);
    },

    accel_trill(v) {
      const f = v.u(3800, 5200) * v.kx('pitch'); v.ref = f;
      const n = v.count(14, 26), p0 = v.u(0.1, 0.14) * v.kx('start'), p1 = v.u(0.03, 0.042) * v.kx('end');
      const parts = [];
      for (let i = 0; i < n; i++) {
        const p = n > 1 ? i / (n - 1) : 1;
        const period = p0 + (p1 - p0) * Math.pow(p, 0.7);
        const g = v.j(f * (1 - 0.05 * p), 0.02);
        parts.push(v.note(v.sweep(g * 1.06, g * 0.9, period * 0.5, 0.8), { harm: [1, 0.15, 0.04], attack: 0.2, shape: 0.9, amp: 0.45 + 0.55 * p }),
          v.rest(period * 0.5));
      }
      if (v.chance(v.k('buzz'))) {
        parts.push(v.note(v.sweep(f * 0.96, f * 0.93, v.u(0.3, 0.5)), { harm: [1, 0.35, 0.15], attack: 0.15, shape: 1.2, am: 0.7, amRate: v.u(40, 55) }));
      }
      return cat(parts);
    },

    buzzard_mew(v) {
      const f0 = v.u(2100, 2800) * v.kx('pitch'); v.ref = f0 * 0.8;
      const parts = [];
      for (let i = 0, c = v.count(1, 3); i < c; i++) {
        const d = v.u(0.6, 1.0) * v.kx('len');
        const ct = cat([v.sweep(f0 * 0.82, f0 * 1.06, d * 0.15, 0.6), v.sweep(f0 * 1.06, f0 * v.bend(v.u(0.5, 0.6), 'fall'), d * 0.85, 0.8)]);
        parts.push(v.note(ct, { harm: [1, 0.5, 0.3, 0.15, 0.08], attack: 0.08, shape: 0.8, noise: 0.18, noiseQ: 2, vibHz: 5, vibDepth: 0.008 }),
          v.rest(v.u(0.5, 0.9)));
      }
      parts.pop();
      return cat(parts);
    },

    duck_quack(v) {
      let f = v.u(260, 340) * v.kx('pitch'), amp = 1; v.ref = f;
      const formant = v.u(1000, 1500) * v.kx('formant');
      const parts = [];
      for (let i = 0, c = v.count(2, 6); i < c; i++) {
        const harm = [];
        for (let k = 1; k <= 18; k++) harm.push(Math.exp(-Math.pow((f * k - formant) / 550, 2)) * 0.9 + 0.3 / k);
        const d = v.u(0.12, 0.2) * v.kx('len');
        const ct = cat([v.sweep(f * 1.06, f, d * 0.3, 0.8), v.sweep(f, f * 0.85, d * 0.7, 1.4)]);
        parts.push(v.note(ct, { harm, attack: 0.05, shape: 0.5, noise: 0.2, noiseMul: 4, noiseQ: 2, am: 0.3, amRate: v.u(25, 40), amp }),
          v.rest(v.u(0.08, 0.16)));
        f *= v.u(0.93, 0.99);
        amp *= 0.92;
      }
      parts.pop();
      return cat(parts);
    },

    chatter(v) {
      const f = v.u(1500, 2300) * v.kx('pitch'); v.ref = f;
      const per = v.u(0.06, 0.09) * v.kx('spacing');
      const parts = [];
      for (let i = 0, c = v.count(5, 12); i < c; i++) {
        const d = v.u(0.035, 0.055);
        parts.push(v.note(v.sweep(v.j(f * 1.1, 0.05), v.j(f * 0.9, 0.05), d),
          { harm: [1, 0.85, 0.7, 0.6, 0.5, 0.4, 0.3], attack: 0.05, shape: 0.4, noise: 0.55 * v.k('noise'), noiseMul: 1.6, noiseQ: 1 }),
          v.rest(Math.max(0.01, per - d)));
      }
      return cat(parts);
    },

    warble_song(v) {
      const lo = v.u(1600, 2200) * v.kx('pitch'), hi = lo * v.bend(v.u(1.7, 2.3), 'span'); v.ref = Math.sqrt(lo * hi);
      const flute = { harm: [1, 0.15, 0.04], attack: 0.18, shape: 1 };
      const pick = () => lo * Math.pow(hi / lo, v.rng.random());
      const motif = () => ({ kind: v.rng.int(0, 6), f: pick(), d: v.u(0.06, 0.22), r: v.u(1.15, 1.6), m: v.rng.int(3, 6) });
      const sing = (m) => {
        const f = v.j(m.f, 0.04), d = v.j(m.d, 0.1), out = [];
        switch (m.kind) {
          case 0: out.push(v.note(v.sweep(f, f * m.r, d, 0.8), flute)); break;
          case 1: out.push(v.note(v.sweep(f * m.r, f, d, 1.2), flute)); break;
          case 2: out.push(v.note(cat([v.sweep(f, f * m.r, d * 0.5, 0.7), v.sweep(f * m.r, f * 0.95, d * 0.5, 1.3)]), flute)); break;
          case 3: out.push(v.note(v.sweep(f, f * 0.98, d), { ...flute, vibHz: v.u(6, 10), vibDepth: 0.01 })); break;
          case 4:
            for (let i = 0; i < m.m; i++) out.push(v.note(v.sweep(f * 1.08, f * 0.92, 0.03), flute), v.rest(0.015));
            break;
          default:
            for (let i = 0; i < m.m; i++) {
              const g = i % 2 ? f * m.r : f;
              out.push(v.note(v.sweep(g, g * 0.97, 0.035), flute), v.rest(0.01));
            }
        }
        return cat(out);
      };
      const motifs = [];
      for (let i = 0, c = v.rng.int(2, 4); i < c; i++) motifs.push(motif());
      const parts = [];
      for (let s = 0, c = v.count(4, 9); s < c; s++) {
        const m = v.chance(v.k('fresh')) ? motif() : motifs[v.rng.int(0, motifs.length)];
        parts.push(sing(m), v.rest(v.u(0.025, 0.09)));
      }
      if (v.chance(v.k('twitter'))) {
        for (let i = 0, c = v.count(3, 7); i < c; i++) {
          const g = v.j(hi * v.u(1.3, 1.8), 0.05);
          parts.push(v.note(v.sweep(g, g * 0.85, v.u(0.02, 0.035)), { harm: [1, 0.05], attack: 0.2 }), v.rest(v.u(0.01, 0.025)));
        }
      }
      return cat(parts);
    },

    churr(v) {
      const f = v.u(700, 1100) * v.kx('pitch'); v.ref = f;
      const segs = [];
      let g = f;
      for (let i = 0, c = v.count(3, 6); i < c; i++) {
        const next = v.chance(0.5) ? f : f * v.bend(v.u(0.8, 0.9), 'step');
        segs.push(v.sweep(g, next, 0.05), v.sweep(next, next * v.u(0.98, 1.02), v.u(0.3, 0.7)));
        g = next;
      }
      return v.note(cat(segs), { harm: [1, 0.6, 0.4, 0.3, 0.2], attack: 0.04, shape: 0.3, noise: 0.25, noiseQ: 2, am: 0.92 * v.k('depth'), amRate: v.u(28, 42) * v.kx('rate') });
    },

    /* Song thrush style: short phrases of whistles, slurs, rattles, harsh notes and low "chook"s, each
     * phrase repeated a few times before the next. Crescendo makes the repeats grow louder, as in a
     * nightingale's "piu piu piu". */
    phrase_song(v) {
      const lo = v.u(1800, 2400) * v.kx('pitch'), hi = lo * v.bend(v.u(2.2, 2.8), 'span'); v.ref = Math.sqrt(lo * hi);
      const pick = () => lo * Math.pow(hi / lo, v.rng.random());
      const flute = { harm: [1, 0.12, 0.03], attack: 0.15 };
      const weights = [1, 0.8, 0.5 * v.k('rattle'), 0.35 * v.k('rattle'), 0.3 * v.k('low')];
      const total = weights.reduce((a, b) => a + b, 0);
      const kindOf = () => {
        let r = v.rng.random() * total;
        for (let k = 0; k < weights.length; k++) if ((r -= weights[k]) < 0) return k;
        return 0;
      };
      const element = () => {
        const up = v.chance(0.5), r = v.u(1.2, 1.6);
        return { kind: kindOf(), f: pick(), d: v.u(0.06, 0.18), bend: v.u(0.94, 1.06), r: up ? r : 1 / r, m: v.rng.int(4, 9),
          low: lo * v.u(0.45, 0.65) };
      };
      const sing = (e, amp) => {
        const f = v.j(e.f, 0.02), d = v.j(e.d, 0.06);
        switch (e.kind) {
          case 0: return v.note(v.sweep(f, f * e.bend, d), { ...flute, amp, vibHz: 7, vibDepth: 0.006 });
          case 1: return v.note(v.sweep(f, f * e.r, d, e.r > 1 ? 0.8 : 1.3), { ...flute, amp });
          case 2: {
            const out = [];
            for (let i = 0; i < e.m; i++) {
              out.push(v.note(v.sweep(f * 1.05, f * 0.9, 0.018), { harm: [1, 0.5, 0.3, 0.15], attack: 0.1, shape: 0.6, amp }), v.rest(0.022));
            }
            return cat(out);
          }
          case 3: return v.note(v.sweep(f * 1.1, f * 0.85, d * 0.6),
            { harm: [1, 0.7, 0.5, 0.35, 0.2], attack: 0.05, shape: 0.6, noise: 0.35, noiseMul: 1.5, noiseQ: 1.5, amp });
          default: {
            const g = v.j(e.low, 0.02);
            return v.note(v.sweep(g * 1.1, g * 0.9, 0.06, 0.8), { harm: [1, 0.6, 0.4, 0.25, 0.12], attack: 0.04, shape: 0.5, amp });
          }
        }
      };
      const cres = v.k('crescendo');
      const parts = [];
      for (let p = 0, c = v.count(4, 8); p < c; p++) {
        const phrase = [];
        for (let i = 0, n = v.rng.int(1, 4); i < n; i++) phrase.push(element());
        const reps = Math.max(1, Math.round(v.rng.int(2, 5) * v.k('repeat')));
        for (let r = 0; r < reps; r++) {
          const amp = reps > 1 ? 1 - 0.75 * cres * (1 - r / (reps - 1)) : 1;
          for (const e of phrase) parts.push(sing(e, amp), v.rest(v.u(0.02, 0.05)));
          parts.push(v.rest(v.u(0.06, 0.14)));
        }
        parts.push(v.rest(v.u(0.25, 0.55) * v.kx('pause')));
      }
      return cat(parts);
    },

    /* Chaffinch style: a run of repeated notes that steps down in pitch and speeds up, ending in a
     * flourish or a scratchy twitter. With one note per step and slow notes it becomes a redwing's
     * falling "tree-tree-tru-tru". */
    cascade(v) {
      const top = v.u(5200, 6200) * v.kx('pitch'); v.ref = top * 0.7;
      const step = Math.pow(2, -v.k('drop') / 12), accel = v.k('accel');
      let f = top, period = v.u(0.09, 0.11) * v.kx('period');
      const tone = { harm: [1, 0.25, 0.08], attack: 0.12, shape: 0.9 };
      const parts = [];
      for (let s = 0, steps = Math.max(1, Math.round(v.rng.int(2, 5) * v.k('steps'))); s < steps; s++) {
        const n = Math.max(1, Math.round(v.rng.int(3, 6) * v.k('repeat')));
        const kind = v.rng.int(0, 3), d = period * 0.65;
        for (let i = 0; i < n; i++) {
          const g = v.j(f, 0.015);
          const ct = kind === 0 ? v.sweep(g * 1.12, g * 0.84, d, 0.8)
            : kind === 1 ? cat([v.sweep(g * 0.9, g * 1.1, d * 0.4), v.sweep(g * 1.1, g * 0.86, d * 0.6, 1.2)])
              : v.sweep(g * 1.03, g * 0.95, d);
          parts.push(v.note(ct, { ...tone, amp: 0.75 + 0.25 * (s / Math.max(1, steps - 1)) }), v.rest(period - d));
        }
        f *= step * v.j(1, 0.03);
        period *= accel;
      }
      if (v.chance(v.k('twitter'))) {
        parts.push(v.rest(0.04));
        for (let i = 0, c = v.count(5, 10); i < c; i++) {
          const g = top * v.u(0.7, 1.3);
          parts.push(v.note(v.sweep(g * 1.1, g * 0.85, v.u(0.015, 0.03)),
            { harm: [1, 0.5, 0.3], attack: 0.1, shape: 0.6, noise: 0.25, noiseQ: 2, amp: 0.6 }), v.rest(v.u(0.012, 0.03)));
        }
      } else if (v.chance(v.k('flourish'))) {
        parts.push(v.rest(0.04));
        const g = f * 0.9;
        parts.push(v.note(cat([v.sweep(g, g * 1.55, 0.09, 0.8), v.sweep(g * 1.55, g * 0.7, 0.2, 1.2)]), { ...tone, attack: 0.1, amp: 1 }));
      }
      return cat(parts);
    },

    /* House martin style: a soft twitter of short "prrt" notes, each with a fast roll. */
    rolled_chirp(v) {
      const f = v.u(3000, 3800) * v.kx('pitch'); v.ref = f;
      const parts = [];
      for (let i = 0, c = v.count(5, 12); i < c; i++) {
        const d = v.u(0.04, 0.09) * v.kx('len');
        const g = v.j(f * v.u(0.85, 1.15), 0.03);
        const kind = v.rng.int(0, 3);
        const ct = kind === 0 ? v.sweep(g * 0.9, g * 1.1, d)
          : kind === 1 ? v.sweep(g * 1.1, g * 0.88, d)
            : cat([v.sweep(g * 0.92, g * 1.08, d * 0.5), v.sweep(g * 1.08, g * 0.95, d * 0.5)]);
        parts.push(v.note(ct, { harm: [1, 0.3, 0.12], attack: 0.15, shape: 0.9, am: 0.7 * v.k('roll'),
          amRate: v.u(60, 90) * v.kx('rollRate'), amp: v.u(0.6, 1) }), v.rest(v.u(0.03, 0.15)));
      }
      parts.pop();
      return cat(parts);
    },

    /* Herring gull style "long call": one or two drawn-out "kyaaow" wails, then a run of shorter
     * "kyow"s that slows, falls and fades. Tuned by description, not measured from a recording. */
    gull_call(v) {
      const f = v.u(950, 1150) * v.kx('pitch'); v.ref = f;
      const formant = v.u(2600, 3000) * v.kx('formant');
      const fall = v.bend(0.68, 'fall');
      const cry = (g, d, amp) => {
        const harm = [];
        for (let k = 1; k <= 9; k++) harm.push(Math.exp(-Math.pow((g * k - formant) / 900, 2)) + 0.35 / k);
        const ct = cat([v.sweep(g * 0.72, g * 1.06, d * 0.18, 0.5), v.sweep(g * 1.06, g, d * 0.37),
          v.sweep(g, g * fall, d * 0.45, 1.4)]);
        return v.note(ct, { harm, attack: 0.07, shape: 0.55, noise: 0.08, noiseMul: 2.5, noiseQ: 2, am: 0.2,
          amRate: v.u(60, 90), vibHz: v.u(7, 11), vibDepth: 0.008, amp });
      };
      const parts = [];
      if (v.chance(v.k('wail'))) {
        for (let i = 0, c = v.count(1, 3); i < c; i++) {
          parts.push(cry(v.j(f, 0.03), v.u(0.5, 0.75) * v.kx('long'), 0.85), v.rest(v.u(0.18, 0.3)));
        }
      }
      for (let i = 0, c = v.count(4, 8); i < c; i++) {
        const p = c > 1 ? i / (c - 1) : 0;
        parts.push(cry(v.j(f * (1 - 0.12 * p), 0.02), v.u(0.18, 0.24) * v.kx('short') * (1 + 0.25 * p), 1 - 0.4 * p),
          v.rest(v.u(0.07, 0.1) * (1 + 0.6 * p)));
      }
      parts.pop();
      return cat(parts);
    },
  };

  const TYPE_INFO = {
    tweet: { label: 'Tweet', desc: '3 to 5 short, bright notes, each a small up-down bend.' },
    two_note: { label: 'Two-note whistle', desc: 'A clear high-low or low-high whistle, once or twice.' },
    trill: { label: 'Trill', desc: 'A fast run of pulses with a rising-and-falling pitch and a swell.' },
    desc_whistle: { label: 'Descending whistle', desc: 'One long, soft, falling whistle, sometimes with a lead-in.' },
    rising_chirp: { label: 'Rising chirp', desc: 'One to three quick upward sweeps: "wit?".' },
    cuckoo: { label: 'Cuckoo', desc: 'The soft "cu-ckoo": a short high-ish note, then a longer lower one.' },
    owl_hoot: { label: 'Owl hoot', desc: 'A long low hoot, then short "hu"s and a quavering final hoot.' },
    dove_coo: { label: 'Dove coo', desc: 'The wood pigeon\'s "coo-COOO-coo, coo-coo": pure, trembling coos, repeated.' },
    triple_coo: { label: 'Three-note coo', desc: 'A repeated "coo-COOO-coo" with a long, accented middle note.' },
    crow_caw: { label: 'Crow caw', desc: 'Harsh, noisy, falling "kraa" calls.' },
    fee_bee: { label: 'Fee-bee', desc: 'A pure two-note whistle, the second lower with a small break.' },
    chick_a_dee: { label: 'Chick-a-dee', desc: 'Two high clicks, then buzzy "dee" notes.' },
    woodpecker: { label: 'Woodpecker drum', desc: 'A rapid burst of wooden knocks, slowing slightly.' },
    thin_seep: { label: 'Thin seep', desc: 'Very high, thin "see" notes, sometimes ending in a tiny trill.' },
    accel_trill: { label: 'Accelerating trill', desc: 'A trill that speeds up into a buzzy shimmer.' },
    buzzard_mew: { label: 'Raptor mew', desc: 'A drawn-out, falling "pee-yaa".' },
    duck_quack: { label: 'Quack', desc: 'Nasal quacks, falling in pitch and level.' },
    chatter: { label: 'Chatter', desc: 'A dry, noisy "chack-chack" rattle.' },
    warble_song: { label: 'Warble song', desc: 'A random fluted song built from repeated motifs, often with a high twitter at the end.' },
    churr: { label: 'Churr', desc: 'A long mechanical purring trill that shifts between two pitches.' },
    phrase_song: { label: 'Repeated phrases', desc: 'Short varied phrases, each repeated a few times before the next, like a song thrush.' },
    cascade: { label: 'Descending cascade', desc: 'Repeated notes that step down and speed up, ending in a flourish, like a chaffinch.' },
    rolled_chirp: { label: 'Rolled chirps', desc: 'A soft twitter of short rolled "prrt" notes, like a house martin.' },
    gull_call: { label: 'Seagull call', desc: 'Long wailing "kyaaow" cries, then a falling "kyow-kyow-kyow" laugh.' },
  };

  // ---------------------------------------------------------------- presets

  const PRESETS = [
    // The six basic call types at their default settings.
    { id: 'basic_tweet', group: 'Basic calls', name: 'Tweet', type: 'tweet', file: 'bird_tweet' },
    { id: 'basic_two_note', group: 'Basic calls', name: 'Two-note whistle', type: 'two_note', file: 'bird_two_note' },
    { id: 'basic_trill', group: 'Basic calls', name: 'Trill', type: 'trill', file: 'bird_trill' },
    { id: 'basic_desc_whistle', group: 'Basic calls', name: 'Descending whistle', type: 'desc_whistle', file: 'bird_desc_whistle' },
    { id: 'basic_rising_chirp', group: 'Basic calls', name: 'Rising chirp', type: 'rising_chirp', file: 'bird_rising_chirp' },
    { id: 'basic_cuckoo', group: 'Basic calls', name: 'Cuckoo', type: 'cuckoo', file: 'bird_cuckoo' },

    // Woodland
    { id: 'blackbird', group: 'Woodland', name: 'Blackbird song', type: 'warble_song', file: 'bird_blackbird',
      params: { speed: 0.9, reverb: 0.22, reverbTime: 1.4, maxLen: 4 } },
    { id: 'robin', group: 'Woodland', name: 'Robin song', type: 'warble_song', file: 'bird_robin',
      params: { pitch: 6, speed: 1.3, bright: 0.6, notes: 1.3, maxLen: 4 } },
    { id: 'fee_bee', group: 'Woodland', name: 'Fee-bee whistle', type: 'fee_bee', file: 'bird_fee_bee', params: { maxLen: 3 } },
    { id: 'chickadee', group: 'Woodland', name: 'Chick-a-dee', type: 'chick_a_dee', file: 'bird_chickadee' },
    { id: 'woodpecker', group: 'Woodland', name: 'Woodpecker drumming', type: 'woodpecker', file: 'bird_woodpecker',
      params: { room: 1.4, roomSize: 1.6, reverb: 0.25, maxLen: 3 } },
    { id: 'goldcrest', group: 'Woodland', name: 'Goldcrest seeps', type: 'thin_seep', file: 'bird_goldcrest' },
    { id: 'wood_warbler', group: 'Woodland', name: 'Wood warbler trill', type: 'accel_trill', file: 'bird_wood_warbler', params: { maxLen: 3 } },
    { id: 'canary', group: 'Woodland', name: 'Canary roller', type: 'trill', file: 'bird_canary',
      params: { speed: 1.35, notes: 1.8, warble: 0.012, warbleRate: 32, maxLen: 3 } },
    { id: 'fieldfare', group: 'Woodland', name: 'Fieldfare chatter', type: 'chatter', file: 'bird_chatter' },
    { id: 'dawn_far', group: 'Woodland', name: 'Distant dawn song', type: 'warble_song', file: 'bird_distant_song',
      params: { distance: 0.6, reverb: 0.45, reverbTime: 2.2, maxLen: 5 } },

    // Songbirds: species presets, tuned by description rather than measured from recordings
    { id: 'wren', group: 'Songbirds', name: 'Wren', type: 'warble_song', file: 'bird_wren',
      params: { 'warble_song.pitch': 3300, 'warble_song.span': 1.2, 'warble_song.fresh': 0.6, 'warble_song.twitter': 1,
        speed: 1.5, notes: 3.5, bright: 1.2, maxLen: 6 } },
    { id: 'song_thrush', group: 'Songbirds', name: 'Song thrush', type: 'phrase_song', file: 'bird_thrush',
      params: { reverb: 0.15, reverbTime: 1.5, maxLen: 8 } },
    { id: 'nightingale', group: 'Songbirds', name: 'Nightingale', type: 'phrase_song', file: 'bird_nightingale',
      params: { 'phrase_song.pitch': 1700, 'phrase_song.span': 1.3, 'phrase_song.repeat': 1.7, 'phrase_song.crescendo': 0.9,
        'phrase_song.rattle': 1.8, 'phrase_song.low': 4, 'phrase_song.pause': 650, reverb: 0.3, reverbTime: 2, maxLen: 8 } },
    { id: 'blue_tit', group: 'Songbirds', name: 'Blue tit', type: 'thin_seep', file: 'bird_blue_tit',
      params: { 'thin_seep.pitch': 7000, 'thin_seep.trill': 1, 'thin_seep.tDrop': 7, 'thin_seep.tLen': 2.4, 'thin_seep.tNotes': 2,
        notes: 0.55, maxLen: 3 } },
    { id: 'chaffinch', group: 'Songbirds', name: 'Chaffinch', type: 'cascade', file: 'bird_chaffinch', params: { 'cascade.steps': 1.25, 'cascade.repeat': 1.2, 'cascade.period': 140, maxLen: 4 } },
    { id: 'redwing', group: 'Songbirds', name: 'Redwing', type: 'cascade', file: 'bird_redwing',
      params: { 'cascade.pitch': 3600, 'cascade.steps': 1.6, 'cascade.repeat': 0.25, 'cascade.drop': 1.5, 'cascade.period': 220,
        'cascade.accel': 0.97, 'cascade.twitter': 1, reverb: 0.15, maxLen: 4 } },
    { id: 'skylark', group: 'Songbirds', name: 'Skylark', type: 'warble_song', file: 'bird_skylark',
      params: { 'warble_song.pitch': 2600, 'warble_song.span': 1.4, 'warble_song.fresh': 0.7, 'warble_song.twitter': 0.9,
        speed: 1.35, notes: 5, distance: 0.25, reverb: 0.1, maxLen: 8 } },
    { id: 'house_martin', group: 'Songbirds', name: 'House martin', type: 'rolled_chirp', file: 'bird_house_martin',
      params: { notes: 1.8, maxLen: 4 } },

    // Night
    { id: 'tawny_owl', group: 'Night', name: 'Tawny owl', type: 'owl_hoot', file: 'bird_owl',
      params: { reverb: 0.3, reverbTime: 2, maxLen: 5 } },
    { id: 'owl_far', group: 'Night', name: 'Owl across the valley', type: 'owl_hoot', file: 'bird_owl_far',
      params: { distance: 0.75, reverb: 0.55, reverbTime: 3, echo: 0.25, echoTime: 0.45, maxLen: 6 } },
    { id: 'nightjar', group: 'Night', name: 'Nightjar churr', type: 'churr', file: 'bird_nightjar', params: { maxLen: 4 } },
    { id: 'night_whistle', group: 'Night', name: 'Night whistle', type: 'desc_whistle', file: 'bird_night_whistle',
      params: { pitch: -5, speed: 0.7, reverb: 0.5, reverbTime: 2.5, maxLen: 4 } },

    // Water and open country
    { id: 'mallard', group: 'Water & open land', name: 'Mallard quacks', type: 'duck_quack', file: 'duck_quack', params: { maxLen: 3 } },
    { id: 'duck_chorus', group: 'Water & open land', name: 'Busy duck', type: 'duck_quack', file: 'duck_busy',
      params: { notes: 1.6, speed: 1.3, rasp: 0.15, maxLen: 3 } },
    { id: 'wood_pigeon', group: 'Water & open land', name: 'Wood pigeon', type: 'dove_coo', file: 'bird_pigeon',
      params: { room: 0.4, maxLen: 8 } },
    { id: 'collared_dove', group: 'Water & open land', name: 'Collared dove', type: 'triple_coo', file: 'bird_dove',
      params: { room: 0.4, maxLen: 6 } },
    { id: 'seagull', group: 'Water & open land', name: 'Seagull', type: 'gull_call', file: 'bird_seagull',
      params: { reverb: 0.12, reverbTime: 1.4, maxLen: 6 } },
    { id: 'gull', group: 'Water & open land', name: 'Gull cry', type: 'buzzard_mew', file: 'bird_gull',
      params: { pitch: -3, speed: 1.6, notes: 1.8, rasp: 0.18, bright: 1.4, maxLen: 3 } },

    // Raptors and crows
    { id: 'buzzard', group: 'Raptors & crows', name: 'Buzzard mew', type: 'buzzard_mew', file: 'bird_buzzard',
      params: { reverb: 0.25, reverbTime: 2, maxLen: 3.5 } },
    { id: 'hawk', group: 'Raptors & crows', name: 'Hawk scream', type: 'buzzard_mew', file: 'bird_hawk',
      params: { pitch: 3, rasp: 0.3, bright: 1.5, breath: 0.1, maxLen: 3 } },
    { id: 'crow', group: 'Raptors & crows', name: 'Crow caw', type: 'crow_caw', file: 'bird_crow', params: { maxLen: 3 } },
    { id: 'raven', group: 'Raptors & crows', name: 'Raven croak', type: 'crow_caw', file: 'bird_raven',
      params: { pitch: -7, speed: 0.8, rasp: 0.45, breath: 0.15, reverb: 0.2, maxLen: 3.5 } },
    { id: 'magpie', group: 'Raptors & crows', name: 'Magpie rattle', type: 'chatter', file: 'bird_magpie',
      params: { speed: 1.3, notes: 1.6, bright: 1.4, rasp: 0.2 } },

    // Fun and experimental
    { id: 'robot', group: 'Experimental', name: 'Robot bird', type: 'warble_song', file: 'bird_robot',
      params: { warble: 0.03, warbleRate: 55, bright: 1.8, variation: 0, maxLen: 4 } },
    { id: 'giant', group: 'Experimental', name: 'Giant bird', type: 'tweet', file: 'bird_giant',
      params: { pitch: -16, speed: 0.45, reverb: 0.4, reverbTime: 2.5, maxLen: 4 } },
    { id: 'tiny', group: 'Experimental', name: 'Tiny bird', type: 'two_note', file: 'bird_tiny', params: { pitch: 9, speed: 1.6 } },
    { id: 'space', group: 'Experimental', name: 'Space chirp', type: 'rising_chirp', file: 'bird_space',
      params: { echo: 0.6, echoTime: 0.28, reverb: 0.5, reverbTime: 3, range: 1.8, maxLen: 5 } },
    { id: 'alien', group: 'Experimental', name: 'Alien trill', type: 'trill', file: 'bird_alien',
      params: { range: 2.6, warble: 0.04, warbleRate: 9, pitch: -4, reverb: 0.3, maxLen: 3 } },
    { id: 'underwater', group: 'Experimental', name: 'Underwater whistle', type: 'desc_whistle', file: 'bird_underwater',
      params: { distance: 0.9, warble: 0.05, warbleRate: 9, reverb: 0.6, reverbTime: 2, maxLen: 3 } },
  ];

  // ---------------------------------------------------------------- effects

  /** Mono Freeverb-style reverb: eight damped combs, then four allpasses. */
  function reverb(x, sr, t60, damp) {
    const N = x.length, out = new Float32Array(N), s = sr / 44100;
    for (const c of [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617]) {
      const D = Math.max(1, Math.round(c * s)), buf = new Float32Array(D);
      const g = Math.pow(10, -3 * D / (t60 * sr));
      let idx = 0, filt = 0;
      for (let i = 0; i < N; i++) {
        const o = buf[idx];
        filt = o * (1 - damp) + filt * damp;
        buf[idx] = x[i] + filt * g;
        if (++idx === D) idx = 0;
        out[i] += o;
      }
    }
    for (const c of [556, 441, 341, 225]) {
      const D = Math.max(1, Math.round(c * s)), buf = new Float32Array(D);
      let idx = 0;
      for (let i = 0; i < N; i++) {
        const b = buf[idx], inp = out[i];
        buf[idx] = inp + b * 0.5;
        out[i] = b - inp;
        if (++idx === D) idx = 0;
      }
    }
    return out;
  }
  const REVERB_GAIN = 0.045; // measured so that at Reverb 100% the tail is about as loud as the dry call

  function lowpass(x, sr, fc) {
    const w0 = TAU * fc / sr, alpha = Math.sin(w0) / (2 * Math.SQRT1_2), cw = Math.cos(w0);
    const a0 = 1 + alpha;
    const b0 = (1 - cw) / 2 / a0, b1 = (1 - cw) / a0, b2 = b0, a1 = -2 * cw / a0, a2 = (1 - alpha) / a0;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const x0 = x[i], y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
      x[i] = y0;
    }
  }

  /** Room taps, reverb, echo, distance, trimming, normalising and edge fades. */
  function finish(y, P, sr) {
    let pad = 0.25;
    const wetAmt = clamp(P.reverb + 0.35 * P.distance, 0, 1);
    if (wetAmt > 0) pad += P.reverbTime * 1.1;
    if (P.echo > 0.001) pad += P.echoTime * Math.min(14, Math.ceil(Math.log(0.01) / Math.log(P.echo)));
    const want = y.length + Math.round(pad * sr);
    const N = Math.max(1, Math.min(want, Math.round(P.maxLen * sr)));
    const truncated = want > N;
    const x = new Float32Array(N);
    x.set(y.subarray(0, Math.min(y.length, N)));

    if (P.room > 0) {
      const tail = new Float32Array(N);
      for (const [d, g] of [[0.017, 0.22], [0.041, 0.12], [0.083, 0.06]]) {
        const D = Math.round(d * P.roomSize * sr);
        if (D <= 0 || D >= N) continue;
        for (let i = D; i < N; i++) tail[i] += x[i - D] * g * P.room;
      }
      for (let i = 0; i < N; i++) x[i] += tail[i];
    }
    if (wetAmt > 0) {
      const wet = reverb(x, sr, P.reverbTime, 0.25 + 0.5 * P.distance);
      for (let i = 0; i < N; i++) x[i] = x[i] * (1 - 0.5 * wetAmt) + wet[i] * wetAmt * REVERB_GAIN;
    }
    if (P.echo > 0.001) {
      const D = Math.max(1, Math.round(P.echoTime * sr)), a = 1 - Math.exp(-TAU * 6000 / sr);
      let s = 0;
      for (let i = D; i < N; i++) { s += a * (x[i - D] - s); x[i] += P.echo * s; }
    }
    if (P.distance > 0.001) lowpass(x, sr, Math.min(sr * 0.45, 18000 * Math.pow(0.15, P.distance)));

    let peak = 0;
    for (let i = 0; i < N; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; }
    let end = N;
    if (P.trim && peak > 0) {
      const thr = peak * 0.001;
      let k = N - 1;
      while (k > 0 && Math.abs(x[k]) < thr) k--;
      end = Math.min(N, k + Math.round(0.02 * sr));
    }
    const out = x.slice(0, Math.max(1, end));
    const gain = peak > 0 ? (P.normalize ? Math.pow(10, P.peak / 20) / peak : peak > 1 ? 1 / peak : 1) : 1;
    for (let i = 0; i < out.length; i++) out[i] *= gain;
    const fadeIn = Math.min(out.length, Math.round(0.004 * sr));
    const fadeOut = Math.min(out.length, Math.round((truncated && end === N ? 0.05 : 0.004) * sr));
    for (let i = 0; i < fadeIn; i++) out[i] *= i / fadeIn;
    for (let i = 0; i < fadeOut; i++) out[out.length - 1 - i] *= i / fadeOut;
    return { samples: out, rawPeak: peak, truncated: truncated && end === N };
  }

  // ---------------------------------------------------------------- render

  function render(type, params, seed) {
    const P = Object.assign({}, DEFAULTS, params || {});
    const sr = Number(P.sampleRate) || 44100;
    const gen = TYPES[type] || TYPES.tweet;
    const v = new Voice(P, sr, seed >>> 0);
    v.type = TYPES[type] ? type : 'tweet';
    const parts = [];
    const reps = Math.max(1, Math.round(P.repeats));
    for (let r = 0; r < reps; r++) {
      parts.push(gen(v));
      if (r < reps - 1) parts.push(new Float32Array(Math.round(P.phraseGap / P.speed * sr)));
    }
    const done = finish(cat(parts), P, sr);
    return { samples: done.samples, sampleRate: sr, duration: done.samples.length / sr, truncated: done.truncated,
      type, seed: seed >>> 0, params: P };
  }

  // ---------------------------------------------------------------- analysis and files

  function makeFFT(N) {
    const bits = Math.round(Math.log2(N));
    const rev = new Uint32Array(N), cos = new Float64Array(N / 2), sin = new Float64Array(N / 2);
    for (let i = 0; i < N; i++) { let r = 0; for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b); rev[i] = r; }
    for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(TAU * i / N); sin[i] = -Math.sin(TAU * i / N); }
    return function fft(re, im) {
      for (let i = 0; i < N; i++) {
        const j = rev[i];
        if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      for (let size = 2; size <= N; size <<= 1) {
        const half = size >> 1, step = N / size;
        for (let i = 0; i < N; i += size) {
          for (let k = 0; k < half; k++) {
            const a = i + k, b = a + half, c = cos[k * step], s = sin[k * step];
            const tr = re[b] * c - im[b] * s, ti = re[b] * s + im[b] * c;
            re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
          }
        }
      }
    };
  }

  /** Short-time Fourier transform: magnitudes in dB (full scale) as frames × bins. */
  function stft(samples, fftSize, hop) {
    const fft = makeFFT(fftSize), bins = fftSize / 2;
    const win = new Float64Array(fftSize);
    let wsum = 0;
    for (let i = 0; i < fftSize; i++) { win[i] = 0.5 - 0.5 * Math.cos(TAU * i / fftSize); wsum += win[i]; }
    const frames = Math.max(1, Math.ceil(samples.length / hop));
    const data = new Float32Array(frames * bins);
    const re = new Float64Array(fftSize), im = new Float64Array(fftSize);
    let max = -200;
    for (let f = 0; f < frames; f++) {
      const start = f * hop - fftSize / 2;
      for (let i = 0; i < fftSize; i++) {
        const k = start + i;
        re[i] = k >= 0 && k < samples.length ? samples[k] * win[i] : 0;
        im[i] = 0;
      }
      fft(re, im);
      for (let b = 0; b < bins; b++) {
        const db = 20 * Math.log10(Math.hypot(re[b], im[b]) * 2 / wsum + 1e-10);
        data[f * bins + b] = db;
        if (db > max) max = db;
      }
    }
    return { data, frames, bins, hop, fftSize, max };
  }

  /** The frequency carrying the most energy over the whole sound. */
  function dominantFrequency(spec, sr) {
    const sum = new Float64Array(spec.bins);
    for (let f = 0; f < spec.frames; f++)
      for (let b = 1; b < spec.bins; b++) sum[b] += Math.pow(10, spec.data[f * spec.bins + b] / 10);
    let best = 1;
    for (let b = 1; b < spec.bins; b++) if (sum[b] > sum[best]) best = b;
    return best * sr / spec.fftSize;
  }

  /** 16-bit mono PCM WAV with a little deterministic triangular dither. */
  function encodeWav(samples, sr) {
    const n = samples.length, buf = new ArrayBuffer(44 + n * 2), dv = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); dv.setUint32(4, 36 + n * 2, true); str(8, 'WAVE');
    str(12, 'fmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
    dv.setUint32(24, sr, true); dv.setUint32(28, sr * 2, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true);
    str(36, 'data'); dv.setUint32(40, n * 2, true);
    const r = mulberry32(12345);
    for (let i = 0; i < n; i++) {
      const s = clamp(samples[i], -1, 1) * 32767 + (r() - r());
      dv.setInt16(44 + i * 2, clamp(Math.round(s), -32768, 32767), true);
    }
    return buf;
  }

  return { PARAMS, DEFAULTS, TYPES, TYPE_INFO, PRESETS, Voice, render, stft, dominantFrequency, encodeWav, hashSeed, Rng };
});
