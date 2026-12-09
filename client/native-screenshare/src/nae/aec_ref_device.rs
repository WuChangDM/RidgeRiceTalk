//! M4 S2：WASAPI **渲染端点回环**（device-loopback）参考源。
//!
//! 用途：进程树回环（process-loopback）不可用时的**显式降级级**（env `RRT_NAE_AEC_REF=device`）。
//!
//! 语义与限制（M4 增量 v0.2 §3 / design-M2 §4 的延伸）：
//! - 端点回环采到的是「默认渲染端点上的全部声音」，**包含其它应用**的音频：
//!   把它当 AEC 参考时 ERLE 不可全信，状态必须标 `degraded=true` + `device_type`；
//! - 与进程树回环不同，端点回环支持 `GetMixFormat`，按 shared mode 打开（独占端点会明确
//!   报 `device-loopback-open-failed-exclusive`，调用方据此降级到 Off）；
//! - 固定转换为 48 kHz/mono 后写入同一个 `SharedRing`，时基（`aec_timebase`）沿用 H1 通路。
//!
//! device_type：当前 Cargo feature 集无法读端点属性（IPropertyStore 需要
//! `Win32_UI_Shell_PropertiesSystem`），因此优先读 env `RRT_NAE_AEC_DEVICE_TYPE`
//! （`speaker|headset|bt`，供测试/诊断覆盖），否则默认 `speaker`（默认渲染端点类别）。
//! 精确 form-factor 列为 S4/S5 债务，状态里始终如实标注来源。

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Media::Audio::{
    eConsole, eRender, IAudioCaptureClient, IAudioClient, IMMDevice, IMMDeviceEnumerator,
    MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

use super::aec_ref::{
    self, AecRefSnapshot, AecRefSource, RefAttempt, REASON_DEVICE_NO_ENDPOINT, REASON_INVALID_ENV,
};
use super::aec_ref_win::{
    evaluate_health, note_ref_packet, AecRefHandle, RefRing, REASON_LOOPBACK_STARTING,
};
use super::aec_timebase::{REF_SAMPLE_RATE, SharedRing};
use super::resample::SincResampler;

/// 端点回环设备类型（状态展示；精确 form-factor 需属性存储，见模块头）。
const DEVICE_TYPE_ENV: &str = "RRT_NAE_AEC_DEVICE_TYPE";

/// 读 device_type：env 覆盖优先，否则默认渲染端点按 `speaker` 记。
///
/// Lead 裁决（2026-11-05）：合法值 `speaker`/`headset`/`bt`/`other`；非法值按
/// `invalid-env` 记一条 attempt（诊断可解释），取值仍回落默认 `speaker`。
/// 精确 form-factor（IPropertyStore FormFactor）需新 Cargo feature，S4 不改，列债务。
pub fn device_type() -> String {
    device_type_with_reason().0
}

/// 返回 `(device_type, invalid_reason)`；`invalid_reason` 非空表示 env 值非法。
pub fn device_type_with_reason() -> (String, Option<String>) {
    match std::env::var(DEVICE_TYPE_ENV)
        .ok()
        .map(|v| v.trim().to_ascii_lowercase())
        .as_deref()
    {
        None => ("speaker".to_string(), None),
        Some("") => ("speaker".to_string(), None),
        Some("speaker") => ("speaker".to_string(), None),
        Some("headset") => ("headset".to_string(), None),
        Some("bt") | Some("bluetooth") => ("bt".to_string(), None),
        Some("other") | Some("unknown") => ("other".to_string(), None),
        Some(raw) => (
            "speaker".to_string(),
            Some(format!("{}({}={raw})", REASON_INVALID_ENV, DEVICE_TYPE_ENV)),
        ),
    }
}

/// 端点回环的 reason 常量（补充 aec_ref.rs 里的 device-* 集合）。
pub const REASON_DEVICE_CAPTURE_STOPPED: &str = "device-loopback-capture-stopped";
pub const REASON_DEVICE_UNSUPPORTED_FORMAT: &str = "device-loopback-format-unsupported";

/// 打开默认渲染端点（shared loopback 前提：非独占、Win10 2004+ 与本进程树回环同门槛）。
fn open_default_render_endpoint() -> Result<(IMMDevice, String), String> {
    // SAFETY: COM 已由调用线程初始化；返回的接口由 Result 持有。
    unsafe {
        let enumerator: IMMDeviceEnumerator =
            CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|e| format!("device-enumerator-failed-0x{:08x}", e.code().0 as u32))?;
        let device = enumerator
            .GetDefaultAudioEndpoint(eRender, eConsole)
            .map_err(|e| {
                format!(
                    "{}(0x{:08x})",
                    REASON_DEVICE_NO_ENDPOINT,
                    e.code().0 as u32
                )
            })?;
        let id = match device.GetId() {
            Ok(p) => {
                let s = pwstr_to_string(p);
                CoTaskMemFree(Some(p.0 as *const core::ffi::c_void));
                s
            }
            Err(_) => String::new(),
        };
        Ok((device, id))
    }
}

