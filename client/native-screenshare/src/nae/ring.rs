//! NAE（Native Audio Engine）M1 骨架：PCM ring。
//!
//! 契约（写死，M2 不得改）：
//! - 48 kHz / 10 ms / mono = 480 个 f32 样本为一帧；
//! - 容量以**样本数**计，满时丢**最旧**样本（不是丢新）；
//! - 所有计数为样本级，`dropped_samples` / `pushed_samples` 单调递增。
//!
//! 本模块不依赖 cpal/livekit，可在无设备、无网络的 `cargo test` 下验证。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

/// 目标采样率（契约常量）
pub const NAE_SAMPLE_RATE: u32 = 48_000;
/// 帧长毫秒（契约常量）
pub const NAE_FRAME_MS: u32 = 10;

/// 一帧的样本数：48k / 10ms = 480。
pub const fn frame_samples(sample_rate: u32, frame_ms: u32) -> usize {
    ((sample_rate as u64 * frame_ms as u64) / 1000) as usize
}

/// 目标帧样本数（480）。
pub const NAE_FRAME_SAMPLES: usize = frame_samples(NAE_SAMPLE_RATE, NAE_FRAME_MS);

/// 单声道 PCM 环形缓冲。
pub struct PcmRing {
    queue: Mutex<VecDeque<f32>>,
    capacity: usize,
    pushed: AtomicU64,
    dropped: AtomicU64,
}

impl PcmRing {
    /// `capacity_samples` 是样本容量；20ms 水位 = 960 样本。
    pub fn new(capacity_samples: usize) -> Self {
        let cap = capacity_samples.max(1);
        Self {
            queue: Mutex::new(VecDeque::with_capacity(cap)),
            capacity: cap,
            pushed: AtomicU64::new(0),
            dropped: AtomicU64::new(0),
        }
    }

    /// 20ms 水位的默认构造（960 样本）。
    pub fn with_queue_ms(queue_ms: u32) -> Self {
        let samples = frame_samples(NAE_SAMPLE_RATE, queue_ms.max(1));
        Self::new(samples)
    }

    pub fn capacity(&self) -> usize {
        self.capacity
    }

    /// 推入一批采样；超出容量时丢最旧样本并计数。
    pub fn push(&self, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        self.pushed
            .fetch_add(samples.len() as u64, Ordering::Relaxed);
        let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        for &s in samples {
            if q.len() >= self.capacity {
                q.pop_front();
                self.dropped.fetch_add(1, Ordering::Relaxed);
            }
            q.push_back(s);
        }
    }

    /// 取恰好 `out.len()` 个样本；不足返回 false 且不改动队列。
    pub fn pop_exact(&self, out: &mut [f32]) -> bool {
        let mut q = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        if q.len() < out.len() {
            return false;
        }
        for slot in out.iter_mut() {
            *slot = q.pop_front().unwrap_or(0.0);
        }
        true
    }

    /// 取一个契约帧（480 样本）。
    pub fn pop_frame(&self, out: &mut [f32; NAE_FRAME_SAMPLES]) -> bool {
        self.pop_exact(out.as_mut_slice())
    }

    pub fn len(&self) -> usize {
        self.queue.lock().unwrap_or_else(|e| e.into_inner()).len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn pushed_samples(&self) -> u64 {
        self.pushed.load(Ordering::Relaxed)
    }

    pub fn dropped_samples(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }

    /// 清空（停止时调用；不清计数，便于统计口径连续）。
    pub fn clear(&self) {
        self.queue.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_samples_contract_48k_10ms_is_480() {
        assert_eq!(NAE_FRAME_SAMPLES, 480);
        assert_eq!(frame_samples(48_000, 10), 480);
        assert_eq!(frame_samples(44_100, 10), 441);
        // 20ms 水位 = 960 样本
        assert_eq!(frame_samples(NAE_SAMPLE_RATE, 20), 960);
    }

    #[test]
    fn pop_exact_requires_full_frame_without_consuming() {
        let ring = PcmRing::new(960);
        ring.push(&[0.25; 300]);
        let mut out = [0.0f32; NAE_FRAME_SAMPLES];
        assert!(!ring.pop_frame(&mut out), "不足一帧时不得消费");
        assert_eq!(ring.len(), 300);
        ring.push(&[0.5; 200]);
        assert!(ring.pop_frame(&mut out), "凑满 480 后应成功");
        assert_eq!(ring.len(), 20);
        assert_eq!(out[0], 0.25);
    }

    #[test]
    fn overflow_drops_oldest_not_newest() {
        let ring = PcmRing::new(4);
        ring.push(&[1.0, 2.0, 3.0, 4.0]);
        ring.push(&[5.0, 6.0]); // 丢 1,2
        assert_eq!(ring.len(), 4);
        assert_eq!(ring.dropped_samples(), 2);
        assert_eq!(ring.pushed_samples(), 6);
        let mut out = [0.0f32; 4];
        assert!(ring.pop_exact(&mut out));
        assert_eq!(out, [3.0, 4.0, 5.0, 6.0]);
    }

    #[test]
    fn with_queue_ms_20_is_960_samples() {
        let ring = PcmRing::with_queue_ms(20);
        assert_eq!(ring.capacity(), 960);
        // 队列应能完整容纳两帧
        ring.push(&[0.1; 960]);
        assert_eq!(ring.dropped_samples(), 0);
    }
}
