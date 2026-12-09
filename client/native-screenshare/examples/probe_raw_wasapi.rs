//! DES-20261112-01 证据探针A（终局判别）：CABLE Output 捕获 pin 裸 WASAPI Initialize 组合矩阵。
//!
//! 结论（2026-11-12 实测）：SHARED × {EVENTCALLBACK, 无标志} × {200ms, 0ms} ×
//! {GetMixFormat（F32 EXTENSIBLE）, 自构 PCM16} 共 8 组合——网易阵列 endpoint[0]
//! 全 OK，CABLE Output endpoint[1] 全 FAIL 0x88890008（AUDCLNT_E_UNSUPPORTED_FORMAT）。
//! 即 VB-CABLE 捕获 pin 对 shared-mode `Initialize` **整体拒绝**（与格式、flags、
//! duration 均无关），方案 A（换采样格式重开）在 VB-CABLE 上不可行；cpal 的
//! `IsFormatSupported` 探测结果（supported_input_configs 列出 6 种格式）与 pin
//! 实际可创建性不一致。证据探针B（probe_cable_extensible）用 EXTENSIBLE 变体
//! （f32/pcm16/pcm32/pcm24/44100Hz）进一步确认同一结论。
//!
//! 用法：`cargo build --release --example probe_raw_wasapi && target/release/examples/probe_raw_wasapi.exe`
use windows::Win32::Media::Audio::{
    eCapture, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, WAVEFORMATEX,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
};

fn init_com() {
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
}

fn capture_endpoints() -> windows::core::Result<windows::Win32::Media::Audio::IMMDeviceCollection> {
    unsafe {
        let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
        en.EnumAudioEndpoints(eCapture, windows::Win32::Media::Audio::DEVICE_STATE_ACTIVE)
    }
}

fn pwstr(p: *const u16) -> String {
    unsafe {
        let mut len = 0usize;
        while *p.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
    }
}

/// 对全部 active 捕获端点各做一次 `Initialize`（每用例全新 Activate，client 只能初始化一次）。
unsafe fn try_init(tag: &str, flags: u32, duration_hns: i64, fmt: *const WAVEFORMATEX) {
    let col = capture_endpoints().unwrap();
    let n = col.GetCount().unwrap();
    for i in 0..n {
        let d = col.Item(i).unwrap();
        let client: IAudioClient = d.Activate(CLSCTX_ALL, None).unwrap();
        let hr = client.Initialize(AUDCLNT_SHAREMODE_SHARED, flags, duration_hns, 0, fmt, None);
        match &hr {
            Ok(()) => println!("  {tag} endpoint[{i}]: OK"),
            Err(e) => println!("  {tag} endpoint[{i}]: FAIL 0x{:08x}", e.code().0 as u32),
        }
    }
}

fn main() {
    init_com();
    unsafe {
        let col = capture_endpoints().unwrap();
        let n = col.GetCount().unwrap();
        println!("capture endpoints: {n}");
        for i in 0..n {
            let d = col.Item(i).unwrap();
            let id = d.GetId().map(|p| pwstr(p.0)).unwrap_or_default();
            println!("endpoint[{i}] id={}", &id[..id.len().min(48)]);
        }
        // GetMixFormat（引擎 mix：48000/2ch/F32-EXTENSIBLE）。
        let d0 = col.Item(0).unwrap();
        let c0: IAudioClient = d0.Activate(CLSCTX_ALL, None).unwrap();
        let mix = c0.GetMixFormat().unwrap();
        let (tag_v, bits_v, rate_v, ch_v) = (
            (*mix).wFormatTag,
            (*mix).wBitsPerSample,
            (*mix).nSamplesPerSec,
            (*mix).nChannels,
        );
        println!("mix format: tag=0x{tag_v:x} bits={bits_v} rate={rate_v} ch={ch_v}");

        // Case A：EVENTCALLBACK + 200ms + mix format（cpal 同参）。
        try_init("A ev+200ms+mix", AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 2_000_000, mix);
        // Case B：无标志 + 200ms + mix format。
        try_init("B noflag+200ms+mix", 0, 2_000_000, mix);
        // Case C：EVENTCALLBACK + 0ms + mix format。
        try_init("C ev+0ms+mix", AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 0, mix);
        // Case D：EVENTCALLBACK + 200ms + 自构 PCM16/48000/2ch（旧式 WAVE_FORMAT_PCM）。
        let pcm16 = WAVEFORMATEX {
            wFormatTag: 1, // WAVE_FORMAT_PCM
            nChannels: 2,
            nSamplesPerSec: 48000,
            nAvgBytesPerSec: 48000 * 2 * 2,
            nBlockAlign: 4,
            wBitsPerSample: 16,
            cbSize: 0,
        };
        try_init("D ev+200ms+pcm16", AUDCLNT_STREAMFLAGS_EVENTCALLBACK, 2_000_000, &pcm16);
        CoTaskMemFree(Some(mix as *const core::ffi::c_void));
    }
}
