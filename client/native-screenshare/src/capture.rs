//! B2 采集层：原生 WGC 屏幕采集（windows-capture 成熟封装）。
//!
//! 帧在原生模块进程内产出，直接可用（零 IPC），绕开"渲染进程传 BGRA 原始帧
//! 8.3MB/帧 IPC=9.2ms 不达 60fps"的瓶颈。
//!
//! P3-2 起采集回调**不再拷贝整帧、不再编码**：直接把 FrameBuffer 的 BGRA 指针
//! （含 row_pitch）交给 encode 模块做变化检测 + sws 转 NV12，H.264 编码在独立
//! worker 线程完成。仅 `take_last_frame` 调试接口按 500ms 节流做一次拷贝。

use std::sync::atomic::{AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use napi_derive::napi;
use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::{GraphicsCaptureApi, InternalCaptureControl};
use windows_capture::monitor::Monitor;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
    MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
};

// ===== 采集统计（供 napi 查询 / 基准验证）=====
static CAP_FRAMES: AtomicU64 = AtomicU64::new(0);
static CAP_BYTES: AtomicU64 = AtomicU64::new(0);
static CAP_WIDTH: AtomicU64 = AtomicU64::new(0);
static CAP_HEIGHT: AtomicU64 = AtomicU64::new(0);
static CAP_RUNNING: AtomicU64 = AtomicU64::new(0);
static CAP_ERRORS: AtomicU64 = AtomicU64::new(0);
static CAP_LAST_ERROR: Mutex<Option<String>> = Mutex::new(None);
// ===== T-P3B-02 WGC 脏区 =====
/// 本会话脏区模式是否启用（ReportOnly 成功开启且未强制关闭）。
static DIRTY_ENABLED: AtomicU64 = AtomicU64::new(0);
/// 最近一帧 WGC 脏区指标（0..1）：面积占比（矩形并集近似，允许重叠高估）。
static DIRTY_RATIO: AtomicU64 = AtomicU64::new(0);
/// 最近一帧竖向脏带高度占比（0..1）：滚动识别输入（T-P3B-03 消费）。
static DIRTY_BAND_RATIO: AtomicU64 = AtomicU64::new(0);
/// 滚动方向：0=无，1=向上滚动（内容上移=脏带在下移上），2=向下滚动。
/// 由连续帧脏带 y 位置变化推断，详见 on_frame_arrived。
static DIRTY_SCROLL_DIR: AtomicU64 = AtomicU64::new(0);
/// 上一帧脏带中心 y（0..1000 千分比），供滚动方向判定。
static DIRTY_LAST_BAND_Y: AtomicI64 = AtomicI64::new(-1);

/// 定点 0..1 → u64（×1e6，六位小数足够门控/分类用）。
fn ratio_to_u64(r: f32) -> u64 {
    (r.clamp(0.0, 1.0) * 1e6) as u64
}
/// u64 → f32（逆变换）。
fn u64_to_ratio(v: u64) -> f32 {
    v as f32 / 1e6
}

/// T-P3B-02：把 WGC 脏区指标写入 encode 侧可读的全局（capture 回调线程独占写）。
/// encode.rs 在脏区不可用时退回 64×36 网格 change_ratio。
pub(crate) fn set_wgc_dirty(ratio: f32, band_ratio: f32, scroll_dir: u32) {
    DIRTY_RATIO.store(ratio_to_u64(ratio), Ordering::Relaxed);
    DIRTY_BAND_RATIO.store(ratio_to_u64(band_ratio), Ordering::Relaxed);
    DIRTY_SCROLL_DIR.store(scroll_dir as u64, Ordering::Relaxed);
}

/// T-P3B-02：encode 侧读取最近一帧脏区指标快照。
/// 脏区未启用时返回 (−1.0, 0.0, 0)——调用方（frame_metrics）以负值判定
/// 「不可用」并退回网格 change_ratio。
pub(crate) fn wgc_dirty_snapshot() -> (f32, f32, u32) {
    if DIRTY_ENABLED.load(Ordering::Relaxed) != 1 {
        return (-1.0, 0.0, 0);
    }
    (
        u64_to_ratio(DIRTY_RATIO.load(Ordering::Relaxed)),
        u64_to_ratio(DIRTY_BAND_RATIO.load(Ordering::Relaxed)),
        DIRTY_SCROLL_DIR.load(Ordering::Relaxed) as u32,
    )
}

