//! The desktop app's console: the same strips, returns and master as the browser's Web Audio
//! console (ui/src/audio/console.ts), run natively so that third-party plug-ins (Audio Units and
//! VST3) can sit in its insert slots. The UI keeps the mix as JSON (a `Snapshot`); this side turns
//! it into DSP and plug-in instances, plays it to the output device, or renders it offline.

pub mod dsp;
pub mod plugins;
pub mod playback;
#[cfg(target_os = "macos")]
pub mod au;
pub mod vst3;
#[cfg(target_os = "macos")]
pub mod editor;

use dsp::*;
use plugins::Plugin;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

// ---------------------------------------------------------------- the mix, as the UI keeps it

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct InsertState {
    pub id: String,
    /// "builtin", "au" or "vst3".
    pub kind: String,
    /// builtin: "reverb" / "delay"; au: "type:subtype:manufacturer"; vst3: bundle path + class.
    pub plugin: String,
    pub name: String,
    pub vendor: String,
    pub bypass: bool,
    /// A built-in's own controls.
    pub params: HashMap<String, f64>,
    /// A plug-in's saved state, base64.
    pub state: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct StripState {
    pub trim: f64, pub comp: f64, pub high: f64, pub mid: f64, pub low: f64, pub filter: f64,
    /// Pan on a mono strip; balance on a linked stereo pair (-100 keeps only L, +100 only R).
    pub pan: f64,
    /// A linked pair's stereo width, 0 (mono) to 200; 100 leaves it as recorded.
    pub width: f64,
    pub sends: Vec<f64>, pub fader: f64, pub mute: bool, pub solo: bool,
    pub inserts: Vec<InsertState>,
}
impl Default for StripState {
    fn default() -> Self { StripState { trim: 0.0, comp: 0.0, high: 0.0, mid: 0.0, low: 0.0, filter: 0.0, pan: 0.0, width: 100.0, sends: vec![], fader: 100.0, mute: false, solo: false, inserts: vec![] } }
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct ReturnState { pub name: String, pub fader: f64, pub mute: bool, pub inserts: Vec<InsertState> }
impl Default for ReturnState { fn default() -> Self { ReturnState { name: String::new(), fader: 100.0, mute: false, inserts: vec![] } } }

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct MasterState { pub fader: f64 }
impl Default for MasterState { fn default() -> Self { MasterState { fader: 100.0 } } }

/// A group track, Ableton's: its member channels sum into a bus that is a whole channel strip of
/// its own (trim, comp, EQ, inserts, sends, pan, fader) before the master.
#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct GroupState { pub id: String, pub name: String, pub hue: u32, pub members: Vec<usize>, pub folded: bool, pub bus: StripState }

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Snapshot {
    pub strips: Vec<StripState>, pub returns: Vec<ReturnState>, pub groups: Vec<GroupState>, pub master: MasterState,
    /// Stereo pairs linked in the Channels view, [L, R]: one strip (L's settings) runs both.
    pub links: Vec<[usize; 2]>,
}

/// Fader position to gain: 100 is unity, 127 about +6 dB, 0 silence (mix[flow]'s cubic taper).
pub fn fader_gain(v: f64) -> f32 { ((v.max(0.0) / 100.0).powi(3)) as f32 }

pub const MAX_RETURNS: usize = 16;
pub const MAX_GROUPS: usize = 16;

// ---------------------------------------------------------------- inserts

/// One of the console's own effects in an insert slot.
pub enum Builtin { Reverb(Reverb), Delay(Delay) }

pub enum Proc {
    Builtin { fx: Builtin, mix: Ramp, wet_l: Vec<f32>, wet_r: Vec<f32> },
    /// A third-party plug-in, shared with its editor window. The audio thread only ever
    /// try-locks it: while the editor holds it for a moment the slot passes audio through.
    Plugin(Arc<Mutex<Box<dyn Plugin>>>),
}

pub struct Insert { pub id: String, pub bypass: bool, pub proc: Proc }

impl Insert {
    pub fn builtin(st: &InsertState, sr: f64, default_mix: f64) -> Option<Insert> {
        let fx = match st.plugin.as_str() { "reverb" => Builtin::Reverb(Reverb::new(sr)), "delay" => Builtin::Delay(Delay::new(sr)), _ => return None };
        let mut i = Insert { id: st.id.clone(), bypass: st.bypass, proc: Proc::Builtin { fx, mix: Ramp::new(1.0), wet_l: vec![0.0; MAX_BLOCK], wet_r: vec![0.0; MAX_BLOCK] } };
        i.update(st, default_mix);
        if let Proc::Builtin { mix, .. } = &mut i.proc { mix.settle(); }
        Some(i)
    }
    /// Bring a kept insert in line with its state (bypass, a built-in's controls).
    pub fn update(&mut self, st: &InsertState, default_mix: f64) {
        self.bypass = st.bypass;
        if let Proc::Builtin { fx, mix, .. } = &mut self.proc {
            let p = |k: &str, d: f64| st.params.get(k).copied().unwrap_or(d);
            mix.set((p("mix", default_mix) / 100.0).clamp(0.0, 1.0) as f32);
            match fx {
                Builtin::Reverb(r) => r.set(p("decay", 2.2), p("tone", 55.0)),
                Builtin::Delay(d) => d.set(p("time", 375.0), p("feedback", 30.0), p("tone", 45.0)),
            }
        }
    }
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        if self.bypass { return; }
        let n = l.len();
        match &mut self.proc {
            Proc::Builtin { fx, mix, wet_l, wet_r } => {
                let (wl, wr) = (&mut wet_l[..n], &mut wet_r[..n]);
                wl.copy_from_slice(l); wr.copy_from_slice(r);
                match fx { Builtin::Reverb(v) => v.run(wl, wr), Builtin::Delay(d) => d.run(wl, wr) }
                for i in 0..n {
                    let m = mix.at(i, n);
                    l[i] = l[i] * (1.0 - m) + wl[i] * m;
                    r[i] = r[i] * (1.0 - m) + wr[i] * m;
                }
                mix.settle();
            }
            Proc::Plugin(p) => { if let Ok(mut p) = p.try_lock() { p.process(l, r); } }
        }
    }
    pub fn reset(&mut self) {
        match &mut self.proc {
            Proc::Builtin { fx, .. } => match fx { Builtin::Reverb(v) => v.clear(), Builtin::Delay(d) => d.clear() },
            Proc::Plugin(p) => { if let Ok(mut p) = p.lock() { p.reset(); } }
        }
    }
}

// ---------------------------------------------------------------- meters

/// Peak levels since the UI last looked, written by the audio thread without locking.
pub struct Meters { pub strips: Vec<AtomicU32>, pub returns: Vec<AtomicU32>, pub groups: Vec<AtomicU32>, pub master: AtomicU32 }
impl Meters {
    fn new(strips: usize) -> Self {
        Meters { strips: (0..strips).map(|_| AtomicU32::new(0)).collect(), returns: (0..MAX_RETURNS).map(|_| AtomicU32::new(0)).collect(), groups: (0..MAX_GROUPS).map(|_| AtomicU32::new(0)).collect(), master: AtomicU32::new(0) }
    }
    fn hold(a: &AtomicU32, v: f32) { let old = f32::from_bits(a.load(Ordering::Relaxed)); if v > old { a.store(v.to_bits(), Ordering::Relaxed); } }
    fn take(a: &AtomicU32) -> f32 { f32::from_bits(a.swap(0, Ordering::Relaxed)) }
    pub fn read(&self, returns: usize, groups: usize) -> (Vec<f32>, Vec<f32>, Vec<f32>, f32) {
        (self.strips.iter().map(Self::take).collect(), self.returns.iter().take(returns).map(Self::take).collect(), self.groups.iter().take(groups).map(Self::take).collect(), Self::take(&self.master).min(1.0))
    }
}

// ---------------------------------------------------------------- the graph

struct Strip {
    trim: Ramp, comp: Compressor, comp_on: bool, makeup: Ramp, eq: Isolator,
    hp: Biquad, lp: Biquad, filter_on: bool,
    /// The right side's EQ and filters when this strip runs a linked pair (same settings as L's).
    eq_r: Isolator, hp_r: Biquad, lp_r: Biquad,
    inserts: Vec<Insert>,
    fader: Ramp, mute: Ramp, pan: Ramp, width: Ramp, sends: Vec<Ramp>,
    l: Vec<f32>, r: Vec<f32>,
}

/// Gain both sides of a pair by one ramp, so they can never drift apart.
fn ramp2(g: &mut Ramp, l: &mut [f32], r: &mut [f32]) {
    let n = l.len();
    if g.cur == g.target && g.cur == 1.0 { return; }
    for k in 0..n { let v = g.at(k, n); l[k] *= v; r[k] *= v; }
    g.settle();
}

/// A linked pair's balance: the far side fades out, the near side stays at unity (-1 keeps only L).
pub fn balance(p: f32) -> (f32, f32) { let p = p.clamp(-1.0, 1.0); (if p > 0.0 { 1.0 - p } else { 1.0 }, if p < 0.0 { 1.0 + p } else { 1.0 }) }

impl Strip {
    fn new(sr: f64) -> Self {
        Strip {
            trim: Ramp::new(1.0), comp: Compressor::new(sr, 0.0, 6.0, 1.0, 0.005, 0.15), comp_on: false, makeup: Ramp::new(1.0),
            eq: Isolator::new(sr), hp: Biquad::new(Kind::Highpass, 10.0, 0.0, sr), lp: Biquad::new(Kind::Lowpass, sr / 2.0, 0.0, sr), filter_on: false,
            eq_r: Isolator::new(sr), hp_r: Biquad::new(Kind::Highpass, 10.0, 0.0, sr), lp_r: Biquad::new(Kind::Lowpass, sr / 2.0, 0.0, sr),
            inserts: vec![], fader: Ramp::new(1.0), mute: Ramp::new(1.0), pan: Ramp::new(0.0), width: Ramp::new(1.0), sends: vec![],
            l: vec![0.0; MAX_BLOCK], r: vec![0.0; MAX_BLOCK],
        }
    }
    /// Every control but the inserts and mute, from its state.
    fn set(&mut self, st: &StripState, nret: usize, sr: f64) {
        self.trim.set(db_gain(st.trim) as f32);
        // One knob: more squeeze (lower threshold, higher ratio) and the makeup gain to match.
        let k = st.comp / 100.0;
        self.comp.threshold = -k * 36.0; self.comp.ratio = 1.0 + k * 7.0; self.comp_on = k > 0.0;
        self.makeup.set(db_gain(k * 14.0) as f32);
        self.eq.set(st.low, st.mid, st.high);
        self.eq_r.set(st.low, st.mid, st.high);
        self.filter_on = st.filter != 0.0;
        let hp = if st.filter > 0.0 { 20.0 * 1000f64.powf(st.filter / 100.0) } else { 10.0 };
        let lp = if st.filter < 0.0 { 20000.0 * (40.0f64 / 20000.0).powf(-st.filter / 100.0) } else { sr / 2.0 };
        self.hp.set(hp); self.lp.set(lp); self.hp_r.set(hp); self.lp_r.set(lp);
        self.width.set((st.width / 100.0).clamp(0.0, 2.0) as f32);
        self.fader.set(fader_gain(st.fader));
        self.pan.set((st.pan / 100.0) as f32);
        self.sends.resize(nret, Ramp::new(0.0));
        for (r, g) in self.sends.iter_mut().enumerate() { let v = st.sends.get(r).copied().unwrap_or(0.0) / 100.0; g.set((v * v) as f32); }
    }
    fn settle(&mut self) {
        for r in [&mut self.trim, &mut self.makeup, &mut self.fader, &mut self.mute, &mut self.pan, &mut self.width].into_iter().chain(self.sends.iter_mut()).chain(self.eq.gains.iter_mut()).chain(self.eq_r.gains.iter_mut()) { r.settle(); }
    }
}

/// A group's bus: a strip run in stereo (the right side's EQ and filters are its own).
struct Group { s: Strip, eq_r: Isolator, hp_r: Biquad, lp_r: Biquad }

struct Return { inserts: Vec<Insert>, fader: Ramp, l: Vec<f32>, r: Vec<f32> }

pub struct Mixer {
    pub sr: f64,
    /// Channels read from the source (the ones with signal), in the order `process` gets them.
    pub live: Vec<usize>,
    /// Where each channel sits in `live` (usize::MAX when it isn't read).
    slot: Vec<usize>,
    /// A linked pair's R channel, by its L; and the R channels, which have no strip of their own.
    partner: Vec<Option<usize>>,
    hidden: Vec<bool>,
    strips: Vec<Strip>,
    returns: Vec<Return>,
    groups: Vec<Group>,
    /// Which group bus each channel feeds, if any.
    route: Vec<Option<usize>>,
    master: Ramp,
    limiter: Limiter,
    pub meters: Arc<Meters>,
    state: Snapshot,
    applied: bool,
}

impl Mixer {
    pub fn new(sr: f64, channels: usize, live: Vec<usize>) -> Self {
        let strips = (0..channels).map(|_| Strip::new(sr)).collect();
        let mut slot = vec![usize::MAX; channels];
        for (i, &c) in live.iter().enumerate() { if c < channels { slot[c] = i; } }
        Mixer {
            sr, live, slot, partner: vec![None; channels], hidden: vec![false; channels], strips, returns: vec![], groups: vec![], route: vec![None; channels], master: Ramp::new(1.0),
            // A brick-wall-ish safety net: summing 32 channels at unity clips easily.
            limiter: Limiter::new(sr, -1.0, 6.0, 0.12),
            meters: Arc::new(Meters::new(channels)),
            state: Snapshot::default(),
            applied: false,
        }
    }

    /// Insert ids the graph holds now, by place ("s3" strip 3, "r0" return 0).
    pub fn insert_ids(&self) -> HashMap<String, Vec<String>> {
        let mut m = HashMap::new();
        for (c, s) in self.strips.iter().enumerate() { m.insert(format!("s{c}"), s.inserts.iter().map(|i| i.id.clone()).collect()); }
        for (r, s) in self.returns.iter().enumerate() { m.insert(format!("r{r}"), s.inserts.iter().map(|i| i.id.clone()).collect()); }
        for (g, s) in self.groups.iter().enumerate() { m.insert(format!("g{g}"), s.s.inserts.iter().map(|i| i.id.clone()).collect()); }
        m
    }

    /// Set every control to `snap`. Inserts are matched by id: kept ones are updated, missing ones
    /// taken from `fresh` (made beforehand, off the audio thread), and dropped ones handed back so
    /// the caller can release them outside the lock.
    pub fn apply(&mut self, snap: &Snapshot, fresh: &mut HashMap<String, Insert>) -> Vec<Insert> {
        // Every insert goes into one pool by id first, so one moved to another slot is kept.
        let mut pool: HashMap<String, Insert> = fresh.drain().collect();
        for s in self.strips.iter_mut() { for i in s.inserts.drain(..) { pool.insert(i.id.clone(), i); } }
        for r in self.returns.iter_mut() { for i in r.inserts.drain(..) { pool.insert(i.id.clone(), i); } }
        for g in self.groups.iter_mut() { for i in g.s.inserts.drain(..) { pool.insert(i.id.clone(), i); } }
        // Groups: each channel feeds at most one (the first that names it).
        let ng = snap.groups.len().min(MAX_GROUPS);
        let sr = self.sr;
        while self.groups.len() < ng { let mut s = Strip::new(sr); s.fader = Ramp::new(0.0); self.groups.push(Group { s, eq_r: Isolator::new(sr), hp_r: Biquad::new(Kind::Highpass, 10.0, 0.0, sr), lp_r: Biquad::new(Kind::Lowpass, sr / 2.0, 0.0, sr) }); }
        self.groups.truncate(ng);
        self.route.iter_mut().for_each(|r| *r = None);
        for (g, gs) in snap.groups.iter().take(ng).enumerate() { for &c in &gs.members { if let Some(r) = self.route.get_mut(c) { if r.is_none() { *r = Some(g); } } } }
        // Solo: a soloed group sounds with all its members; a soloed member keeps its group open.
        let group_solo = |g: usize| snap.groups[g].bus.solo;
        // Linked pairs: L's strip runs both; R's own settings wait for it to be unlinked.
        let nch = self.strips.len();
        self.partner.iter_mut().for_each(|p| *p = None);
        self.hidden.iter_mut().for_each(|h| *h = false);
        for &[a, b] in &snap.links {
            let (a, b) = (a.min(b), a.max(b));
            if b >= nch || a == b || self.partner[a].is_some() || self.hidden[a] || self.partner[b].is_some() || self.hidden[b] { continue; }
            self.partner[a] = Some(b); self.hidden[b] = true;
        }
        let hidden = &self.hidden;
        let soloing = snap.strips.iter().enumerate().any(|(c, s)| s.solo && !hidden.get(c).copied().unwrap_or(false)) || snap.groups.iter().take(ng).any(|g| g.bus.solo);
        let nret = snap.returns.len().min(MAX_RETURNS);
        while self.returns.len() < nret { self.returns.push(Return { inserts: vec![], fader: Ramp::new(0.0), l: vec![0.0; MAX_BLOCK], r: vec![0.0; MAX_BLOCK] }); }
        self.returns.truncate(nret);
        for (c, s) in self.strips.iter_mut().enumerate() {
            let st = snap.strips.get(c).cloned().unwrap_or_default();
            s.set(&st, nret, sr);
            let in_solo_group = self.route[c].map(group_solo).unwrap_or(false);
            s.mute.set(if if soloing { st.solo || in_solo_group } else { !st.mute } { 1.0 } else { 0.0 });
            take(&mut s.inserts, &st.inserts, &mut pool, 30.0);
        }
        for (g, grp) in self.groups.iter_mut().enumerate() {
            let gs = &snap.groups[g];
            grp.s.set(&gs.bus, nret, sr);
            grp.eq_r.set(gs.bus.low, gs.bus.mid, gs.bus.high);
            grp.hp_r.set(if gs.bus.filter > 0.0 { 20.0 * 1000f64.powf(gs.bus.filter / 100.0) } else { 10.0 });
            grp.lp_r.set(if gs.bus.filter < 0.0 { 20000.0 * (40.0f64 / 20000.0).powf(-gs.bus.filter / 100.0) } else { sr / 2.0 });
            let member_solo = gs.members.iter().any(|&c| snap.strips.get(c).map(|s| s.solo).unwrap_or(false));
            grp.s.mute.set(if if soloing { gs.bus.solo || member_solo } else { !gs.bus.mute } { 1.0 } else { 0.0 });
            take(&mut grp.s.inserts, &gs.bus.inserts, &mut pool, 30.0);
        }
        for (r, ret) in self.returns.iter_mut().enumerate() {
            let st = &snap.returns[r];
            ret.fader.set(if st.mute { 0.0 } else { fader_gain(st.fader) });
            take(&mut ret.inserts, &st.inserts, &mut pool, 100.0);
        }
        self.master.set(fader_gain(snap.master.fader));
        if !self.applied {
            // The first settings are where it starts, not somewhere to glide to.
            self.applied = true;
            for s in self.strips.iter_mut() { s.settle(); }
            for r in self.returns.iter_mut() { r.fader.settle(); }
            self.master.settle();
        }
        self.state = snap.clone();
        pool.into_values().collect()
    }

    /// Clear every effect's memory (tails, delay lines): after a seek.
    pub fn reset(&mut self) {
        for s in self.strips.iter_mut() { s.inserts.iter_mut().for_each(|i| i.reset()); }
        for r in self.returns.iter_mut() { r.inserts.iter_mut().for_each(|i| i.reset()); }
        for g in self.groups.iter_mut() { g.s.inserts.iter_mut().for_each(|i| i.reset()); }
    }

    /// Mix `n` ≤ MAX_BLOCK frames: `inputs[i]` is live channel `self.live[i]`.
    pub fn process(&mut self, inputs: &[&[f32]], out_l: &mut [f32], out_r: &mut [f32]) {
        let n = out_l.len();
        debug_assert!(n <= MAX_BLOCK);
        out_l.fill(0.0); out_r.fill(0.0);
        for r in self.returns.iter_mut() { r.l[..n].fill(0.0); r.r[..n].fill(0.0); }
        for g in self.groups.iter_mut() { g.s.l[..n].fill(0.0); g.s.r[..n].fill(0.0); }
        let meters = self.meters.clone();
        for (i, &c) in self.live.iter().enumerate() {
            let Some(x) = inputs.get(i) else { continue };
            if self.hidden[c] { continue; }
            let s = &mut self.strips[c];
            // A grouped channel's main output goes to its group's bus, not the master.
            let (out_l, out_r): (&mut [f32], &mut [f32]) = match self.route[c] {
                Some(g) => { let gs = &mut self.groups[g].s; (&mut gs.l[..n], &mut gs.r[..n]) }
                None => (&mut *out_l, &mut *out_r),
            };
            if let Some(b) = self.partner[c] {
                let y = self.slot.get(b).and_then(|&j| inputs.get(j)).copied();
                stereo_pair(s, &mut self.returns, &meters, c, b, x, y, n, out_l, out_r);
                continue;
            }
            let (l, r) = (&mut s.l[..n], &mut s.r[..n]);
            l.copy_from_slice(&x[..n]);
            s.trim.apply(l);
            if s.comp_on { s.comp.run(l, None); s.makeup.apply(l); } else { s.makeup.settle(); }
            s.eq.run(l);
            if s.filter_on { s.hp.run(l); s.lp.run(l); }
            // Inserts, Pro Tools' place for them: after the channel's own processing, before the
            // fader. The first one turns the mono channel into a stereo pair.
            let stereo = s.inserts.iter().any(|i| !i.bypass);
            if stereo {
                r.copy_from_slice(l);
                for ins in s.inserts.iter_mut() { ins.process(l, r); }
            }
            // Fader (metered), then mute, sends and pan.
            for k in 0..n { let g = s.fader.at(k, n); l[k] *= g; if stereo { r[k] *= g; } }
            s.fader.settle();
            Meters::hold(&meters.strips[c], peak(l).max(if stereo { peak(r) } else { 0.0 }));
            for k in 0..n { let m = s.mute.at(k, n); l[k] *= m; if stereo { r[k] *= m; } }
            s.mute.settle();
            for (ri, g) in s.sends.iter_mut().enumerate() {
                let ret = &mut self.returns[ri];
                if g.cur == 0.0 && g.target == 0.0 { continue; }
                let src_r: &[f32] = if stereo { r } else { l };
                for k in 0..n { let gk = g.at(k, n); ret.l[k] += l[k] * gk; ret.r[k] += src_r[k] * gk; }
                g.settle();
            }
            let (p0, p1) = (s.pan.cur, s.pan.target);
            for k in 0..n {
                let p = p0 + (p1 - p0) * (k + 1) as f32 / n as f32;
                if stereo {
                    let (a, b) = pan_stereo(p, l[k] * std::f32::consts::FRAC_1_SQRT_2, r[k] * std::f32::consts::FRAC_1_SQRT_2);
                    out_l[k] += a; out_r[k] += b;
                } else {
                    let (gl, gr) = pan_mono(p);
                    out_l[k] += l[k] * gl; out_r[k] += l[k] * gr;
                }
            }
            s.pan.settle();
        }
        // Group buses: the summed members through a whole strip, in stereo, then to the master.
        for (gi, grp) in self.groups.iter_mut().enumerate() {
            let Group { s, eq_r, hp_r, lp_r } = grp;
            let (l, r) = (&mut s.l[..n], &mut s.r[..n]);
            for k in 0..n { let g = s.trim.at(k, n); l[k] *= g; r[k] *= g; }
            s.trim.settle();
            if s.comp_on { s.comp.run(l, Some(r)); for k in 0..n { let g = s.makeup.at(k, n); l[k] *= g; r[k] *= g; } }
            s.makeup.settle();
            // Both sides' EQ glide together: the right one copies the left's gains.
            eq_r.gains = s.eq.gains;
            s.eq.run(l); eq_r.run(r);
            if s.filter_on { s.hp.run(l); s.lp.run(l); hp_r.run(r); lp_r.run(r); }
            for ins in s.inserts.iter_mut() { ins.process(l, r); }
            for k in 0..n { let g = s.fader.at(k, n); l[k] *= g; r[k] *= g; }
            s.fader.settle();
            Meters::hold(&meters.groups[gi], peak(l).max(peak(r)));
            for k in 0..n { let m = s.mute.at(k, n); l[k] *= m; r[k] *= m; }
            s.mute.settle();
            for (ri, g) in s.sends.iter_mut().enumerate() {
                let ret = &mut self.returns[ri];
                if g.cur == 0.0 && g.target == 0.0 { continue; }
                for k in 0..n { let gk = g.at(k, n); ret.l[k] += l[k] * gk; ret.r[k] += r[k] * gk; }
                g.settle();
            }
            // Its pan is a balance: centred, the bus passes as it came.
            let (p0, p1) = (s.pan.cur, s.pan.target);
            for k in 0..n {
                let (a, b) = pan_stereo(p0 + (p1 - p0) * (k + 1) as f32 / n as f32, l[k], r[k]);
                out_l[k] += a; out_r[k] += b;
            }
            s.pan.settle();
        }
        for (ri, ret) in self.returns.iter_mut().enumerate() {
            let (l, r) = (&mut ret.l[..n], &mut ret.r[..n]);
            for ins in ret.inserts.iter_mut() { ins.process(l, r); }
            Meters::hold(&meters.returns[ri], peak(l).max(peak(r)));
            for k in 0..n { let g = ret.fader.at(k, n); out_l[k] += l[k] * g; out_r[k] += r[k] * g; }
            ret.fader.settle();
        }
        for k in 0..n { let g = self.master.at(k, n); out_l[k] *= g; out_r[k] *= g; }
        self.master.settle();
        self.limiter.run(out_l, out_r);
        // Never past full scale, whatever got through: the output is a device, not a mix bus.
        for x in out_l.iter_mut().chain(out_r.iter_mut()) { *x = x.clamp(-1.0, 1.0); }
        Meters::hold(&meters.master, peak(out_l).max(peak(out_r)));
    }
}

/// A linked pair through one strip: L (`x`, channel `a`) and R (`y`, channel `b`) get the same trim,
/// EQ, filter, inserts, fader and mute, one ramp each driving both sides. The compressor's detector
/// takes the louder side, so both are squeezed alike and the image stays put. Then width
/// (mid/side), the stereo sends, and balance in place of pan.
#[allow(clippy::too_many_arguments)]
fn stereo_pair(s: &mut Strip, returns: &mut [Return], meters: &Meters, a: usize, b: usize, x: &[f32], y: Option<&[f32]>, n: usize, out_l: &mut [f32], out_r: &mut [f32]) {
    let (l, r) = (&mut s.l[..n], &mut s.r[..n]);
    l.copy_from_slice(&x[..n]);
    match y { Some(y) => r.copy_from_slice(&y[..n]), None => r.fill(0.0) }
    ramp2(&mut s.trim, l, r);
    if s.comp_on { s.comp.run(l, Some(&mut *r)); ramp2(&mut s.makeup, l, r); } else { s.makeup.settle(); }
    s.eq.run(l); s.eq_r.run(r);
    if s.filter_on { s.hp.run(l); s.lp.run(l); s.hp_r.run(r); s.lp_r.run(r); }
    for ins in s.inserts.iter_mut() { ins.process(l, r); }
    if !(s.width.cur == 1.0 && s.width.target == 1.0) {
        for k in 0..n {
            let w = s.width.at(k, n);
            let (m, d) = ((l[k] + r[k]) * 0.5, (l[k] - r[k]) * 0.5 * w);
            l[k] = m + d; r[k] = m - d;
        }
    }
    s.width.settle();
    ramp2(&mut s.fader, l, r);
    Meters::hold(&meters.strips[a], peak(l));
    if let Some(m) = meters.strips.get(b) { Meters::hold(m, peak(r)); }
    ramp2(&mut s.mute, l, r);
    for (ri, g) in s.sends.iter_mut().enumerate() {
        let Some(ret) = returns.get_mut(ri) else { continue };
        if g.cur == 0.0 && g.target == 0.0 { continue; }
        for k in 0..n { let gk = g.at(k, n); ret.l[k] += l[k] * gk; ret.r[k] += r[k] * gk; }
        g.settle();
    }
    let (p0, p1) = (s.pan.cur, s.pan.target);
    for k in 0..n {
        let (gl, gr) = balance(p0 + (p1 - p0) * (k + 1) as f32 / n as f32);
        out_l[k] += l[k] * gl; out_r[k] += r[k] * gr;
    }
    s.pan.settle();
}

/// Fill a slot list from the pool, in the order the state has them.
fn take(have: &mut Vec<Insert>, want: &[InsertState], pool: &mut HashMap<String, Insert>, default_mix: f64) {
    for st in want { if let Some(mut ins) = pool.remove(&st.id) { ins.update(st, default_mix); have.push(ins); } }
}

/// Which built-in mix a slot starts at when its state doesn't say: wet only on a return, a
/// blend on a channel.
pub fn default_mix(place: &str) -> f64 { if place.starts_with('r') { 100.0 } else { 30.0 } }  // 's' channel, 'g' group: a blend

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(strips: usize) -> Snapshot {
        let reverb = InsertState { id: "rv".into(), kind: "builtin".into(), plugin: "reverb".into(), ..Default::default() };
        let delay = InsertState { id: "dl".into(), kind: "builtin".into(), plugin: "delay".into(), ..Default::default() };
        Snapshot {
            strips: (0..strips).map(|_| StripState { sends: vec![0.0, 0.0], ..Default::default() }).collect(),
            returns: vec![ReturnState { name: "Reverb".into(), inserts: vec![reverb], ..Default::default() }, ReturnState { name: "Delay".into(), inserts: vec![delay], ..Default::default() }],
            master: MasterState::default(), groups: vec![], links: vec![],
        }
    }

    fn built(m: &Mixer, s: &Snapshot) -> HashMap<String, Insert> {
        let mut fresh = HashMap::new();
        for (r, ret) in s.returns.iter().enumerate() { for st in &ret.inserts { fresh.insert(st.id.clone(), Insert::builtin(st, m.sr, default_mix(&format!("r{r}"))).unwrap()); } }
        for (c, strip) in s.strips.iter().enumerate() { for st in &strip.inserts { fresh.insert(st.id.clone(), Insert::builtin(st, m.sr, default_mix(&format!("s{c}"))).unwrap()); } }
        fresh
    }

    #[test]
    fn centre_panned_mono_is_equal_power() {
        let mut m = Mixer::new(48000.0, 2, vec![0]);
        let s = snap(2);
        let mut f = built(&m, &s);
        m.apply(&s, &mut f);
        let x = vec![0.25f32; MAX_BLOCK];
        let (mut l, mut r) = (vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]);
        for _ in 0..20 { m.process(&[&x], &mut l, &mut r); }
        // Under the limiter's ceiling it passes untouched (6 ms later).
        let want = 0.25 * std::f32::consts::FRAC_1_SQRT_2;
        assert!((l[100] - want).abs() < 0.002, "{} vs {want}", l[100]);
        assert!((l[100] - r[100]).abs() < 1e-5);
    }

    #[test]
    fn send_reaches_the_return_and_mute_silences_the_channel() {
        let mut m = Mixer::new(48000.0, 1, vec![0]);
        let mut s = snap(1);
        s.strips[0].sends = vec![0.0, 100.0];
        s.strips[0].fader = 0.0; // only the delay return should speak
        let mut f = built(&m, &s);
        m.apply(&s, &mut f);
        let mut x = vec![0.0f32; MAX_BLOCK]; x[0] = 1.0;
        let z = vec![0.0f32; MAX_BLOCK];
        let (mut l, mut r) = (vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]);
        // fader at 0 means the send (post-fader) is silent too
        m.process(&[&x], &mut l, &mut r);
        let mut total = 0.0;
        for _ in 0..100 { m.process(&[&z], &mut l, &mut r); total += peak(&l); }
        assert!(total < 1e-3);
        s.strips[0].fader = 100.0;
        s.strips[0].pan = -100.0;
        m.apply(&s, &mut HashMap::new());
        m.process(&[&z], &mut l, &mut r); // let the fader glide up first
        let mut heard = 0.0f32;
        m.process(&[&x], &mut l, &mut r);
        for _ in 0..100 { m.process(&[&z], &mut l, &mut r); heard = heard.max(peak(&r)); }
        // hard-left channel, so anything on the right came back from the delay return
        assert!(heard > 0.05, "{heard}");
    }

    #[test]
    fn a_group_bus_carries_its_members() {
        let mut m = Mixer::new(48000.0, 2, vec![0, 1]);
        let mut s = snap(2);
        s.groups = vec![GroupState { id: "g".into(), name: "Drums".into(), members: vec![0], bus: StripState { sends: vec![0.0, 0.0], ..Default::default() }, ..Default::default() }];
        let mut f = built(&m, &s);
        m.apply(&s, &mut f);
        let x = vec![0.25f32; MAX_BLOCK];
        let z = vec![0.0f32; MAX_BLOCK];
        let (mut l, mut r) = (vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]);
        for _ in 0..10 { m.process(&[&x, &z], &mut l, &mut r); }
        let through = l[100];
        assert!(through > 0.1, "{through}");
        // the group's fader down takes its member with it; a channel outside the group isn't touched
        s.groups[0].bus.fader = 0.0;
        m.apply(&s, &mut HashMap::new());
        for _ in 0..10 { m.process(&[&x, &z], &mut l, &mut r); }
        assert!(l[100].abs() < 1e-4, "{}", l[100]);
        for _ in 0..10 { m.process(&[&z, &x], &mut l, &mut r); }
        assert!((l[100] - through).abs() < 0.01);
        // soloing the group keeps its member audible and mutes the rest
        s.groups[0].bus.fader = 100.0; s.groups[0].bus.solo = true;
        m.apply(&s, &mut HashMap::new());
        for _ in 0..10 { m.process(&[&z, &x], &mut l, &mut r); }
        assert!(l[100].abs() < 1e-4);
        for _ in 0..10 { m.process(&[&x, &z], &mut l, &mut r); }
        assert!((l[100] - through).abs() < 0.01);
    }

    /// A linked pair, fed `l` on channel 0 and `r` on channel 1, run for `blocks` blocks.
    fn pair(st: impl Fn(&mut StripState), l: &[f32], r: &[f32], blocks: usize) -> (Mixer, Vec<f32>, Vec<f32>) {
        let mut m = Mixer::new(48000.0, 2, vec![0, 1]);
        let mut s = snap(2);
        s.links = vec![[0, 1]];
        st(&mut s.strips[0]);
        // R's own settings must not matter while it is linked.
        s.strips[1].fader = 0.0; s.strips[1].mute = true; s.strips[1].trim = 24.0;
        let mut f = built(&m, &s);
        m.apply(&s, &mut f);
        let (mut ol, mut or) = (vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]);
        for _ in 0..blocks { m.process(&[l, r], &mut ol, &mut or); }
        (m, ol, or)
    }
    fn sine(f: f32, amp: f32) -> Vec<f32> { (0..MAX_BLOCK).map(|i| (i as f32 * f * std::f32::consts::TAU / 48000.0).sin() * amp).collect() }

    #[test]
    fn a_linked_pair_gives_both_sides_the_same_gain() {
        // Comp on, EQ moved, trim and fader off unity: R at half of L must come out at half of L,
        // so every stage (the compressor included, its detector linked) gained both sides alike.
        let x = sine(375.0, 0.5);
        let half: Vec<f32> = x.iter().map(|v| v * 0.5).collect();
        let (_, l, r) = pair(|s| { s.comp = 60.0; s.trim = 6.0; s.low = -6.0; s.high = 3.0; s.fader = 80.0; }, &x, &half, 40);
        for k in 0..MAX_BLOCK { assert!((r[k] - 0.5 * l[k]).abs() < 1e-4, "frame {k}: L {} R {}", l[k], r[k]); }
        assert!(peak(&l) > 0.05);
        // Identical inputs: identical outputs.
        let (_, l, r) = pair(|s| { s.comp = 60.0; s.fader = 80.0; }, &x, &x, 40);
        for k in 0..MAX_BLOCK { assert!((l[k] - r[k]).abs() < 1e-6); }
    }

    #[test]
    fn the_linked_compressor_keeps_the_image() {
        // Loud only on the left: the right is squeezed by exactly as much, not left alone.
        let loud = sine(375.0, 0.9);
        let quiet: Vec<f32> = loud.iter().map(|v| v * 0.1).collect();
        let (_, l0, r0) = pair(|s| { s.fader = 80.0; }, &loud, &quiet, 40);
        let (_, l1, r1) = pair(|s| { s.comp = 100.0; s.fader = 80.0; }, &loud, &quiet, 40);
        let before = peak(&r0) / peak(&l0);
        let after = peak(&r1) / peak(&l1);
        assert!((before - after).abs() < 1e-3, "L/R ratio moved from {before} to {after}");
    }

    #[test]
    fn balance_full_left_mutes_the_right() {
        let x = sine(375.0, 0.3);
        let (_, l, r) = pair(|s| { s.pan = -100.0; }, &x, &x, 40);
        assert!(peak(&l) > 0.1);
        assert!(peak(&r) < 1e-6, "{}", peak(&r));
        let (_, l, r) = pair(|s| { s.pan = 100.0; }, &x, &x, 40);
        assert!(peak(&l) < 1e-6 && peak(&r) > 0.1);
        // Centre: both sides at unity (no pan law on a stereo pair).
        assert_eq!(balance(0.0), (1.0, 1.0));
        assert_eq!(balance(-0.5), (1.0, 0.5));
    }

    #[test]
    fn meters_read_both_sides_of_a_pair() {
        let x = sine(375.0, 0.4);
        let quarter: Vec<f32> = x.iter().map(|v| v * 0.25).collect();
        let (m, _, _) = pair(|s| { s.fader = 100.0; }, &x, &quarter, 4);
        let (strips, _, _, _) = m.meters.read(0, 0);
        // Each side on its own channel's meter (L on 0, R on 1), in proportion to its input.
        assert!(strips[0] > 0.35, "L meter {}", strips[0]);
        assert!((strips[1] / strips[0] - 0.25).abs() < 0.01, "L {} R {}", strips[0], strips[1]);
    }

    #[test]
    fn width_zero_folds_a_pair_to_mono() {
        let x = sine(375.0, 0.4);
        let z = vec![0.0f32; MAX_BLOCK];
        let (_, l, r) = pair(|s| { s.width = 0.0; }, &x, &z, 40);
        for k in 0..MAX_BLOCK { assert!((l[k] - r[k]).abs() < 1e-6); }
        assert!(peak(&l) > 0.1);
    }

    #[test]
    fn a_hidden_rights_solo_is_ignored_and_unlinking_brings_two_strips_back() {
        let x = sine(375.0, 0.3);
        let mut m = Mixer::new(48000.0, 2, vec![0, 1]);
        let mut s = snap(2);
        s.links = vec![[1, 0]]; // given backwards: still L 0, R 1
        s.strips[1].solo = true;
        let mut f = built(&m, &s);
        m.apply(&s, &mut f);
        let (mut l, mut r) = (vec![0.0; MAX_BLOCK], vec![0.0; MAX_BLOCK]);
        for _ in 0..20 { m.process(&[&x, &x], &mut l, &mut r); }
        assert!(peak(&l) > 0.1, "the pair should still speak");
        // Unlinked: two mono strips, centre-panned, each at the pan law.
        s.links.clear(); s.strips[1].solo = false;
        m.apply(&s, &mut HashMap::new());
        for _ in 0..20 { m.process(&[&x, &z(), ], &mut l, &mut r); }
        assert!((peak(&l) - peak(&r)).abs() < 1e-3);
    }
    fn z() -> Vec<f32> { vec![0.0; MAX_BLOCK] }

    #[test]
    fn inserts_are_kept_by_id() {
        let mut m = Mixer::new(48000.0, 1, vec![0]);
        let mut s = snap(1);
        let mut f = built(&m, &s);
        m.apply(&s, &mut f);
        assert!(f.is_empty());
        // moved from the return to the channel and back: still the same one
        let rv = s.returns[0].inserts.remove(0);
        s.strips[0].inserts.push(rv);
        assert!(m.apply(&s, &mut HashMap::new()).is_empty());
        assert_eq!(m.insert_ids()["s0"], vec!["rv".to_string()]);
        let rv = s.strips[0].inserts.remove(0);
        s.returns[0].inserts.push(rv);
        s.returns[0].inserts[0].params.insert("decay".into(), 4.0);
        let dropped = m.apply(&s, &mut HashMap::new());
        assert!(dropped.is_empty());
        assert_eq!(m.insert_ids()["r0"], vec!["rv".to_string()]);
        s.returns.pop();
        let dropped = m.apply(&s, &mut HashMap::new());
        assert_eq!(dropped.len(), 1);
    }
}
