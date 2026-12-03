// The user stories' steps, shared by the stories (and so by the demo video's one take).
import type { Director } from './director';
import { isApp } from './backend';

const q = (sel: string) => () => document.querySelector(sel);
const session = (name: string) => () => [...document.querySelectorAll('.xl-sess')].find((e) => e.textContent?.includes(name));

/**
 * The card: in the page, Open Location finds its sessions; the desktop app finds a mounted card
 * by itself. Either way the newest show is selected and its waveforms draw in.
 */
export async function openCard(d: Director) {
  if (isApp) {
    d.chapter('open', 'The WING’s SD card, found as the app opens');
    await d.park(innerWidth * 0.62, innerHeight * 0.55);
  } else {
    d.chapter('open', 'Open the WING’s SD card');
    if (window.__xliveCapture) window.__xliveTour!.marks.at(-1)!.caption = undefined; // the video opens on the page's own headline
    await d.wait(900);
    await d.click(d.named('Open Location'));
  }
  await d.find(q('.xl-wave svg, .xl-wave canvas, .xl-wave path'));
  await d.wait(2500);
}

/** Another night on the card, then back to Friday's show. */
export async function browseSessions(d: Director) {
  d.chapter('browse', 'Every show on the card, newest first');
  await d.click(session('Thursday at the Roxy'), { settle: 2200 });
  await d.click(session('Friday at the Roxy'), { settle: 1600 });
}

/** Only the channels with signal; the likely stereo pairs linked; the lead vocal named. */
export async function sortChannels(d: Director) {
  d.chapter('channels', 'Just the channels with signal');
  await d.click(d.named(/^With signal/), { settle: 1200 });
  d.chapter('stereo', 'Likely stereo pairs, linked in one go');
  await d.move(q('.xl-chbar .xl-hint-dot'));
  await d.wait(900);
  await d.click(d.named(/^Link( all)?$/), { settle: 1500 });
  d.chapter('name', 'Name each channel for its stem');
  await d.type(q('input[aria-label="Name for channel 13"]'), 'Lead vox');
  await d.wait(600);
}
/** A strip on the console, by one of its channels (1-based, as printed on it). */
const strip = (ch: number) => {
  let e: Element | null | undefined = document.querySelector(`input[aria-label="Name for channel ${ch}"], input[aria-label^="Name for stereo pair ${ch}"]`);
  while (e && !e.querySelector('.xl-inserts')) e = e.parentElement;
  return e ?? undefined;
};
/** A strip's knobs in order: trim, comp, HF gain, HF kHz, MF gain, MF kHz, Q, LF gain, LF Hz, send A, send B, pan. */
const knob = (ch: number, i: number) => () => strip(ch)?.querySelectorAll('.yh-knob')[i];
const KNOB = { comp: 1, hf: 2, mf: 4, lf: 7, sendA: 9, sendB: 10 };
/** A return's or the master's knob by its label. */
const labelled = (scope: string, label: RegExp) => () =>
  [...document.querySelectorAll(`${scope} .yh-knob`)].find((k) => label.test(k.getAttribute('aria-label') ?? ''));

/** The console: play the show, shape the lead vocal, group the drums, the reverb, the master. */
export async function mix(d: Director) {
  d.chapter('console', 'A console for the whole show');
  await d.click(d.named('Console'), { settle: 900 });
  await d.click(q('.xl-side-toggle'), { settle: 900 });
  d.chapter('play', 'Play it straight off the card, from any marker');
  await d.click(q('.xl-ov-marker:nth-of-type(3)'), { settle: 500 });
  await d.click(d.named('Play'), { settle: 0 });
  d.mark('playing');
  await d.wait(1800);

  d.chapter('eq', 'An 88R-style channel strip on every input');
  await d.drag(knob(13, KNOB.hf), 0, -46, { ms: 1100 });
  await d.drag(knob(13, KNOB.comp), 0, -38, { ms: 900 });
  await d.drag(knob(13, KNOB.sendA), 0, -40, { ms: 900 });

  d.chapter('group', 'Group the drums onto one bus');
  await d.click(() => strip(1)?.querySelector('.xl-chnum'), { settle: 250 });
  await d.click(() => strip(6)?.querySelector('.xl-chnum'), { mods: { shiftKey: true }, settle: 500 });
  await d.click(d.named(/^Group \d+$/), { settle: 900 });
  await d.type(q('input[aria-label="Group name"]'), 'Drums');

  d.chapter('returns', isApp ? 'Returns and inserts: Audio Units and VST3s on any strip' : 'Returns and inserts, with AU and VST3 in the desktop app');
  await d.drag(labelled('.xl-bus', /^Decay/i), 0, -30, { ms: 900 });
  await d.click(() => strip(13)?.querySelector('.yh-insert__name'), { settle: 900 });
  // The app lists the Mac's Audio Units (and VST3s); the page has the console's own effects.
  await d.click(isApp ? d.named(/^AUDelay/, document, '.xl-pick-row') : d.named('Delay', document, '.xl-pick-row'), { settle: 1200 });

  d.chapter('master', 'A mastering chain on the main mix');
  await d.drag(labelled('.xl-bus', /^Drive/i), 0, -34, { ms: 900 });
  await d.drag(labelled('.xl-bus', /^Width/i), 0, -24, { ms: 800 });
  await d.wait(1500);
  await d.click(d.named('Pause'), { settle: 0 });
  d.mark('paused');
  await d.wait(600);
  await d.click(q('.xl-side-toggle'), { settle: 500 });
  await d.click(d.named('Channels'), { settle: 900 });
}
/** Export: the channels with signal, 24-bit, one WAV each. The stand-in export runs sped up. */
export async function exportStems(d: Director) {
  d.chapter('export', 'One WAV per channel, ready for any DAW');
  await d.click(d.named(/^Export/, document, '.xl-export button'), { settle: 900 });
  await d.click(d.named('With signal', document, '.xl-export-panel button'), { settle: 700 });
  await d.click(d.named(/^Export \d+ stems/), { settle: 300 });
  d.chapter('progress', 'Straight off the card, which is never written to');
  await d.park();
  await d.find(() => [...document.querySelectorAll('.xl-export-panel *')].find((e) => /stems saved to/.test(e.textContent ?? '')), 120000);
  d.chapter('done');
  await d.wait(2500);
}