/// 最近一帧的 BGRA 像素（无 padding），仅供 `take_last_frame` 调试读取。
/// 每帧全量拷贝会吃掉约 884MB/s 内存带宽（1440p30），因此按 500ms 节流。
static LAST_FRAME: Mutex<Option<Arc<Vec<u8>>>> = Mutex::new(None);
static LAST_FRAME_MS: AtomicU64 = AtomicU64::new(0);

// ===== 帧采集时间戳（LiveKit PTS 源头）=====
/// WGC 帧时间戳锚点：把 `Direct3D11CaptureFrame::SystemRelativeTime`（QPC，100ns）
/// 映射到 wall-clock 微秒。首帧锚定后，每帧 PTS = 基准 wall + (本帧 QPC - 基准 QPC)，
/// 帧间隔完全由采集时间戳决定，不再受编码/发布排队耗时影响（旧实现取发送时刻 now()）。
struct TsAnchor {
    qpc_us: i64,
    wall_us: i64,
    instant: Instant,
}

static TS_ANCHOR: Mutex<Option<TsAnchor>> = Mutex::new(None);
/// 最近一次下发的采集 PTS（微秒）：同一帧多路编码共用，且跨帧只增不减。
static LAST_CAPTURE_TS_US: AtomicI64 = AtomicI64::new(0);

fn wall_now_us() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_micros() as i64)
        .unwrap_or(0)
}

/// T-P3B-02：脏矩形 → (面积占比, 竖向脏带高度占比, 脏带中心 y 千分比)。
/// 面积用矩形并集近似（允许重叠高估——脏区判低比误判高安全：门控阈值 0.02）。
/// 竖向脏带：把矩形按 y 投影合并成覆盖区间，区间高度/屏高 即带占比；
/// 中心 y 供滚动方向判定（连续帧带位置同向移动 = 滚动）。
fn dirty_metrics(regions: &[windows_capture::frame::DirtyRegion], w: u32, h: u32) -> (f32, f32, i64) {
    if regions.is_empty() || w == 0 || h == 0 {
        return (0.0, 0.0, -1);
    }
    let (ww, hh) = (w as i64, h as i64);
    // 面积：逐矩形累加（重叠高估，卡面明示口径）。
    let mut area: i64 = 0;
    // y 投影区间列表（用于竖向脏带）。
    let mut bands: Vec<(i64, i64)> = Vec::with_capacity(regions.len());
    for r in regions {
        // 与屏幕求交（负起点/越界的部分裁掉；负宽高或完全在屏外 → 无效丢弃）。
        let (rx, ry, rw0, rh0) = (r.x as i64, r.y as i64, r.width as i64, r.height as i64);
        let x0 = rx.clamp(0, ww);
        let y0 = ry.clamp(0, hh);
        let x1 = (rx + rw0.max(0)).clamp(0, ww);
        let y1 = (ry + rh0.max(0)).clamp(0, hh);
        let rw = x1 - x0;
        let rh = y1 - y0;
        if rw <= 0 || rh <= 0 {
            continue;
        }
        area += rw * rh;
        bands.push((y0, y1));
    }
    if bands.is_empty() {
        return (0.0, 0.0, -1);
    }
    // 竖向区间合并 → 覆盖总高与中心。
    bands.sort_unstable();
    let mut cover: i64 = 0;
    let mut merged: Vec<(i64, i64)> = Vec::with_capacity(bands.len());
    for (y0, y1) in bands {
        match merged.last_mut() {
            Some((_, end)) if y0 <= *end => {
                if y1 > *end {
                    *end = y1;
                }
            }
            _ => merged.push((y0, y1)),
        }
    }
    for (y0, y1) in &merged {
        cover += y1 - y0;
    }
    let band_ratio = (cover as f32 / hh as f32).clamp(0.0, 1.0);
    // 带中心 y（取合并区间中点均值，千分比 0..1000）。
    let cy: i64 = merged
        .iter()
        .map(|(y0, y1)| (y0 + y1) / 2)
        .sum::<i64>()
        / merged.len() as i64;
    let band_y = (cy * 1000 / hh.max(1)).clamp(0, 1000);
    let ratio = (area as f32 / (ww as f32 * hh as f32)).clamp(0.0, 1.0);
    (ratio, band_ratio, band_y)
}