fn pwstr_to_string(p: windows::core::PWSTR) -> String {
    if p.0.is_null() {
        return String::new();
    }
    // SAFETY: WASAPI 返回的是以 NUL 结尾的宽字符串。
    unsafe {
        let len = p.len();
        String::from_utf16_lossy(std::slice::from_raw_parts(p.0, len))
    }
}

fn classify_init_error(e: &windows::core::Error) -> String {
    let code = e.code().0 as u32;
    match code {
        // AUDCLNT_E_DEVICE_IN_USE / AUDCLNT_E_EXCLUSIVE_MODE_NOT_ALLOWED：共享模式下端点被独占。
        0x8889_000A | 0x8889_0001 => REASON_DEVICE_OPEN_FAILED_EXCLUSIVE.to_string(),
        // AUDCLNT_E_UNSUPPORTED_FORMAT
        0x8889_0008 => REASON_DEVICE_UNSUPPORTED_FORMAT.to_string(),
        _ => format!("{}-0x{code:08x}", REASON_DEVICE_OPEN_FAILED_BASE),
    }
}

const REASON_DEVICE_OPEN_FAILED_BASE: &str = "device-loopback-open-failed";
const REASON_DEVICE_OPEN_FAILED_EXCLUSIVE: &str = "device-loopback-open-failed-exclusive";

/// 为默认渲染端点启动回环采集线程（shared mode）。
pub fn start_capture(ring: RefRing) -> Result<(RefRing, AecRefHandle), AecRefSnapshot> {
    let t_start = Instant::now();
    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(String, u32, u16), String>>();
    let thread_stop = Arc::clone(&stop);
    let thread_ring = ring.clone();
    let join = std::thread::Builder::new()
        .name("nae-aec-ref-device".to_string())
        .spawn(move || capture_thread(thread_stop, thread_ring, ready_tx))
        .map_err(|e| {
            let snap = device_failed(&format!("spawn-failed: {e}"), 0);
            aec_ref::set_snapshot(snap.clone());
            snap
        })?;

    match ready_rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok((device_name, rate, channels))) => {
            aec_ref::record_attempt(RefAttempt::ok(
                AecRefSource::DeviceLoopback,
                elapsed_ms(t_start),
            ));
            Ok((
                ring,
                AecRefHandle::new(stop, Some(join), device_name, rate, channels),
            ))
        }
        Ok(Err(reason)) => {
            stop.store(true, Ordering::Relaxed);
            let snap = device_failed(&reason, elapsed_ms(t_start));
            aec_ref::set_snapshot(snap.clone());
            Err(snap)
        }
        Err(_) => {
            stop.store(true, Ordering::Relaxed);
            let snap = device_failed("device-loopback-activation-timeout", elapsed_ms(t_start));
            aec_ref::set_snapshot(snap.clone());
            Err(snap)
        }
    }
}

fn elapsed_ms(t: Instant) -> u64 {
    t.elapsed().as_millis() as u64
}

/// 失败落点：degraded + attempts 各记一条（端点回环本身就是降级级）。
fn device_failed(reason: &str, elapsed_ms: u64) -> AecRefSnapshot {
    aec_ref::record_attempt(RefAttempt::failed(
        AecRefSource::DeviceLoopback,
        reason,
        elapsed_ms,
    ));
    AecRefSnapshot::degraded_off(reason)
}

