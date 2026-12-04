// The Outputs sheet, in the desktop app: direct outs, a console's way of sending each channel to
// its own hardware output, so a session can be mixed on a real desk. Every channel, linked pair,
// group bus and FX return can go to an output of the device chosen in Settings → Audio output
// (a linked pair, a group or a return to a pair of them), from one tap point for the whole mix,
// and can leave the in-app mix or stay in it. The engine side is `tap_out` in
// src-tauri/src/mixer/mod.rs.
import { useEffect, useState } from 'react';
import { Button, Checkbox, Segmented, Select, Sheet, Stack, Text } from '@satoramoto/zen';
import { outputDevices, savedOutput, type OutputDevice } from './AudioOutput';
import type { MixEngine, Tap } from './audio/mix';
import './outputs.css';

const TAPS: Tap[] = ['raw', 'pre', 'post'];
const TAP_NAMES = ['Raw track', 'Pre-fader', 'Post-fader'];
const TAP_HINTS = [
  'The track as recorded, before anything on its strip.',
  'After trim, comp, EQ and inserts, before the fader: a console\'s usual direct out. Mute and solo don\'t apply.',
  'After the fader and mute, before pan.',
];

interface Row {
  key: string; num: string; name: string;
  /** Takes two outputs (a linked pair, a group bus, a return). */
  pair: boolean;
  direct: number | null; toMaster: boolean;
  set(p: { direct?: number | null; toMaster?: boolean }): void;
}

/** Every routable thing in the mix, in console order: channels (not switched off, a pair once), groups, returns. */
export function rows(e: MixEngine): Row[] {
  const hidden = new Set(e.links.map(([, b]) => b));
  const partner = new Map(e.links.map(([a, b]) => [a, b]));
  const off = new Set(e.off);
  const out: Row[] = [];
  e.strips.forEach((s, c) => {
    if (hidden.has(c) || off.has(c)) return;
    const b = partner.get(c);
    out.push({ key: `s${c}`, num: b === undefined ? `${c + 1}` : `${c + 1}–${b + 1}`, name: s.name || `Channel ${c + 1}`, pair: b !== undefined,
      direct: s.direct ?? null, toMaster: s.toMaster ?? true, set: (p) => e.set(c, p) });
  });
  e.groups.forEach((g, i) => out.push({ key: `g${i}`, num: 'Group', name: g.name || `Group ${i + 1}`, pair: true,
    direct: g.bus.direct ?? null, toMaster: g.bus.toMaster ?? true, set: (p) => e.setGroup(i, { bus: p }) }));
  e.returns.forEach((r, i) => out.push({ key: `r${i}`, num: 'Return', name: r.name || `Return ${i + 1}`, pair: true,
    direct: r.direct ?? null, toMaster: r.toMaster ?? true, set: (p) => e.setReturn(i, p) }));
  return out;
}

const outputsOf = (r: Pick<Row, 'pair' | 'direct'>) => (r.direct == null ? [] : r.pair ? [r.direct, r.direct + 1] : [r.direct]);

/** Channels one by one onto free outputs, in order, around the master's pair; pairs start on an odd output. */
export function autoAssign(list: Pick<Row, 'pair'>[], outputs: number, master: number): (number | null)[] {
  const used = new Set([master, master + 1]);
  let at = 0;
  return list.map((r) => {
    for (;;) {
      if (r.pair && at % 2) at++;
      const want = r.pair ? [at, at + 1] : [at];
      if (want[want.length - 1] >= outputs) return null;
      if (want.some((o) => used.has(o))) { at++; continue; }
      want.forEach((o) => used.add(o));
      at = want[want.length - 1] + 1;
      return want[0];
    }
  });
}

