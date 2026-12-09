//! DES-20261112-01 证据探针B：CABLE Output 捕获 pin 的 WAVEFORMATEXTENSIBLE 变体矩阵。
//!
//! 与探针A（probe_raw_wasapi）互补：pin 也许拒绝旧式 PCM tag 但接受 EXTENSIBLE？
//! 结论（2026-11-12 实测）：EXTENSIBLE × SubFormat {IEEE_FLOAT-32, PCM16, PCM32,
//! PCM32(valid24), PCM16@44100} 共 5 变体全部 FAIL 0x88890008——VB-CABLE 捕获 pin
//! 对 shared-mode Initialize 整体拒绝，方案 A（换采样格式重开）在 VB-CABLE 上不可行。
//!
//! 用法：`cargo build --release --example probe_cable_extensible && target/release/examples/probe_cable_extensible.exe`
use windows::Win32::Media::Audio::{
    eCapture, IAudioClient, IMMDeviceEnumerator, MMDeviceEnumerator,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK, WAVEFORMATEX,
    WAVEFORMATEXTENSIBLE, WAVEFORMATEXTENSIBLE_0,
};
use windows::Win32::Media::KernelStreaming::KSDATAFORMAT_SUBTYPE_PCM;
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED,
};
use windows::core::GUID;

unsafe fn extensible(sub: GUID, bits: u16, valid: u16, rate: u32, ch: u16) -> WAVEFORMATEXTENSIBLE {
    WAVEFORMATEXTENSIBLE {
        Format: WAVEFORMATEX {
            wFormatTag: 0xfffe, // WAVE_FORMAT_EXTENSIBLE
            nChannels: ch,
            nSamplesPerSec: rate,
            nAvgBytesPerSec: rate * u32::from(ch) * u32::from(bits / 8),
            nBlockAlign: ch * (bits / 8),
            wBitsPerSample: bits,
            cbSize: 22,
        },
        Samples: WAVEFORMATEXTENSIBLE_0 {
            wValidBitsPerSample: valid,
        },
        dwChannelMask: 0x3, // stereo L|R
        SubFormat: sub,
    }
}

fn main() {
    let _ = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
    unsafe {
        let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).unwrap();
        let col = en
            .EnumAudioEndpoints(eCapture, windows::Win32::Media::Audio::DEVICE_STATE_ACTIVE)
            .unwrap();
        // endpoint 顺序：[0]=麦克风阵列（网易）、[1]=CABLE Output（device_loopback.rs 枚举确认）。
        let d = col.Item(1).unwrap();
        for (tag, wfx) in [
            ("ext-f32", extensible(KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, 32, 32, 48000, 2)),
            ("ext-pcm16", extensible(KSDATAFORMAT_SUBTYPE_PCM, 16, 16, 48000, 2)),
            ("ext-pcm32", extensible(KSDATAFORMAT_SUBTYPE_PCM, 32, 32, 48000, 2)),
            ("ext-pcm24v24", extensible(KSDATAFORMAT_SUBTYPE_PCM, 32, 24, 48000, 2)),
            ("ext-pcm16-441", extensible(KSDATAFORMAT_SUBTYPE_PCM, 16, 16, 44100, 2)),
        ] {
            let client: IAudioClient = d.Activate(CLSCTX_ALL, None).unwrap();
            let hr = client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                2_000_000,
                0,
                &wfx.Format,
                None,
            );
            match &hr {
                Ok(()) => println!("{tag}: OK"),
                Err(e) => println!("{tag}: FAIL 0x{:08x}", e.code().0 as u32),
            }
        }
    }
}