fn capture_thread(
    stop: Arc<AtomicBool>,
    ring: RefRing,
    ready_tx: std::sync::mpsc::Sender<Result<(String, u32, u16), String>>,
) {
    if let Err(reason) = run_loopback(&stop, &ring, &ready_tx) {
        let _ = ready_tx.send(Err(reason.clone()));
        aec_ref::set_snapshot(AecRefSnapshot::degraded_off(&reason));
    }
}

/// F2（reviewer M1）：事件句柄 RAII。
///
/// `SetEventHandle` / `GetService` / `Start` 任一步失败（含 test-only 阶段注入）都会在
/// `Drop` 里关闭句柄，避免每次失败泄漏一个 HANDLE。
struct EventHandle(HANDLE);

impl EventHandle {
    fn create() -> Result<Self, String> {
        let h = unsafe { CreateEventW(None, false, false, None) }
            .map_err(|e| format!("create-event-failed: {e}"))?;
        Ok(Self(h))
    }

    fn raw(&self) -> HANDLE {
        self.0
    }
}

impl Drop for EventHandle {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            EVENT_CLOSE_COUNT.fetch_add(1, Ordering::Relaxed);
            // SAFETY: 句柄由本结构独占所有权，Drop 只执行一次。
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

/// F2：EventHandle 关闭次数（仅测试读取；正常开流路径关闭 1 次）。
static EVENT_CLOSE_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

#[cfg(test)]
fn event_close_count() -> u32 {
    EVENT_CLOSE_COUNT.load(Ordering::Relaxed)
}

/// F2：test-only 阶段注入。
///
/// `RRT_NAE_TEST=1` 且 `RRT_NAE_AEC_FORCE_FAIL=set-event-handle|get-service|start` 时，
/// 在对应阶段返回失败，用于验证「失败也要关句柄」。
fn injected_stage() -> Option<&'static str> {
    if std::env::var("RRT_NAE_TEST").ok().as_deref() != Some("1") {
        return None;
    }
    match std::env::var("RRT_NAE_AEC_FORCE_FAIL").ok()?.trim() {
        "set-event-handle" => Some("set-event-handle"),
        "get-service" => Some("get-service"),
        "start" => Some("start"),
        _ => None,
    }
}

/// F2：与 `run_loopback` 相同的「建事件 → 各阶段失败 → 关闭」路径，供单测直接覆盖。
#[cfg(test)]
fn open_after_event(stage: Option<&str>) -> Result<EventHandle, String> {
    let event = EventHandle::create()?;
    if stage == Some("set-event-handle") {
        return Err("injected-set-event-handle-failure".to_string());
    }
    if stage == Some("get-service") {
        return Err("injected-get-service-failure".to_string());
    }
    if stage == Some("start") {
        return Err("injected-start-failure".to_string());
    }
    Ok(event)
}

