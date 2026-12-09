//! 探针D（2026-11-13）：枚举全部采集端点（含 DISABLED/UNPLUGGED），找可用的
//! 「渲染→采集」回路载体（Realtek 立体声混音 / 电话线等）。
//! 前置探针结论：VB-CABLE capture pin 不可创建（DES §6.4）、网易 mic/speaker
//! 内部不连通（l3-hybrid run4：注入有源但 voice 总线 RMS=0）。
use cpal::traits::{DeviceTrait, HostTrait};

fn main() {
    let host = cpal::default_host();
    for d in host.input_devices().into_iter().flatten() {
        let name = d.description().map(|n| n.name().to_string()).unwrap_or_default();
        let cfg = d.default_input_config().ok();
        println!("ACTIVE input: {name} cfg={cfg:?}");
    }
}
