//! NAE 运行时统计（M1：只统计必要项，M2 再扩 P50/P95 时延）。
//!
//! 全部用原子计数，采集线程与发布线程写、napi 读，不加锁。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

use super::ring::{NAE_FRAME_MS, NAE_SAMPLE_RATE};

/// 计数器集合（线程间共享）。
pub struct NaeCounters {
    running: AtomicBool,
    connected: AtomicBool,
    frames_captured: AtomicU64,
    frames_published: AtomicU64,
    frames_dropped: AtomicU64,
    frames_silence: AtomicU64,
    stream_warnings: AtomicU64,
    last_stream_warning: Mutex<String>,
    underruns: AtomicU64,
    capture_errors: AtomicU64,
    publish_errors: AtomicU64,
    last_error: Mutex<Option<String>>,
    /// 2.2.0 W3：上行静音（只停发麦，不停会话——下行播放继续）。
    uplink_muted: AtomicBool,
}

impl Default for NaeCounters {
    fn default() -> Self {
        Self::new()
    }
}

impl NaeCounters {
    pub fn new() -> Self {
        Self {
            running: AtomicBool::new(false),
            connected: AtomicBool::new(false),
            frames_captured: AtomicU64::new(0),
            frames_published: AtomicU64::new(0),
            frames_dropped: AtomicU64::new(0),
            frames_silence: AtomicU64::new(0),
            stream_warnings: AtomicU64::new(0),
            last_stream_warning: Mutex::new(String::new()),
            underruns: AtomicU64::new(0),
            capture_errors: AtomicU64::new(0),
            publish_errors: AtomicU64::new(0),
            last_error: Mutex::new(None),
            uplink_muted: AtomicBool::new(false),
        }
    }

    /// 2.2.0 W3：静音开关（只影响上行发布的内容，采集/下行/会话保持运行）。
    pub fn set_uplink_muted(&self, v: bool) {
        self.uplink_muted.store(v, Ordering::Relaxed);
    }
    pub fn uplink_muted(&self) -> bool {
        self.uplink_muted.load(Ordering::Relaxed)
    }

    pub fn set_running(&self, v: bool) {
        self.running.store(v, Ordering::Relaxed);
    }
    pub fn running(&self) -> bool {
        self.running.load(Ordering::Relaxed)
    }
    pub fn set_connected(&self, v: bool) {
        self.connected.store(v, Ordering::Relaxed);
    }
    pub fn connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }
    pub fn bump_captured(&self) {
        self.frames_captured.fetch_add(1, Ordering::Relaxed);
    }
    pub fn bump_published(&self) {
        self.frames_published.fetch_add(1, Ordering::Relaxed);
    }
    pub fn add_dropped(&self, n: u64) {
        self.frames_dropped.fetch_add(n, Ordering::Relaxed);
    }
    /// 采集侧可恢复流告警（cpal buffer underrun/overrun）：不参与 PublishPlanner 欠载判定，
    /// 因为「设备刚起时的首帧告警」不代表发布侧欠载，混在一起会误补静音帧。
    pub fn bump_stream_warning(&self, msg: impl Into<String>) {
        self.stream_warnings.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut g) = self.last_stream_warning.lock() {
            *g = msg.into();
        }
    }

    /// 补的静音帧数（补帧也算一帧，必须累加，否则时间轴会「白送」）
    pub fn bump_silence(&self) {
        self.frames_silence.fetch_add(1, Ordering::Relaxed);
    }
    pub fn bump_underrun(&self) {
        self.underruns.fetch_add(1, Ordering::Relaxed);
    }
    pub fn bump_capture_error(&self) {
        self.capture_errors.fetch_add(1, Ordering::Relaxed);
    }
    pub fn bump_publish_error(&self) {
        self.publish_errors.fetch_add(1, Ordering::Relaxed);
    }
    pub fn set_last_error(&self, msg: impl Into<String>) {
        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(msg.into());
    }
    pub fn last_error(&self) -> Option<String> {
        self.last_error
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn snapshot(&self) -> NaeStatsSnapshot {
        NaeStatsSnapshot {
            running: self.running(),
            connected: self.connected(),
            frames_captured: self.frames_captured.load(Ordering::Relaxed),
            frames_published: self.frames_published.load(Ordering::Relaxed),
            frames_dropped: self.frames_dropped.load(Ordering::Relaxed),
            frames_silence: self.frames_silence.load(Ordering::Relaxed),
            stream_warnings: self.stream_warnings.load(Ordering::Relaxed),
            last_stream_warning: self.last_stream_warning.lock().map(|g| g.clone()).unwrap_or_default(),
            underruns: self.underruns.load(Ordering::Relaxed),
            capture_errors: self.capture_errors.load(Ordering::Relaxed),
            publish_errors: self.publish_errors.load(Ordering::Relaxed),
            last_error: self.last_error(),
            sample_rate: NAE_SAMPLE_RATE,
            frame_ms: NAE_FRAME_MS,
            channels: 1,
        }
    }
}

