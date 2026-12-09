//! 探针D（2026-11-13 终局）：网易虚拟音频对「扬声器→麦克风阵列」内部是否连通。
//! 分段：① 本底 2s（无注入）② 注入 440Hz→网易扬声器 3s；mic 全程采集。
//! 2026-11-12 首测：mic RMS=-240dB（无信号）而扬声器端点 loopback=-17.7dB（有信号）
//! → 当时判「内部断开」。复测确认（排除偶发），决定改道案终局。
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

fn find(host: &cpal::Host, want: &str, out: bool) -> Option<cpal::Device> {
    let mut it = if out { host.output_devices().ok()? } else { host.input_devices().ok()? };
    it.find(|d| d.description().map(|n| n.name().to_string()).unwrap_or_default() == want)
}

fn rms_dbfs(g: &(f64, usize)) -> f64 {
    if g.1 == 0 { -120.0 } else { 20.0 * ((g.0 / g.1 as f64).sqrt().max(1e-12)).log10() }
}

fn main() {
    let host = cpal::default_host();
    let speaker = find(&host, "扬声器 (网易虚拟音频设备)", true).expect("no spk");
    let mic = find(&host, "麦克风阵列 (网易虚拟音频设备)", false).expect("no mic");
    let spk_cfg = speaker.default_output_config().expect("spk cfg");
    let mic_cfg = mic.default_input_config().expect("mic cfg");

    let seg = Arc::new(AtomicUsize::new(0));
    let buckets = Arc::new(std::sync::Mutex::new([(0f64, 0usize); 3]));
    let (b, s) = (buckets.clone(), seg.clone());
    let mic_stream = mic
        .build_input_stream(
            mic_cfg.config(),
            move |data: &[f32], _: &cpal::InputCallbackInfo| {
                let k = s.load(Ordering::Relaxed);
                if k == 0 || k > 2 { return; }
                let mut g = b.lock().unwrap();
                g[k].0 += data.iter().map(|v| (*v as f64) * (*v as f64)).sum::<f64>();
                g[k].1 += data.len();
            },
            move |_: cpal::Error| {},
            None,
        )
        .expect("mic open");
    mic_stream.play().expect("mic play");

    seg.store(1, Ordering::Relaxed);
    std::thread::sleep(std::time::Duration::from_millis(2000));
    let sc = spk_cfg.config();
    let spk_ch = sc.channels as usize;
    let t0 = std::time::Instant::now();
    let spk_stream = speaker
        .build_output_stream(
            sc,
            move |data: &mut [f32], _: &cpal::OutputCallbackInfo| {
                let t = t0.elapsed().as_secs_f64();
                for frame in data.chunks_mut(spk_ch) {
                    let v = if t < 3.0 { (2.0 * std::f64::consts::PI * 440.0 * t).sin() as f32 * 0.2 } else { 0.0 };
                    frame.fill(v);
                }
            },
            move |_: cpal::Error| {},
            None,
        )
        .expect("spk open");
    spk_stream.play().expect("spk play");
    seg.store(2, Ordering::Relaxed);
    std::thread::sleep(std::time::Duration::from_millis(3000));
    seg.store(0, Ordering::Relaxed);
    drop(spk_stream);

    let b = buckets.lock().unwrap();
    println!("mic baseline : samples={} rms={:.1} dBFS {}", b[1].1, rms_dbfs(&b[1]), if rms_dbfs(&b[1]) > -60.0 { "✓" } else { "✗" });
    println!("mic injected : samples={} rms={:.1} dBFS {}", b[2].1, rms_dbfs(&b[2]), if rms_dbfs(&b[2]) > -60.0 { "✓ 有信号" } else { "✗ 无信号（内部不连通实锤）" });
}
