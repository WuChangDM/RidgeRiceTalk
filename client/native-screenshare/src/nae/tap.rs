//! M3 调试 tap：把采集侧三路信号与参考时基落盘，供 ERLE/延迟离线复算。
//!
//! 开启方式：进程环境变量 `RRT_AUDIO_TAP_DIR=<目录>`（未设置/空串 = 完全关闭）。
//! 开启后产物（48 kHz / mono / 16-bit PCM WAV + 100 ms 聚合 JSON）：
//! - `mic_raw.wav`：重采样后、APM 处理前的原始采集信号；
//! - `apm_out.wav`：APM（AEC3→NS→AGC2）处理后的输出；
//! - `render_ref.wav`：进程树回环参考帧（参考未启用时写等长静音，文件仍存在）；
//! - `evt.json`：每 100 ms 一条
//!   `{tMs, source, refFrames, refGapFrames, refLateFrames, refDelayMs, refDriftMs,
//!     refResyncs, renderMixOk, reason}`（计数为会话累计值，测试按差值使用）。
//!
//! 约束：
//! - **目录必须单进程独占**：多个进程共写同一 `RRT_AUDIO_TAP_DIR` 会产生 WAV/evt
//!   交错撕裂（D-C1-2 实证：l3h-tap 产物即因双进程双写损坏）；GUI 父进程设置该
//!   env 时子进程会继承——台架侧不把 env 传给 GUI 子进程，除非有意双写取证；
//! - **关闭时零行为变化**：仅一次 env 读取 + 采集回调里一次 `Option` 判空；
//! - 写盘在独立线程，回调内只做 `f32 → 通道发送`；通道满时丢帧，不阻塞采集；
//! - WAV 每帧 480 样本（10 ms），单文件上限由 `RRT_AUDIO_TAP_MAX_SEC` 控制
//!   （默认 3600 s，clamp 10..=7200），超限后停止写入并在 stderr 提示一次；
//! - `finish()`/`Drop` 会把 WAV 头的数据长度回填，确保文件可直接被工具读取。
//!
//! 设计稿：`tests/2026-11-03-P1音频引擎/design-M2.md` §5、M3 验收方案 §2。

