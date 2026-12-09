//! R2 参考采集：WASAPI **进程树回环**（Windows 10 2004+）。
//!
//! 只用「本进程树」回环（`TargetProcessId = 当前进程` + `INCLUDE_TARGET_PROCESS_TREE`），
//! 采到的是本进程（含 Electron renderer 子进程）播放到扬声器的声音——这正是 AEC 需要的
//! 远端/回声参考。**绝不退化成端点 loopback**：端点把别的应用声音也带进来，拿它做 AEC
//! 会把用户的音乐/视频从麦克风里减掉（design-M2.md §4 定稿）。
//!
//! 线程模型：本模块自己起一个线程，线程内 `CoInitializeEx(MTA)` → 激活
//! `VAD\Process_Loopback` → `IAudioClient`（LOOPBACK + EVENTCALLBACK）→ 拉流 →
//! 下混/重采样到 48 kHz mono → `RefRing::push`；每秒用 `evaluate_health` 更新
//! `naeAecRefStatus()` 快照。停止靠 `AecRefHandle::stop()` 置原子位 + 事件唤醒，
//! 线程内每 50 ms 检查一次，**退出等待上限 1.5 s**（超时 detach）。

use std::ffi::c_void;
use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use windows::core::{implement, Interface, Ref, Result as WinResult};
use windows::core::HRESULT;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Media::Audio::{
    ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
    IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
    IAudioCaptureClient, IAudioClient, AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED,
    AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_LOOPBACK, AUDIOCLIENT_ACTIVATION_PARAMS,
    AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
    AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
    VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, WAVEFORMATEX,
};
use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
};
use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemAlloc, CoUninitialize, BLOB, COINIT_MULTITHREADED,
};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;

use super::aec_timebase::{REF_SAMPLE_RATE, SharedRing};
use super::aec_ref::{self, AecRefSnapshot, AecRefSource, RefAttempt};

/// 参考 ring 在所有线程间共享（WASAPI 线程写、APM 线程读）。
pub type RefRing = std::sync::Arc<SharedRing>;

use super::resample::SincResampler;

/// 进程树回环要求 Windows 10 2004（build 19041）及以上。
pub fn process_tree_loopback_supported() -> bool {
    windows_build() >= 19_041
}

/// 读 `RtlGetVersion` 的构建号（`GetVersionEx` 受 manifest 影响，不可靠）。
fn windows_build() -> u32 {
    // SAFETY: 结构体由系统填充；调用不写入调用方缓冲区之外的内存。
    unsafe {
        // 0.62 无 Win32_System_SystemInformation feature，这里用等价布局的本地结构体，避免加 feature。
        #[repr(C)]
        struct OsVersionInfoW {
            dw_os_version_info_size: u32,
            dw_major_version: u32,
            dw_minor_version: u32,
            dw_build_number: u32,
            dw_platform_id: u32,
            sz_csd_version: [u16; 128],
        }
        let mut info: OsVersionInfoW = core::mem::zeroed();
        info.dw_os_version_info_size = core::mem::size_of::<OsVersionInfoW>() as u32;
        // RtlGetVersion 总是返回真实版本，不受兼容模式影响。
        type RtlGetVersionFn = unsafe extern "system" fn(*mut OsVersionInfoW) -> i32;
        let module = windows::Win32::System::LibraryLoader::GetModuleHandleW(windows::core::w!(
            "ntdll.dll"
        ));
        let Ok(module) = module else { return 0 };
        let proc = windows::Win32::System::LibraryLoader::GetProcAddress(
            module,
            windows::core::s!("RtlGetVersion"),
        );
        let Some(proc) = proc else { return 0 };
        let f: RtlGetVersionFn = core::mem::transmute(proc);
        if f(&mut info) != 0 {
            return 0;
        }
        info.dw_build_number
    }
}

