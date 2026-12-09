//! 去除本应用声音（DES-2026-0816）：WASAPI Process Loopback 采集系统混音，
//! 在采集源头排除本进程（RidgeRiceTalk）播放的频道语音，重采样为 48kHz 立体声
//! i16、切 10ms（480 帧/声道）PCM 帧供 LiveKit `NativeAudioSource.capture_frame` 发布。
//!
//! 对齐 Discord/KOOK/Oopz：采集时即排除本进程音频（`PROCESS_LOOPBACK_MODE_EXCLUDE_
//! TARGET_PROCESS_TREE`），而非采集后算法减除。要求 Windows 10 build 20348+ / Win11。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use ffmpeg_sys_next as ff;
use napi_derive::napi;
use windows::core::{implement, IUnknown, Interface, Ref, HRESULT};
use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation,
    IActivateAudioInterfaceCompletionHandler, IActivateAudioInterfaceCompletionHandler_Impl,
    IAudioCaptureClient, IAudioClient, AUDCLNT_SHAREMODE_SHARED,
    AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
    AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_LOOPBACK, WAVEFORMATEX,
};
use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};

const VT_BLOB: u16 = 65;
/// 发布侧目标格式：48kHz 立体声 i16，10ms = 480 帧/声道。
pub const OUT_SAMPLE_RATE: u32 = 48000;
pub const OUT_CHANNELS: u32 = 2;
pub const FRAMES_PER_10MS: usize = (OUT_SAMPLE_RATE / 100) as usize;

static AUD_RUNNING: AtomicBool = AtomicBool::new(false);
static AUD_STOP: AtomicBool = AtomicBool::new(false);
static AUD_FRAMES: AtomicU64 = AtomicU64::new(0);
static AUD_LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
static AUD_THREAD: Mutex<Option<std::thread::JoinHandle<()>>> = Mutex::new(None);
/// 10ms PCM 帧队列（采集线程生产 → 发布线程消费）。
static AUD_QUEUE: Mutex<Option<std::sync::mpsc::Sender<Vec<i16>>>> = Mutex::new(None);
static AUD_RECEIVER: Mutex<Option<std::sync::mpsc::Receiver<Vec<i16>>>> = Mutex::new(None);

#[napi(object)]
pub struct AudioCaptureStats {
    pub running: bool,
    pub frames: u32,
    pub last_error: Option<String>,
}

#[napi]
pub fn audio_capture_stats() -> AudioCaptureStats {
    AudioCaptureStats {
        running: AUD_RUNNING.load(Ordering::Relaxed),
        frames: AUD_FRAMES.load(Ordering::Relaxed) as u32,
        last_error: AUD_LAST_ERROR.lock().unwrap().clone(),
    }
}

fn set_err(msg: String) {
    *AUD_LAST_ERROR.lock().unwrap() = Some(msg);
}

/// 注册音频帧消费者（发布线程取 10ms 帧）。
pub fn take_audio_frame() -> Option<Vec<i16>> {
    AUD_RECEIVER.lock().unwrap().as_ref()?.try_recv().ok()
}

