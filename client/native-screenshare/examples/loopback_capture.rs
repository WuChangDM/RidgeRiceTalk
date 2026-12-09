//! 端点 loopback 采集取证工具（DES-20261112-01 §9.3 已知限制#2「静默期无 packet」实证）。
//!
//! 渲染端点 loopback（cpal 对 eRender 设备 build_input_stream 自动加
//! AUDCLNT_STREAMFLAGS_LOOPBACK）→ 48 kHz / mono / PCM16 WAV 落盘 + 峰值/RMS 打印。
//! nae tap 之外的第二条独立取证链，用于 L3 台架电平实证。
//!
//! 用法（设备名子串匹配）：
//!   cargo run --release --example loopback_capture -- \
//!     --device "扬声器 (网易虚拟音频设备)" --out-wav C:/RiceTalk/tmp/lb.wav --seconds 10
//!
//! 注意：loopback 端点静默期（无任何进程渲染）不产生 packet——采集期间须有
//! 进程向该端点播放（如 device_loopback --out 或 l3-hybrid A 端 setSinkId 注入）。

use std::env;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

struct Args {
    device: String,
    out_wav: String,
    seconds: u64,
}

fn parse_args() -> Args {
    let mut device = None;
    let mut out_wav = None;
    let mut seconds = 10u64;
    let mut it = env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--device" => device = Some(it.next().expect("--device 需要值")),
            "--out-wav" => out_wav = Some(it.next().expect("--out-wav 需要值")),
            "--seconds" => seconds = it.next().expect("--seconds 需要值").parse().expect("--seconds 需数字"),
            other => panic!("未知参数 {other}"),
        }
    }
    Args {
        device: device.expect("--device 必填"),
        out_wav: out_wav.expect("--out-wav 必填"),
        seconds,
    }
}

fn find_output(host: &cpal::Host, want: &str) -> Option<cpal::Device> {
    host.output_devices().ok()?.find(|d| {
        d.description()
            .map(|n| n.name().contains(want))
            .unwrap_or(false)
    })
}

fn main() {
    let args = parse_args();
    let host = cpal::default_host();
    let dev = find_output(&host, &args.device).expect("找不到输出设备");
    let cfg = dev.default_output_config().expect("mix format");
    let fmt = cfg.sample_format();
    let rate = cfg.sample_rate();
    let ch = cfg.channels() as usize;
    println!("[lb] device={} fmt={fmt:?} rate={rate} ch={ch}", dev.description().map(|n| n.name().to_string()).unwrap_or_default(), fmt = fmt, rate = rate, ch = ch);
    let buf: Arc<Mutex<Vec<f32>>> = Arc::new(Mutex::new(Vec::new()));
    let b2 = buf.clone();
    let t0 = Instant::now();
    let stream = match fmt {
        cpal::SampleFormat::F32 => dev
            .build_input_stream(
                cfg.into(),
                move |data: &[f32], _| b2.lock().unwrap().extend_from_slice(data),
                |e| eprintln!("[lb] err: {e}"),
                None,
            )
            .and_then(|s| s.play().map(|_| s))
            .expect("loopback stream"),
        _ => panic!("本工具仅支持 F32 mix format"),
    };
    std::thread::sleep(Duration::from_secs(args.seconds));
    drop(stream);
    let data = buf.lock().unwrap().clone();
    let n = data.len();
    let frames = n / ch;
    let (mut sum, mut peak) = (0.0f64, 0.0f32);
    for w in data.chunks(ch) {
        let mono = w.iter().sum::<f32>() / ch as f32;
        sum += (mono as f64) * (mono as f64);
        peak = peak.max(mono.abs());
    }
    let rms = if frames > 0 { (sum / frames as f64).sqrt() } else { 0.0 };
    println!(
        "[lb] captured {frames} frames in {:.3}s rms={rms:.6} ({:.1} dBFS) peak={peak:.6} ({:.1} dBFS)",
        t0.elapsed().as_secs_f64(),
        20.0 * rms.max(1e-12).log10(),
        20.0 * peak.max(1e-12).log10(),
    );
    // 写 16bit wav（mono 48k）
    let mut wav = Vec::with_capacity(44 + frames * 2);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&((36 + frames * 2) as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&48_000u32.to_le_bytes());
    wav.extend_from_slice(&96_000u32.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&((frames * 2) as u32).to_le_bytes());
    for w in data.chunks(ch) {
        let mono = (w.iter().sum::<f32>() / ch as f32).clamp(-1.0, 1.0);
        wav.extend_from_slice(&((mono * 32767.0) as i16).to_le_bytes());
    }
    std::fs::write(&args.out_wav, &wav).expect("write wav");
    println!("[lb] written {}", args.out_wav);
}