/// 激活完成回调：把 `GetActivateResult` 的接口指针通过 channel 交给采集线程。
///
/// 指针以 `usize` 传递（COM 接口不是 `Send`）；所有权在发送方 `mem::forget` 后
/// 由接收方 `IUnknown::from_raw` 接管，因此不会多释放一次。
#[implement(IActivateAudioInterfaceCompletionHandler)]
struct ActivationHandler {
    tx: Mutex<Option<Sender<Result<usize, String>>>>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for ActivationHandler_Impl {
    fn ActivateCompleted(
        &self,
        operation: Ref<'_, IActivateAudioInterfaceAsyncOperation>,
    ) -> WinResult<()> {
        let result: Result<usize, String> = (|| {
            let mut hr = HRESULT::default();
            let mut unknown: Option<windows::core::IUnknown> = None;
            // Ref 是 ABI 借用类型，先 .ok() 拿 &T 再调用（0.62 的 Ref 不实现该方法的自动解引用）。
            let operation = operation
                .ok()
                .map_err(|e| format!("activate-ref-null: {e}"))?;
            // SAFETY: 两个出参都是栈上有效指针；返回后 unknown 拥有一个引用。
            unsafe {
                operation
                    .GetActivateResult(&mut hr, &mut unknown)
                    .map_err(|e| format!("get-activate-result-failed: {e}"))?;
            }
            if hr.0 < 0 {
                return Err(format!("activate-hresult-0x{:08x}", hr.0));
            }
            let unk = unknown.ok_or_else(|| "activate-null-interface".to_string())?;
            let raw = unk.as_raw() as usize;
            // 所有权移交给接收方（接收方用 from_raw 重建并负责 Release）。
            core::mem::forget(unk);
            Ok(raw)
        })();
        if let Ok(mut guard) = self.tx.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(result);
            }
        }
        Ok(())
    }
}

/// 构造 VT_BLOB 承载的 AUDIOCLIENT_ACTIVATION_PARAMS（进程树回环）。
///
/// **内存归属**：pBlobData 必须用 CoTaskMemAlloc 分配。Windows 在激活完成/失败时会对该
/// PROPVARIANT 做 PropVariantClear（内部走 CoTaskMemFree）；若用 Rust 堆（Box）承载，
/// 释放时会踩坏 CRT 堆，表现为退出时 STATUS_HEAP_CORRUPTION（CP2 实测已定位）。
/// 因此这里主动泄漏该块：进程生命周期内只激活一次，泄漏量 = 一个 12 字节结构。
fn make_activation_propvariant(pid: u32) -> PROPVARIANT {
    let raw = unsafe { CoTaskMemAlloc(core::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>()) }
        as *mut AUDIOCLIENT_ACTIVATION_PARAMS;
    assert!(!raw.is_null(), "activation-params-alloc-failed");
    // SAFETY: 刚分配的 12 字节块足够放下该结构体，写入后所有权交给 Windows（见上）。
    unsafe {
        raw.write(AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
                ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                    TargetProcessId: pid,
                    // 0 = INCLUDE_TARGET_PROCESS_TREE：只采本进程（含子进程），不掺别的应用。
                    ProcessLoopbackMode: PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                },
            },
        });
    }
    let blob = BLOB {
        cbSize: core::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
        pBlobData: raw as *mut u8,
    };
    let mut pv = PROPVARIANT::default();
    // PROPVARIANT 是 union；只写 blob 分支并显式置 vt=VT_BLOB，其余字段零初始化。
    // （union 字段赋值在 Rust 中是安全操作，读取才需要 unsafe。）
    pv.Anonymous = PROPVARIANT_0 {
        Anonymous: core::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
            vt: VT_BLOB,
            wReserved1: 0,
            wReserved2: 0,
            wReserved3: 0,
            Anonymous: PROPVARIANT_0_0_0 { blob },
        }),
    };
    pv
}

/// 进程树回环的失败落点：必须可解释（degraded + attempts 各记一条），不静默。
fn process_loopback_failed(reason: &str, elapsed_ms: u64) -> AecRefSnapshot {
    aec_ref::record_attempt(RefAttempt::failed(
        AecRefSource::ProcessLoopback,
        reason,
        elapsed_ms,
    ));
    AecRefSnapshot::degraded_off(reason)
}

fn failed_after(start: Instant) -> u64 {
    start.elapsed().as_millis() as u64
}

