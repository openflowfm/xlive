//! The console's own signal processing, the native twin of ui/src/audio (graph.ts, eq.ts and the
//! Web Audio nodes they use). Each piece follows the Web Audio spec's definition of the node it
//! replaces, so a mix sounds the same in the browser and in the desktop app.

use std::f64::consts::PI;

/// The longest block the console processes in one go; the device callback is cut into these.
pub const MAX_BLOCK: usize = 512;

pub fn db_gain(db: f64) -> f64 { 10f64.powf(db / 20.0) }

/// A gain that moves to its target over one block instead of jumping (no zipper noise).
#[derive(Clone, Copy, Debug)]
pub struct Ramp { pub cur: f32, pub target: f32 }
impl Ramp {
    pub fn new(v: f32) -> Self { Self { cur: v, target: v } }
    pub fn set(&mut self, v: f32) { self.target = v; }
    /// Multiply `buf` by the gain, ramping linearly across it.
    pub fn apply(&mut self, buf: &mut [f32]) {
        if self.cur == self.target { if self.cur != 1.0 { for x in buf.iter_mut() { *x *= self.cur; } } return; }
        let n = buf.len().max(1) as f32;
        let step = (self.target - self.cur) / n;
        let mut g = self.cur;
        for x in buf.iter_mut() { g += step; *x *= g; }
        self.cur = self.target;
    }
    /// The gain at sample `i` of a block of `n` (for when one ramp drives several buffers).
    pub fn at(&self, i: usize, n: usize) -> f32 { self.cur + (self.target - self.cur) * (i + 1) as f32 / n.max(1) as f32 }
    pub fn settle(&mut self) { self.cur = self.target; }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind { Lowpass, Highpass, Allpass, LowShelf, HighShelf, Peaking }

/// One RBJ-cookbook biquad, with the Web Audio BiquadFilterNode's conventions: lowpass and
/// highpass take `q` in decibels, allpass a plain Q.
#[derive(Clone, Copy, Debug)]
pub struct Biquad { b0: f64, b1: f64, b2: f64, a1: f64, a2: f64, z1: f64, z2: f64, kind: Kind, freq: f64, q: f64, sr: f64, gain: f64 }
impl Biquad {
    pub fn new(kind: Kind, freq: f64, q: f64, sr: f64) -> Self {
        let mut b = Biquad { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0, z1: 0.0, z2: 0.0, kind, freq: -1.0, q, sr, gain: 0.0 };
        b.set(freq);
        b
    }
    /// A shelf or peak's frequency, Q and gain (dB) at once.
    pub fn set_eq(&mut self, freq: f64, q: f64, gain: f64) {
        if (freq - self.freq).abs() < 1e-9 && (q - self.q).abs() < 1e-9 && (gain - self.gain).abs() < 1e-9 { return; }
        self.q = q; self.gain = gain; self.freq = -1.0;
        self.set(freq);
    }
    pub fn set(&mut self, freq: f64) {
        if (freq - self.freq).abs() < 1e-9 { return; }
        self.freq = freq;
        let nyq = self.sr / 2.0;
        let f = (freq / nyq).clamp(0.0, 1.0);
        // At the ends of the range the spec defines the filter as a pass or a block.
        let (b0, b1, b2, a0, a1, a2);
        if f >= 1.0 || f <= 0.0 {
            let pass = match self.kind { Kind::Lowpass => f >= 1.0, Kind::Highpass => f <= 0.0, _ => true };
            let g = if pass { 1.0 } else { 0.0 };
            self.b0 = g; self.b1 = 0.0; self.b2 = 0.0; self.a1 = 0.0; self.a2 = 0.0;
            return;
        }
        let w0 = PI * f;
        let (s, c) = w0.sin_cos();
        match self.kind {
            Kind::Lowpass => {
                let alpha = s / (2.0 * 10f64.powf(self.q / 20.0));
                b0 = (1.0 - c) / 2.0; b1 = 1.0 - c; b2 = (1.0 - c) / 2.0; a0 = 1.0 + alpha; a1 = -2.0 * c; a2 = 1.0 - alpha;
            }
            Kind::Highpass => {
                let alpha = s / (2.0 * 10f64.powf(self.q / 20.0));
                b0 = (1.0 + c) / 2.0; b1 = -(1.0 + c); b2 = (1.0 + c) / 2.0; a0 = 1.0 + alpha; a1 = -2.0 * c; a2 = 1.0 - alpha;
            }
            Kind::Allpass => {
                let alpha = s / (2.0 * self.q.max(1e-4));
                b0 = 1.0 - alpha; b1 = -2.0 * c; b2 = 1.0 + alpha; a0 = 1.0 + alpha; a1 = -2.0 * c; a2 = 1.0 - alpha;
            }
            // The Web Audio shelves (slope 1) and peak, so the browser's console sounds the same.
            Kind::LowShelf | Kind::HighShelf => {
                let a = 10f64.powf(self.gain / 40.0);
                let alpha = s / 2.0 * std::f64::consts::SQRT_2;
                let k = 2.0 * a.sqrt() * alpha;
                if self.kind == Kind::LowShelf {
                    b0 = a * ((a + 1.0) - (a - 1.0) * c + k); b1 = 2.0 * a * ((a - 1.0) - (a + 1.0) * c); b2 = a * ((a + 1.0) - (a - 1.0) * c - k);
                    a0 = (a + 1.0) + (a - 1.0) * c + k; a1 = -2.0 * ((a - 1.0) + (a + 1.0) * c); a2 = (a + 1.0) + (a - 1.0) * c - k;
                } else {
                    b0 = a * ((a + 1.0) + (a - 1.0) * c + k); b1 = -2.0 * a * ((a - 1.0) + (a + 1.0) * c); b2 = a * ((a + 1.0) + (a - 1.0) * c - k);
                    a0 = (a + 1.0) - (a - 1.0) * c + k; a1 = 2.0 * ((a - 1.0) - (a + 1.0) * c); a2 = (a + 1.0) - (a - 1.0) * c - k;
                }
            }
            Kind::Peaking => {
                let a = 10f64.powf(self.gain / 40.0);
                let alpha = s / (2.0 * self.q.max(1e-4));
                b0 = 1.0 + alpha * a; b1 = -2.0 * c; b2 = 1.0 - alpha * a; a0 = 1.0 + alpha / a; a1 = -2.0 * c; a2 = 1.0 - alpha / a;
            }
        }
        self.b0 = b0 / a0; self.b1 = b1 / a0; self.b2 = b2 / a0; self.a1 = a1 / a0; self.a2 = a2 / a0;
    }
    #[inline]
    pub fn tick(&mut self, x: f64) -> f64 {
        // Transposed direct form II.
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
    pub fn run(&mut self, buf: &mut [f32]) { for x in buf.iter_mut() { *x = self.tick(*x as f64) as f32; } }
    pub fn reset(&mut self) { self.z1 = 0.0; self.z2 = 0.0; }
}

const BUTTERWORTH_DB: f64 = -3.010299956639812; // 20·log10(√½)
const BUTTERWORTH_Q: f64 = std::f64::consts::FRAC_1_SQRT_2;
pub const KILL: f64 = -36.0;
pub fn band_gain(db: f64) -> f32 { if db <= KILL { 0.0 } else { db_gain(db) as f32 } }

/// mix[flow]'s three-band isolator (eq.ts `Split`): LR4 cuts at 250 Hz and 2.5 kHz in a tree, an
/// allpass on the low band so the three sum back flat.
pub struct Isolator {
    low_a: [Biquad; 2], low_b: Biquad,
    mid_a: [Biquad; 2], mid_b: [Biquad; 2], high_b: [Biquad; 2],
    pub gains: [Ramp; 3], // low, mid, high
    lo: Vec<f32>, mid: Vec<f32>, hi: Vec<f32>,
}
impl Isolator {
    pub fn new(sr: f64) -> Self {
        let (a, b) = (250.0, 2500.0);
        let lp = |f| Biquad::new(Kind::Lowpass, f, BUTTERWORTH_DB, sr);
        let hp = |f| Biquad::new(Kind::Highpass, f, BUTTERWORTH_DB, sr);
        Isolator {
            low_a: [lp(a), lp(a)], low_b: Biquad::new(Kind::Allpass, b, BUTTERWORTH_Q, sr),
            mid_a: [hp(a), hp(a)], mid_b: [lp(b), lp(b)], high_b: [hp(b), hp(b)],
            gains: [Ramp::new(1.0); 3],
            lo: vec![0.0; MAX_BLOCK], mid: vec![0.0; MAX_BLOCK], hi: vec![0.0; MAX_BLOCK],
        }
    }
    pub fn set(&mut self, low: f64, mid: f64, high: f64) {
        self.gains[0].set(band_gain(low)); self.gains[1].set(band_gain(mid)); self.gains[2].set(band_gain(high));
    }
    pub fn run(&mut self, buf: &mut [f32]) {
        // At rest the tree still turns the phase; keep running it so a knob touch doesn't click.
        let n = buf.len();
        for i in 0..n {
            let x = buf[i] as f64;
            let l = self.low_a[0].tick(x);
            let l = self.low_a[1].tick(l);
            let l = self.low_b.tick(l);
            let up = self.mid_a[0].tick(x);
            let up = self.mid_a[1].tick(up);
            let m = self.mid_b[0].tick(up);
            let m = self.mid_b[1].tick(m);
            let h = self.high_b[0].tick(up);
            let h = self.high_b[1].tick(h);
            self.lo[i] = l as f32; self.mid[i] = m as f32; self.hi[i] = h as f32;
        }
        self.gains[0].apply(&mut self.lo[..n]);
        self.gains[1].apply(&mut self.mid[..n]);
        self.gains[2].apply(&mut self.hi[..n]);
        for i in 0..n { buf[i] = self.lo[i] + self.mid[i] + self.hi[i]; }
    }
}

/// A feed-forward compressor shaped like the Web Audio DynamicsCompressorNode: threshold, knee,
/// ratio, attack and release, with the node's automatic makeup gain.
pub struct Compressor {
    pub threshold: f64, pub knee: f64, pub ratio: f64, pub attack: f64, pub release: f64,
    env_db: f64, sr: f64,
    /// The Web Audio node's automatic makeup; off for the master's bus compressor (it has a knob).
    pub auto_makeup: bool,
}
impl Compressor {
    pub fn new(sr: f64, threshold: f64, knee: f64, ratio: f64, attack: f64, release: f64) -> Self {
        Compressor { threshold, knee, ratio, attack, release, env_db: 0.0, sr, auto_makeup: true }
    }
    fn curve(&self, x_db: f64) -> f64 {
        // Output level for an input level, with a quadratic soft knee centred on the threshold.
        let (t, k, r) = (self.threshold, self.knee, self.ratio.max(1.0));
        if 2.0 * (x_db - t) < -k { x_db }
        else if k > 0.0 && 2.0 * (x_db - t).abs() <= k { x_db + (1.0 / r - 1.0) * (x_db - t + k / 2.0).powi(2) / (2.0 * k) }
        else { t + (x_db - t) / r }
    }
    /// Gain reduction in dB (≤ 0) the node would apply to a full-scale signal: its makeup is the
    /// inverse of that, to the 0.6 power, as the spec has it.
    fn makeup(&self) -> f64 { if self.auto_makeup { db_gain(-0.6 * self.curve(0.0)) } else { 1.0 } }
    /// How far it's turning down now, in dB (≥ 0).
    pub fn gr(&self) -> f32 { (-self.env_db).max(0.0) as f32 }
    pub fn relax(&mut self) { self.env_db = 0.0; }
    /// Compress a mono or linked stereo pair in place.
    pub fn run(&mut self, l: &mut [f32], mut r: Option<&mut [f32]>) {
        let att = (-1.0 / (self.attack.max(1e-4) * self.sr)).exp();
        let rel = (-1.0 / (self.release.max(1e-4) * self.sr)).exp();
        let mk = self.makeup();
        for i in 0..l.len() {
            let peak = match r.as_deref() { Some(r) => l[i].abs().max(r[i].abs()), None => l[i].abs() } as f64;
            let x_db = if peak > 1e-9 { 20.0 * peak.log10() } else { -180.0 };
            let red = (self.curve(x_db) - x_db).min(0.0); // dB, ≤ 0
            // The envelope follows the reduction: fast into it (attack), slow out (release).
            let c = if red < self.env_db { att } else { rel };
            self.env_db = red + c * (self.env_db - red);
            let g = (db_gain(self.env_db) * mk) as f32;
            l[i] *= g;
            if let Some(r) = r.as_deref_mut() { r[i] *= g; }
        }
    }
}

/// The StereoPannerNode's equal-power law for a mono source.
pub fn pan_mono(pan: f32) -> (f32, f32) {
    let x = (pan.clamp(-1.0, 1.0) + 1.0) / 2.0 * std::f32::consts::FRAC_PI_2;
    (x.cos(), x.sin())
}
/// The StereoPannerNode for a stereo source: one side is folded into the other.
pub fn pan_stereo(pan: f32, l: f32, r: f32) -> (f32, f32) {
    let p = pan.clamp(-1.0, 1.0);
    if p <= 0.0 {
        let x = (p + 1.0) * std::f32::consts::FRAC_PI_2;
        (l + r * x.cos(), r * x.sin())
    } else {
        let x = p * std::f32::consts::FRAC_PI_2;
        (l * x.cos(), r + l * x.sin())
    }
}

/// A delay line with a fractional read for times that move.
pub struct DelayLine { buf: Vec<f32>, w: usize }
impl DelayLine {
    pub fn new(max_samples: usize) -> Self { DelayLine { buf: vec![0.0; max_samples.max(4)], w: 0 } }
    #[inline]
    pub fn read(&self, d: f64) -> f32 {
        let n = self.buf.len();
        let d = d.clamp(1.0, (n - 2) as f64);
        let pos = self.w as f64 + n as f64 - d;
        let i = pos.floor() as usize;
        let f = (pos - pos.floor()) as f32;
        let a = self.buf[i % n];
        let b = self.buf[(i + 1) % n];
        a + (b - a) * f
    }
    #[inline]
    pub fn write(&mut self, x: f32) { self.buf[self.w] = x; self.w = (self.w + 1) % self.buf.len(); }
    pub fn clear(&mut self) { self.buf.iter_mut().for_each(|x| *x = 0.0); }
}

/// The tone control shared by both echoes: a lowpass from 300 Hz (0) to 18 kHz (100), Q 1 dB.
pub fn tone_hz(tone: f64) -> f64 { 300.0 * 60f64.powf(tone / 100.0) }

/// mix[flow]'s reverb return: four feedback combs at prime-ish times summed into a tone filter.
/// Left and right run their own combs (the right a few samples longer) so it opens up in stereo.
/// `size` stretches the combs, `pre` delays the start, `freeze` holds what's there forever.
pub struct Reverb { combs: [[DelayLine; 4]; 2], pre: [DelayLine; 2], pre_d: f64, size: f64, times: [[f64; 4]; 2], fb: [[f32; 4]; 2], tone: [Biquad; 2], sr: f64, decay: f64, freeze: bool }
impl Reverb {
    const TIMES: [f64; 4] = [0.0297, 0.0371, 0.0411, 0.0533];
    pub fn new(sr: f64) -> Self {
        let mk = || std::array::from_fn(|_| DelayLine::new((0.06 * 1.6 * sr) as usize + 64));
        let mut r = Reverb { combs: [mk(), mk()], pre: [DelayLine::new((0.21 * sr) as usize), DelayLine::new((0.21 * sr) as usize)], pre_d: 1.0, size: 0.0, times: [[0.0; 4]; 2], fb: [[0.0; 4]; 2], tone: [Biquad::new(Kind::Lowpass, tone_hz(55.0), 1.0, sr); 2], sr, decay: 0.0, freeze: false };
        r.set(2.2, 55.0, 1.0, 0.0, false);
        r
    }
    /// `size` 0.5–1.5 (1 as mix[flow] has it), `pre` in ms.
    pub fn set(&mut self, decay: f64, tone: f64, size: f64, pre: f64, freeze: bool) {
        let size = size.clamp(0.5, 1.5);
        if decay != self.decay || size != self.size || freeze != self.freeze {
            self.decay = decay; self.size = size; self.freeze = freeze;
            self.times = [Self::TIMES.map(|t| t * size * self.sr), Self::TIMES.map(|t| t * size * self.sr + 23.0)];
            for s in 0..2 { for i in 0..4 { self.fb[s][i] = if freeze { 1.0 } else { 0.001f64.powf(self.times[s][i] / self.sr / decay.max(0.05)) as f32 }; } }
        }
        self.pre_d = (pre.clamp(0.0, 200.0) / 1000.0 * self.sr).max(1.0);
        let f = tone_hz(tone);
        self.tone[0].set(f); self.tone[1].set(f);
    }
    /// Wet only, in place.
    pub fn run(&mut self, l: &mut [f32], r: &mut [f32]) {
        for (s, buf) in [l, r].into_iter().enumerate() {
            for x in buf.iter_mut() {
                // Frozen, nothing new gets in: what's in the combs goes round for good.
                let fresh = if self.freeze { 0.0 } else { *x };
                let inp = if self.pre_d > 1.5 { let y = self.pre[s].read(self.pre_d); self.pre[s].write(fresh); y } else { fresh };
                let mut sum = 0.0;
                for i in 0..4 {
                    let y = self.combs[s][i].read(self.times[s][i]);
                    self.combs[s][i].write(inp + y * self.fb[s][i]);
                    sum += y * 0.25;
                }
                *x = self.tone[s].tick(sum as f64) as f32;
            }
        }
    }
    pub fn clear(&mut self) { for s in self.combs.iter_mut() { for c in s.iter_mut() { c.clear(); } } self.pre.iter_mut().for_each(|d| d.clear()); self.tone.iter_mut().for_each(|b| b.reset()); }
}

/// mix[flow]'s delay return: a delay whose repeats go back round through the tone filter.
/// `ping` sends each side's repeats to the other; `freeze` keeps the loop going, closed to input.
pub struct Delay { line: [DelayLine; 2], tone: [Biquad; 2], time: f64, target: f64, fb: f32, sr: f64, ping: bool, freeze: bool }
impl Delay {
    pub fn new(sr: f64) -> Self {
        let mut d = Delay { line: [DelayLine::new((4.1 * sr) as usize), DelayLine::new((4.1 * sr) as usize)], tone: [Biquad::new(Kind::Lowpass, tone_hz(45.0), 1.0, sr); 2], time: 0.375 * sr, target: 0.375 * sr, fb: 0.3, sr, ping: false, freeze: false };
        d.set(375.0, 30.0, 45.0, false, false);
        d
    }
    pub fn set(&mut self, ms: f64, feedback: f64, tone: f64, ping: bool, freeze: bool) {
        self.target = (ms / 1000.0).clamp(0.001, 4.0) * self.sr;
        self.fb = (feedback / 100.0).clamp(0.0, 0.92) as f32;
        self.ping = ping; self.freeze = freeze;
        let f = tone_hz(tone);
        self.tone[0].set(f); self.tone[1].set(f);
    }
    pub fn run(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = l.len();
        let (t0, t1) = (self.time, self.target);
        for i in 0..n {
            // A moved time glides over the block, like the AudioParam does.
            let t = t0 + (t1 - t0) * (i + 1) as f64 / n.max(1) as f64;
            let ol = self.tone[0].tick(self.line[0].read(t) as f64) as f32;
            let or = self.tone[1].tick(self.line[1].read(t) as f64) as f32;
            let (fb, il, ir) = if self.freeze { (1.0, 0.0, 0.0) } else { (self.fb, l[i], r[i]) };
            if self.ping {
                // Ping-pong: the input starts on the left, each repeat crosses over.
                self.line[0].write((il + ir) * 0.5 + or * fb);
                self.line[1].write(ol * fb);
            } else {
                self.line[0].write(il + ol * fb);
                self.line[1].write(ir + or * fb);
            }
            l[i] = ol; r[i] = or;
        }
        self.time = t1;
    }
    pub fn clear(&mut self) { self.line.iter_mut().for_each(|l| l.clear()); self.tone.iter_mut().for_each(|b| b.reset()); }
}

/// A channel's EQ, after the 88R's: LF shelf, MF peak with its Q, HF shelf; out of circuit when off.
pub struct ChanEq {
    lf: Biquad, mf: Biquad, hf: Biquad, pub on: bool,
    /// Each band's energy in and out since last asked: how far it moved the level, for the glow.
    diff: [f64; 3], inn: [f64; 3], energy: f64,
}
impl ChanEq {
    pub fn new(sr: f64) -> Self { ChanEq { lf: Biquad::new(Kind::LowShelf, 100.0, 0.707, sr), mf: Biquad::new(Kind::Peaking, 1200.0, 0.7, sr), hf: Biquad::new(Kind::HighShelf, 8000.0, 0.707, sr), on: true, diff: [0.0; 3], inn: [0.0; 3], energy: 0.0 } }
    #[allow(clippy::too_many_arguments)]
    pub fn set(&mut self, on: bool, lf_f: f64, lf: f64, mf_f: f64, mf: f64, mf_q: f64, hf_f: f64, hf: f64) {
        self.on = on;
        self.lf.set_eq(lf_f, 0.707, lf); self.mf.set_eq(mf_f, mf_q, mf); self.hf.set_eq(hf_f, 0.707, hf);
    }
    pub fn run(&mut self, buf: &mut [f32]) {
        if !self.on { return; }
        let flat = |b: &Biquad| b.gain.abs() < 1e-6;
        for x in buf.iter_mut() {
            let mut y = *x as f64;
            self.energy += y * y;
            for (i, b) in [&mut self.lf, &mut self.mf, &mut self.hf].into_iter().enumerate() {
                if b.gain.abs() < 1e-6 { continue; }
                let z = b.tick(y);
                self.inn[i] += y * y;
                self.diff[i] += z * z;
                y = z;
            }
            *x = y as f32;
        }
        let _ = flat;
    }
    /// Each band's engagement since last asked, 0–1: how many dB it moved the level by (12 dB is
    /// full), so a boost that finds nothing in its range stays dark and a cut glows as much.
    pub fn activity(&mut self) -> [f32; 3] {
        let quiet = self.energy < 1e-7;
        let a = std::array::from_fn(|i| {
            if quiet || self.inn[i] < 1e-12 || self.diff[i] < 1e-12 { return 0.0; }
            ((10.0 * (self.diff[i] / self.inn[i]).log10()).abs() / 12.0).min(1.0) as f32
        });
        self.diff = [0.0; 3]; self.inn = [0.0; 3]; self.energy = 0.0;
        a
    }
}

/// Soft saturation for the master's drive: tanh, level-matched so it colours rather than gets louder.
pub fn drive(buf: &mut [f32], amount: f32) {
    if amount <= 0.0 { return; }
    // Unity for quiet signals (tanh(kx)/k ≈ x), rounding off the peaks harder the more it's driven.
    let k = 1.0 + amount * 4.0;
    for x in buf.iter_mut() { *x = (*x * k).tanh() / k; }
}

/// Momentary loudness (EBU R128's K-weighting over 400 ms), in LUFS.
pub struct Loudness { k: [[Biquad; 2]; 2], acc: f64, n: usize, win: usize, hist: std::collections::VecDeque<f64>, pub lufs: f32 }
impl Loudness {
    pub fn new(sr: f64) -> Self {
        let stage = || [Biquad::new(Kind::HighShelf, 1681.97, 0.707, sr), Biquad::new(Kind::Highpass, 38.13, -3.01, sr)];
        let mut k = [stage(), stage()];
        for s in k.iter_mut() { s[0].set_eq(1681.97, 0.707, 4.0); }
        Loudness { k, acc: 0.0, n: 0, win: (sr * 0.1) as usize, hist: std::collections::VecDeque::new(), lufs: -70.0 }
    }
    pub fn run(&mut self, l: &[f32], r: &[f32]) {
        for i in 0..l.len() {
            let a = self.k[0][0].tick(l[i] as f64); let a = self.k[0][1].tick(a);
            let b = self.k[1][0].tick(r[i] as f64); let b = self.k[1][1].tick(b);
            self.acc += a * a + b * b;
            self.n += 1;
            if self.n >= self.win {
                // Four 100 ms blocks make the 400 ms momentary window.
                self.hist.push_back(self.acc / self.n as f64);
                if self.hist.len() > 4 { self.hist.pop_front(); }
                let ms = self.hist.iter().sum::<f64>() / self.hist.len() as f64;
                self.lufs = if ms > 1e-10 { (-0.691 + 10.0 * ms.log10()) as f32 } else { -70.0 };
                self.acc = 0.0; self.n = 0;
            }
        }
    }
}

/// Peak of a buffer.
pub fn peak(buf: &[f32]) -> f32 { buf.iter().fold(0.0f32, |m, x| m.max(x.abs())) }

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(f: f64, sr: f64, n: usize) -> Vec<f32> { (0..n).map(|i| (2.0 * PI * f * i as f64 / sr).sin() as f32 * 0.5).collect() }

