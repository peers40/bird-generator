# Bird Sound Generator

Synthesises bird calls in the browser and exports them as sound files. No
recordings are used: every sound is computed, and the same call type,
parameters and seed always give the same samples.

![Bird Sound Generator showing a blackbird song and its spectrogram](docs/screenshot.png)

## Get started

**[Use it online](https://peers40.github.io/bird-generator/)**, or download the repository
(**Code > Download ZIP** on GitHub, or `git clone`) and open `index.html` in a
current browser. There is no server, install or build step.

## User manual

### Find a sound

1. Pick one of the presets on the left (type in **Search presets** to narrow them
   down), or choose a **Call type** on the right.
2. **Play** it. Change the sliders: call shape, pitch, rhythm, tone and effects.
   Double-click a slider's name to put it back.
3. Change the **seed** for another take of the same call: the arrows step through
   seeds and **New** picks a random one.
4. **Mutate** nudges some settings, **Wild** picks a random call type and
   settings, and **Reset to preset** undoes your changes.

**Loop** repeats the sound and **Auto-play** plays it after every change. Click
in the spectrogram to play from that point; the menus above it change how it is
drawn.

| Key | Action |
| --- | --- |
| `Space` | Play or stop |
| `←` `→` | Previous or next seed |
| `R` | Random seed |
| `M` | Mutate |
| `W` | Wild |

### Keep it

- **History** lists what you made; the star keeps a sound.
- **Save current…** stores your settings as your own preset. **Export** and
  **Import** move your presets as a JSON file.
- **Copy link** copies the page address, which holds the whole sound.

Presets and history are stored in your browser.

### Export it

1. Set the file name, the number after it, and the format (WAV or OGG).
2. **Download** saves this sound. **Save to folder** writes it straight into a
   folder you pick (Chrome and Edge).
3. For variations, set **Batch** to the number of takes: they use consecutive
   seeds, and go into a **ZIP** or into the folder.

## Network

WAV export works offline. OGG and ZIP export load
[wasm-media-encoders](https://github.com/arseneyr/wasm-media-encoders) and
[JSZip](https://stuk.github.io/jszip/) from the jsDelivr CDN when first used.

## Files

- `index.html` - the page and its styles
- `synth.js` - the synthesis engine; it has no DOM code and also loads in Node
- `app.js` - the interface

## License

[MIT](LICENSE).