/// COM 激活完成回调：把激活出的 IAudioClient 送回等待线程。
/// 结果用 channel 传回（单一路径，避免对 async operation 重复 GetActivateResult）。
#[implement(IActivateAudioInterfaceCompletionHandler)]
struct ActivateHandler {
    tx: Mutex<Option<std::sync::mpsc::Sender<windows::core::Result<IUnknown>>>>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for ActivateHandler_Impl {
    fn ActivateCompleted(
        &self,
        activateoperation: Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows::core::Result<()> {
        let res = (|| {
            let op = activateoperation.ok()?;
            let mut hr = HRESULT(0);
            let mut unk: Option<IUnknown> = None;
            unsafe { op.GetActivateResult(&mut hr, &mut unk as *mut Option<IUnknown> as *mut _) }?;
            hr.ok()?;
            unk.ok_or_else(|| windows::core::Error::from(HRESULT(-1)))
        })();
        if let Some(tx) = self.tx.lock().unwrap().take() {
            let _ = tx.send(res);
        }
        Ok(())
    }
}

/// 启动共享音频采集。exclude_self=true 时排除本进程音频（去除本应用声音）。
/// 采集线程把 10ms PCM 帧推入内部队列，由 publish 侧 capture_frame 消费。
#[napi]
pub fn start_audio_capture(exclude_self: bool) -> bool {
    stop_audio_capture();
    AUD_STOP.store(false, Ordering::Relaxed);
    AUD_FRAMES.store(0, Ordering::Relaxed);
    *AUD_LAST_ERROR.lock().unwrap() = None;

    let (tx, rx) = std::sync::mpsc::channel::<Vec<i16>>();
    *AUD_QUEUE.lock().unwrap() = Some(tx);
    *AUD_RECEIVER.lock().unwrap() = Some(rx);

    let handle = std::thread::spawn(move || capture_loop(exclude_self));
    *AUD_THREAD.lock().unwrap() = Some(handle);
    true
}

#[napi]
pub fn stop_audio_capture() {
    AUD_STOP.store(true, Ordering::Relaxed);
    if let Some(t) = AUD_THREAD.lock().unwrap().take() {
        let _ = t.join();
    }
    AUD_QUEUE.lock().unwrap().take();
    AUD_RECEIVER.lock().unwrap().take();
    AUD_RUNNING.store(false, Ordering::Relaxed);
}

/// 采集主循环（独立线程）。
fn capture_loop(exclude_self: bool) {
    unsafe { let _ = CoInitializeEx(None, COINIT_MULTITHREADED); }
    if let Err(e) = run_capture(exclude_self) {
        set_err(format!("capture: {e}"));
    }
    AUD_RUNNING.store(false, Ordering::Relaxed);
}

fn run_capture(exclude_self: bool) -> Result<(), String> {
    unsafe {
        // 1. 构造 Process Loopback 激活参数（排除/包含本进程树）
        let pid = std::process::id();
        let mut params = AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            ..Default::default()
        };
        params.Anonymous.ProcessLoopbackParams = AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
            TargetProcessId: pid,
            ProcessLoopbackMode: if exclude_self {
                PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
            } else {
                PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
            },
        };

        // 2. 打包成 VT_BLOB PROPVARIANT
        let params_bytes = std::slice::from_raw_parts(
            &params as *const _ as *const u8,
            std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>(),
        );
        let prop = make_blob_propvariant(params_bytes);

        // 3. 异步激活 VAD\Process_Loopback → IAudioClient（经 channel 取回结果）
        let (tx, rx) = std::sync::mpsc::channel::<windows::core::Result<IUnknown>>();
        let handler: IActivateAudioInterfaceCompletionHandler = ActivateHandler {
            tx: Mutex::new(Some(tx)),
        }
        .into();
        let _op = ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&prop as *const _ as *const _),
            &handler,
        )
        .map_err(|e| format!("ActivateAudioInterfaceAsync: {e}（系统需 Win10 20348+/Win11）"))?;
        let unk = rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .map_err(|_| "activate timeout".to_string())?
            .map_err(|e| format!("activate hr: {e}"))?;
        let client: IAudioClient = unk.cast::<IAudioClient>().map_err(|e| format!("cast IAudioClient: {e}"))?;

        // 4. 初始化：Process Loopback 虚拟客户端 GetMixFormat/IsFormatSupported 返回 E_NOTIMPL。
        // 微软官方示例：必须用 LOOPBACK|EVENTCALLBACK|AUTOCONVERTPCM，16-bit PCM 立体声。
        // （Process Loopback 专属要求——缺 LOOPBACK flag 会报 AUDCLNT_E_INVALID_STREAM_FLAG。）
        let fmt = WAVEFORMATEX {
            wFormatTag: 1, // WAVE_FORMAT_PCM
            nChannels: OUT_CHANNELS as u16,
            nSamplesPerSec: OUT_SAMPLE_RATE,
            nAvgBytesPerSec: OUT_SAMPLE_RATE * OUT_CHANNELS * 2,
            nBlockAlign: (OUT_CHANNELS * 2) as u16,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        let in_rate = fmt.nSamplesPerSec;
        let in_ch = fmt.nChannels as u32;
        let in_tag = fmt.wFormatTag;
        let init_flags = AUDCLNT_STREAMFLAGS_LOOPBACK
            | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
            | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
        client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                init_flags,
                0,
                0,
                &fmt,
                None,
            )
            .map_err(|e| {
                let (fb, fc) = (fmt.wBitsPerSample, fmt.cbSize);
                format!(
                    "Initialize: {e} fmt={}ch/{}Hz/tag{}/bits{}/cb{} flags={}",
                    in_ch, in_rate, in_tag, fb, fc, init_flags
                )
            })?;
        let cap_event = CreateEventW(None, false, false, None).map_err(|e| format!("cap event: {e}"))?;
        client.SetEventHandle(cap_event).map_err(|e| format!("SetEventHandle: {e}"))?;
        let capture: IAudioCaptureClient = client.GetService().map_err(|e| format!("GetService: {e}"))?;

        // 5. 重采样上下文：WASAPI PCM(i16 交错) → 48k 立体声 i16
        let resampler = Resampler::new(in_rate, in_ch, in_tag)?;

        client.Start().map_err(|e| format!("Start: {e}"))?;
        AUD_RUNNING.store(true, Ordering::Relaxed);

        // 6. 采集循环：事件触发 → 读包 → 重采样 → 切 10ms 帧入队
        let mut leftover: Vec<i16> = Vec::new();
        let mut resampler = resampler;
        while !AUD_STOP.load(Ordering::Relaxed) {
            if WaitForSingleObject(cap_event, 1000) != WAIT_OBJECT_0 {
                continue;
            }
            loop {
                let packet = capture.GetNextPacketSize().map_err(|e| format!("GetNextPacketSize: {e}"))?;
                if packet == 0 {
                    break;
                }
                let mut data: *mut u8 = std::ptr::null_mut();
                let mut frames: u32 = 0;
                let mut flags: u32 = 0;
                capture
                    .GetBuffer(&mut data, &mut frames, &mut flags, None, None)
                    .map_err(|e| format!("GetBuffer: {e}"))?;
                let pcm = resampler.convert(data, frames);
                capture.ReleaseBuffer(frames).map_err(|e| format!("ReleaseBuffer: {e}"))?;
                leftover.extend_from_slice(&pcm);
                // 切成 10ms 帧（480*2 采样）入队
                let frame_len = FRAMES_PER_10MS * OUT_CHANNELS as usize;
                while leftover.len() >= frame_len {
                    let chunk: Vec<i16> = leftover.drain(..frame_len).collect();
                    if let Some(tx) = AUD_QUEUE.lock().unwrap().as_ref() {
                        let _ = tx.send(chunk);
                        AUD_FRAMES.fetch_add(1, Ordering::Relaxed);
                    }
                }
            }
        }
        let _ = client.Stop();
        let _ = CloseHandle(cap_event);
        Ok(())
    }
}