fn run_loopback(
    stop: &AtomicBool,
    ring: &RefRing,
    ready_tx: &std::sync::mpsc::Sender<Result<(String, u32, u16), String>>,
) -> Result<(), String> {
    // SAFETY: 本线程独占 COM 初始化/反初始化配对。
    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    if hr.is_err() {
        return Err(format!("com-init-failed-0x{:08x}", hr.0));
    }
    let _com = ComGuard;

    let (device, device_id) = open_default_render_endpoint()?;
    let device_name = if device_id.is_empty() {
        "default-render-endpoint".to_string()
    } else {
        device_id
    };
    let (device_type, device_type_invalid) = device_type_with_reason();
    if let Some(reason) = device_type_invalid {
        // env 非法值不影响采集（回落 speaker），但必须可解释地记一条诊断。
        eprintln!("[nae] RRT_NAE_AEC_DEVICE_TYPE 非法值：{reason}，回落 device_type=speaker");
        aec_ref::record_attempt(RefAttempt::failed(AecRefSource::DeviceLoopback, reason, 0));
    }

    let client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
        .map_err(|e| format!("device-activate-failed-0x{:08x}", e.code().0 as u32))?;
    // 端点回环支持 GetMixFormat（进程树回环不支持，这是两者的关键差异）。
    let fmt_ptr = unsafe { client.GetMixFormat() }
        .map_err(|e| format!("get-mix-format-failed-0x{:08x}", e.code().0 as u32))?;
    let wfx: WAVEFORMATEX = unsafe { *fmt_ptr };
    let rate = wfx.nSamplesPerSec;
    let channels = wfx.nChannels;

    let init = unsafe {
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            2_000_000,
            0,
            fmt_ptr,
            None,
        )
    };
    // GetMixFormat 的内存归 CoTaskMemAlloc，Initialize 返回后即可释放。
    unsafe { CoTaskMemFree(Some(fmt_ptr as *const core::ffi::c_void)) };
    init.map_err(|e| classify_init_error(&e))?;

    if channels == 0 || rate == 0 {
        return Err(REASON_DEVICE_UNSUPPORTED_FORMAT.to_string());
    }
    let bits = wfx.wBitsPerSample;

    // F2：事件句柄 RAII；后续任一步失败由 Drop 关闭（不泄漏 HANDLE）。
    let event = EventHandle::create()?;
    if injected_stage() == Some("set-event-handle") {
        return Err("injected-set-event-handle-failure".to_string());
    }
    unsafe { client.SetEventHandle(event.raw()) }
        .map_err(|e| format!("set-event-handle-failed: {e}"))?;
    if injected_stage() == Some("get-service") {
        return Err("injected-get-service-failure".to_string());
    }
    let capture: IAudioCaptureClient = unsafe { client.GetService() }
        .map_err(|e| format!("get-capture-client-failed: {e}"))?;
    if injected_stage() == Some("start") {
        return Err("injected-start-failure".to_string());
    }
    unsafe { client.Start() }.map_err(|e| format!("device-loopback-start-failed: {e}"))?;

    // ready 后先保持「未健康」，等攒够 1 s 健康窗口再翻。
    aec_ref::set_snapshot(AecRefSnapshot {
        source: AecRefSource::DeviceLoopback,
        reason: REASON_LOOPBACK_STARTING.to_string(),
        loopback_device: Some(device_name.clone()),
        device_type: Some(device_type.clone()),
        render_mix_ok: false,
        foreign_audio: false,
        degraded: true,
    });
    let _ = ready_tx.send(Ok((device_name.clone(), rate, channels)));

    let mut resampler = SincResampler::new(rate, REF_SAMPLE_RATE);
    let mut mono: Vec<f32> = Vec::new();
    let mut window_start = Instant::now();
    let mut window_energy = 0.0f64;
    let mut window_samples = 0u64;

    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        unsafe { WaitForSingleObject(event.raw(), 50) };
        loop {
            let packet = match unsafe { capture.GetNextPacketSize() } {
                Ok(n) => n,
                Err(_) => break,
            };
            if packet == 0 {
                break;
            }
            let mut data: *mut u8 = std::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            let mut device_pos = 0u64;
            let mut qpc_pos = 0u64;
            let got = unsafe {
                capture.GetBuffer(
                    &mut data,
                    &mut frames,
                    &mut flags,
                    Some(&mut device_pos as *mut u64),
                    Some(&mut qpc_pos as *mut u64),
                )
            };
            if got.is_err() {
                break;
            }
            note_ref_packet(frames, rate);
            mono.clear();
            let silent = flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0;
            if !silent && !data.is_null() && frames > 0 {
                decode_mono(data, frames as usize, channels as usize, bits, &mut mono);
                let energy: f64 = mono.iter().map(|s| (*s as f64) * (*s as f64)).sum();
                window_energy += energy;
                window_samples += mono.len() as u64;
                let out = resampler.push(&mono);
                // H1：t_render = 包首样本 QPC（100 ns），与 cpal 同一 QPC 时钟域。
                let qpc = if qpc_pos > 0 { Some(qpc_pos) } else { None };
                ring.push_with_time(&out, qpc);
            }
            let _ = unsafe { capture.ReleaseBuffer(frames) };

            if window_start.elapsed() >= Duration::from_millis(1000) {
                let total_ms = window_start.elapsed().as_secs_f64() * 1000.0;
                let expected = total_ms * rate as f64 / 1000.0;
                let filled_ratio = if expected > 0.0 {
                    (window_samples as f64 / expected).min(1.0) as f32
                } else {
                    0.0
                };
                let energy_dbfs = if window_samples == 0 {
                    -120.0
                } else {
                    let rms = (window_energy / window_samples as f64).sqrt();
                    (20.0 * rms.max(1e-12).log10()) as f32
                };
                let health = evaluate_health(energy_dbfs, filled_ratio, true);
                aec_ref::set_snapshot(AecRefSnapshot {
                    source: AecRefSource::DeviceLoopback,
                    reason: health.reason.to_string(),
                    loopback_device: Some(device_name.clone()),
                    device_type: Some(device_type.clone()),
                    render_mix_ok: health.render_mix_ok,
                    foreign_audio: health.foreign_audio,
                    degraded: true,
                });
                window_start = Instant::now();
                window_energy = 0.0;
                window_samples = 0;
            }
        }
    }

    let _ = unsafe { client.Stop() };
    // F2：事件句柄由 EventHandle::Drop 关闭（此处不再手动 CloseHandle，避免双重关闭）。
    // 停止原因如实上报（避免 status 停在「健康」）。
    aec_ref::set_snapshot(AecRefSnapshot {
        source: AecRefSource::Off,
        reason: REASON_DEVICE_CAPTURE_STOPPED.to_string(),
        loopback_device: Some(device_name),
        device_type: Some(device_type),
        render_mix_ok: false,
        foreign_audio: false,
        degraded: true,
    });
    Ok(())
}

