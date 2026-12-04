//! Where the console plays: which output device, and which of its outputs the master goes to.
//! The choice belongs to this machine (the UI keeps it), not to a session.

use cpal::traits::{DeviceTrait, HostTrait};
use serde::{Deserialize, Serialize};

/// The master's destination. `device` None follows the system default output; `first` is the
/// master's left output, counted from 0 (its right is the next one).
#[derive(Deserialize, Serialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct OutputChoice { pub device: Option<String>, pub first: usize }

/// An output device as the Settings list shows it.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OutputDevice {
    pub name: String,
    /// The most outputs it opens with as 32-bit float.
    pub channels: u16,
    /// The rate it runs at now (playing switches it to the session's).
    pub rate: Option<u32>,
    /// The rates it can run at.
    pub rates: Vec<u32>,
    pub is_default: bool,
}

const COMMON_RATES: [u32; 8] = [44100, 48000, 88200, 96000, 176400, 192000, 352800, 384000];

/// Every output device on this machine, aggregate devices included.
pub fn list() -> Vec<OutputDevice> {
    let host = cpal::default_host();
    let default = host.default_output_device().and_then(|d| d.name().ok());
    let Ok(devices) = host.output_devices() else { return vec![] };
    devices.filter_map(|d| {
        let name = d.name().ok()?;
        let configs: Vec<_> = d.supported_output_configs().ok()?.filter(|c| c.sample_format() == cpal::SampleFormat::F32).collect();
        let channels = configs.iter().map(|c| c.channels()).max()?;
        let mut rates: Vec<u32> = COMMON_RATES.iter().copied().filter(|&r| configs.iter().any(|c| c.min_sample_rate().0 <= r && c.max_sample_rate().0 >= r)).collect();
        rates.dedup();
        let rate = d.default_output_config().ok().map(|c| c.sample_rate().0);
        Some(OutputDevice { is_default: default.as_deref() == Some(name.as_str()), name, channels, rate, rates })
    }).collect()
}

/// A device opened for the master at `sr`: the stream's config, how many outputs it has, the
/// master's left output, and a note when it isn't quite what was asked for.
pub struct Opened { pub device: cpal::Device, pub config: cpal::StreamConfig, pub channels: usize, pub first: usize, pub note: Option<String> }

pub fn open(choice: &OutputChoice, sr: u32) -> Result<Opened, String> {
    let host = cpal::default_host();
    let mut note = None;
    let named = choice.device.as_ref().and_then(|want| host.output_devices().ok()?.find(|d| d.name().ok().as_deref() == Some(want.as_str())));
    let device = match (named, &choice.device) {
        (Some(d), _) => d,
        (None, Some(want)) => {
            note = Some(format!("{want} isn't connected, so this is playing through the system default."));
            host.default_output_device().ok_or("No audio output device.")?
        }
        (None, None) => host.default_output_device().ok_or("No audio output device.")?,
    };
    let name = device.name().unwrap_or_else(|_| "The output device".into());
    // All of the device's outputs, so the master can sit on any pair of them.
    let channels = device.supported_output_configs().map_err(|e| e.to_string())?
        .filter(|c| c.sample_format() == cpal::SampleFormat::F32 && c.min_sample_rate().0 <= sr && c.max_sample_rate().0 >= sr)
        .map(|c| c.channels() as usize).max()
        .ok_or_else(|| format!("{name} can't play {sr} Hz."))?;
    let mut first = if note.is_some() { 0 } else { choice.first };
    if first + 2 > channels.max(2) {
        note = Some(format!("{name} has {channels} outputs, so the master is on 1/2."));
        first = 0;
    }
    let config = cpal::StreamConfig { channels: channels as u16, sample_rate: cpal::SampleRate(sr), buffer_size: cpal::BufferSize::Default };
    Ok(Opened { device, config, channels, first, note })
}

/// One block into an interleaved device buffer: the master's `l`/`r` onto outputs `first` and
/// `first + 1` (a mono device gets the two summed), plus the direct outs, `direct[i]` onto
/// output `i`. Where both land on one output they add; every output is held to full scale.
pub fn write(out: &mut [f32], channels: usize, first: usize, l: &[f32], r: &[f32], direct: &[Vec<f32>]) {
    for (k, o) in out.chunks_exact_mut(channels).take(l.len()).enumerate() {
        o.fill(0.0);
        if channels == 1 { o[0] = (l[k] + r[k]) * 0.5; } else { o[first] = l[k]; o[first + 1] = r[k]; }
        for (x, d) in o.iter_mut().zip(direct) { *x = (*x + d[k]).clamp(-1.0, 1.0); }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn master_lands_on_the_chosen_pair() {
        let mut out = vec![9.0; 3 * 8];
        write(&mut out, 8, 2, &[0.5, 0.25, -1.0], &[-0.5, 0.75, 1.0], &[]);
        for (k, f) in out.chunks(8).enumerate() {
            let want_l = [0.5, 0.25, -1.0][k];
            let want_r = [-0.5, 0.75, 1.0][k];
            assert_eq!(f, &[0.0, 0.0, want_l, want_r, 0.0, 0.0, 0.0, 0.0]);
        }
    }

    #[test]
    fn mono_device_gets_the_sum() {
        let mut out = vec![9.0; 2];
        write(&mut out, 1, 0, &[0.5, 1.0], &[0.25, 0.0], &[]);
        assert_eq!(out, vec![0.375, 0.5]);
    }

    #[test]
    fn direct_outs_add_to_their_outputs_and_clip_at_full_scale() {
        let mut out = vec![0.0; 2 * 4];
        let direct = vec![vec![0.0; 2], vec![0.75, 0.0], vec![0.1, 0.2], vec![0.0, -3.0]];
        write(&mut out, 4, 0, &[0.0, 0.0], &[0.5, 0.0], &direct);
        assert_eq!(out, vec![0.0, 1.0, 0.1, 0.0, 0.0, 0.0, 0.2, -1.0]);
    }
}
