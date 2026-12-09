//! 自产 `render` AEC 参考源（2.2.0 P1，设计文档 §4.4）。
//!
//! 新架构下播放 PCM 由我们自己的 [`crate::nae::mixer`] + `render` 产出，
//! 因此把 **render 前的 master mix** 直接写入参考环：
//! - 与麦克风采集同一时钟域（都是 48 kHz / 10 ms / 480 样本）；
//! - 零设备依赖（不依赖 WASAPI 进程回环是否可用）；
//! - 参考环由采集线程经 [`crate::nae::aec_timebase::Timebase::fixed`] 消费。
//!
//! 实时纪律：输出回调调用 [`push_frame`]，内部 `SharedRing::try_push` 只 `try_lock`，
//! 拿不到锁立即返回 `false` 并计一次 `frames_dropped`，**绝不阻塞音频回调**。
//!
//! 生命周期：`capture` 在 `RRT_NAE_AEC_REF=render` 会话启动时 [`ensure_ring`]；
//! `session` 把 [`ring`] 交给 render；停止时 [`clear`]。参考源与 render 的绑定
//! 由会话统一管理，避免跨会话串音。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use super::aec_timebase::{SharedRing, REF_FRAME_SAMPLES, REF_SAMPLE_RATE};

/// 参考环容量（ms）。render 每 10 ms 写一帧，采集侧只保留 lag+100ms；
/// 500 ms 足以吸收调度抖动，又不会在异常时积压过多。
pub const RENDER_REF_RING_MS: u32 = 500;

static RING: Mutex<Option<Arc<SharedRing>>> = Mutex::new(None);
static FRAMES_PUSHED: AtomicU64 = AtomicU64::new(0);
static FRAMES_DROPPED: AtomicU64 = AtomicU64::new(0);

/// 2.2.0 W3：render 输出流的启动信号（看门狗据此区分「还没起」与「起了但无帧」）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RenderStreamStatus {
    /// render 输出流尚未尝试启动（通常在等房间连接）。
    Pending,
    /// render 输出流已启动，等待输出回调产帧。
    Running,
    /// render 输出流启动失败/不可用（原因显式，用于降级解释）。
    Failed(String),
}

static STREAM_STATUS: Mutex<RenderStreamStatus> = Mutex::new(RenderStreamStatus::Pending);

/// render 输出流启动成功（`render::start` 返回 Ok 后由会话调用）。
/// 一旦本会话已显式失败（Failed），迟到的 Running 不复活状态（fail-closed）。
pub fn note_stream_running() {
    if let Ok(mut guard) = STREAM_STATUS.lock() {
        if !matches!(*guard, RenderStreamStatus::Failed(_)) {
            *guard = RenderStreamStatus::Running;
        }
    }
}

/// render 输出流启动失败/不产出（无输出设备、设备被独占、下行关闭等）。
/// 首个失败原因保留（幂等，不覆盖已有 Failed）。
pub fn note_stream_failed(reason: impl Into<String>) {
    if let Ok(mut guard) = STREAM_STATUS.lock() {
        if !matches!(*guard, RenderStreamStatus::Failed(_)) {
            *guard = RenderStreamStatus::Failed(reason.into());
        }
    }
}

pub fn stream_status() -> RenderStreamStatus {
    STREAM_STATUS
        .lock()
        .map(|g| g.clone())
        .unwrap_or(RenderStreamStatus::Pending)
}

fn reset_stream_status() {
    if let Ok(mut guard) = STREAM_STATUS.lock() {
        *guard = RenderStreamStatus::Pending;
    }
}

/// 诊断快照。
#[derive(Debug, Clone, Default)]
pub struct RenderRefStats {
    pub installed: bool,
    pub frames_pushed: u64,
    pub frames_dropped: u64,
    /// 当前参考环水位（ms）。
    pub ring_ms: f64,
    /// 当前参考源是否已安装（等价 `installed`；显式字段便于 JS 侧判读）。
    pub active: bool,
}