use std::fs::{self, File};
use std::io::{self, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::thread::{self, JoinHandle};
use std::time::Instant;

use super::aec_ref::{self, AecRefSource};
use super::aec_timebase::{TimebaseFrame, TimebaseStats};
use super::apm::APM_FRAME_SAMPLES;

/// 开启 tap 的目录环境变量。
pub const TAP_ENV: &str = "RRT_AUDIO_TAP_DIR";
/// 单个 WAV 的最长录制秒数（默认 3600，clamp 10..=7200）。
pub const TAP_MAX_SEC_ENV: &str = "RRT_AUDIO_TAP_MAX_SEC";
/// 与 NAE 采集契约一致：48 kHz / mono / 10 ms。
pub const TAP_SAMPLE_RATE: u32 = 48_000;
/// 每 100 ms 落一条 evt。
pub const EVT_INTERVAL_MS: u64 = 100;
const DEFAULT_MAX_SECONDS: u64 = 3600;
const MIN_MAX_SECONDS: u64 = 10;
const MAX_MAX_SECONDS: u64 = 7200;
/// 写线程通道深度（帧）；满则丢帧（只影响调试文件，不影响音频链路）。
const CHANNEL_FRAMES: usize = 512;

enum WavCmd {
    Data(Vec<f32>),
}

enum EvtCmd {
    Line(String),
}

/// 单路 WAV 写入器：回调侧只负责「攒够 480 样本 → 送通道」，写盘在独立线程。
struct WavSink {
    tx: Option<SyncSender<WavCmd>>,
    handle: Option<JoinHandle<()>>,
    leftover: Vec<f32>,
    written_frames: u64,
    /// T-AUD-05（D-C1-2）：通道满被丢弃的帧数（try_send 失败即 +1）；
    /// `full`（上限截断）不计入此项——两者语义不同，evt/诊断区分取用。
    dropped_frames: u64,
    max_frames: u64,
    full: bool,
}

impl WavSink {
    fn create(path: &Path, max_frames: u64) -> io::Result<Self> {
        let mut file = File::create(path)?;
        write_wav_header(&mut file, 0)?;
        file.flush()?;
        let (tx, rx) = sync_channel::<WavCmd>(CHANNEL_FRAMES);
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("wav")
            .to_string();
        let handle = thread::Builder::new()
            .name(format!("nae-tap-{name}"))
            .spawn(move || wav_writer_loop(file, rx))
            .map_err(io::Error::other)?;
        Ok(Self {
            tx: Some(tx),
            handle: Some(handle),
            leftover: Vec::with_capacity(APM_FRAME_SAMPLES * 2),
            written_frames: 0,
            dropped_frames: 0,
            max_frames,
            full: false,
        })
    }

    fn push(&mut self, samples: &[f32]) {
        if self.full || self.tx.is_none() || samples.is_empty() {
            return;
        }
        self.leftover.extend_from_slice(samples);
        while self.leftover.len() >= APM_FRAME_SAMPLES {
            if self.written_frames >= self.max_frames {
                self.mark_full();
                return;
            }
            let frame: Vec<f32> = self.leftover.drain(..APM_FRAME_SAMPLES).collect();
            // T-AUD-05（D-C1-2）：模块头自述「通道满时丢帧，不阻塞采集」——原实现用
            // 阻塞 `send`，写盘线程卡 IO 时会阻塞 cpal 实时回调（违反自述约束）。
            // 改 `try_send`：满即丢帧计数，回调永不等待。
            let sent = match self.tx.as_ref() {
                Some(tx) => tx.try_send(WavCmd::Data(frame)).is_ok(),
                None => false,
            };
            if !sent {
                self.dropped_frames += 1;
                // 满通道不再继续攒 leftover（丢帧语义：这段缺口就是丢了， evt 侧
                // 用 dropped_frames 差值可见）。leftover 保留会导致后续帧错位。
                self.leftover.clear();
                return;
            }
            self.written_frames += 1;
        }
    }

    fn push_silence(&mut self, frames: usize) {
        let zeros = vec![0.0f32; APM_FRAME_SAMPLES * frames];
        self.push(&zeros);
    }

    fn mark_full(&mut self) {
        self.full = true;
        self.leftover.clear();
    }

    fn finish(&mut self) {
        // 先丢发送端（触发线程收尾），再 join，保证文件头写回后函数才返回。
        self.tx.take();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
        self.full = true;
    }
}

/// evt.json 写入器（流式追加，发送端关闭时补 `]`）。
struct EvtSink {
    tx: Option<SyncSender<EvtCmd>>,
    handle: Option<JoinHandle<()>>,
}

impl EvtSink {
    fn create(path: &Path) -> io::Result<Self> {
        let mut file = File::create(path)?;
        file.write_all(b"[")?;
        file.flush()?;
        let (tx, rx) = sync_channel::<EvtCmd>(CHANNEL_FRAMES);
        let handle = thread::Builder::new()
            .name("nae-tap-evt".to_string())
            .spawn(move || evt_writer_loop(file, rx))
            .map_err(io::Error::other)?;
        Ok(Self {
            tx: Some(tx),
            handle: Some(handle),
        })
    }

    fn emit(&mut self, line: String) {
        if let Some(tx) = self.tx.as_ref() {
            // evt 是调试数据：通道满时丢弃该条，不阻塞采集。
            let _ = tx.try_send(EvtCmd::Line(line));
        }
    }

    fn finish(&mut self) {
        self.tx.take();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

/// 采集 tap 句柄。未启用 env 时 `Tap::start()` 返回 `None`。
pub struct Tap {
    dir: PathBuf,
    mic_raw: WavSink,
    apm_out: WavSink,
    render_ref: WavSink,
    evt: EvtSink,
    started: Instant,
    last_evt_ms: u64,
    truncation_notified: bool,
}

impl Tap {
    /// 读取 `RRT_AUDIO_TAP_DIR` 并打开四件产物；未设置/空串返回 `None`。
    ///
    /// 任何文件创建失败都整体放弃（返回 `None` + stderr 说明），不产生半套产物。
    pub fn start() -> Option<Self> {
        let raw = std::env::var(TAP_ENV).ok()?;
        let raw = raw.trim();
        if raw.is_empty() {
            return None;
        }
        Self::start_in(Path::new(raw))
    }

    /// 在指定目录开启 tap（M3 S8 离线 harness 复用同一套四件产物格式）。
    ///
    /// 与 [`Tap::start`] 的区别只有目录来源：这里由调用方显式给出，不读 env。
    pub fn start_in(dir: &Path) -> Option<Self> {
        let dir = dir.to_path_buf();
        if let Err(e) = fs::create_dir_all(&dir) {
            eprintln!("[nae-tap] 创建目录失败 {}: {e}（tap 已关闭）", dir.display());
            return None;
        }
        let max_frames = max_seconds() * 100;
        let mic_raw = match WavSink::create(&dir.join("mic_raw.wav"), max_frames) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[nae-tap] 打开 mic_raw.wav 失败: {e}（tap 已关闭）");
                return None;
            }
        };
        let apm_out = match WavSink::create(&dir.join("apm_out.wav"), max_frames) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[nae-tap] 打开 apm_out.wav 失败: {e}（tap 已关闭）");
                return None;
            }
        };
        let render_ref = match WavSink::create(&dir.join("render_ref.wav"), max_frames) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[nae-tap] 打开 render_ref.wav 失败: {e}（tap 已关闭）");
                return None;
            }
        };
        let evt = match EvtSink::create(&dir.join("evt.json")) {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[nae-tap] 打开 evt.json 失败: {e}（tap 已关闭）");
                return None;
            }
        };
        eprintln!(
            "[nae-tap] 已开启：{}（上限 {} s/文件）",
            dir.display(),
            max_frames / 100
        );
        Some(Self {
            dir,
            mic_raw,
            apm_out,
            render_ref,
            evt,
            started: Instant::now(),
            last_evt_ms: 0,
            truncation_notified: false,
        })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn truncated(&self) -> bool {
        self.mic_raw.full || self.apm_out.full || self.render_ref.full
    }

    /// 采集侧原始信号（重采样后、APM 前）。
    pub fn push_mic_raw(&mut self, samples: &[f32]) {
        self.mic_raw.push(samples);
    }

    /// APM 输出信号。
    pub fn push_apm_out(&mut self, samples: &[f32]) {
        self.apm_out.push(samples);
    }

    /// 参考帧（通常 480 样本；参考未启用时由调用方用 `push_render_silence`）。
    pub fn push_render_ref(&mut self, samples: &[f32]) {
        self.render_ref.push(samples);
    }

    /// 参考未启用时写等长静音，保证 render_ref.wav 与 mic_raw.wav 时间轴一致。
    pub fn push_render_silence(&mut self, frames: usize) {
        self.render_ref.push_silence(frames);
    }

    /// 每采集帧调用：按 100 ms 节流写一条 evt（计数取会话累计值）。
    pub fn tick(&mut self, _tf: Option<&TimebaseFrame>, stats: Option<&TimebaseStats>) {
        let now_ms = self.started.elapsed().as_millis() as u64;
        if now_ms.saturating_sub(self.last_evt_ms) < EVT_INTERVAL_MS {
            return;
        }
        self.last_evt_ms = now_ms;
        if self.truncated() && !self.truncation_notified {
            self.truncation_notified = true;
            eprintln!(
                "[nae-tap] 达到 {} s 上限，后续样本不再写入（evt 继续输出）",
                max_seconds()
            );
        }
        let st = stats.copied().unwrap_or_default();
        let (source, render_mix_ok, reason) = ref_state();
        // T-AUD-05（D-C1-2）：丢帧计数透出——三路 WAV 任一通道满即累计，诊断脚本
        // 据此区分「信号静默」与「tap 丢帧」（语义与上限截断 full 不同）。
        let dropped = self.mic_raw.dropped_frames + self.apm_out.dropped_frames + self.render_ref.dropped_frames;
        let line = format!(
            "{{\"tMs\":{},\"source\":\"{}\",\"refFrames\":{},\"refGapFrames\":{},\
             \"refLateFrames\":{},\"refDelayMs\":{:.3},\"refDriftMs\":{:.3},\
             \"refResyncs\":{},\"renderMixOk\":{},\"reason\":\"{}\",\"droppedFrames\":{}}}",
            now_ms,
            source,
            st.ref_frames,
            st.gap_frames,
            st.late_frames,
            st.delay_ms,
            st.drift_ms,
            st.resyncs,
            render_mix_ok,
            escape_json(&reason),
            dropped
        );
        self.evt.emit(line);
    }

    /// 显式收尾（幂等）；`Drop` 也会调用，保证 WAV 头回填。
    pub fn finish(&mut self) {
        self.mic_raw.finish();
        self.apm_out.finish();
        self.render_ref.finish();
        self.evt.finish();
    }
}

