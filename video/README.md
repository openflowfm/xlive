# The demo video

A ~68 s demo of xlive[flow] in its desktop app (`Demo`; the web page's cut is `DemoWeb`), made the way the visual[flow] teaser is (Remotion, the openflow.fm
look), but filmed from Storybook: the app's user stories (`ui/src/stories/`) are played by a
scripted cursor on the real UI, over a made-up WING card, so the video is reproducible and the
same stories double as documentation you can watch in Storybook.

It is its own package with its own `node_modules`; run these from `video/` (on the Mac, prefix
with `mise x node@26.13.0 --`). Everything it makes goes in `public/` and `out/`, which git ignores.

## 1. The stories

From the repo root, `npm run storybook` (port 6006). **xlive[flow] / User stories** has one
story per user story (open the card, sort the channels, mix on the console, export the stems)
and **Tour**, all of them in one take. **xlive[flow] / Desktop app** has the same stories in
the desktop app: the page as the Tauri window shows it (`tauri.ts` fakes the shell before the
app loads; the card is found as it opens, the insert picker lists the Mac's Audio Units, Export
saves to the Desktop). The video is made from that Tour. The card is `ui/src/stories/backend.ts`: three nights of
a band's run, generated sample by sample (`demoFiles` in `ui/src/engine/demo.js`), never a real
recording. Export there is a stand-in that writes nothing and runs 60× faster than the card would.

## 2. The footage

```sh
npm ci
npm run record       # the Desktop app Tour, muted headless Chrome → public/tour-app/ (frames + frames.json)
npm run record:web   # the web page's Tour → public/tour/
npm run soundtrack   # the show's own audio, mixed offline → public/song2.wav, public/song3.wav
```

`scripts/record.mjs` draws the page at VIEW (the app's window at 1320×860, captured 1.6× so the
camera can move in close; the web page at 1440×810, captured at 1920×1080), keeping each painted frame with its time, the stories' chapter marks and captions, and
the cursor's path. Chrome runs with `--mute-audio`: nothing is ever heard while recording.
`scripts/contact.mjs` (a recording) and `scripts/sheet.mjs` (the finished video) make contact
sheets, to check a cut without playing it.

## 3. The video

```sh
npm run studio   # Remotion's editor
npm run render -- --browser-executable="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
```

→ `out/xlive-flow-demo.mp4`. `src/edit.ts` is the cut (the app's window sits over the desk, a
near-black with the stage light; close up, the camera stays inside the window): which parts play at what speed (the
export's progress at 2.2×, and the video says it's sped up), and the camera, which follows the
cursor in close on the console. `src/Demo.tsx` draws it: the captions are the stories' own
words, the end card is the name over the stage light with the site in the white pill, and the
sound is the song before quietly under the opening, then from the moment Play is pressed the
song the playhead sits on.

Remotion is free for individuals and companies of up to three people; bigger companies need
its company licence.