/// T-P3B-02：滚动方向判定——脏带中心 y 连续同向移动即滚动。
/// 返回 0=无，1=向下（带下移，内容上滚），2=向上（带上移，内容下滚）。
/// 单帧位移 ≥2‰ 才算移动（滤抖动）；方向翻转或不动时清零重新累积。
fn scroll_direction(band_y: i64) -> u32 {
    if band_y < 0 {
        DIRTY_LAST_BAND_Y.store(-1, Ordering::Relaxed);
        return 0;
    }
    let last = DIRTY_LAST_BAND_Y.swap(band_y, Ordering::Relaxed);
    if last < 0 {
        return 0;
    }
    let delta = band_y - last;
    if delta >= 2 {
        1
    } else if delta <= -2 {
        2
    } else {
        0
    }
}

/// 取一帧的采集时间戳（wall-clock 微秒，单调递增）。
///
/// 优先 WGC 帧时间戳：windows-capture 2.0.1 的 `Frame::timestamp()` 取的是
/// `Direct3D11CaptureFrame::SystemRelativeTime()`（DXGI 呈现时刻，QPC 100ns），
/// 等价于设计要求里的 `LastPresentTime`（WGC 不直接暴露 DXGI 字段，由系统相对时间承载）。
/// 退化条件：`Frame::timestamp()` 返回 Err（个别驱动/会话不支持）时，改用锚点
/// `Instant` 的单调增量估算采集回调入口时间；时间轴仍与 QPC 同频，仅起点偏移几毫秒。
fn capture_timestamp_us(frame: &Frame) -> i64 {
    let wall_us = wall_now_us();
    let raw_qpc_us = match frame.timestamp() {
        Ok(ts) => Some(ts.Duration / 10), // 100ns -> µs
        Err(_) => None,
    };
    let mut guard = TS_ANCHOR.lock().unwrap();
    let anchor = guard.as_ref().map(|a| (a.wall_us, a.qpc_us, a.instant));
    let ts = match (anchor, raw_qpc_us) {
        (Some((wall0, qpc0, _)), Some(qpc_us)) => wall0.saturating_add(qpc_us.saturating_sub(qpc0)),
        (Some((wall0, _, instant)), None) => wall0.saturating_add(instant.elapsed().as_micros() as i64),
        (None, Some(qpc_us)) => {
            *guard = Some(TsAnchor { qpc_us, wall_us, instant: Instant::now() });
            wall_us
        }
        (None, None) => wall_us,
    };
    drop(guard);
    // 单调兜底：会话重建/时间戳抖动时不倒退（只 +1µs），避免观看端 jitter buffer 乱序。
    let last = LAST_CAPTURE_TS_US.load(Ordering::Relaxed);
    let ts = if ts <= last { last.saturating_add(1) } else { ts };
    LAST_CAPTURE_TS_US.store(ts, Ordering::Relaxed);
    ts
}

/// 采集线程控制（windows-capture CaptureControl 句柄）。
static CAPTURE_CONTROL: Mutex<Option<windows_capture::capture::CaptureControl<CaptureHandler, anyhow::Error>>> =
    Mutex::new(None);

struct CaptureHandler;

impl GraphicsCaptureApiHandler for CaptureHandler {
    type Flags = ();
    type Error = anyhow::Error;

    fn new(_ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        Ok(Self)
    }

    fn on_frame_arrived(&mut self, frame: &mut Frame, _cc: InternalCaptureControl) -> Result<(), Self::Error> {
        let w = frame.width();
        let h = frame.height();
        // P3 PTS：先取采集时间戳（只借用 &frame），再取映射缓冲（需要 &mut frame）。
        let capture_ts_us = capture_timestamp_us(frame);
        // T-P3B-02：脏区在 buffer() 之前读（同为 &frame 借用，不破坏 PTS 先取顺序）。
        if DIRTY_ENABLED.load(Ordering::Relaxed) == 1 {
            let regions = frame.dirty_regions().unwrap_or_default();
            let (ratio, band_ratio, band_y) = dirty_metrics(&regions, w, h);
            let dir = scroll_direction(band_y);
            set_wgc_dirty(ratio, band_ratio, dir);
        }
        // T-P43-03：GPU→CPU Map 读出耗时打点（发送链 CPU 拷贝第一段；4K 下
        // 带宽外推基数）。window-capture 的 buffer() 映射 staging 即完成读出。
        let map_t0 = std::time::Instant::now();
        let mut fb = frame.buffer()?;
        let map_us = map_t0.elapsed().as_micros() as i64;
        crate::encode::cap_map_record(map_us);
        // 零拷贝：直接用 WGC 映射缓冲的 BGRA 指针 + row_pitch（可能含行填充）。
        let stride = fb.row_pitch() as i32;
        let ptr = fb.as_raw_buffer().as_mut_ptr();

        CAP_FRAMES.fetch_add(1, Ordering::Relaxed);
        CAP_BYTES.fetch_add((w as u64) * (h as u64) * 4, Ordering::Relaxed);
        CAP_WIDTH.store(w as u64, Ordering::Relaxed);
        CAP_HEIGHT.store(h as u64, Ordering::Relaxed);
        // 变化检测 + sws 转 NV12 + 投递 worker；采集回调内不做 H.264 编码。
        // 采集时间戳随帧下传，供编码器 PTS / LiveKit 发布 PTS 使用。
        crate::encode::feed_capture_pixels(ptr, w, h, stride, capture_ts_us);

        // 调试帧节流拷贝（500ms 一次），避免逐帧全量拷贝。
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        if now_ms.saturating_sub(LAST_FRAME_MS.load(Ordering::Relaxed)) >= 500 {
            LAST_FRAME_MS.store(now_ms, Ordering::Relaxed);
            let mut nopad: Vec<u8> = Vec::new();
            let slice: &[u8] = if fb.has_padding() {
                fb.as_nopadding_buffer(&mut nopad)
            } else {
                fb.as_raw_buffer()
            };
            *LAST_FRAME.lock().unwrap() = Some(Arc::new(slice.to_vec()));
        }
        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        CAP_RUNNING.store(0, Ordering::Relaxed);
        Ok(())
    }
}