/// 构造 VT_BLOB PROPVARIANT（携带 AUDIOCLIENT_ACTIVATION_PARAMS）。
fn make_blob_propvariant(data: &[u8]) -> windows::Win32::System::Com::StructuredStorage::PROPVARIANT {
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    // PROPVARIANT 布局：vt(u16)@0 + reserved(6B) + blob{cbSize(u32), pBlobData(ptr)}@8
    let mut raw = [0u8; 24];
    raw[0] = (VT_BLOB & 0xff) as u8;
    raw[1] = (VT_BLOB >> 8) as u8;
    let cb = data.len() as u32;
    raw[8..12].copy_from_slice(&cb.to_le_bytes());
    let boxed = data.to_vec().into_boxed_slice();
    let ptr = Box::into_raw(boxed) as *mut u8;
    raw[16..24].copy_from_slice(&(ptr as usize).to_le_bytes());
    // 直接把字节缓冲区 transmute 为 PROPVARIANT（FFI 兼容布局）。
    let mut prop: PROPVARIANT = unsafe { std::mem::zeroed() };
    unsafe {
        std::ptr::copy_nonoverlapping(raw.as_ptr(), &mut prop as *mut _ as *mut u8, 24);
    }
    prop
}

/// WASAPI float32 交错 → 48kHz 立体声 i16 重采样器（FFmpeg swresample）。
struct Resampler {
    swr: *mut ff::SwrContext,
    in_is_float: bool,
}

