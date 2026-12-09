//! DES-20261112-01 证据探针0：枚举所有输入设备及其支持的采样格式/配置范围。
//! 关键事实（2026-11-12 实测）：cpal `default_input_config()` 在 WASAPI 上返回
//! **引擎 mix 格式**（GetMixFormat），对 CABLE Output 虚报 fmt=F32，而 F32
//! Initialize 实际失败——静态格式门不可行，需以打开失败为信号做运行时回退
//! （capture.rs 的 f32→i16 重试即按此实现）。
use cpal::traits::{DeviceTrait, HostTrait};

fn main() {
    let host = cpal::default_host();
    let Some(default_in) = host.default_input_device() else {
        println!("no default input device");
        return;
    };
    let default_name = default_in
        .description()
        .map(|d| d.name().to_string())
        .unwrap_or_default();

    let devices = match host.input_devices() {
        Ok(it) => it,
        Err(e) => {
            println!("input_devices error: {e}");
            return;
        }
    };
    for d in devices {
        let name = d
            .description()
            .map(|n| n.name().to_string())
            .unwrap_or_default();
        println!("== device: {name}{}", if name == default_name { "  [default]" } else { "" });
        match d.default_input_config() {
            Ok(c) => println!(
                "  default_input_config: fmt={:?} rate={} ch={} buffer={:?}",
                c.sample_format(),
                c.sample_rate(),
                c.channels(),
                c.buffer_size()
            ),
            Err(e) => println!("  default_input_config ERROR: {e}"),
        }
        match d.supported_input_configs() {
            Ok(cfgs) => {
                for (i, c) in cfgs.enumerate().take(12) {
                    println!(
                        "  supported[{i}]: fmt={:?} rate={:?} ch={}",
                        c.sample_format(),
                        c.min_sample_rate()..c.max_sample_rate(),
                        c.channels(),
                    );
                }
            }
            Err(e) => println!("  supported_input_configs ERROR: {e}"),
        }
    }
}