/// 启动主显示器 WGC 采集（free-threaded，不占调用线程）。
/// 返回是否成功启动。重复调用先停旧会话。
#[napi]
pub fn start_capture() -> bool {
    stop_capture();
    // task-194：新会话采集计数器从零起（tester P3.5 观察到 capture.frames 跨会话累加）。
    reset_capture_stats();
    // 新会话重新锚定采集时间戳：沿用旧 QPC 基准会让首帧 PTS 变成"未来时间"被 LiveKit 丢弃。
    *TS_ANCHOR.lock().unwrap() = None;
    LAST_CAPTURE_TS_US.store(0, Ordering::Relaxed);
    let monitor = match Monitor::primary() {
        Ok(m) => m,
        Err(e) => {
            *CAP_LAST_ERROR.lock().unwrap() = Some(format!("Monitor::primary: {e}"));
            CAP_ERRORS.fetch_add(1, Ordering::Relaxed);
            return false;
        }
    };
    // T-P3B-02：脏区模式选择。探测 GraphicsCaptureApi::is_dirty_region_supported()
    // ——不支持 ReportOnly 的机器直接用 Default（调研 §4 要求回退），共享功能不受影响。
    // RRT_SS_NO_DIRTY=1 强制走 Default 供 A/B 对比。Settings 构造端（crate
    // graphics_capture_api.rs:156）对「ReportOnly + 不支持」同样返回
    // DirtyRegionUnsupported，这里提前探测避免启动失败。
    let forced_off = std::env::var("RRT_SS_NO_DIRTY").map(|v| v == "1").unwrap_or(false);
    let dirty_supported = !forced_off
        && matches!(GraphicsCaptureApi::is_dirty_region_supported(), Ok(true));
    let dirty_settings = if dirty_supported {
        eprintln!("[screenshare] WGC 脏区 ReportOnly 可用，已开启（脏区指标供门控/内容分类）");
        DirtyRegionSettings::ReportOnly
    } else {
        if forced_off {
            eprintln!("[screenshare] RRT_SS_NO_DIRTY=1 强制关闭脏区（A/B 对照模式）");
        } else {
            eprintln!("[screenshare] dirty regions 不支持，回退 Default（门控退回 64×36 网格 change_ratio）");
        }
        DirtyRegionSettings::Default
    };
    DIRTY_ENABLED.store(if dirty_supported { 1 } else { 0 }, Ordering::Relaxed);
    DIRTY_RATIO.store(0, Ordering::Relaxed);
    DIRTY_BAND_RATIO.store(0, Ordering::Relaxed);
    DIRTY_SCROLL_DIR.store(0, Ordering::Relaxed);
    DIRTY_LAST_BAND_Y.store(-1, Ordering::Relaxed);
    let settings = Settings::new(
        monitor,
        CursorCaptureSettings::Default,
        DrawBorderSettings::Default,
        SecondaryWindowSettings::Default,
        // 不用 MinimumUpdateIntervalSettings::Custom：部分 Windows 版本返回
        // MinimumUpdateIntervalUnsupported 直接启动失败（本机实测）。帧率节流由
        // encode 侧变化检测 + Pacing 控制，系统按显示器刷新率送帧即可。
        MinimumUpdateIntervalSettings::Default,
        dirty_settings,
        ColorFormat::Bgra8,
        (),
    );
    match CaptureHandler::start_free_threaded(settings) {
        Ok(control) => {
            *CAPTURE_CONTROL.lock().unwrap() = Some(control);
            CAP_RUNNING.store(1, Ordering::Relaxed);
            true
        }
        Err(e) => {
            *CAP_LAST_ERROR.lock().unwrap() = Some(format!("start_free_threaded: {e:?}"));
            CAP_ERRORS.fetch_add(1, Ordering::Relaxed);
            false
        }
    }
}