/// 安装参考环（幂等）；由 capture 在 `render` 参考源会话启动时调用。
pub fn ensure_ring() -> Arc<SharedRing> {
    let mut guard = RING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ring) = guard.as_ref() {
        return Arc::clone(ring);
    }
    let ring = Arc::new(SharedRing::new(RENDER_REF_RING_MS));
    *guard = Some(Arc::clone(&ring));
    FRAMES_PUSHED.store(0, Ordering::Relaxed);
    FRAMES_DROPPED.store(0, Ordering::Relaxed);
    reset_stream_status();
    eprintln!(
        "[nae] aec-ref render: reference ring installed (capacity={}ms)",
        RENDER_REF_RING_MS
    );
    ring
}

/// 取当前参考环（未安装返回 `None`）；render 启动时调用一次并长期持有。
pub fn ring() -> Option<Arc<SharedRing>> {
    RING.lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(Arc::clone)
}

/// T-AUD-01：输出回调用的无等待取环——锁被控制路径（热切换装/卸环、clear/detach）
/// 短暂占用时返回 `None`，本帧不写参考（回调纪律 §5.2：绝不等待）。
pub fn try_ring() -> Option<Arc<SharedRing>> {
    RING.try_lock().ok()?.as_ref().map(Arc::clone)
}

pub fn is_active() -> bool {
    RING.lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some()
}

/// 停止/切源：取走并清空参考环（幂等）。
///
/// 同时把参考状态收口为 `render-stopped`（仅当本会话请求/生效过 render），
/// 避免 `naeAecRefStatus()` 在停止后仍报 healthy。本函数只在控制路径调用，
/// **不得**从输出回调调用。
pub fn clear() {
    let mut guard = RING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ring) = guard.take() {
        ring.clear();
        eprintln!(
            "[nae] aec-ref render: ring cleared (pushed={}, dropped={})",
            FRAMES_PUSHED.load(Ordering::Relaxed),
            FRAMES_DROPPED.load(Ordering::Relaxed)
        );
    }
    drop(guard);
    super::aec_ref::mark_render_stopped();
}

/// 2.2.0 W3 降级路径：只释放参考环，**不改 requested/snapshot**。
///
/// 与 [`clear`] 的区别：clear 是「会话停止」终态（requested 归 Off、reason=render-stopped）；
/// detach 用于「render 无帧 → 降级 process-loopback」——requested 必须保留 `render`，
/// 由调用方写入降级后的快照与 attempts，状态才能解释「为何实际不是 render」。
pub fn detach() {
    let mut guard = RING.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ring) = guard.take() {
        ring.clear();
        eprintln!(
            "[nae] aec-ref render: ring detached for fallback (pushed={}, dropped={})",
            FRAMES_PUSHED.load(Ordering::Relaxed),
            FRAMES_DROPPED.load(Ordering::Relaxed)
        );
    }
}

/// 输出回调：把一帧 master mix 写入参考环（`try_lock`，不等待）。
///
/// 返回 `true` = 已写入；`false` = 锁竞争，本帧缺失（计入 dropped）。
pub fn push_frame(ring: &SharedRing, frame: &[f32]) -> bool {
    if frame.len() != REF_FRAME_SAMPLES {
        // 契约帧长之外的内容不写入（不静默截断/补齐）。
        FRAMES_DROPPED.fetch_add(1, Ordering::Relaxed);
        return false;
    }
    if ring.try_push(frame) {
        FRAMES_PUSHED.fetch_add(1, Ordering::Relaxed);
        true
    } else {
        FRAMES_DROPPED.fetch_add(1, Ordering::Relaxed);
        false
    }
}

