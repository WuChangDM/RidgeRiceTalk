//! NAE 上行发布纯逻辑（M1；2.2.0 P1 起线程编排移到 `session.rs`）。
//!
//! 本模块只保留可单测的节奏规划器、参数校验与 f32→i16 转换；
//! 连接、发布、下行与渲染的线程生命周期统一由 [`super::session`] 管理。
//!
//! 契约：
//! - 帧 = 48 kHz / mono / 480 样本（10 ms），进 libwebrtc 前 f32 → i16；
//! - 权威时间轴 = 样本序号（由 **调用顺序** 决定，SDK 按 capture_frame 调用
//!   时刻推进时间轴），**禁止用 SystemTime::now() 当音频时间戳**；
//! - 欠载不 sleep(10ms) 空转：等 5ms 再试，并累计 underruns（连续欠载的
//!   M2 补静音帧，M1 只统计，避免掩盖采集问题）。

use super::ring::NAE_SAMPLE_RATE;
use super::{NaeError, NaeErrorCode};


/// 连续欠载多少帧后开始补静音帧（30ms ≈ 3 帧）。
/// 补帧目的：保持 libwebrtc 时间轴连续（不靠 sleep 空转），避免接收端抖动。
pub const SILENCE_PAD_AFTER_UNDERRUNS: u32 = 3;

/// 发布节奏规划器（纯逻辑，便于单测）：决定这一 tick 是「送 PCM」还是
/// 「补静音」。**每一次 tick 都推进序号**，所以补帧不会让 seq 断档。
#[derive(Debug, Default, Clone)]
pub struct PublishPlanner {
    underrun_streak: u32,
    ticks: u64,
    silence: u64,
}

/// 一个 tick 的决策。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PublishTick {
    /// 序号（从 0 单调递增，每 tick +1，含补帧）
    pub seq: u64,
    /// true = 本 tick 送静音帧（补帧）
    pub silence: bool,
}

impl PublishPlanner {
    pub fn new() -> Self {
        Self::default()
    }

    /// 依据本 tick 是否取到 PCM 决定输出，并推进内部状态。
    pub fn tick(&mut self, has_pcm: bool) -> PublishTick {
        let seq = self.ticks;
        self.ticks += 1;
        if has_pcm {
            self.underrun_streak = 0;
            return PublishTick { seq, silence: false };
        }
        self.underrun_streak = self.underrun_streak.saturating_add(1);
        let silence = self.underrun_streak >= SILENCE_PAD_AFTER_UNDERRUNS;
        if silence {
            self.silence += 1;
        }
        PublishTick { seq, silence }
    }

    pub fn silence_frames(&self) -> u64 {
        self.silence
    }

    pub fn ticks(&self) -> u64 {
        self.ticks
    }
}

/// 发布参数（接口类型，测试无需设备/网络）。
#[derive(Debug, Clone, Copy)]
pub struct PublishOptions {
    pub sample_rate: u32,
    pub max_bitrate: u64,
    pub dtx: bool,
    pub queue_size_ms: u32,
}

impl Default for PublishOptions {
    fn default() -> Self {
        Self {
            sample_rate: NAE_SAMPLE_RATE,
            max_bitrate: 64_000,
            dtx: true,
            queue_size_ms: 20,
        }
    }
}

/// f32 → i16（clamp 到 [-1, 1]，非有限值按 0 处理）。
pub fn f32_to_i16(sample: f32) -> i16 {
    if !sample.is_finite() {
        return 0;
    }
    let clamped = sample.clamp(-1.0, 1.0);
    (clamped * i16::MAX as f32) as i16
}

/// 一帧 f32 → i16 缓冲。
pub fn f32_frame_to_i16(frame: &[f32], out: &mut Vec<i16>) {
    out.clear();
    out.extend(frame.iter().map(|s| f32_to_i16(*s)));
}