/// 停止采集。
#[napi]
pub fn stop_capture() {
    let control = CAPTURE_CONTROL.lock().unwrap().take();
    if let Some(c) = control {
        let _ = c.stop();
    }
    CAP_RUNNING.store(0, Ordering::Relaxed);
}

/// 采集统计。
#[napi(object)]
pub struct CaptureStats {
    pub running: bool,
    pub frames: u32,
    pub bytes: f64,
    pub width: u32,
    pub height: u32,
    pub errors: u32,
    pub last_error: Option<String>,
    /// T-P3B-02：脏区模式是否启用（ReportOnly）。
    pub dirty_enabled: bool,
    /// 最近一帧 WGC 脏区面积占比（0..1；未启用时恒 0，门控退回网格值）。
    pub dirty_ratio: f64,
    /// 最近一帧竖向脏带高度占比（0..1；滚动识别输入）。
    pub dirty_band_ratio: f64,
    /// 滚动方向：0=无，1=向下（内容上滚），2=向上（内容下滚）。
    pub dirty_scroll_dir: u32,
}

#[napi]
pub fn capture_stats() -> CaptureStats {
    CaptureStats {
        running: CAP_RUNNING.load(Ordering::Relaxed) == 1,
        frames: CAP_FRAMES.load(Ordering::Relaxed) as u32,
        bytes: CAP_BYTES.load(Ordering::Relaxed) as f64,
        width: CAP_WIDTH.load(Ordering::Relaxed) as u32,
        height: CAP_HEIGHT.load(Ordering::Relaxed) as u32,
        errors: CAP_ERRORS.load(Ordering::Relaxed) as u32,
        last_error: CAP_LAST_ERROR.lock().unwrap().clone(),
        dirty_enabled: DIRTY_ENABLED.load(Ordering::Relaxed) == 1,
        dirty_ratio: u64_to_ratio(DIRTY_RATIO.load(Ordering::Relaxed)) as f64,
        dirty_band_ratio: u64_to_ratio(DIRTY_BAND_RATIO.load(Ordering::Relaxed)) as f64,
        dirty_scroll_dir: DIRTY_SCROLL_DIR.load(Ordering::Relaxed) as u32,
    }
}

/// 清零采集统计（基准测试前调用）。
#[napi]
pub fn reset_capture_stats() {
    CAP_FRAMES.store(0, Ordering::Relaxed);
    CAP_BYTES.store(0, Ordering::Relaxed);
    CAP_ERRORS.store(0, Ordering::Relaxed);
    *CAP_LAST_ERROR.lock().unwrap() = None;
}

/// 取最近一帧 BGRA 像素（无 padding），供编码消费。
/// 返回帧数据副本与尺寸；无帧时返回 None。
#[napi]
pub fn take_last_frame() -> Option<LastFrame> {
    let frame = LAST_FRAME.lock().unwrap().clone()?;
    let w = CAP_WIDTH.load(Ordering::Relaxed) as u32;
    let h = CAP_HEIGHT.load(Ordering::Relaxed) as u32;
    Some(LastFrame { data: frame.as_ref().clone().into(), width: w, height: h })
}

#[napi(object)]
pub struct LastFrame {
    pub data: napi::bindgen_prelude::Buffer,
    pub width: u32,
    pub height: u32,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dr(x: i32, y: i32, width: i32, height: i32) -> windows_capture::frame::DirtyRegion {
        windows_capture::frame::DirtyRegion { x, y, width, height }
    }

