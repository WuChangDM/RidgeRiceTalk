//! L3 虚拟声卡回路自检工具（设计 §9.1 L3）。
//!
//! 向指定输出设备播放一段 WAV，同时从指定输入设备采集，把采集结果落盘为
//! 48 kHz / mono / PCM16 WAV。用于验证「播放设备 → 虚拟声卡 → 采集设备」
//! 回路是否成立（VB-CABLE / VoiceMeeter / 厂商标称虚拟音频设备），得到的
//! 采集件可再交给 `scripts/nae-offline-run.mjs` 与播放件做 ERLE 复算。
//!
//! 用法（设备名用子串匹配，大小写不敏感）：
//!   cargo run --release --example device_loopback -- \
//!     --out "CABLE Input" --in "CABLE Output" \
//!     --wav C:/RiceTalk/tmp/ref.wav --out-wav C:/RiceTalk/tmp/captured.wav \
//!     --seconds 10
//!
//! 语义：先起采集流、再起播放流；播放到 WAV 结束或 `--seconds` 到时停止
//! （两者取先到者）。不做 AEC/NS/AGC——本工具只验证回路与时钟，指标由
//! 离线 harness 复算。

use std::env;
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

fn main() {
    let args = Args::parse();
    let host = cpal::default_host();
    let out_dev = find_device(host.output_devices().expect("enumerate output"), &args.out)
        .unwrap_or_else(|| panic!("找不到输出设备（子串 {:?}）", args.out));
    let in_dev = find_device(host.input_devices().expect("enumerate input"), &args.in_)
        .unwrap_or_else(|| panic!("找不到输入设备（子串 {:?}）", args.in_));

    let (play, play_rate) = read_wav_mono(&args.wav);
    println!(
        "[loopback] 播放 {}（{} Hz，{:.2}s）",
        play_dev_name(&out_dev),
        play_rate,
        play.len() as f64 / play_rate as f64
    );
    println!("[loopback] 采集 {}", play_dev_name(&in_dev));

    let out_cfg = pick_config(
        out_dev
            .supported_output_configs()
            .expect("output configs")
            .collect(),
    );
    let in_cfg = pick_config(
        in_dev
            .supported_input_configs()
            .expect("input configs")
            .collect(),
    );
    println!(
        "[loopback] 输出配置: {} Hz / {} ch / {:?}",
        out_cfg.config().sample_rate,
        out_cfg.config().channels,
        out_cfg.sample_format()
    );
    println!(
        "[loopback] 输入配置: {} Hz / {} ch / {:?}",
        in_cfg.config().sample_rate,
        in_cfg.config().channels,
        in_cfg.sample_format()
    );

    let out_rate = out_cfg.config().sample_rate;
    let out_channels = out_cfg.config().channels as usize;
    let in_rate = in_cfg.config().sample_rate;
    let in_channels = in_cfg.config().channels as usize;

    let play = Arc::new(play);
    let pos = Arc::new(Mutex::new(0.0f64));
    let out_done = Arc::new(Mutex::new(false));
    let captured: Arc<Mutex<Vec<f32>>> = Arc::new(Mutex::new(Vec::new()));

    let out_stream = build_output_stream(&out_dev, &out_cfg, {
        let play = play.clone();
        let pos = pos.clone();
        let out_done = out_done.clone();
        move |data: &mut [f32], _| {
            let mut p = pos.lock().unwrap();
            let step = play_rate as f64 / out_rate as f64;
            let frames = data.len() / out_channels;
            for f in 0..frames {
                let i = *p as usize;
                let v = if i + 1 < play.len() {
                    let frac = *p - i as f64;
                    play[i] * (1.0 - frac) as f32 + play[i + 1] * frac as f32
                } else {
                    0.0
                };
                for ch in 0..out_channels {
                    data[f * out_channels + ch] = v;
                }
                *p += step;
            }
            if *p as usize + 1 >= play.len() {
                *out_done.lock().unwrap() = true;
            }
        }
    })
    .expect("build output stream");

    let in_stream = build_input_stream(&in_dev, &in_cfg, {
        let captured = captured.clone();
        move |data: &[f32], _| {
            let frames = data.len() / in_channels;
            let mut buf = captured.lock().unwrap();
            for f in 0..frames {
                let mut acc = 0.0f32;
                for ch in 0..in_channels {
                    acc += data[f * in_channels + ch];
                }
                buf.push(acc / in_channels as f32);
            }
        }
    })
    .expect("build input stream");

    in_stream.play().expect("input play");
    out_stream.play().expect("output play");
    println!("[loopback] 回路运行中…");

    let start = Instant::now();
    let budget = Duration::from_secs_f64(args.seconds);
    loop {
        std::thread::sleep(Duration::from_millis(100));
        let done = *out_done.lock().unwrap();
        if done || start.elapsed() >= budget {
            break;
        }
    }
    drop(out_stream);
    drop(in_stream);

    let captured = captured.lock().unwrap().clone();
    let captured_48k = resample_linear(&captured, in_rate, 48_000);
    let peak = captured_48k.iter().fold(0.0f32, |m, v| m.max(v.abs()));
    println!(
        "[loopback] 采集 {} 帧 @{} Hz → {} 帧 @48 kHz，峰值 {:.2} dBFS",
        captured.len(),
        in_rate,
        captured_48k.len(),
        if peak > 0.0 { 20.0 * peak.log10() } else { -120.0 }
    );
    write_wav_mono(&args.out_wav, &captured_48k, 48_000).expect("write capture wav");
    println!("[loopback] 已写入 {}", args.out_wav);
}