/// S4 矩阵用 test-only 失败注入 seam：仅 `RRT_NAE_TEST=1` 时读取
/// `RRT_NAE_AEC_FORCE_FAIL`，把指定参考源强制变为失败（生产路径不受影响）。
///
/// 用途：验证 `RRT_NAE_AEC_REF=auto` 在 process-loopback 起不来时**只降 off、
/// 绝不静默降 device**；以及 device 档失败原因可解释。
fn injected_failure(source: &str) -> Option<String> {
    if std::env::var("RRT_NAE_TEST").as_deref() != Ok("1") {
        return None;
    }
    let raw = std::env::var("RRT_NAE_AEC_FORCE_FAIL").ok()?;
    let want = raw.trim().to_ascii_lowercase();
    let hits = matches!(want.as_str(), "process-loopback" | "process" | "auto" | "r1" | "r2");
    if hits && source == "process-loopback" {
        return Some("injected-process-loopback-failure".to_string());
    }
    None
}

/// 为「本进程树」启动回环采集线程。
pub fn start_capture(ring: RefRing) -> Result<(RefRing, AecRefHandle), AecRefSnapshot> {
    let stop = Arc::new(AtomicBool::new(false));
    let (ready_tx, ready_rx) = channel::<Result<(String, u32, u16), String>>();
    let thread_stop = Arc::clone(&stop);
    let thread_ring = ring.clone();
    let t_start = Instant::now();
    let join = std::thread::Builder::new()
        .name("nae-aec-ref".to_string())
        .spawn(move || capture_thread(thread_stop, thread_ring, ready_tx))
        .map_err(|e| {
            let snap = process_loopback_failed(&format!("spawn-failed: {e}"), 0);
            aec_ref::set_snapshot(snap.clone());
            snap
        })?;

    match ready_rx.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok((device_name, rate, channels))) => {
            aec_ref::record_attempt(RefAttempt::ok(
                AecRefSource::ProcessLoopback,
                failed_after(t_start),
            ));
            Ok((
                ring,
                AecRefHandle {
                    stop,
                    thread: Some(join),
                    device_name,
                    device_rate: rate,
                    device_channels: channels,
                },
            ))
        }
        Ok(Err(reason)) => {
            stop.store(true, Ordering::Relaxed);
            let snap = process_loopback_failed(&reason, failed_after(t_start));
            aec_ref::set_snapshot(snap.clone());
            Err(snap)
        }
        Err(_) => {
            stop.store(true, Ordering::Relaxed);
            let snap = process_loopback_failed(
                "loopback-activation-timeout",
                failed_after(t_start),
            );
            aec_ref::set_snapshot(snap.clone());
            Err(snap)
        }
    }
}

fn capture_thread(
    stop: Arc<AtomicBool>,
    ring: RefRing,
    ready_tx: Sender<Result<(String, u32, u16), String>>,
) {
    match run_loopback(&stop, &ring, &ready_tx) {
        Ok(()) => {}
        Err(reason) => {
            // 失败必须可解释：写快照 + 通知等待方（若还没 ready 过则用 send 兜底）。
            let _ = ready_tx.send(Err(reason.clone()));
            aec_ref::set_snapshot(AecRefSnapshot::degraded_off(&reason));
        }
    }
}