    /// T-P3B-02：面积占比=矩形面积和/屏面积（重叠高估口径）+ 竖向带合并。
    #[test]
    fn dirty_metrics_area_and_band() {
        // 两个不重叠的 25% 高、半宽脏矩形：面积 2×(50%×25%)=25%，带高 50%。
        let (r, band, cy) = dirty_metrics(&[dr(0, 0, 960, 270), dr(960, 810, 960, 270)], 1920, 1080);
        assert!((r - 0.25).abs() < 1e-3, "area={r}");
        assert!((band - 0.5).abs() < 1e-3, "band={band}");
        // 带中心 = (135 + 945)/2 = 540 → 千分比 500。
        assert_eq!(cy, 500, "cy={cy}");
    }

    /// 重叠矩形：面积允许高估（卡面口径），带按 y 投影合并（[0,540]+[270,810]→[0,810]）。
    #[test]
    fn dirty_metrics_overlap_band_merge() {
        let (r, band, _) = dirty_metrics(&[dr(0, 0, 1920, 540), dr(0, 270, 1920, 540)], 1920, 1080);
        assert!((r - 1.0).abs() < 1e-3, "重叠高估 area={r}");
        assert!((band - 0.75).abs() < 1e-3, "带合并 band={band}");
    }

    /// 空/零尺寸脏矩形：全零且 band_y=-1（滚动判定归零）；越界负坐标被
    /// clamp 截断进屏内（有效矩形，非丢弃）。
    #[test]
    fn dirty_metrics_empty_and_invalid() {
        assert_eq!(dirty_metrics(&[], 1920, 1080), (0.0, 0.0, -1));
        let (r, band, cy) = dirty_metrics(&[dr(0, 0, 0, 100), dr(10, 10, 100, 0)], 1920, 1080);
        assert_eq!((r, band, cy), (0.0, 0.0, -1));
        // 越界矩形截断：(-100,-100,150,150) → (0,0,50,50) 有效。
        let (r, band, _) = dirty_metrics(&[dr(-100, -100, 150, 150)], 1920, 1080);
        assert!((r - (50.0 * 50.0 / (1920.0 * 1080.0))).abs() < 1e-6, "截断 area={r}");
        assert!(band > 0.0);
    }

    /// 滚动方向：带中心同向移动 ≥2‰ 判滚动，静止/翻转判无。
    #[test]
    fn scroll_direction_states() {
        DIRTY_LAST_BAND_Y.store(-1, Ordering::Relaxed);
        // 首帧（无历史）：无方向。
        assert_eq!(scroll_direction(500), 0);
        // 下移 3‰：向下（内容上滚）。
        assert_eq!(scroll_direction(503), 1);
        // 再下移 5‰：仍向下。
        assert_eq!(scroll_direction(508), 1);
        // 原地抖 1‰：无。
        assert_eq!(scroll_direction(509), 0);
        // 反向上移 4‰：向上（内容下滚）。
        assert_eq!(scroll_direction(505), 2);
        // 负 y（无脏带）：清历史后无方向。
        assert_eq!(scroll_direction(-1), 0);
        assert_eq!(scroll_direction(600), 0);
    }

    /// T-P3B-02 fallback 语义：DIRTY_ENABLED=0 时 wgc_dirty_snapshot 返回 -1
    /// （encode 侧据此退回网格 change_ratio）；启用时返回写入值。
    #[test]
    fn dirty_regions_fallback() {
        DIRTY_ENABLED.store(0, Ordering::Relaxed);
        let (r, band, dir) = wgc_dirty_snapshot();
        assert_eq!((r, band, dir), (-1.0, 0.0, 0), "未启用必须返回 -1 语义");
        DIRTY_ENABLED.store(1, Ordering::Relaxed);
        set_wgc_dirty(0.35, 0.6, 2);
        let (r, band, dir) = wgc_dirty_snapshot();
        assert!((r - 0.35).abs() < 1e-6, "r={r}");
        assert!((band - 0.6).abs() < 1e-6, "band={band}");
        assert_eq!(dir, 2);
        DIRTY_ENABLED.store(0, Ordering::Relaxed);
        set_wgc_dirty(0.9, 0.9, 1);
        let (r, _, _) = wgc_dirty_snapshot();
        assert_eq!(r, -1.0, "未启用时写入也不可见");
        // 还原现场，避免污染其它用例。
        DIRTY_ENABLED.store(0, Ordering::Relaxed);
    }

    /// 定点变换往返（六位小数精度）。
    #[test]
    fn ratio_roundtrip() {
        for v in [0.0f32, 0.0015, 0.02, 0.4, 0.999999, 1.0] {
            let back = u64_to_ratio(ratio_to_u64(v));
            assert!((v - back).abs() < 1e-6, "{v} -> {back}");
        }
    }
}
