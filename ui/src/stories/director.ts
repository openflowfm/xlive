// The director: plays a user story on the real UI like a person would, so a story can be
// watched in Storybook, run as a test, and recorded for the demo video. A cursor glides to
// each control and presses it with real pointer and mouse events; typing goes in a key at a
// time; knobs and faders are dragged. Everything is paced in milliseconds from here, so a
// story plays the same every time.
//
// The recorder (video/scripts/record.mjs) reads `window.__xliveTour`: `rolling` turns true
// when a story's visible part starts, `marks` notes when each chapter starts, `done` ends it.

export interface Tour {
  rolling: boolean; done: boolean; t0: number;
  /** When each chapter starts, ms after rolling. */
  marks: { name: string; at: number; caption?: string }[];
  /** Where the cursor was, ms after rolling (the video's camera follows it). */
  path: { at: number; x: number; y: number }[];
}
declare global { interface Window { __xliveTour?: Tour; __xliveCapture?: boolean } }

type Target = Element | (() => Element | null | undefined) | string;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export class Director {
  /** 0 does everything at once (a story's setup); 1 is a person's pace. */
  speed = 1;
  private x = -40;
  private y = -40;
  private cursor: HTMLDivElement;
  private caption: HTMLDivElement;

  constructor(private root: HTMLElement = document.body) {
    document.querySelectorAll('.xl-dir-cursor, .xl-dir-caption').forEach((e) => e.remove());
    this.cursor = el('div', 'xl-dir-cursor');
    this.cursor.innerHTML = '<svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true"><path d="M5 3l14 8-6.2 1.6L10 19z" fill="#fff" stroke="#0e0e0e" stroke-width="1.4" stroke-linejoin="round"/></svg><i></i>';
    this.caption = el('div', 'xl-dir-caption');
    this.caption.hidden = true;
    document.body.append(this.cursor, this.caption);
    styleOnce();
    window.__xliveTour = { rolling: false, done: false, marks: [], path: [], t0: 0 };
    this.place();
  }

  /** The visible part starts here: the recorder starts its clock. */
  roll() {
    this.speed = 1;
    const tour = window.__xliveTour!;
    tour.rolling = true; tour.t0 = performance.now();
  }
  /** A chapter of the story starts (a title in the video, a caption in Storybook). */
  chapter(name: string, caption?: string) {
    const tour = window.__xliveTour!;
    tour.marks.push({ name, at: tour.rolling ? performance.now() - tour.t0 : 0, caption });
    if (caption && !window.__xliveCapture) { this.caption.textContent = caption; this.caption.hidden = false; }
  }
  /** A moment worth knowing in the recording (playback starting, say), with no caption. */
  mark(name: string) { const tour = window.__xliveTour!; if (tour.rolling) tour.marks.push({ name, at: performance.now() - tour.t0 }); }
  end() { window.__xliveTour!.done = true; this.caption.hidden = true; }

  async wait(ms: number) { if (this.speed) await sleep(ms / this.speed); }

  /** The element a target names, waiting for it to appear. */
  async find(t: Target, timeout = 15000): Promise<HTMLElement> {
    const t0 = performance.now();
    for (;;) {
      const e = typeof t === 'string' ? this.root.querySelector(t) : typeof t === 'function' ? t() : t;
      if (e && (e as HTMLElement).isConnected) return e as HTMLElement;
      if (performance.now() - t0 > timeout) throw new Error(`Director: nothing found for ${String(t)}`);
      await sleep(30);
    }
  }
  /** A button or control by its accessible name (aria-label, else its text). */
  named(name: string | RegExp, within: ParentNode = this.root, sel = 'button, [role="button"], input, [role="slider"], [role="separator"], a, label') {
    const ok = (s: string | null | undefined) => !!s && (typeof name === 'string' ? s.trim() === name : name.test(s.trim()));
    return () => [...within.querySelectorAll<HTMLElement>(sel)].find((e) => (ok(e.getAttribute('aria-label')) || ok(e.textContent)) && visible(e));
  }

  /** Glide the cursor to a point (or an element's centre, nudged by dx/dy). */
  async move(t: Target | { x: number; y: number }, { dx = 0, dy = 0, ms = 650 } = {}) {
    let x: number, y: number;
    if (typeof t === 'object' && 'x' in t && 'y' in t && !(t instanceof Element)) ({ x, y } = t);
    else {
      const e = await this.find(t as Target);
      e.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const r = e.getBoundingClientRect();
      x = r.left + r.width / 2 + dx; y = r.top + r.height / 2 + dy;
    }
    const fx = this.x, fy = this.y, d = Math.hypot(x - fx, y - fy);
    const dur = this.speed ? Math.min(ms, 250 + d * 0.9) / this.speed : 0;
    if (dur > 0) {
      const t0 = performance.now();
      await new Promise<void>((done) => {
        const step = () => {
          const k = Math.min(1, (performance.now() - t0) / dur), e = ease(k);
          this.x = fx + (x - fx) * e; this.y = fy + (y - fy) * e; this.place();
          this.fire('pointermove', this.x, this.y, 0);
          if (k < 1) requestAnimationFrame(step); else done();
        };
        requestAnimationFrame(step);
      });
    }
    this.x = x; this.y = y; this.place();
  }

  /** Move to a control and press it. `mods` holds keys like metaKey or shiftKey. */
  async click(t: Target, opts: { dx?: number; dy?: number; mods?: Partial<Record<'metaKey' | 'shiftKey' | 'altKey' | 'ctrlKey', boolean>>; settle?: number } = {}) {
    await this.move(t, opts);
    const target = this.at();
    this.press(true);
    await this.wait(90);
    const m = opts.mods ?? {};
    for (const type of ['pointerdown', 'mousedown'] as const) this.fire(type, this.x, this.y, 1, target, m);
    if (target instanceof HTMLElement && target.matches('input, button, [tabindex]')) target.focus({ preventScroll: true });
    await this.wait(70);
    for (const type of ['pointerup', 'mouseup', 'click'] as const) this.fire(type, this.x, this.y, 0, target, m);
    this.press(false);
    await this.wait(opts.settle ?? 380);
  }

  /** Drag from a control by (dx, dy) pixels, the way knobs and faders are worked. */
  async drag(t: Target, dx: number, dy: number, { ms = 900, from }: { ms?: number; from?: { dx?: number; dy?: number } } = {}) {
    await this.move(t, from ?? {});
    const target = this.at();
    const sx = this.x, sy = this.y;
    this.press(true);
    this.fire('pointerdown', sx, sy, 1, target);
    this.fire('mousedown', sx, sy, 1, target);
    const steps = Math.max(1, Math.round((ms / 16) * (this.speed ? 1 : 0)));
    for (let i = 1; i <= steps; i++) {
      const e = ease(i / steps);
      this.x = sx + dx * e; this.y = sy + dy * e; this.place();
      this.fire('pointermove', this.x, this.y, 1, target);
      await this.wait(16);
    }
    if (!this.speed) { this.x = sx + dx; this.y = sy + dy; this.fire('pointermove', this.x, this.y, 1, target); }
    this.fire('pointerup', this.x, this.y, 0, target);
    this.fire('mouseup', this.x, this.y, 0, target);
    this.press(false);
    await this.wait(250);
  }

  /** Click into a text field, select what's there and type over it a key at a time. */
  async type(t: Target, text: string, { perKey = 70 } = {}) {
    await this.click(t, { settle: 120 });
    const input = (await this.find(t)) as HTMLInputElement;
    input.focus({ preventScroll: true }); input.select();
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    for (let i = 1; i <= text.length; i++) {
      set.call(input, text.slice(0, i));
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await this.wait(perKey);
    }
    await this.wait(300);
  }

  /** A key press on the page (⌘G and friends). */
  async key(key: string, mods: KeyboardEventInit = {}) {
    const init = { key, bubbles: true, cancelable: true, ...mods };
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keydown', init));
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent('keyup', init));
    await this.wait(300);
  }

  /** Rest the cursor off to one side, out of the picture's way. */
  async park(x = innerWidth - 60, y = innerHeight - 60) { await this.move({ x, y }); }
  hide() { this.cursor.hidden = true; }
  show() { this.cursor.hidden = false; }

  private at() { this.cursor.style.visibility = 'hidden'; const e = document.elementFromPoint(this.x, this.y); this.cursor.style.visibility = ''; return e; }
  private place() {
    this.cursor.style.transform = `translate(${this.x - 5}px, ${this.y - 3}px)`;
    const tour = window.__xliveTour;
    if (tour?.rolling) tour.path.push({ at: Math.round(performance.now() - tour.t0), x: Math.round(this.x), y: Math.round(this.y) });
  }
  private press(down: boolean) { this.cursor.dataset.down = down ? 'true' : ''; }
  private fire(type: string, x: number, y: number, buttons: number, target: Element | null = this.at(), mods: object = {}) {
    if (!target) return;
    const init = { clientX: x, clientY: y, buttons, button: 0, bubbles: true, cancelable: true, composed: true, view: window, ...mods };
    const e = type.startsWith('pointer')
      ? new PointerEvent(type, { ...init, pointerId: 1, pointerType: 'mouse', isPrimary: true })
      : new MouseEvent(type, init);
    target.dispatchEvent(e);
  }
}