    #[test]
    fn isolator_is_flat_at_rest() {
        let sr = 48000.0;
        for f in [60.0, 250.0, 1000.0, 2500.0, 8000.0] {
            let mut iso = Isolator::new(sr);
            let mut x = sine(f, sr, 48000);
            for c in x.chunks_mut(MAX_BLOCK) { iso.run(c); }
            // RMS, not peak: a few samples per cycle never land on the crest.
            let rms = (x[24000..].iter().map(|v| v * v).sum::<f32>() / 24000.0).sqrt();
            assert!((rms - 0.5 * std::f32::consts::FRAC_1_SQRT_2).abs() < 0.004, "{f} Hz came out at {rms}");
        }
    }

    #[test]
    fn isolator_kills_a_band() {
        let sr = 48000.0;
        let mut iso = Isolator::new(sr);
        iso.set(KILL, 0.0, 0.0);
        let mut x = sine(50.0, sr, 48000);
        for c in x.chunks_mut(MAX_BLOCK) { iso.run(c); }
        assert!(peak(&x[24000..]) < 0.05);
    }

    #[test]
    fn delay_repeats_after_its_time() {
        let sr = 48000.0;
        let mut d = Delay::new(sr);
        d.set(100.0, 0.0, 100.0, false, false);
        let mut l = vec![0.0f32; 9600]; l[0] = 1.0;
        let mut r = l.clone();
        for (a, b) in l.chunks_mut(MAX_BLOCK).zip(r.chunks_mut(MAX_BLOCK)) { d.run(a, b); }
        let at = l.iter().position(|x| x.abs() > 0.1).unwrap();
        assert!((4790..4810).contains(&at), "first repeat at {at}");
    }