struct Args {
    out: String,
    in_: String,
    wav: String,
    out_wav: String,
    seconds: f64,
}

impl Args {
    fn parse() -> Self {
        let mut out = String::new();
        let mut in_ = String::new();
        let mut wav = String::new();
        let mut out_wav = String::new();
        let mut seconds = 10.0f64;
        let argv: Vec<String> = env::args().collect();
        let mut i = 1;
        while i < argv.len() {
            let key = argv[i].as_str();
            let val = argv.get(i + 1).cloned().unwrap_or_default();
            match key {
                "--out" => out = val,
                "--in" => in_ = val,
                "--wav" => wav = val,
                "--out-wav" => out_wav = val,
                "--seconds" => seconds = val.parse().unwrap_or(10.0),
                other => panic!("未知参数 {other}"),
            }
            i += 2;
        }
        assert!(!out.is_empty(), "--out 必填");
        assert!(!in_.is_empty(), "--in 必填");
        assert!(!wav.is_empty(), "--wav 必填");
        assert!(!out_wav.is_empty(), "--out-wav 必填");
        Self { out, in_, wav, out_wav, seconds }
    }
}

fn find_device(
    devices: impl Iterator<Item = cpal::Device>,
    needle: &str,
) -> Option<cpal::Device> {
    let needle = needle.to_lowercase();
    for d in devices {
        let name = d.to_string();
        if name.to_lowercase().contains(&needle) {
            return Some(d);
        }
    }
    None
}

fn play_dev_name(d: &cpal::Device) -> String {
    d.to_string()
}

/// 优先 48 kHz / 单声道 / f32；否则取第一个支持的格式。
fn pick_config(configs: Vec<cpal::SupportedStreamConfigRange>) -> cpal::SupportedStreamConfig {
    let mut fallback: Option<cpal::SupportedStreamConfig> = None;
    for range in configs {
        let cfg = range.with_max_sample_rate();
        if fallback.is_none() {
            fallback = Some(cfg);
        }
        let rate = cfg.sample_rate();
        let ch = cfg.channels();
        let fmt = cfg.sample_format();
        if rate == 48_000 && ch == 1 && fmt == cpal::SampleFormat::F32 {
            return cfg;
        }
        if rate == 48_000 && fmt == cpal::SampleFormat::F32 && fallback.is_some() {
            fallback = Some(cfg);
        }
    }
    fallback.expect("设备没有可用配置")
}

