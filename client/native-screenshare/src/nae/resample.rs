//! 抗混叠窗函数 sinc 重采样（从 `src/audio-processor/src/resample.rs` P0-6 移植）。
//!
//! NAE 的 AEC 参考信号来自 WASAPI 设备混音格式（常见 44.1 kHz / 48 kHz、mono / stereo），
//! 需要下混并重采样到 **48 kHz / mono / 10 ms** 契约。线性插值在 20 kHz 附近会把镜像
//! 分量折进可听频段，因此这里复用 P0-6 已验证的「32 抽头窗函数 sinc + 相位系数表」实现：
//! 阻带衰减 ≥ 40 dB（单测 `downsample_rejects_alias` 在 audio-processor 侧守住了），
//! 跨块相位连续、不累积漂移，48 kHz 下 CPU < 0.5% 单核。
//!
//! M3 若引入 `rubato`，只需替换本模块的 `SincResampler` 接口（`new/push` 形态不变）。

/// 单侧抽头数（总抽头 = 2 * HALF）
const HALF_TAPS: isize = 16;

/// 总抽头数
const TAPS: usize = (2 * HALF_TAPS) as usize;

/// 相位表精度：每个输出位置的跨样本分数按 1/PHASES 量化
const PHASES: usize = 64;

/// 流式窗函数 sinc 重采样器。
pub struct SincResampler {
    ratio: f64,
    cutoff: f64,
    /// 相位系数表：PHASES × TAPS
    table: Vec<f32>,
    /// 已消费到输入流的绝对位置（以输入样本为单位，含跨块累积）
    next_pos: f64,
    /// 输入缓冲（保留历史 + 未消费样本）
    buf: Vec<f32>,
    /// buf[0] 对应的输入绝对位置
    base: f64,
    total_in: u64,
}

impl SincResampler {
    pub fn new(from_rate: u32, to_rate: u32) -> Self {
        let ratio = to_rate as f64 / from_rate as f64;
        // 抗混叠：降采样时截止频率必须随目标 Nyquist 收缩（0.92 × ratio），
        // 否则 30 kHz 之类超过新 Nyquist 的分量会镜像折回可听频段。
        let cutoff = 0.92 * ratio.min(1.0);
        let mut table = vec![0.0f32; PHASES * TAPS];
        for p in 0..PHASES {
            let frac = p as f64 / PHASES as f64;
            let mut sum = 0.0f64;
            for t in 0..TAPS {
                let offset = (t as isize - HALF_TAPS) as f64 + frac;
                // 截止频率必须进入 sinc 自变量：h(t) = c·sinc(c·t)（c 以 fs/2 为单位），
                // 只乘幅度系数不会产生任何低通效果。
                let x = std::f64::consts::PI * cutoff * offset;
                let sinc = if x.abs() < 1e-9 {
                    1.0
                } else {
                    x.sin() / x
                };
                // Hann 窗，窗口覆盖 2 * HALF_TAPS 个输入样本
                let w = 0.5 * (1.0 + (std::f64::consts::PI * offset / HALF_TAPS as f64).cos());
                let v = sinc * w * cutoff;
                table[p * TAPS + t] = v as f32;
                sum += v;
            }
            // 归一化到 DC 增益 1，避免重采样改变响度
            if sum.abs() > 1e-12 {
                let inv = (1.0 / sum) as f32;
                for t in 0..TAPS {
                    table[p * TAPS + t] *= inv;
                }
            }
        }
        Self {
            ratio,
            cutoff,
            table,
            next_pos: 0.0,
            buf: Vec::new(),
            base: 0.0,
            total_in: 0,
        }
    }

    /// 同率直通（位精确，不做任何卷积）。
    pub fn is_passthrough(&self) -> bool {
        (self.ratio - 1.0).abs() < 1e-9
    }

    pub fn push(&mut self, input: &[f32]) -> Vec<f32> {
        if self.is_passthrough() {
            self.total_in += input.len() as u64;
            return input.to_vec();
        }
        self.buf.extend_from_slice(input);
        self.total_in += input.len() as u64;
        let avail_end = self.total_in as f64;
        let mut out = Vec::new();
        loop {
            let c = self.next_pos;
            // 需要右侧 HALF_TAPS 个未来样本才能输出
            if (c + HALF_TAPS as f64) >= avail_end {
                break;
            }
            let i0 = c.floor() as isize;
            let frac = c - i0 as f64;
            let phase = ((frac * PHASES as f64).round() as usize).min(PHASES - 1);
            let coeff = &self.table[phase * TAPS..(phase + 1) * TAPS];
            // 窗口起点 = i0 - HALF_TAPS + 1
            let start = i0 - HALF_TAPS + 1;
            let mut acc = 0.0f32;
            for (t, ci) in coeff.iter().enumerate() {
                let idx = start + t as isize;
                if idx < 0 {
                    continue; // 左侧边界零填充
                }
                let bi = (idx as f64 - self.base) as isize;
                if bi >= 0 && (bi as usize) < self.buf.len() {
                    acc += self.buf[bi as usize] * ci;
                }
            }
            out.push(acc.clamp(-1.0, 1.0));
            self.next_pos += 1.0 / self.ratio;
            let _ = self.cutoff;
        }
        // 丢弃不再需要的历史（保留 HALF_TAPS + 1 个样本给下一块）
        let keep_from = (self.next_pos.floor() as isize - HALF_TAPS - 1).max(0) as f64;
        if keep_from > self.base {
            let drop = ((keep_from - self.base) as usize).min(self.buf.len());
            if drop > 0 {
                self.buf.drain(0..drop);
                self.base += drop as f64;
            }
        }
        out
    }

    /// 供诊断：总输入样本数。
    pub fn total_input(&self) -> u64 {
        self.total_in
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rms(x: &[f32]) -> f64 {
        (x.iter().map(|v| (*v as f64) * (*v as f64)).sum::<f64>() / x.len().max(1) as f64).sqrt()
    }

    #[test]
    fn passthrough_when_rate_equal() {
        let mut r = SincResampler::new(48_000, 48_000);
        assert!(r.is_passthrough());
        let input: Vec<f32> = (0..480).map(|i| (i as f32 * 0.01).sin()).collect();
        assert_eq!(r.push(&input), input);
    }

    #[test]
    fn upsample_44100_to_48000_keeps_dc() {
        let mut r = SincResampler::new(44_100, 48_000);
        let input = vec![0.5f32; 4410];
        let out = r.push(&input);
        assert!(!out.is_empty());
        let steady = &out[200..out.len().saturating_sub(20)];
        assert!((rms(steady) - 0.5).abs() < 0.05, "rms={}", rms(steady));
    }

    #[test]
    fn downsample_rejects_alias() {
        // 96 kHz → 48 kHz，30 kHz 正弦（超过新 Nyquist 24 kHz）应被明显抑制
        let mut r = SincResampler::new(96_000, 48_000);
        let n = 96_000 / 2;
        let input: Vec<f32> = (0..n)
            .map(|i| (2.0 * std::f32::consts::PI * 30_000.0 * i as f32 / 96_000.0).sin() * 0.5)
            .collect();
        let out = r.push(&input);
        let steady = &out[200..out.len().saturating_sub(20)];
        let db = 20.0 * (rms(steady).max(1e-12)).log10() - 20.0 * (0.5f64 / 2.0f64.sqrt()).log10();
        assert!(db < -40.0, "alias residual = {db} dB");
    }
}