/// 把端点混音数据（16/32-bit、N 声道）下混为 mono f32。
fn decode_mono(data: *const u8, frames: usize, channels: usize, bits: u16, out: &mut Vec<f32>) {
    if channels == 0 {
        return;
    }
    let scale = 1.0f32 / channels as f32;
    // SAFETY: `data` 指向 frames*channels 个样本，位宽由 wBitsPerSample 决定（GetMixFormat 契约）。
    unsafe {
        match bits {
            32 => {
                let p = data as *const f32;
                for i in 0..frames {
                    let mut acc = 0.0f32;
                    for c in 0..channels {
                        acc += *p.add(i * channels + c);
                    }
                    out.push(acc * scale);
                }
            }
            16 => {
                let p = data as *const i16;
                for i in 0..frames {
                    let mut acc = 0.0f32;
                    for c in 0..channels {
                        acc += *p.add(i * channels + c) as f32 / 32768.0;
                    }
                    out.push(acc * scale);
                }
            }
            _ => {
                // 其它位宽：保守输出静音，健康判定会给出 stale/reason，不会误报健康。
                out.resize(frames, 0.0);
            }
        }
    }
}

struct ComGuard;

impl Drop for ComGuard {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

// ---- 端点回环生命周期（会话内单例；与进程树回环互斥使用）----
static DEVICE_LIFECYCLE: std::sync::Mutex<Option<(RefRing, AecRefHandle)>> =
    std::sync::Mutex::new(None);

/// S4 矩阵用 test-only 失败注入 seam（仅 `RRT_NAE_TEST=1` 生效）。
fn injected_failure() -> Option<String> {
    if std::env::var("RRT_NAE_TEST").as_deref() != Ok("1") {
        return None;
    }
    let raw = std::env::var("RRT_NAE_AEC_FORCE_FAIL").ok()?;
    let want = raw.trim().to_ascii_lowercase();
    let hits = matches!(want.as_str(), "device" | "device-loopback" | "endpoint");
    hits.then(|| "injected-device-loopback-failure".to_string())
}

/// 确保端点回环已启动；失败返回 None（调用方按状态机降级到 Off）。
pub fn ensure_started() -> Option<RefRing> {
    if let Some(reason) = injected_failure() {
        // S4 矩阵用 test-only 失败注入：与真实失败相同的快照 + attempts 语义。
        aec_ref::record_attempt(RefAttempt::failed(AecRefSource::DeviceLoopback, reason.as_str(), 0));
        aec_ref::set_snapshot(AecRefSnapshot::degraded_off(reason.as_str()));
        return None;
    }
    let mut guard = DEVICE_LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((ring, _)) = guard.as_ref() {
        return Some(ring.clone());
    }
    let ring: RefRing = Arc::new(SharedRing::with_default_capacity());
    match start_capture(ring) {
        Ok((ring, handle)) => {
            *guard = Some((ring.clone(), handle));
            Some(ring)
        }
        Err(snap) => {
            aec_ref::set_snapshot(snap);
            None
        }
    }
}

/// 停止并回收端点回环（幂等）。
pub fn shutdown() {
    let taken = DEVICE_LIFECYCLE
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    drop(taken);
}

/// 本机端点探测（S2 证据用，不启动采集线程）：返回 (端点 ID, 采样率, 声道, 位宽, 打开方式)。
///
/// 无管理员权限也能跑（shared mode）；独占失败会原样返回 reason。
pub fn probe_default_endpoint() -> Result<(String, u32, u16, u16), String> {
    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    if hr.is_err() {
        return Err(format!("com-init-failed-0x{:08x}", hr.0));
    }
    let _com = ComGuard;
    let (device, id) = open_default_render_endpoint()?;
    let client: IAudioClient = unsafe { device.Activate(CLSCTX_ALL, None) }
        .map_err(|e| format!("device-activate-failed-0x{:08x}", e.code().0 as u32))?;
    let fmt_ptr = unsafe { client.GetMixFormat() }
        .map_err(|e| format!("get-mix-format-failed-0x{:08x}", e.code().0 as u32))?;
    let wfx: WAVEFORMATEX = unsafe { *fmt_ptr };
    unsafe { CoTaskMemFree(Some(fmt_ptr as *const core::ffi::c_void)) };
    if wfx.nChannels == 0 || wfx.nSamplesPerSec == 0 {
        return Err(REASON_DEVICE_UNSUPPORTED_FORMAT.to_string());
    }
    Ok((id, wfx.nSamplesPerSec, wfx.nChannels, wfx.wBitsPerSample))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_type_env_override_and_default() {
        let _g = crate::nae::test_guard::lock();
        // 默认（未设置 env）为 speaker。
        std::env::remove_var(DEVICE_TYPE_ENV);
        assert_eq!(device_type(), "speaker");
        assert_eq!(device_type_with_reason(), ("speaker".to_string(), None));
        std::env::set_var(DEVICE_TYPE_ENV, "bt");
        assert_eq!(device_type(), "bt");
        std::env::set_var(DEVICE_TYPE_ENV, " bluetooth ");
        assert_eq!(device_type(), "bt");
        std::env::set_var(DEVICE_TYPE_ENV, "  HeadSet ");
        assert_eq!(device_type(), "headset");
        std::env::set_var(DEVICE_TYPE_ENV, "other");
        assert_eq!(device_type(), "other");
        // Lead 裁决：非法值回落 speaker，但必须带 invalid-env 诊断。
        std::env::set_var(DEVICE_TYPE_ENV, "nonsense");
        let (ty, invalid) = device_type_with_reason();
        assert_eq!(ty, "speaker");
        let invalid = invalid.expect("非法 env 必须给出 invalid-env 诊断");
        assert!(invalid.starts_with(REASON_INVALID_ENV), "reason={invalid}");
        std::env::remove_var(DEVICE_TYPE_ENV);
    }

    /// S2 真机探测：本机默认渲染端点是否存在、混音格式是什么（不需要麦克风）。
    ///
    /// `RRT_NAE_WASAPI_TEST=1 cargo test --lib nae::aec_ref_device -- --nocapture`
    #[test]
    fn probe_default_render_endpoint_reports_format() {
        if std::env::var("RRT_NAE_WASAPI_TEST").as_deref() != Ok("1") {
            eprintln!("skip: set RRT_NAE_WASAPI_TEST=1");
            return;
        }
        match probe_default_endpoint() {
            Ok((id, rate, channels, bits)) => {
                eprintln!(
                    "s2-probe: device_id={id} rate={rate} channels={channels} bits={bits} type={}",
                    device_type()
                );
                assert!(rate > 0);
                assert!(channels > 0);
            }
            Err(e) => panic!("default render endpoint probe failed: {e}"),
        }
    }

    /// S2 真机回采：起端点回环 1.5 s，断言确实有帧到达（能量取决于系统是否在播）。
    #[test]
    fn device_loopback_delivers_frames() {
        if std::env::var("RRT_NAE_WASAPI_TEST").as_deref() != Ok("1") {
            eprintln!("skip: set RRT_NAE_WASAPI_TEST=1");
            return;
        }
        let ring: RefRing = Arc::new(SharedRing::with_default_capacity());
        let (_ring, mut handle) = start_capture(ring.clone()).unwrap_or_else(|snap| {
            panic!(
                "device loopback activation failed: reason={} device={:?}",
                snap.reason, snap.loopback_device
            )
        });
        let mut last = 0usize;
        let mut grew = 0;
        for _ in 0..30 {
            std::thread::sleep(Duration::from_millis(50));
            let now = ring.len_samples();
            if now > last {
                grew += 1;
                last = now;
            }
        }
        handle.stop();
        // 回采能量（S2 证据）：停流后把 ring 里剩余帧全部取出，算 peak / RMS dBFS。
        let mut peak = 0f32;
        let mut sum_sq = 0f64;
        let mut total = 0u64;
        while let Some(frame) = ring.pop_frame() {
            for s in frame {
                peak = peak.max(s.abs());
                sum_sq += (s as f64) * (s as f64);
                total += 1;
            }
        }
        let rms = if total > 0 {
            (sum_sq / total as f64).sqrt() as f32
        } else {
            0.0
        };
        let dbfs = 20.0 * rms.max(1e-12).log10();
        let snap = aec_ref::snapshot();
        eprintln!(
            "s2-probe: frames={last} grow_ticks={grew}/30 drained={total} peak={peak:.6} rms={rms:.6} dbfs={dbfs:.2} device={:?} type={:?} reason={:?} render_mix_ok={:?} degraded={:?}",
            snap.as_ref().and_then(|s| s.loopback_device.clone()),
            snap.as_ref().and_then(|s| s.device_type.clone()),
            snap.as_ref().map(|s| s.reason.clone()).unwrap_or_default(),
            snap.as_ref().map(|s| s.render_mix_ok).unwrap_or(false),
            snap.as_ref().map(|s| s.degraded).unwrap_or(false),
        );
        assert!(last > 0, "no endpoint-loopback frames arrived within 1.5s");
        let st = aec_ref::attempts();
        assert!(
            st.iter()
                .any(|a| a.source == AecRefSource::DeviceLoopback && a.ok),
            "attempts 里必须有一条 device-loopback 成功记录"
        );
    }

    /// F2：注入任一后续阶段失败，事件句柄都必须被关闭（不泄漏）。
    #[test]
    fn event_handle_closes_on_injected_stage_failure() {
        let _g = crate::nae::test_guard::lock();
        let before = event_close_count();
        for (i, stage) in ["set-event-handle", "get-service", "start"]
            .into_iter()
            .enumerate()
        {
            assert!(
                open_after_event(Some(stage)).is_err(),
                "{stage} 阶段应注入失败"
            );
            assert_eq!(
                event_close_count(),
                before + i as u32 + 1,
                "{stage} 失败路径必须关闭事件句柄"
            );
        }
    }

    /// F2：成功路径存活期间不关闭，Drop 时恰好关闭一次。
    #[test]
    fn event_handle_closes_exactly_once_on_success_path() {
        let _g = crate::nae::test_guard::lock();
        let before = event_close_count();
        let event = open_after_event(None).expect("create event");
        assert_eq!(event_close_count(), before, "存活期间不得提前关闭");
        drop(event);
        assert_eq!(event_close_count(), before + 1, "Drop 恰好关闭一次");
    }

    /// F2：阶段注入只在 `RRT_NAE_TEST=1` 时生效，生产环境不受 FORCE_FAIL 影响。
    #[test]
    fn injected_stage_is_test_only() {
        let _g = crate::nae::test_guard::lock();
        std::env::remove_var("RRT_NAE_TEST");
        std::env::set_var("RRT_NAE_AEC_FORCE_FAIL", "start");
        assert_eq!(injected_stage(), None, "未开 RRT_NAE_TEST 时不得注入");
        std::env::set_var("RRT_NAE_TEST", "1");
        assert_eq!(injected_stage(), Some("start"));
        std::env::set_var("RRT_NAE_AEC_FORCE_FAIL", "device");
        assert_eq!(injected_stage(), None, "非阶段值不触发阶段注入");
        std::env::remove_var("RRT_NAE_TEST");
        std::env::remove_var("RRT_NAE_AEC_FORCE_FAIL");
    }
}