/// 校验发布参数（纯函数，便于单测与错误映射）。
pub fn validate_publish_options(opts: &PublishOptions) -> Result<(), NaeError> {
    if opts.sample_rate != NAE_SAMPLE_RATE {
        return Err(NaeError::new(
            NaeErrorCode::NotSupported,
            format!(
                "M1 仅支持 {NAE_SAMPLE_RATE} Hz 发布，收到 {}",
                opts.sample_rate
            ),
        ));
    }
    if opts.max_bitrate < 8_000 || opts.max_bitrate > 512_000 {
        return Err(NaeError::new(
            NaeErrorCode::InvalidOptions,
            format!("maxBitrate 需在 8000..512000，收到 {}", opts.max_bitrate),
        ));
    }
    if !(10..=200).contains(&opts.queue_size_ms) {
        return Err(NaeError::new(
            NaeErrorCode::InvalidOptions,
            format!("queueSizeMs 需在 10..200，收到 {}", opts.queue_size_ms),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;


    #[test]
    fn silence_padding_keeps_seq_monotonic_and_counts_frames() {
        let mut planner = PublishPlanner::new();
        // 前两 tick 有 PCM，随后连续 6 tick 欠载（第 3 个欠载 tick 起补静音），
        // 再恢复 2 tick 有 PCM，最后 3 tick 欠载
        let inputs = [true, true, false, false, false, false, false, false, true, true, false, false, false];
        let mut ticks = Vec::new();
        for has_pcm in inputs {
            ticks.push(planner.tick(has_pcm));
        }
        // 序号必须逐 tick +1（补帧也算一帧）
        for (i, t) in ticks.iter().enumerate() {
            assert_eq!(t.seq, i as u64, "seq 必须逐 tick 单调递增");
        }
        // 第 1/2 个欠载 tick 不补，第 3 个起补
        assert!(!ticks[2].silence && !ticks[3].silence, "欠载未达阈值不得补帧");
        assert!(ticks[4].silence, "连续欠载 3 帧后必须开始补静音帧");
        assert!(ticks[5].silence && ticks[6].silence && ticks[7].silence);
        // 恢复 PCM 后 streak 归零，下一轮欠载仍从 0 计
        assert!(!ticks[8].silence && !ticks[9].silence);
        assert!(!ticks[10].silence && !ticks[11].silence, "恢复后 streak 必须归零");
        assert!(ticks[12].silence);
        // 6 个欠载队列里补了 4 帧（4,5,6,7）+ 第三轮 1 帧 = 5 帧
        assert_eq!(planner.silence_frames(), 5);
        assert_eq!(planner.ticks(), inputs.len() as u64);
    }

    #[test]
    fn f32_to_i16_clamps_and_handles_non_finite() {
        assert_eq!(f32_to_i16(0.0), 0);
        assert_eq!(f32_to_i16(1.0), i16::MAX);
        assert_eq!(f32_to_i16(-1.0), -i16::MAX);
        assert_eq!(f32_to_i16(2.0), i16::MAX);
        assert_eq!(f32_to_i16(-3.0), -i16::MAX);
        assert_eq!(f32_to_i16(f32::NAN), 0);
        assert_eq!(f32_to_i16(f32::INFINITY), 0);
    }

    #[test]
    fn publish_options_validation_matches_contract() {
        let ok = PublishOptions::default();
        assert!(validate_publish_options(&ok).is_ok(), "默认参数必须合法");
        let bad_rate = PublishOptions {
            sample_rate: 44_100,
            ..ok
        };
        assert_eq!(
            validate_publish_options(&bad_rate).unwrap_err().code,
            NaeErrorCode::NotSupported
        );
        let bad_bitrate = PublishOptions {
            max_bitrate: 1000,
            ..ok
        };
        assert_eq!(
            validate_publish_options(&bad_bitrate).unwrap_err().code,
            NaeErrorCode::InvalidOptions
        );
        let bad_queue = PublishOptions {
            queue_size_ms: 500,
            ..ok
        };
        assert_eq!(
            validate_publish_options(&bad_queue).unwrap_err().code,
            NaeErrorCode::InvalidOptions
        );
    }
}