pub fn stats() -> RenderRefStats {
    let guard = RING.lock().unwrap_or_else(|e| e.into_inner());
    match guard.as_ref() {
        Some(ring) => RenderRefStats {
            installed: true,
            frames_pushed: FRAMES_PUSHED.load(Ordering::Relaxed),
            frames_dropped: FRAMES_DROPPED.load(Ordering::Relaxed),
            ring_ms: ring.len_samples() as f64 * 1000.0 / REF_SAMPLE_RATE as f64,
            active: true,
        },
        None => RenderRefStats::default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 全局单例：所有触碰 RING 的用例必须串行（与其余 NAE 全局态一致）。
    fn serial() -> std::sync::MutexGuard<'static, ()> {
        crate::nae::test_guard::lock()
    }

    #[test]
    fn ensure_ring_is_idempotent_and_clear_disarms() {
        let _g = serial();
        clear();
        assert!(!is_active());
        let r1 = ensure_ring();
        let r2 = ensure_ring();
        assert!(Arc::ptr_eq(&r1, &r2), "重复 ensure 必须复用同一 ring");
        assert!(is_active());
        clear();
        assert!(!is_active());
        assert!(ring().is_none());
    }

    #[test]
    fn push_frame_writes_contract_frame_and_counts() {
        let _g = serial();
        clear();
        let ring = ensure_ring();
        let frame = [0.25f32; REF_FRAME_SAMPLES];
        assert!(push_frame(&ring, &frame));
        assert_eq!(ring.write_seq(), REF_FRAME_SAMPLES as u64);
        assert_eq!(ring.len_samples(), REF_FRAME_SAMPLES);
        let stats = stats();
        assert!(stats.installed);
        assert_eq!(stats.frames_pushed, 1);
        assert_eq!(stats.frames_dropped, 0);
        assert!((stats.ring_ms - 10.0).abs() < 1e-6);
        // 采集侧取帧
        let popped = ring.pop_frame().expect("应能取出一帧");
        assert_eq!(popped[0], 0.25);
        clear();
    }

    #[test]
    fn push_frame_rejects_wrong_length_without_writing() {
        let _g = serial();
        clear();
        let ring = ensure_ring();
        assert!(!push_frame(&ring, &[0.0f32; REF_FRAME_SAMPLES - 1]));
        assert_eq!(ring.write_seq(), 0, "非法帧长不得推进写序号");
        assert_eq!(stats().frames_dropped, 1);
        clear();
    }

    #[test]
    fn clear_resets_counters_on_next_session() {
        let _g = serial();
        clear();
        let ring = ensure_ring();
        push_frame(&ring, &[0.1f32; REF_FRAME_SAMPLES]);
        clear();
        let _ = ensure_ring();
        assert_eq!(stats().frames_pushed, 0, "新会话计数从 0 开始");
        clear();
    }

    #[test]
    fn stream_status_tracks_start_and_first_failure() {
        let _g = serial();
        clear();
        let _ = ensure_ring();
        assert_eq!(stream_status(), RenderStreamStatus::Pending, "新会话从 Pending 开始");
        note_stream_running();
        assert_eq!(stream_status(), RenderStreamStatus::Running);
        // 首次失败原因保留，后续 note_stream_running 不把已失败状态翻回 Running
        note_stream_failed("render-stream-failed: no-output-device");
        note_stream_failed("第二原因");
        note_stream_running();
        assert_eq!(
            stream_status(),
            RenderStreamStatus::Failed("render-stream-failed: no-output-device".into())
        );
        clear();
    }

    #[test]
    fn detach_releases_ring_without_touching_ref_state() {
        let _g = serial();
        clear();
        super::super::aec_ref::mark_render_waiting();
        let requested_before = super::super::aec_ref::requested();
        let _ = ensure_ring();
        push_frame(&ensure_ring(), &[0.0f32; REF_FRAME_SAMPLES]);
        detach();
        assert!(!is_active(), "detach 后参考环必须释放");
        assert!(ring().is_none());
        // requested 保留 render（供降级解释），snapshot 不被 detach 改写为 render-stopped
        assert_eq!(super::super::aec_ref::requested(), requested_before);
        let snap = super::super::aec_ref::snapshot().expect("snapshot");
        assert_eq!(snap.source, super::super::aec_ref::AecRefSource::Render);
        assert_eq!(snap.reason, super::super::aec_ref::REASON_WAITING_FOR_RENDER);
        clear();
    }
}
