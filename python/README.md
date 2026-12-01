# X-Live Stems

Browse the X-Live sessions on a WING / X32 SD card and export them as one mono
WAV per channel, with the ~4 GB split files stitched back together sample-exactly.

## Use

Double-click **X-Live Stems.command** (or run `python3 xlive_stems.py`). A page opens
in your browser:

1. Insert the SD card. Any `/Volumes/<card>/X_LIVE/<session>` is listed automatically.
   Use "Add a folder to scan" for sessions copied elsewhere.
2. Pick a session. The peak meters come from short excerpts across the whole
   recording, so "Only channels with signal" skips unused inputs.
3. Optionally name stems, pick 24-bit (default) or 32-bit, and where to save:
   - **Desktop** → `~/Desktop/X-Live Stems/<date time id>/`
   - **New folder on the SD card** → `/Volumes/<card>/X-Live Stems/<date time id>/`
   - **Other** → any folder you type
4. Export. Progress, speed and time left are shown; Cancel removes the partial files.

The first time, macOS may ask whether Terminal can access removable volumes. Allow it.

## Safety

- Session files are only ever opened for reading. Nothing in `X_LIVE` is changed,
  and the tool refuses to write inside a session folder or any `X_LIVE` folder.
- Output never overwrites: an existing folder gets ` (2)`, ` (3)` …
- Free space is checked before starting.

## Format notes

- WING X-Live writes 32-channel, 48 kHz, 32-bit integer WAVs, split at 4 GB
  (`00000001.WAV`, `00000002.WAV`, … in hex). The audio uses the top 24 bits,
  so 24-bit stems are lossless for real signal and 25% smaller.
- `SE_LOG.BIN` holds the session id (= FAT date/time of the start), channel count,
  sample rate, number of files, total length, per-file sizes, and markers.
  The recorder leaves an empty next WAV behind; it is ignored.
- Stems larger than 4 GB are written as RF64 automatically.

## Command line

```
python3 xlive_stems.py --list
python3 xlive_stems.py --export /Volumes/XLIVE/X_LIVE/5D7BA1DC --out ~/Desktop/stems --channels 1-16,27-28 --bits 24
```

Python 3 standard library only (the one that ships with macOS works).