export function Outputs({ engine, onClose }: { engine: MixEngine; onClose(): void }) {
  const [, redraw] = useState(0);
  const [device, setDevice] = useState<OutputDevice | null>(null);
  const choice = savedOutput();
  useEffect(() => {
    outputDevices().then((list) => setDevice((choice.device === null ? list.find((d) => d.isDefault) : list.find((d) => d.name === choice.device)) ?? null)).catch(() => {});
  }, [choice.device]);
  const n = device?.channels ?? 2;
  const master = choice.first + 2 <= n ? choice.first : 0;
  const list = rows(engine);
  const change = (f: () => void) => { f(); redraw((x) => x + 1); };

  // Who is on each output, the master's pair included: two on one output add up there.
  const on = new Map<number, string[]>();
  const put = (o: number, who: string) => on.set(o, [...(on.get(o) ?? []), who]);
  if (n >= 2) { put(master, 'the master'); put(master + 1, 'the master'); }
  for (const r of list) for (const o of outputsOf(r)) put(o, r.name);
  const shared = (r: Row) => [...new Set(outputsOf(r).flatMap((o) => (on.get(o) ?? []).filter((w) => w !== r.name)))];

  const tap = engine.tap ?? 'pre';
  const mono = Array.from({ length: n }, (_, i) => `${i + 1}`);
  const pairs = Array.from({ length: Math.floor(n / 2) }, (_, i) => `${2 * i + 1}/${2 * i + 2}`);
  const routed = list.filter((r) => r.direct != null).length;

  return (
    <Sheet title="Outputs" side="right" modal onClose={onClose}>
      <Stack gap={4} className="xl-outs">
        <Text role="caption" tone="secondary">
          {device ? `${device.name}: ${n} outputs, the master on ${master + 1}/${master + 2}.` : 'Looking for the output device…'} Change the device in Settings.
        </Text>
        <Stack gap={2}>
          <Segmented label="Tap point" items={TAP_NAMES} index={TAPS.indexOf(tap)} onChange={(i) => change(() => engine.setTap?.(TAPS[i]))} />
          <Text role="caption" tone="secondary">{TAP_HINTS[TAPS.indexOf(tap)]}</Text>
        </Stack>
        <Stack direction="row" gap={2}>
          <Button label="Auto-assign 1:1" variant="secondary" disabled={n <= 2}
            tip="Each channel onto the next free output, around the master's pair"
            onPress={() => change(() => { const to = autoAssign(list, n, master); list.forEach((r, i) => r.set({ direct: to[i] })); })} />
          <Button label="Clear" variant="quiet" disabled={!routed} onPress={() => change(() => list.forEach((r) => r.set({ direct: null, toMaster: true })))} />
        </Stack>
        <div className="xl-outs-grid" role="table" aria-label="Direct outs">
          <div role="row" className="xl-outs-head">
            <Text role="label" as="span">Channel</Text><Text role="label" as="span">Output</Text><Text role="label" as="span">In mix</Text>
          </div>
          {list.map((r) => {
            const items = ['Off', ...(r.pair ? pairs : mono)];
            const index = r.direct == null ? 0 : (r.pair ? Math.floor(r.direct / 2) : r.direct) + 1;
            const clash = shared(r);
            return (
              <div role="row" key={r.key} className="xl-outs-row" data-clash={clash.length ? '' : undefined}>
                <span className="xl-outs-name">
                  <Text role="caption" tone="muted" as="span" tabular>{r.num}</Text> <Text role="body" as="span" truncate>{r.name}</Text>
                  {clash.length > 0 && <Text role="caption" tone="warning" as="span"> shares with {clash.join(', ')}</Text>}
                </span>
                <Select label={`${r.name} output`} items={items} width={88} index={Math.min(index, items.length - 1)}
                  onChange={(i) => change(() => r.set({ direct: i === 0 ? null : r.pair ? 2 * (i - 1) : i - 1 }))} />
                <Checkbox checked={r.toMaster} size="small" aria-label={`${r.name} also in the in-app mix`}
                  onChange={(v) => change(() => r.set({ toMaster: v }))} />
              </div>
            );
          })}
        </div>
        <Text role="caption" tone="secondary">
          Every output comes from one stream, so they all stay sample-aligned. To use two interfaces, combine them into an aggregate device in Audio MIDI Setup (with drift correction on) and choose it in Settings.
        </Text>
      </Stack>
    </Sheet>
  );
}