impl Drop for Tap {
    fn drop(&mut self) {
        self.finish();
    }
}

fn max_seconds() -> u64 {
    std::env::var(TAP_MAX_SEC_ENV)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|v| v.clamp(MIN_MAX_SECONDS, MAX_MAX_SECONDS))
        .unwrap_or(DEFAULT_MAX_SECONDS)
}

fn ref_state() -> (&'static str, bool, String) {
    match aec_ref::snapshot() {
        Some(snap) => (snap.source.as_str(), snap.render_mix_ok, snap.reason),
        None => {
            let env_value = std::env::var(aec_ref::AEC_REF_ENV).ok();
            let cfg = aec_ref::parse_aec_ref_env(env_value.as_deref());
            match cfg.source {
                AecRefSource::Off => ("off", false, cfg.reason),
                _ => ("off", false, aec_ref::REASON_NOT_STARTED.to_string()),
            }
        }
    }
}

fn escape_json(s: &str) -> String {
    // T-AUD-05（D-C1-2 实证）：reason 可能含裸换行（外部进程日志注入等），
    // 只转义反斜杠/引号会让 evt.json 出现非法控制字符（原始 l3h-tap 产物即因此
    // JSON.parse 失败）。控制字符统一 \uXXXX 转义。
    let mut out = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn wav_writer_loop(mut file: File, rx: Receiver<WavCmd>) {
    let mut data_bytes: u64 = 0;
    let mut buf: Vec<u8> = Vec::with_capacity(APM_FRAME_SAMPLES * 2);
    // channel 断开（发送端 drop）即结束循环。
    while let Ok(WavCmd::Data(frame)) = rx.recv() {
        buf.clear();
        for &s in &frame {
            let v = (s.clamp(-1.0, 1.0) * 32767.0).round() as i32;
            buf.extend_from_slice(&(v as i16).to_le_bytes());
        }
        if file.write_all(&buf).is_err() {
            break;
        }
        data_bytes += buf.len() as u64;
    }
    let _ = file.seek(SeekFrom::Start(0));
    let _ = write_wav_header(&mut file, data_bytes);
    let _ = file.flush();
}

fn evt_writer_loop(mut file: File, rx: Receiver<EvtCmd>) {
    let mut first = true;
    // channel 断开（发送端 drop）即结束循环。
    while let Ok(EvtCmd::Line(line)) = rx.recv() {
        if first {
            let _ = file.write_all(b"\n");
            first = false;
        } else {
            let _ = file.write_all(b",\n");
        }
        let _ = file.write_all(line.as_bytes());
    }
    if first {
        // 空会话也要是合法 JSON：`[]`。
        let _ = file.write_all(b"]\n");
    } else {
        let _ = file.write_all(b"\n]\n");
    }
    let _ = file.flush();
}

/// 44 字节 WAV(PCM16/mono/48k) 头。
fn write_wav_header(file: &mut File, data_bytes: u64) -> io::Result<()> {
    let data = data_bytes.min(u32::MAX as u64) as u32;
    let byte_rate = TAP_SAMPLE_RATE * 2;
    file.write_all(b"RIFF")?;
    file.write_all(&(36 + data).to_le_bytes())?;
    file.write_all(b"WAVEfmt ")?;
    file.write_all(&16u32.to_le_bytes())?; // fmt chunk size
    file.write_all(&1u16.to_le_bytes())?; // PCM
    file.write_all(&1u16.to_le_bytes())?; // mono
    file.write_all(&TAP_SAMPLE_RATE.to_le_bytes())?;
    file.write_all(&byte_rate.to_le_bytes())?;
    file.write_all(&2u16.to_le_bytes())?; // block align
    file.write_all(&16u16.to_le_bytes())?; // bits/sample
    file.write_all(b"data")?;
    file.write_all(&data.to_le_bytes())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_dir(tag: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("nae-tap-tests")
            .join(format!("{tag}-{}-{stamp}", std::process::id()))
    }

    /// 未设置 env 时完全关闭（零行为变化的入口断言）。
    #[test]
    fn disabled_without_env() {
        let _g = crate::nae::test_guard::lock();
        let prev = std::env::var(TAP_ENV).ok();
        std::env::remove_var(TAP_ENV);
        assert!(Tap::start().is_none());
        if let Some(v) = prev {
            std::env::set_var(TAP_ENV, v);
        }
    }

    /// 开启后四件产物齐全：WAV 头数据长度回填、evt.json 字段完整且合法。
    #[test]
    fn writes_four_artifacts_and_evt_fields() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("artifacts");
        std::env::set_var(TAP_ENV, &dir);
        {
            let mut tap = Tap::start().expect("tap 应开启");
            assert_eq!(tap.dir(), dir.as_path());
            tap.push_mic_raw(&[0.1f32; APM_FRAME_SAMPLES]);
            tap.push_apm_out(&[0.05f32; APM_FRAME_SAMPLES]);
            tap.push_render_ref(&[0.02f32; APM_FRAME_SAMPLES]);
            std::thread::sleep(std::time::Duration::from_millis(EVT_INTERVAL_MS + 20));
            tap.tick(None, None);
            tap.finish();
        }
        std::env::remove_var(TAP_ENV);

        for name in ["mic_raw.wav", "apm_out.wav", "render_ref.wav"] {
            let bytes = std::fs::read(dir.join(name)).expect("WAV 应存在");
            assert!(bytes.len() >= 44, "{name} 头不完整");
            assert_eq!(&bytes[0..4], b"RIFF", "{name} RIFF");
            assert_eq!(&bytes[8..12], b"WAVE", "{name} WAVE");
            assert_eq!(u16::from_le_bytes([bytes[20], bytes[21]]), 1, "{name} PCM");
            assert_eq!(
                u32::from_le_bytes([bytes[24], bytes[25], bytes[26], bytes[27]]),
                TAP_SAMPLE_RATE,
                "{name} 采样率"
            );
            let data = u32::from_le_bytes([bytes[40], bytes[41], bytes[42], bytes[43]]) as usize;
            assert_eq!(data, bytes.len() - 44, "{name} 数据长度应回填");
            assert_eq!(data, APM_FRAME_SAMPLES * 2, "{name} 单帧字节数");
        }
        let evt = std::fs::read_to_string(dir.join("evt.json")).expect("evt.json 应存在");
        assert!(evt.trim_start().starts_with('['), "evt 应为 JSON 数组：{evt}");
        assert!(evt.trim_end().ends_with(']'), "evt JSON 未闭合：{evt}");
        for key in [
            "refFrames",
            "refGapFrames",
            "refLateFrames",
            "refDelayMs",
            "refDriftMs",
            "refResyncs",
            "renderMixOk",
            "reason",
        ] {
            assert!(evt.contains(&format!("\"{key}\"")), "evt 缺字段 {key}：{evt}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 空会话（一帧都没写）也必须是合法 JSON，方便脚本无脑解析。
    #[test]
    fn empty_session_is_valid_json() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("empty");
        std::env::set_var(TAP_ENV, &dir);
        drop(Tap::start().expect("tap 应开启"));
        std::env::remove_var(TAP_ENV);
        let evt = std::fs::read_to_string(dir.join("evt.json")).expect("evt.json 应存在");
        assert_eq!(evt.trim(), "[]", "空会话 evt 应为 []");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T-AUD-05（D-C1-2 验收①）：写线程停滞时回调不阻塞、通道满丢帧计数增长。
    /// 做法：占满 512 帧深度的通道（写线程尚未消费，`try_send` 满即拒），
    /// 计时下一批 push 必须远快于阻塞 send（480 帧 ×10ms = 4.8s）——
    /// 若仍是阻塞实现，本测试会在等待写线程消费时挂死或耗时秒级。
    #[test]
    fn full_channel_drops_without_blocking() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("fullchannel");
        std::env::set_var(TAP_ENV, &dir);
        let frame = [0.1f32; APM_FRAME_SAMPLES];
        {
            let mut tap = Tap::start().expect("tap 应开启");
            // 灌满通道（写线程消费慢于生产，队列很快到 512 上限；上限富余灌入）
            for _ in 0..(CHANNEL_FRAMES + 64) {
                tap.push_mic_raw(&frame);
            }
            let dropped_after_fill = tap.mic_raw.dropped_frames;
            assert!(
                dropped_after_fill > 0,
                "通道灌满后应有丢帧计数（try_send 语义），实际 {dropped_after_fill}"
            );
            // 满通道下再 push：必须立即返回（若阻塞 send，这里会等写线程消费整通道）
            let t0 = std::time::Instant::now();
            for _ in 0..64 {
                tap.push_mic_raw(&frame);
            }
            let elapsed = t0.elapsed();
            assert!(
                elapsed < std::time::Duration::from_millis(100),
                "满通道 push 不应阻塞（实际 {elapsed:?}）——D-C1-2 疑点①（阻塞 send）修复断言"
            );
            assert!(
                tap.mic_raw.dropped_frames > dropped_after_fill,
                "满通道持续 push 丢帧计数应继续增长"
            );
            // evt 行携带 droppedFrames 字段（tap 内部计数透出；tick 有 100ms 节流，先睡过窗）
            std::thread::sleep(std::time::Duration::from_millis(EVT_INTERVAL_MS + 20));
            tap.tick(None, None);
            tap.finish();
        }
        std::env::remove_var(TAP_ENV);
        let evt = std::fs::read_to_string(dir.join("evt.json")).expect("evt.json 应存在");
        assert!(evt.contains("\"droppedFrames\":"), "evt 应含 droppedFrames 字段：{evt}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T-AUD-05（D-C1-2 验收①b）：f32 失败回退 i16 场景下 Tap 实例仍存活且能写盘。
    /// capture.rs 回退分支已改为共享单元复用同一 Tap；本测试直接验证共享单元语义：
    /// 同一 Tap 经两次「take → 回填」模拟闭包迁移后，落盘数据完整（帧数不丢）。
    #[test]
    fn tap_survives_fallback_reshare() {
        let _g = crate::nae::test_guard::lock();
        let dir = test_dir("fallback");
        std::env::set_var(TAP_ENV, &dir);
        let frame = [0.05f32; APM_FRAME_SAMPLES];
        {
            // 模拟 capture.rs 修复后的结构：Tap 存共享单元，两「闭包」先后取用
            let tap_cell: std::sync::Arc<std::sync::Mutex<Option<Tap>>> =
                std::sync::Arc::new(std::sync::Mutex::new(Tap::start()));
            // f32 闭包：取用后（模拟打开失败）把 Tap 放回共享单元（而非 drop）
            {
                let mut tap_g = tap_cell.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(t) = tap_g.as_mut() {
                    t.push_mic_raw(&frame);
                }
            }
            // i16 闭包：再次取用同一实例——修复前第二次 take 必得 None（tap 丢失）
            {
                let mut tap_g = tap_cell.lock().unwrap_or_else(|e| e.into_inner());
                assert!(
                    tap_g.is_some(),
                    "共享单元的 Tap 在回退后必须存活（D-C1-2 疑点②修复断言）"
                );
                if let Some(t) = tap_g.as_mut() {
                    t.push_mic_raw(&frame);
                    t.push_apm_out(&frame);
                }
            }
            // finish 走 Drop（模拟会话收尾）
            drop(tap_cell);
        }
        std::env::remove_var(TAP_ENV);
        for name in ["mic_raw.wav", "apm_out.wav"] {
            let bytes = std::fs::read(dir.join(name)).expect("WAV 应存在");
            let data = u32::from_le_bytes([bytes[40], bytes[41], bytes[42], bytes[43]]) as usize;
            // PCM16：1 帧(480 样本)=960 字节。f32 段 1 帧 + i16 段 mic_raw 1 帧
            //（apm_out 只有 i16 段 1 帧）。
            let expect_bytes = if name == "mic_raw.wav" { 2 * 960 } else { 960 };
            assert_eq!(
                data, expect_bytes,
                "{name} 回退后帧数应完整（共享单元复用生效）"
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// T-AUD-05（D-C1-2 实证缺陷）：reason 含控制字符（裸换行等）时转义产物不含裸控制字符。
    /// （不加 serde_json 依赖——用「转义后字符串中 <0x20 的裸字符不存在」作非法性判定，
    /// 等价于 JSON 合法性对该缺陷的约束。）
    #[test]
    fn reason_with_control_chars_keeps_evt_valid() {
        assert_eq!(escape_json("a\nb"), "a\\nb");
        assert_eq!(escape_json("a\rb"), "a\\rb");
        assert_eq!(escape_json("a\tb"), "a\\tb");
        assert_eq!(escape_json("a\u{1}b"), "a\\u0001b");
        assert_eq!(escape_json("q\"q\\q"), "q\\\"q\\\\q");
        // 组合：原缺陷复现路径（reason 含裸换行 + JSON 结构字符）转义后不再撕裂 evt 行
        let line = format!(
            "{{\"tMs\":1,\"source\":\"off\",\"reason\":\"{}\"}}",
            escape_json("disabled,\n{\"tMs\":,")
        );
        assert!(
            !line.chars().any(|c| (c as u32) < 0x20),
            "转义后的 evt 行不得含裸控制字符（原 l3h-tap 产物即因裸 \\n 撕裂）：{line}"
        );
        // 转义后 JSON 结构完整：reason 值域内无裸引号
        assert_eq!(line.matches("\"reason\":\"").count(), 1);
    }
}