    #[test]
    fn reverb_decays() {
        let sr = 48000.0;
        let mut v = Reverb::new(sr);
        v.set(1.0, 100.0, 1.0, 0.0, false);
        let mut l = vec![0.0f32; 96000]; l[0] = 1.0;
        let mut r = l.clone();
        for (a, b) in l.chunks_mut(MAX_BLOCK).zip(r.chunks_mut(MAX_BLOCK)) { v.run(a, b); }
        assert!(peak(&l[..4800]) > 0.05);
        assert!(peak(&l[60000..]) < 0.002);
    }

    #[test]
    fn shelves_and_peak_boost_where_they_say() {
        let sr = 48000.0;
        let mut eq = ChanEq::new(sr);
        eq.set(true, 100.0, 6.0, 1000.0, 0.0, 0.7, 8000.0, 0.0);
        let rms = |x: &[f32]| (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt();
        let mut lo = sine(40.0, sr, 48000); eq.run(&mut lo);
        let mut eq2 = ChanEq::new(sr); eq2.set(true, 100.0, 6.0, 1000.0, 0.0, 0.7, 8000.0, 0.0);
        let mut hi = sine(5000.0, sr, 48000); eq2.run(&mut hi);
        let db = |x: f32| 20.0 * (x / (0.5 * std::f32::consts::FRAC_1_SQRT_2)).log10();
        assert!((db(rms(&lo[24000..])) - 6.0).abs() < 0.5, "{}", db(rms(&lo[24000..])));
        assert!(db(rms(&hi[24000..])).abs() < 0.3);
    }

    #[test]
    fn a_band_glows_only_when_it_has_something_to_work_on() {
        let sr = 48000.0;
        let mut eq = ChanEq::new(sr);
        eq.set(true, 100.0, 12.0, 1000.0, 0.0, 0.7, 8000.0, 0.0);
        let mut lo = sine(50.0, sr, 24000); eq.run(&mut lo);
        let a = eq.activity();
        assert!(a[0] > 0.5, "{a:?}");
        let mut hi = sine(6000.0, sr, 24000); eq.run(&mut hi);
        let b = eq.activity();
        assert!(b[0] < 0.1, "{b:?}");
    }

    #[test]
    fn loudness_of_a_full_scale_sine_is_about_minus_three() {
        let sr = 48000.0;
        let mut m = Loudness::new(sr);
        let x: Vec<f32> = sine(1000.0, sr, 48000).iter().map(|v| v * 2.0).collect();
        m.run(&x, &vec![0.0; x.len()]);
        // One channel of a 0 dBFS 1 kHz sine reads -3.01 LUFS.
        assert!((m.lufs + 3.0).abs() < 0.3, "{}", m.lufs);
    }

    #[test]
    fn compressor_squeezes_loud_signal() {
        let sr = 48000.0;
        let mut c = Compressor::new(sr, -30.0, 6.0, 8.0, 0.005, 0.15);
        let mut x = sine(440.0, sr, 48000);
        c.run(&mut x, None);
        let p = peak(&x[24000..]);
        assert!(p < 0.5 && p > 0.05, "{p}");
    }
}

/// The master's safety net: a look-ahead brick wall at `ceiling`. The gain each sample will need
/// is known 6 ms before it's heard; the gain glides down over that time and back up slowly.
pub struct Limiter { ceiling: f32, need: Vec<f32>, delay: [Vec<f32>; 2], at: usize, g: f32, att: f32, rel: f32 }
impl Limiter {
    pub fn new(sr: f64, ceiling_db: f64, ms: f64, release: f64) -> Self {
        let n = ((ms / 1000.0) * sr).round().max(1.0) as usize;
        Limiter {
            ceiling: db_gain(ceiling_db) as f32, need: vec![1.0; n], delay: [vec![0.0; n], vec![0.0; n]], at: 0, g: 1.0,
            // Down in about a fifth of the look-ahead (so it's there in time), up over `release`.
            att: (-1.0 / (n as f64 / 5.0)).exp() as f32, rel: (-1.0 / (release * sr)).exp() as f32,
        }
    }
    pub fn set_ceiling(&mut self, db: f64) { self.ceiling = db_gain(db) as f32; }
    pub fn run(&mut self, l: &mut [f32], r: &mut [f32]) {
        let n = self.need.len();
        for i in 0..l.len() {
            let p = l[i].abs().max(r[i].abs());
            self.need[self.at] = if p > self.ceiling { self.ceiling / p } else { 1.0 };
            let want = self.need.iter().fold(1.0f32, |m, &x| m.min(x));
            let c = if want < self.g { self.att } else { self.rel };
            self.g = want + c * (self.g - want);
            let (dl, dr) = (std::mem::replace(&mut self.delay[0][self.at], l[i]), std::mem::replace(&mut self.delay[1][self.at], r[i]));
            l[i] = dl * self.g; r[i] = dr * self.g;
            self.at = (self.at + 1) % n;
        }
    }
}