/// 不可变快照（供 napi 层转 object）。
#[derive(Debug, Clone)]
pub struct NaeStatsSnapshot {
    pub running: bool,
    pub connected: bool,
    pub frames_captured: u64,
    pub frames_published: u64,
    pub frames_dropped: u64,
    pub frames_silence: u64,
    /// 采集侧可恢复告警（WASAPI underrun/overrun），与 publishing 欠载分开统计
    pub stream_warnings: u64,
    pub last_stream_warning: String,
    pub underruns: u64,
    pub capture_errors: u64,
    pub publish_errors: u64,
    pub last_error: Option<String>,
    pub sample_rate: u32,
    pub frame_ms: u32,
    pub channels: u32,
}

#[cfg(test)]
mod tests {
    use super::*;


    /// 采集侧可恢复告警必须独立计数：不得污染 underruns（发布侧欠载，驱动补静音帧）
    /// 与 capture_errors / lastError（真实故障）。
    #[test]
    fn stream_warning_does_not_pollute_underruns_or_errors() {
        let c = NaeCounters::new();
        c.bump_stream_warning("A buffer underrun or overrun occurred.");
        c.bump_stream_warning("A buffer underrun or overrun occurred.");
        let snap = c.snapshot();
        assert_eq!(snap.stream_warnings, 2);
        assert_eq!(snap.underruns, 0, "采集侧告警不得计入发布侧欠载");
        assert_eq!(snap.capture_errors, 0, "可恢复告警不算采集失败");
        assert_eq!(snap.last_error, None, "可恢复告警不得占用 lastError");
        assert!(snap.last_stream_warning.contains("underrun"));
        // 真实故障仍走错误通道
        c.bump_capture_error();
        c.set_last_error("NAE_NO_DEVICE: 设备已拔出");
        let snap2 = c.snapshot();
        assert_eq!(snap2.capture_errors, 1);
        assert_eq!(snap2.last_error.as_deref(), Some("NAE_NO_DEVICE: 设备已拔出"));
        assert_eq!(snap2.stream_warnings, 2, "错误事件不影响告警计数");
    }

    #[test]
    fn counters_accumulate_and_snapshot_is_independent() {
        let c = NaeCounters::new();
        c.set_running(true);
        c.bump_captured();
        c.bump_captured();
        c.bump_published();
        c.add_dropped(3);
        c.bump_underrun();
        c.set_last_error("NAE_CONNECT_FAILED: boom");
        let snap = c.snapshot();
        assert!(snap.running && !snap.connected);
        assert_eq!(snap.frames_captured, 2);
        assert_eq!(snap.frames_published, 1);
        assert_eq!(snap.frames_dropped, 3);
        assert_eq!(snap.underruns, 1);
        assert_eq!(snap.sample_rate, 48_000);
        assert_eq!(snap.frame_ms, 10);
        assert_eq!(snap.last_error.as_deref(), Some("NAE_CONNECT_FAILED: boom"));
        // 快照是拷贝，后续计数不影响已取快照
        c.bump_captured();
        assert_eq!(snap.frames_captured, 2);
        assert_eq!(c.snapshot().frames_captured, 3);
    }
}