function el(tag: string, cls: string) { const e = document.createElement(tag) as HTMLDivElement; e.className = cls; return e; }
function visible(e: HTMLElement) { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }

function styleOnce() {
  if (document.getElementById('xl-dir-style')) return;
  const s = document.createElement('style');
  s.id = 'xl-dir-style';
  s.textContent = `
.xl-dir-cursor { position: fixed; left: 0; top: 0; z-index: 2147483647; pointer-events: none; filter: drop-shadow(0 2px 4px rgb(0 0 0 / .45)); }
.xl-dir-cursor i { position: absolute; left: -9px; top: -9px; width: 24px; height: 24px; border-radius: 50%; background: rgb(255 255 255 / .35); transform: scale(0); opacity: 0; transition: transform .18s ease-out, opacity .3s ease-out; }
.xl-dir-cursor[data-down="true"] i { transform: scale(1); opacity: 1; transition: transform .08s, opacity .08s; }
.xl-dir-cursor[data-down="true"] svg { transform: scale(.9); }
.xl-dir-caption { position: fixed; left: 50%; bottom: 72px; transform: translateX(-50%); z-index: 2147483646; pointer-events: none;
  font: 500 15px/1.3 'Inter Tight', system-ui, sans-serif; color: #fff; background: rgb(14 14 14 / .82); padding: 9px 16px; border-radius: 999px; box-shadow: 0 8px 30px rgb(0 0 0 / .35); }
`;
  document.head.append(s);
}