/// 真正跑回环采集；`ready_tx` 只在拿到有效格式后发一次。
fn run_loopback(
    stop: &AtomicBool,
    ring: &RefRing,
    ready_tx: &Sender<Result<(String, u32, u16), String>>,
) -> Result<(), String> {
    // SAFETY: 本线程独占 COM 初始化/反初始化配对。
    let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    if hr.is_err() {
        return Err(format!("com-init-failed-0x{:08x}", hr.0));
    }
    let _com = ComGuard;

    let (tx, rx) = channel();
    let handler: IActivateAudioInterfaceCompletionHandler = ActivationHandler {
        tx: Mutex::new(Some(tx)),
    }
    .into();
    let pid = std::process::id();
    let pv = make_activation_propvariant(pid);
    // SAFETY: pv 在本作用域内存活，直到 ActivateAudioInterfaceAsync 返回；
    // riid 是 IAudioClient 的 IID；handler 为 COM 回调对象。
    unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&pv as *const _),
            &handler,
        )
    }
    .map_err(|e| format!("activate-call-failed: {e}"))?;

    let raw = match rx.recv_timeout(Duration::from_secs(3)) {
        Ok(Ok(ptr)) => ptr,
        Ok(Err(reason)) => return Err(map_activate_error(&reason)),
        Err(_) => return Err("loopback-activation-timeout".to_string()),
    };
    let ptr = NonNull::new(raw as *mut c_void).ok_or_else(|| "activate-null-interface".to_string())?;
    // SAFETY: 指针来自 GetActivateResult，所有权已由回调 forget 移交到这里。
    let unknown: windows::core::IUnknown = unsafe { windows::core::IUnknown::from_raw(ptr.as_ptr()) };
    let client: IAudioClient = unknown
        .cast()
        .map_err(|e| format!("cast-iaudioclient-failed: {e}"))?;

    // 进程回环客户端**不支持** GetMixFormat（实测 E_NOTIMPL / 0x80004001），必须自带格式；
    // 文档要求 48 kHz、32-bit float；声道数按 2 申请（回环混音固定立体声）。
    let rate: u32 = REF_SAMPLE_RATE;
    let channels: u16 = 2;
    let bits: u16 = 32;
    let wfx = WAVEFORMATEX {
        wFormatTag: 3, // WAVE_FORMAT_IEEE_FLOAT
        nChannels: channels,
        nSamplesPerSec: rate,
        nAvgBytesPerSec: rate * channels as u32 * 4,
        nBlockAlign: channels * 4,
        wBitsPerSample: bits,
        cbSize: 0,
    };

    let event: HANDLE = unsafe { CreateEventW(None, false, false, None) }
        .map_err(|e| format!("create-event-failed: {e}"))?;

    let init = unsafe {
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
            2_000_000, // 200 ms 缓冲
            0,
            &wfx,
            None,
        )
    };
    if let Err(e) = init {
        unsafe {
            let _ = CloseHandle(event);
        }
        return Err(classify_init_error(&e));
    }
    unsafe { client.SetEventHandle(event) }.map_err(|e| {
        format!("set-event-handle-failed: {e}")
    })?;
    let capture: IAudioCaptureClient = unsafe { client.GetService() }
        .map_err(|e| format!("get-capture-client-failed: {e}"))?;
    unsafe { client.Start() }.map_err(|e| format!("loopback-start-failed: {e}"))?;

    let device_name = "VAD\\Process_Loopback".to_string();
    // ready 之后的状态先保持「未健康」，等攒够 1 s 再翻。
    aec_ref::set_snapshot(AecRefSnapshot {
        source: AecRefSource::ProcessLoopback,
        reason: REASON_LOOPBACK_STARTING.to_string(),
        loopback_device: Some(device_name.clone()),
        device_type: None,
        render_mix_ok: false,
        foreign_audio: false,
        degraded: false,
    });
    let _ = ready_tx.send(Ok((device_name, rate, channels)));

    let mut resampler = SincResampler::new(rate, REF_SAMPLE_RATE);
    let mut mono: Vec<f32> = Vec::new();
    let mut window_start = Instant::now();
    let mut window_energy = 0.0f64;
    let mut window_samples = 0u64;

    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        // SAFETY: 事件句柄在作用域内有效；50 ms 超时用于周期性检查停止位。
        unsafe { WaitForSingleObject(event, 50) };
        loop {
            // SAFETY: 无出参；拿不到大小按 0 处理。
            let next = unsafe { capture.GetNextPacketSize() }.unwrap_or(0);
            if next == 0 {
                break;
            }
            let mut data: *mut u8 = core::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            // H1：QPC 位置 = 该包首个样本被硬件播放的时刻（100 ns 单位，设备/系统 QPC 时钟，
            // 与 cpal `StreamInstant` 同源），作为 t_render；读不到（0）时不臆造时间戳。
            let mut _device_pos = 0u64;
            let mut qpc_pos = 0u64;
            let got = unsafe {
                capture.GetBuffer(
                    &mut data,
                    &mut frames,
                    &mut flags,
                    Some(&mut _device_pos as *mut u64),
                    Some(&mut qpc_pos as *mut u64),
                )
            };
            if got.is_err() {
                let _ = ready_tx.send(Err("loopback-get-buffer-failed".to_string()));
                break;
            }
            if frames > 0 {
                note_ref_packet(frames, rate);
                mono.clear();
                let silent = (flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32) != 0 || data.is_null();
                let ch = channels as usize;
                if silent {
                    mono.resize(frames as usize, 0.0);
                } else if bits == 32 {
                    // f32 交错
                    let samples = unsafe {
                        core::slice::from_raw_parts(data as *const f32, frames as usize * ch)
                    };
                    if ch == 1 {
                        mono.extend_from_slice(samples);
                    } else {
                        mono.extend(
                            samples
                                .chunks_exact(ch)
                                .map(|c| c.iter().copied().sum::<f32>() / ch as f32),
                        );
                    }
                } else if bits == 16 {
                    let samples = unsafe {
                        core::slice::from_raw_parts(data as *const i16, frames as usize * ch)
                    };
                    if ch == 1 {
                        mono.extend(samples.iter().map(|s| *s as f32 / 32768.0));
                    } else {
                        mono.extend(samples.chunks_exact(ch).map(|c| {
                            c.iter().map(|s| *s as f32 / 32768.0).sum::<f32>() / ch as f32
                        }));
                    }
                } else {
                    // 未知位深：按静音处理而不是崩，reason 由健康窗口报 format-unsupported。
                    mono.resize(frames as usize, 0.0);
                }
                let out = resampler.push(&mono);
                if !out.is_empty() {
                    // H1：把该包首个样本的渲染 QPC（100ns）带给时基/采集侧算 stream delay。
                    ring.push_with_time(&out, if qpc_pos > 0 { Some(qpc_pos) } else { None });
                    window_samples += out.len() as u64;
                    window_energy += out.iter().map(|v| (*v as f64) * (*v as f64)).sum::<f64>();
                }
            }
            let _ = unsafe { capture.ReleaseBuffer(frames) };

            if window_start.elapsed() >= Duration::from_secs(1) {
                let expected = REF_SAMPLE_RATE as f64 * window_start.elapsed().as_secs_f64();
                let filled_ratio = ((window_samples as f64) / expected).min(1.0) as f32;
                let energy_dbfs = if window_samples == 0 {
                    -120.0
                } else {
                    let rms = (window_energy / window_samples as f64).sqrt();
                    (20.0 * rms.max(1e-12).log10()) as f32
                };
                // M2 没有播放层状态，保守认为「本进程在播」（不误报 foreignAudio）；
                // M3 接入播放层后改为真实判定（矩阵 foreign 格标 not-covered 即由此而来）。
                let health = evaluate_health(energy_dbfs, filled_ratio, true);
                aec_ref::set_snapshot(AecRefSnapshot {
                    source: AecRefSource::ProcessLoopback,
                    device_type: None,
                    reason: health.reason.to_string(),
                    loopback_device: Some("VAD\\Process_Loopback".to_string()),
                    render_mix_ok: health.render_mix_ok,
                    foreign_audio: health.foreign_audio,
                    degraded: false,
                });
                window_start = Instant::now();
                window_energy = 0.0;
                window_samples = 0;
            }
        }
    }

    let _ = unsafe { client.Stop() };
    unsafe {
        let _ = CloseHandle(event);
    }
    // 断开后如实报停止原因，避免 status 停在「健康」骗调用方。
    aec_ref::set_snapshot(AecRefSnapshot::off("capture-stopped"));
    Ok(())
}

