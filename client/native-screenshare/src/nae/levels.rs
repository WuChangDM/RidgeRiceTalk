//! NAE 下行电平表（2.2.0 P1）：总线 / 每用户 RMS + peak。
//!
//! 契约：
//! - 纯计算，不依赖 cpal/livekit，可在 `cargo test` 下验证；
//! - 窗口由调用方（混音回调）持续喂入，`take`/`take_all` 取走并**清零**，
//!   napi `naeLevels()` 以 1 Hz 拉取，得到「最近窗口」而不是全生命周期均值；
//! - 数值为线性幅度（0..1 量纲），dB 换算在展示层做，避免传输口径之争。
//!
//! 电平表只用于 UI 指示与自检（「我是不是没声音」），不参与任何音频决策。

use std::collections::HashMap;

use super::mixer::Bus;

/// 一个窗口内的电平值（线性幅度）。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct LevelValue {
    /// 均方根（线性 0..1；静音为 0）。
    pub rms: f32,
    /// 绝对值峰值（线性 0..1）。
    pub peak: f32,
    /// 窗口内样本数（0 = 该窗口无数据，展示层应显示「无信号」而非 -∞ dB）。
    pub samples: u64,
}

impl LevelValue {
    pub fn is_silent(&self) -> bool {
        self.samples == 0 || self.peak <= 1e-6
    }

    /// RMS 转 dBFS；0 返回 `-120.0`（避免 -inf 进 JSON）。
    pub fn rms_db(&self) -> f32 {
        if self.rms <= 1e-7 {
            -120.0
        } else {
            (20.0 * self.rms.log10()).max(-120.0)
        }
    }

    /// peak 转 dBFS；0 返回 `-120.0`。
    pub fn peak_db(&self) -> f32 {
        if self.peak <= 1e-7 {
            -120.0
        } else {
            (20.0 * self.peak.log10()).max(-120.0)
        }
    }
}

/// 单路电平累加器（平方和 + 峰值 + 样本数）。
#[derive(Debug, Default, Clone)]
pub struct LevelAccumulator {
    sum_sq: f64,
    peak: f32,
    samples: u64,
}

impl LevelAccumulator {
    /// 追加一段样本（按 `scale` 缩放后统计；scale=0 表示静音）。
    pub fn push_scaled(&mut self, samples: &[f32], scale: f32) {
        if samples.is_empty() {
            return;
        }
        self.samples += samples.len() as u64;
        if scale == 0.0 {
            // 静音窗口：只累计样本数，峰值保持 0。
            return;
        }
        for &s in samples {
            if !s.is_finite() {
                continue;
            }
            let v = s * scale;
            self.sum_sq += (v as f64) * (v as f64);
            let a = v.abs();
            if a > self.peak {
                self.peak = a;
            }
        }
    }

    /// 取走当前值并清零（窗口边界）。
    pub fn take(&mut self) -> LevelValue {
        let samples = self.samples;
        let value = if samples == 0 {
            LevelValue::default()
        } else {
            LevelValue {
                rms: (self.sum_sq / samples as f64).sqrt() as f32,
                peak: self.peak,
                samples,
            }
        };
        self.sum_sq = 0.0;
        self.peak = 0.0;
        self.samples = 0;
        value
    }

    /// 只读当前值（不清零；诊断用）。
    pub fn value(&self) -> LevelValue {
        if self.samples == 0 {
            LevelValue::default()
        } else {
            LevelValue {
                rms: (self.sum_sq / self.samples as f64).sqrt() as f32,
                peak: self.peak,
                samples: self.samples,
            }
        }
    }
}

/// 五总线 + 每用户的电平库。
///
/// 热点路径（混音回调）只做 `push_scaled`；`take_all` 只在 napi 拉取时调用。
/// 每用户条目在**注册轨道时**创建（`ensure_user`），回调内只查 HashMap 不插入，
/// 避免实时线程里分配。
#[derive(Debug, Default)]
pub struct LevelBank {
    buses: [LevelAccumulator; BUS_COUNT],
    users: HashMap<String, LevelAccumulator>,
}

/// 总线数量（与 [`Bus`] 对齐）。
pub const BUS_COUNT: usize = 5;

/// 一次电平快照：五总线（固定枚举序）+ 每用户。
pub type LevelsSnapshot = (Vec<(Bus, LevelValue)>, Vec<(String, LevelValue)>);

impl LevelBank {
    pub fn new() -> Self {
        Self::default()
    }

    /// 轨道注册时调用：为身份建立电平条目（重复调用幂等）。
    pub fn ensure_user(&mut self, identity: &str) {
        self.users.entry(identity.to_string()).or_default();
    }

    /// 轨道注销时调用（该身份可能还有其他轨：只在该身份无轨道时由调用方移除）。
    pub fn remove_user(&mut self, identity: &str) {
        self.users.remove(identity);
    }

    pub fn has_user(&self, identity: &str) -> bool {
        self.users.contains_key(identity)
    }

