//! DES-20261112-01 证据探针C：渲染端点 loopback 采集可行性（方案 B 前置验证）。
//!
//! 对每个输出设备调用 `build_input_stream`（cpal WASAPI 对 eRender 自动加
//! `AUDCLNT_STREAMFLAGS_LOOPBACK`，device.rs:852-857）。cpal 对 eRender 设备
//! `supported_input_configs()` 返回空（不做探测），所以用
//! `default_output_config()`（GetMixFormat）拿真实 mix 配置再开。
//!
//! 结论（2026-11-12 实测）：网易扬声器 / Realtek 扬声器 loopback 打开+播放 OK；
//! CABLE Input / CABLE In 16ch 均 FAIL E_ACCESSDENIED（0x80070005）——
//! VB-CABLE 渲染端点同样拒绝 loopback；方案 B 在本机可用载体为网易/Realtek 端点。
//!
//! 用法：`cargo build --release --example probe_loopback_open && target/release/examples/probe_loopback_open.exe`
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

fn try_open_in(device: &cpal::Device, tag: &str) {
    let cfg = match device.default_output_config() {
        Ok(c) => c,
        Err(e) => {
            println!("  [{tag}] default_output_config ERROR: {e}");
            return;
        }
    };
    println!(
        "  [{tag}] mix format: fmt={:?} rate={} ch={}",
        cfg.sample_format(),
        cfg.sample_rate(),
        cfg.channels()
    );
    let stream_cfg = cfg.config();
    let fmt = cfg.sample_format();
    let res = match fmt {
        cpal::SampleFormat::F32 => device
            .build_input_stream(
                stream_cfg,
                move |_data: &[f32], _info: &cpal::InputCallbackInfo| {},
                move |_e: cpal::Error| {},
                None,
            )
            .and_then(|s| s.play().map(|_| s)),
        cpal::SampleFormat::I16 => device
            .build_input_stream(
                stream_cfg,
                move |_data: &[i16], _info: &cpal::InputCallbackInfo| {},
                move |_e: cpal::Error| {},
                None,
            )
            .and_then(|s| s.play().map(|_| s)),
        _ => {
            println!("  [{tag}] unmapped fmt, skip");
            return;
        }
    };
    match res {
        Ok(stream) => {
            drop(stream);
            println!("  [{tag}] loopback open({fmt:?}) OK");
        }
        Err(e) => println!("  [{tag}] loopback open FAIL: {e}"),
    }
}

fn main() {
    let host = cpal::default_host();
    let devices = match host.output_devices() {
        Ok(it) => it,
        Err(e) => {
            println!("output_devices error: {e}");
            return;
        }
    };
    for d in devices {
        let name = d
            .description()
            .map(|n| n.name().to_string())
            .unwrap_or_default();
        println!("== render endpoint: {name}");
        try_open_in(&d, &name);
    }
}