/// `GetActivateResult` 的 HRESULT → 可解释 reason。
fn map_activate_error(reason: &str) -> String {
    if reason.contains("activate-hresult") {
        if reason.contains("80070005") {
            return aec_ref::REASON_PROCESS_TREE_UNSUPPORTED.to_string();
        }
        return format!("loopback-activate-failed({reason})");
    }
    reason.to_string()
}

/// `IAudioClient::Initialize` 失败分类：设备被独占 → 明确 reason。
fn classify_init_error(e: &windows::core::Error) -> String {
    let code = e.code().0 as u32;
    match code {
        // AUDCLNT_E_DEVICE_IN_USE
        0x8889_000A => REASON_LOOPBACK_OPEN_FAILED_EXCLUSIVE.to_string(),
        // AUDCLNT_E_UNSUPPORTED_FORMAT
        0x8889_0008 => REASON_LOOPBACK_FORMAT_UNSUPPORTED.to_string(),
        _ => format!("loopback-open-failed-0x{code:08x}"),
    }
}

/// 包到达直方图：bucket 索引 = 包时长（ms，向上取整，封顶 BURST_HIST_BUCKETS-1），值 = 包数。
/// M2-3 真机 profile 用：p50/p95/p99 决定 lag 初值、判断抖动是否在容忍范围。
pub const BURST_HIST_BUCKETS: usize = 301;
static REF_BURST_HIST: [AtomicU32; BURST_HIST_BUCKETS] =
    [const { AtomicU32::new(0) }; BURST_HIST_BUCKETS];
