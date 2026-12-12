# Bird Sound Generator

Synthesises bird calls in the browser and exports them as sound files. No
recordings are used: every sound is computed, and the same call type,
parameters and seed always give the same samples.

Open `index.html` in a browser. There is no server, install or build step.

- 24 call types and 45 presets (basic calls, woodland, songbirds, night, water
  and open land, raptors and crows, experimental), with parameters, effects and
  a spectrogram.
- Your own presets and favourite sounds are kept in the browser. Presets can be
  exported and imported as JSON.
- Export one sound or a batch, as WAV or OGG Vorbis, by download or straight
  into a folder (Chrome and Edge).

Keys: Space plays, ← and → step through seeds, R picks a random seed, M
mutates, W goes wild.

## Network

WAV export works offline. OGG and ZIP export load
[wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) and
[JSZip](https://stuk.github.io/jszip/) from the jsDelivr CDN when first used.

## Files

- `index.html` - the page and its styles
- `synth.js` - the synthesis engine; it has no DOM code and also loads in Node
- `app.js` - the interface