fn build_output_stream(
    dev: &cpal::Device,
    cfg: &cpal::SupportedStreamConfig,
    mut fill: impl FnMut(&mut [f32], &cpal::OutputCallbackInfo) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error> {
    let conf = cfg.config();
    let err_fn = |e| eprintln!("[loopback] 输出流错误: {e}");
    match cfg.sample_format() {
        cpal::SampleFormat::F32 => dev.build_output_stream(conf, move |d: &mut [f32], i| fill(d, i), err_fn, None),
        cpal::SampleFormat::I16 => dev.build_output_stream(
            conf,
            move |d: &mut [i16], i| {
                let mut tmp = vec![0.0f32; d.len()];
                fill(&mut tmp, i);
                for (s, v) in d.iter_mut().zip(tmp) {
                    *s = cpal::Sample::from_sample(v);
                }
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::U16 => dev.build_output_stream(
            conf,
            move |d: &mut [u16], i| {
                let mut tmp = vec![0.0f32; d.len()];
                fill(&mut tmp, i);
                for (s, v) in d.iter_mut().zip(tmp) {
                    *s = cpal::Sample::from_sample(v);
                }
            },
            err_fn,
            None,
        ),
        other => panic!("不支持的输出采样格式 {other:?}"),
    }
}

fn build_input_stream(
    dev: &cpal::Device,
    cfg: &cpal::SupportedStreamConfig,
    mut sink: impl FnMut(&[f32], &cpal::InputCallbackInfo) + Send + 'static,
) -> Result<cpal::Stream, cpal::Error> {
    let conf = cfg.config();
    let err_fn = |e| eprintln!("[loopback] 输入流错误: {e}");
    // 输入统一用 f32：I16/U16 由 cpal 转换（cpal 的 input 不支持 ?
    // 直接用 f32 配置；若设备不支持 f32，则退回 I16 并在回调内转换）。
    match cfg.sample_format() {
        cpal::SampleFormat::F32 => dev.build_input_stream(conf, move |d: &[f32], i| sink(d, i), err_fn, None),
        cpal::SampleFormat::I16 => dev.build_input_stream(
            conf,
            move |d: &[i16], i| {
                let tmp: Vec<f32> = d.iter().map(|v| *v as f32 / 32768.0).collect();
                sink(&tmp, i);
            },
            err_fn,
            None,
        ),
        cpal::SampleFormat::U16 => dev.build_input_stream(
            conf,
            move |d: &[u16], i| {
                let tmp: Vec<f32> = d.iter().map(|v| (*v as f32 - 32768.0) / 32768.0).collect();
                sink(&tmp, i);
            },
            err_fn,
            None,
        ),
        other => panic!("不支持的输入采样格式 {other:?}"),
    }
}

/// 读 PCM16 mono/stereo WAV，混为 mono f32；返回 (samples, rate)。
fn read_wav_mono(path: &str) -> (Vec<f32>, u32) {
    let b = fs::read(path).expect("read wav");
    assert!(b.len() >= 44 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE", "不是 RIFF/WAVE");
    let mut off = 12usize;
    let mut rate = 48_000u32;
    let mut channels = 1u16;
    let mut bits = 16u16;
    let mut data: Option<&[u8]> = None;
    while off + 8 <= b.len() {
        let id = &b[off..off + 4];
        let len = u32::from_le_bytes([b[off + 4], b[off + 5], b[off + 6], b[off + 7]]) as usize;
        let start = off + 8;
        if id == b"fmt " && start + 16 <= b.len() {
            channels = u16::from_le_bytes([b[start + 2], b[start + 3]]);
            rate = u32::from_le_bytes([b[start + 4], b[start + 5], b[start + 6], b[start + 7]]);
            bits = u16::from_le_bytes([b[start + 14], b[start + 15]]);
        } else if id == b"data" {
            data = Some(&b[start..(start + len).min(b.len())]);
        }
        off = start + len + (len % 2);
    }
    let data = data.expect("wav 缺 data");
    assert_eq!(bits, 16, "仅支持 PCM16");
    let ch = channels.max(1) as usize;
    let frames = data.len() / (2 * ch);
    let mut out = Vec::with_capacity(frames);
    for f in 0..frames {
        let mut acc = 0.0f32;
        for c in 0..ch {
            let i = (f * ch + c) * 2;
            acc += i16::from_le_bytes([data[i], data[i + 1]]) as f32 / 32768.0;
        }
        out.push(acc / ch as f32);
    }
    (out, rate)
}

fn write_wav_mono(path: &str, samples: &[f32], rate: u32) -> std::io::Result<()> {
    let n = samples.len();
    let mut b = Vec::with_capacity(44 + n * 2);
    b.extend_from_slice(b"RIFF");
    b.extend_from_slice(&(36 + n * 2).to_le_bytes());
    b.extend_from_slice(b"WAVEfmt ");
    b.extend_from_slice(&16u32.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&1u16.to_le_bytes());
    b.extend_from_slice(&rate.to_le_bytes());
    b.extend_from_slice(&(rate * 2).to_le_bytes());
    b.extend_from_slice(&2u16.to_le_bytes());
    b.extend_from_slice(&16u16.to_le_bytes());
    b.extend_from_slice(b"data");
    b.extend_from_slice(&(n * 2).to_le_bytes());
    for s in samples {
        let v = (s.clamp(-1.0, 1.0) * 32767.0) as i16;
        b.extend_from_slice(&v.to_le_bytes());
    }
    fs::write(path, b)
}

fn resample_linear(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to {
        return input.to_vec();
    }
    let ratio = from as f64 / to as f64;
    let out_len = ((input.len() as f64) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_len);
    for i in 0..out_len {
        let pos = i as f64 * ratio;
        let idx = pos.floor() as usize;
        let frac = pos - idx as f64;
        let a = input.get(idx).copied().unwrap_or(0.0);
        let b = input.get(idx + 1).copied().unwrap_or(a);
        out.push(a * (1.0 - frac) as f32 + b * frac as f32);
    }
    out
}