static REF_BURST_PACKETS: AtomicU64 = AtomicU64::new(0);

/// 记录一个回环包的到达（线程安全；只做采样，不需要精确一致）。
pub fn note_ref_packet(frames: u32, rate: u32) {
    if rate == 0 {
        return;
    }
    let ms = (frames as u64 * 1000).div_ceil(rate as u64) as usize;
    REF_BURST_HIST[ms.min(BURST_HIST_BUCKETS - 1)].fetch_add(1, Ordering::Relaxed);
    REF_BURST_PACKETS.fetch_add(1, Ordering::Relaxed);
}

/// 读直方图：(总包数, 各 ms 桶包数)。
pub fn ref_burst_histogram() -> (u64, Vec<u32>) {
    let total = REF_BURST_PACKETS.load(Ordering::Relaxed);
    (total, REF_BURST_HIST.iter().map(|b| b.load(Ordering::Relaxed)).collect())
}

/// 从直方图算分位包时长（ms）；空直方图返回 0。
pub fn burst_percentile_ms(buckets: &[u32], p: f64) -> u32 {
    let total: u64 = buckets.iter().map(|b| *b as u64).sum();
    if total == 0 {
        return 0;
    }
    let target = ((total as f64 - 1.0) * p).round() as u64;
    let mut acc = 0u64;
    for (ms, count) in buckets.iter().enumerate() {
        acc += *count as u64;
        if acc > target {
            return ms as u32;
        }
    }
    (buckets.len() - 1) as u32
}
/// COM 反初始化守卫（保证线程异常路径也配对）。
struct ComGuard;

impl Drop for ComGuard {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

// ---- 本模块内补齐的 reason 常量与健康判定（aec_ref.rs 的 M2-1 骨架只给了 off/invalid-env）----
/// 激活已发起但还没拿到首个健康窗口。
pub const REASON_LOOPBACK_STARTING: &str = "loopback-starting";
/// 独占模式（AUDCLNT_STREAMFLAGS_LOOPBACK 之外的独占路径）打开失败。
pub const REASON_LOOPBACK_OPEN_FAILED_EXCLUSIVE: &str = "loopback-open-failed-exclusive";
/// 混音格式不是 16/32 位单/多声道可解释格式。
pub const REASON_LOOPBACK_FORMAT_UNSUPPORTED: &str = "loopback-format-unsupported";
/// 参考能量低于此值视为「本进程没在播」，用于 renderMixOk 判定。
const HEALTH_MIN_DBFS: f32 = -75.0;
/// 填充率低于此值视为参考流断续。
const HEALTH_MIN_FILLED: f32 = 0.5;

/// 健康判定结果（与 `nae_aec_ref_status()` 的字段一一对应）。
pub struct Health {
    pub reason: &'static str,
    pub render_mix_ok: bool,
    pub foreign_audio: bool,
}

/// 由能量/填充率/是否在播推导健康状态；`reason` 为空串 = 健康。
pub fn evaluate_health(energy_dbfs: f32, filled_ratio: f32, playing: bool) -> Health {
    if filled_ratio < HEALTH_MIN_FILLED {
        // 参考流本身断续时优先报 stale-reference，让上层知道不是本端算法问题。
        return Health { reason: "stale-reference", render_mix_ok: false, foreign_audio: false };
    }
    if !playing || energy_dbfs <= HEALTH_MIN_DBFS {
        // 本进程没在播：回环流合法但无内容，不算故障（renderMixOk=false 但 reason 非空）。
        return Health { reason: REASON_LOOPBACK_STARTING, render_mix_ok: false, foreign_audio: false };
    }
    Health { reason: "", render_mix_ok: true, foreign_audio: false }
}

/// 采集线程句柄：`stop()` 置位后 join，保证 COM 线程在调用方返回前结束。
pub struct AecRefHandle {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
    device_name: String,
    device_rate: u32,
    device_channels: u16,
}

impl AecRefHandle {
    /// 供其它参考源模块（端点回环）构造句柄：字段私有，只能走这里。
    pub(crate) fn new(
        stop: Arc<AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
        device_name: String,
        device_rate: u32,
        device_channels: u16,
    ) -> Self {
        Self {
            stop,
            thread,
            device_name,
            device_rate,
            device_channels,
        }
    }

