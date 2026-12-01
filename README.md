# xlive[flow]

Turn Behringer WING X-Live SD card recordings into one mono WAV per channel, ready for any DAW.

**Use it in your browser:** https://openflowfm.github.io/xlive/ (Chrome, Edge, Arc or Opera on desktop).
Nothing is uploaded: the page reads the card on your computer and writes the stems to a folder you choose.
A desktop app for macOS and Windows (Tauri) is on the way.

## What it does

- Lists the X-Live sessions on a card (or any folder) with date, length, channel count and markers.
- Samples peak levels across each recording so unused inputs can be skipped.
- Stitches X-Live's 4 GB split files back together, sample-exact, so every stem starts at the same moment.
- Writes 24-bit (default) or 32-bit WAVs, switching to RF64 for stems over 4 GB, plus a `session info.txt` and `markers.csv`.
- Never changes the card: it only reads from it, refuses to write inside `X_LIVE`, and puts stems in a new `X-Live Stems/<session>` folder without overwriting anything.

Installable as a PWA, and works offline after the first visit.

## X-Live format notes

Confirmed on WING cards:

- `X_LIVE/<session id>/00000001.WAV, 00000002.WAV, …` (hex numbering): 32 channels, 48 kHz, 32-bit integer PCM with the audio in the top 24 bits, split at 4 GB (`0xFFFF8000` bytes, audio starting at byte 32768). The recorder leaves an empty next file behind.
- `SE_LOG.BIN` (2048 bytes, little-endian `u32`): `0x000` session id = FAT date/time of the start, `0x004` channels, `0x008` sample rate, `0x010` file count, `0x014` marker count, `0x018` total frames, `0x01C` per-file sizes in 4-byte words. Markers at `0x41C` and the name at `0x7EC` follow community notes and aren't verified yet: a card with markers would help.

## Develop

No build step and no dependencies. The web app is plain ES modules in `ui/`.

```sh
npm run dev    # serves ui/ at http://127.0.0.1:8791
npm test       # export engine tests on the built-in demo session
```

- `ui/core.js`: format parsing and the stem splitter (runs in the page, a worker, or Node)
- `ui/fsa.js`, `ui/worker.js`: File System Access and the export worker
- `ui/demo.js`: a synthetic 32-channel session for the demo and tests
- `python/`: the original stdlib-only Python tool (local web UI + CLI)

MIT licensed. Not affiliated with Behringer or Music Tribe.