impl Resampler {
    fn new(in_rate: u32, in_ch: u32, fmt_tag: u16) -> Result<Self, String> {
        // WAVE_FORMAT_IEEE_FLOAT=3，WAVE_FORMAT_EXTENSIBLE=0xFFFE（多为 float）
        let in_is_float = fmt_tag == 3 || fmt_tag == 0xFFFE;
        unsafe {
            let mut swr: *mut ff::SwrContext = std::ptr::null_mut();
            let mut out_layout: ff::AVChannelLayout = std::mem::zeroed();
            let mut in_layout: ff::AVChannelLayout = std::mem::zeroed();
            ff::av_channel_layout_default(&mut out_layout, OUT_CHANNELS as i32);
            ff::av_channel_layout_default(&mut in_layout, in_ch as i32);
            let in_fmt = if in_is_float { ff::AVSampleFormat::AV_SAMPLE_FMT_FLT } else { ff::AVSampleFormat::AV_SAMPLE_FMT_S16 };
            let ret = ff::swr_alloc_set_opts2(
                &mut swr,
                &out_layout,
                ff::AVSampleFormat::AV_SAMPLE_FMT_S16,
                OUT_SAMPLE_RATE as i32,
                &in_layout,
                in_fmt,
                in_rate as i32,
                0,
                std::ptr::null_mut(),
            );
            if ret < 0 || swr.is_null() {
                return Err(format!("swr_alloc_set_opts2 ret={ret}"));
            }
            let ret = ff::swr_init(swr);
            if ret < 0 {
                return Err(format!("swr_init ret={ret}"));
            }
            Ok(Self { swr, in_is_float })
        }
    }

    /// 把一包 WASAPI 原始数据重采样为 48k/2ch/i16 交错 PCM。
    unsafe fn convert(&mut self, data: *mut u8, frames: u32) -> Vec<i16> {
        if data.is_null() || frames == 0 {
            return Vec::new();
        }
        let bytes_per_sample_in = if self.in_is_float { 4 } else { 2 };
        let in_ptr: *const u8 = data;
        let out_capacity = ff::swr_get_out_samples(self.swr, frames as i32).max(frames as i32 * 2 + 480);
        let mut out: Vec<i16> = vec![0; (out_capacity as usize) * OUT_CHANNELS as usize];
        let out_ptr = out.as_mut_ptr() as *mut u8;
        let in_arr: [*const u8; 1] = [in_ptr];
        let out_arr: [*mut u8; 1] = [out_ptr];
        let converted = ff::swr_convert(
            self.swr,
            out_arr.as_ptr(),
            out_capacity,
            in_arr.as_ptr(),
            frames as i32,
        );
        let _ = bytes_per_sample_in;
        if converted <= 0 {
            return Vec::new();
        }
        out.truncate((converted as usize) * OUT_CHANNELS as usize);
        out
    }
}

impl Drop for Resampler {
    fn drop(&mut self) {
        unsafe {
            if !self.swr.is_null() {
                let mut s = self.swr;
                ff::swr_free(&mut s);
            }
        }
    }
}