    /// 设备名（调试/状态展示用）。
    pub fn device_name(&self) -> &str {
        &self.device_name
    }
    /// 设备混音采样率。
    pub fn device_rate(&self) -> u32 {
        self.device_rate
    }
    /// 设备混音声道数。
    pub fn device_channels(&self) -> u16 {
        self.device_channels
    }
    /// 请求停止并等待线程退出（幂等）。
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for AecRefHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

// ---- M2-3：参考通路生命周期（进程内单例）----
//
// 采集线程只允许起一条：重复开回环会两条线程抢同一个 ring、refFrames 翻倍。
// shutdown() 取走句柄后 Drop 停线程（AecRefHandle::stop 幂等）。
static REF_LIFECYCLE: std::sync::Mutex<Option<(RefRing, AecRefHandle)>> =
    std::sync::Mutex::new(None);

/// 确保参考通路已启动，返回共享参考 ring（失败返回 None，调用方按「无参考」降级）。
pub fn ensure_started() -> Option<RefRing> {
    if let Some(reason) = injected_failure("process-loopback") {
        // 失败注入：写快照 + 记 attempts 后返回 None，走与真实失败相同的降级路径。
        let snap = process_loopback_failed(&reason, 0);
        aec_ref::set_snapshot(snap);
        return None;
    }
    let mut guard = REF_LIFECYCLE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((ring, _)) = guard.as_ref() {
        return Some(ring.clone());
    }
    let ring: RefRing = std::sync::Arc::new(SharedRing::with_default_capacity());
    match start_capture(ring) {
        Ok((ring, handle)) => {
            *guard = Some((ring.clone(), handle));
            Some(ring)
        }
        Err(snap) => {
            // 起不来时把原因写进快照：naeAecRefStatus() 因此永远可解释。
            aec_ref::set_snapshot(snap);
            None
        }
    }
}

/// 停止并回收参考通路（幂等）。采集停止后 reason="capture-stopped"。
pub fn shutdown() {
    let taken = REF_LIFECYCLE
        .lock()
        .ok()
        .and_then(|mut guard| guard.take());
    drop(taken);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// CP2 冒烟：真起一次 WASAPI 进程树回环激活并确认有帧到达。
    ///
    /// 默认不跑（需要真实音频引擎，CI 上不允许），用
    /// `RRT_NAE_WASAPI_TEST=1 cargo test --lib nae::aec_ref_win -- --nocapture` 触发。
    #[test]
    fn loopback_activation_delivers_frames() {
        if std::env::var("RRT_NAE_WASAPI_TEST").as_deref() != Ok("1") {
            eprintln!("skip: set RRT_NAE_WASAPI_TEST=1");
            return;
        }
        let ring: RefRing = std::sync::Arc::new(SharedRing::with_default_capacity());
        let (_ring, mut handle) = start_capture(std::sync::Arc::clone(&ring))
            .unwrap_or_else(|snap| panic!("activation failed: reason={} device={:?}", snap.reason, snap.loopback_device));
        let mut last = 0usize;
        let mut grew = 0;
        for _ in 0..40 {
            std::thread::sleep(Duration::from_millis(50));
            let now = ring.len_samples();
            if now > last { grew += 1; last = now; }
        }
        handle.stop();
        let (total, buckets) = ref_burst_histogram();
        eprintln!(
            "cp2: packets={total} p50={}ms p95={}ms p99={}ms",
            burst_percentile_ms(&buckets, 0.50),
            burst_percentile_ms(&buckets, 0.95),
            burst_percentile_ms(&buckets, 0.99)
        );
        let snap = aec_ref::snapshot();
        eprintln!(
            "cp2: frames={last} grow_ticks={grew}/40 reason={:?} render_mix_ok={:?}",
            snap.as_ref().map(|s| s.reason.clone()).unwrap_or_default(),
            snap.as_ref().map(|s| s.render_mix_ok).unwrap_or(false)
        );
        assert!(last > 0, "no reference frames arrived within 2s");
    }
}