    /// 追加一段总线样本（按 scale 缩放）。
    pub fn add_bus_scaled(&mut self, bus: Bus, samples: &[f32], scale: f32) {
        self.buses[bus.index()].push_scaled(samples, scale);
    }

    /// 追加一段用户样本（按 scale 缩放）。
    pub fn add_user_scaled(&mut self, identity: &str, samples: &[f32], scale: f32) {
        if let Some(acc) = self.users.get_mut(identity) {
            acc.push_scaled(samples, scale);
        }
    }

    /// 取走总线窗口值（并清零）。
    pub fn take_buses(&mut self) -> Vec<(Bus, LevelValue)> {
        Bus::ALL
            .iter()
            .map(|b| (*b, self.buses[b.index()].take()))
            .collect()
    }

    /// 取走用户窗口值（并清零）。
    pub fn take_users(&mut self) -> Vec<(String, LevelValue)> {
        self.users
            .iter_mut()
            .map(|(k, acc)| (k.clone(), acc.take()))
            .collect()
    }

    /// 取走全部（总线 + 用户）；顺序：总线按固定枚举序，用户按 HashMap 序。
    pub fn take_all(&mut self) -> LevelsSnapshot {
        (self.take_buses(), self.take_users())
    }

    /// 清空全部累计值（保留用户条目）。
    pub fn reset(&mut self) {
        for b in self.buses.iter_mut() {
            *b = LevelAccumulator::default();
        }
        for acc in self.users.values_mut() {
            *acc = LevelAccumulator::default();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accumulator_rms_and_peak_are_exact_for_dc() {
        let mut acc = LevelAccumulator::default();
        acc.push_scaled(&[0.5f32; 480], 1.0);
        let v = acc.take();
        assert_eq!(v.samples, 480);
        assert!((v.rms - 0.5).abs() < 1e-6, "rms={}", v.rms);
        assert!((v.peak - 0.5).abs() < 1e-6);
        assert!((v.rms_db() - (-6.0206)).abs() < 0.01, "db={}", v.rms_db());
        assert!((v.peak_db() - (-6.0206)).abs() < 0.01);
    }

    #[test]
    fn take_resets_window() {
        let mut acc = LevelAccumulator::default();
        acc.push_scaled(&[1.0, -1.0], 1.0);
        let first = acc.take();
        assert_eq!(first.peak, 1.0);
        let second = acc.take();
        assert_eq!(second, LevelValue::default(), "取走后必须清零");
        assert_eq!(second.rms_db(), -120.0, "零窗口 dB 必须可序列化");
    }

    #[test]
    fn scale_applies_before_statistics() {
        let mut acc = LevelAccumulator::default();
        acc.push_scaled(&[1.0f32; 100], 0.25);
        let v = acc.take();
        assert!((v.rms - 0.25).abs() < 1e-6);
        assert!((v.peak - 0.25).abs() < 1e-6);
    }

    #[test]
    fn zero_scale_counts_samples_but_reports_silence() {
        let mut acc = LevelAccumulator::default();
        acc.push_scaled(&[0.9f32; 64], 0.0);
        let v = acc.take();
        assert_eq!(v.samples, 64);
        assert_eq!(v.peak, 0.0, "mute 后电平必须为 0，不能泄露原信号");
        assert!(v.is_silent());
    }

    #[test]
    fn non_finite_samples_do_not_poison_levels() {
        let mut acc = LevelAccumulator::default();
        acc.push_scaled(&[f32::NAN, f32::INFINITY, 0.5], 1.0);
        let v = acc.take();
        assert!(v.rms.is_finite() && v.peak.is_finite());
        assert!((v.peak - 0.5).abs() < 1e-6);
        assert_eq!(v.samples, 3, "非有限样本仍计入样本数（时间轴连续）");
    }

    #[test]
    fn bank_keeps_buses_and_users_independent() {
        let mut bank = LevelBank::new();
        bank.ensure_user("alice");
        bank.add_bus_scaled(Bus::Voice, &[0.5f32; 480], 1.0);
        bank.add_user_scaled("alice", &[0.25f32; 480], 1.0);
        let (buses, users) = bank.take_all();
        let voice = buses.iter().find(|(b, _)| *b == Bus::Voice).unwrap().1;
        let alice = users.iter().find(|(k, _)| k == "alice").unwrap().1;
        assert!((voice.rms - 0.5).abs() < 1e-6);
        assert!((alice.rms - 0.25).abs() < 1e-6);
        // 其它总线无数据
        let music = buses.iter().find(|(b, _)| *b == Bus::Music).unwrap().1;
        assert_eq!(music.samples, 0);
        // 未知用户不隐式创建
        bank.add_user_scaled("bob", &[1.0; 10], 1.0);
        assert!(!bank.has_user("bob"));
    }

    #[test]
    fn take_is_empty_after_first_read() {
        let mut bank = LevelBank::new();
        bank.ensure_user("a");
        bank.add_user_scaled("a", &[0.1f32; 10], 1.0);
        let first = bank.take_users();
        assert_eq!(first.len(), 1);
        let second = bank.take_users();
        assert_eq!(second[0].1, LevelValue::default());
    }
}
