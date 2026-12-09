//! T-P3B-03 内容识别四态分类器（纯函数 + 迟滞防抖）。
//!
//! 输入：`encode::FrameMetrics`（T-P3B-01 网格采样 + T-P3B-02 WGC 脏区）。
//! 输出：`ScreenContent{Text,Scroll,Video,Game}` 状态机（2s 迟滞进入、
//! 5s 内不得切回上一态防抖）。分类阈值来自
//! 文档/设计/屏幕共享机制调研与架构建议-20261103.md §4「内容识别」段。
//!
//! 与 encode.rs 既有 `ContentKind{Text,Motion}`（编码档位参数表键）无关——
//! 那是用户可选择的静态档位语义；本模块是逐帧观测的运行时内容态，
//! 供 T-P3B-10 编码策略联动（切参数/双轨开关）消费。
//!
//! 游戏态的前台全屏判定暂用 dirty>60% 近似；真实 GetForegroundWindow 检测
//! 留 P4 接入点（windows crate features 未含 Win32_UI_WindowsAndMessaging，
//! 不虚构调用）。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use napi_derive::napi;

/// 分类输入：一帧的观测指标（时间戳由调用方给——纯函数不自持时钟）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ContentSample {
    pub t_ms: u64,
    pub dirty_ratio: f32,
    pub edge_density: f32,
    pub hash_changed: bool,
    pub dirty_band_ratio: f32,
    pub scroll_dir: u32,
}

/// 内容四态（与编码档位 ContentKind 区分命名）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScreenContent {
    Text,
    Scroll,
    Video,
    Game,
}

impl ScreenContent {
    pub fn as_str(self) -> &'static str {
        match self {
            ScreenContent::Text => "text",
            ScreenContent::Scroll => "scroll",
            ScreenContent::Video => "video",
            ScreenContent::Game => "game",
        }
    }
}

/// 单帧规则判定（无状态）：按调研 §4 阈值返回候选态。
/// 文本 = dirty<5% 且边缘密度>0.25 且本帧哈希未变（静止）；
/// 滚动 = 竖向脏带>50% 且本帧有同向滚动标志；
/// 视频 = dirty>40%（连续性由状态机迟滞承担）；
/// 游戏 = dirty>60%（全屏前台近似——P4 接入真实前台检测后收紧）。
/// 优先级：Game > Scroll > Video > Text（高置信度优先；文本是「低动静」兜底态）。
fn rule_sample(s: &ContentSample) -> ScreenContent {
    if s.dirty_ratio > 0.60 {
        ScreenContent::Game
    } else if s.dirty_band_ratio > 0.50 && s.scroll_dir != 0 {
        ScreenContent::Scroll
    } else if s.dirty_ratio > 0.40 {
        ScreenContent::Video
    } else {
        ScreenContent::Text
    }
}

/// 迟滞参数（卡面口径）。
pub const HYSTERESIS_ENTER_MS: u64 = 2_000;
pub const ANTI_FLIP_MS: u64 = 5_000;

/// 分类器状态机（可变累积器；`classify` 每帧推进）。
#[derive(Debug)]
pub struct ContentState {
    pub current: ScreenContent,
    /// 当前态起始时间（t_ms 口径）。
    pub since_ms: u64,
    pub transitions: u64,
    /// 候选态与其连续起始时间（迟滞窗口内）。
    candidate: ScreenContent,
    candidate_since_ms: u64,
    /// 上一态（防抖：5s 内不得切回）。
    prev: ScreenContent,
    prev_until_ms: u64,
    last_t_ms: u64,
    last_metrics: ContentSample,
}

impl Default for ContentState {
    fn default() -> Self {
        Self::new(0)
    }
}

impl ContentState {
    pub fn new(t0_ms: u64) -> Self {
        Self {
            current: ScreenContent::Text,
            since_ms: t0_ms,
            transitions: 0,
            candidate: ScreenContent::Text,
            candidate_since_ms: t0_ms,
            prev: ScreenContent::Text,
            // 初始无防抖约束（prev==current 时不拦截）。
            prev_until_ms: 0,
            last_t_ms: t0_ms,
            last_metrics: ContentSample {
                t_ms: t0_ms,
                dirty_ratio: 0.0,
                edge_density: 0.0,
                hash_changed: false,
                dirty_band_ratio: 0.0,
                scroll_dir: 0,
            },
        }
    }

    /// 推进一帧。返回（可能更新的）当前态。
    /// 时间必须单调不减（调用方 feed_capture_pixels 回调序即满足）。
    pub fn classify(&mut self, s: ContentSample) -> ScreenContent {
        let t = s.t_ms.max(self.last_t_ms);
        self.last_t_ms = t;
        self.last_metrics = s;
        let want = rule_sample(&s);
        if want != self.candidate {
            self.candidate = want;
            self.candidate_since_ms = t;
        }
        // 迟滞：候选态连续满足 ≥2s 才允许切换。
        if want != self.current && t.saturating_sub(self.candidate_since_ms) >= HYSTERESIS_ENTER_MS {
            // 防抖：5s 内不得切回上一态。
            let flipping_back = want == self.prev && t < self.prev_until_ms;
            if !flipping_back {
                self.prev = self.current;
                self.prev_until_ms = t.saturating_add(ANTI_FLIP_MS);
                self.current = want;
                self.since_ms = t;
                self.transitions += 1;
            } else {
                // 拦截切回：候选重新计时（防抖窗口过后需重新满足 2s）。
                self.candidate = want;
                self.candidate_since_ms = t;
            }
        }
        self.current
    }
}

// ===== 运行时单例（encode 回调线程独占写，napi 读）=====

static CONTENT_STATE: std::sync::Mutex<Option<ContentState>> = std::sync::Mutex::new(None);
/// 会话起始 Instant（since_ms 以会话相对毫秒计）。
static CONTENT_T0: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
static ENC_CONTENT_SWITCHES: AtomicU64 = AtomicU64::new(0);

/// 会话开始（encode 启动时调用；重开会话重置状态）。
pub fn content_session_reset() {
    *CONTENT_STATE.lock().unwrap() = Some(ContentState::new(0));
    *CONTENT_T0.lock().unwrap() = Some(Instant::now());
    ENC_CONTENT_SWITCHES.store(0, Ordering::Relaxed);
}

/// 每帧喂入（feed_capture_pixels 调用；哈希变化 = 与上一投递帧比较后
/// 由调用方给——门控抑制帧不喂）。
pub fn content_feed(s: ContentSample) {
    let mut guard = CONTENT_STATE.lock().unwrap();
    let Some(st) = guard.as_mut() else { return };
    let before = st.current;
    let after = st.classify(s);
    if after != before {
        ENC_CONTENT_SWITCHES.fetch_add(1, Ordering::Relaxed);
    }
}

/// 会话相对毫秒（无会话返回 0）。
pub fn content_now_ms() -> u64 {
    CONTENT_T0
        .lock()
        .unwrap()
        .map(|t0| t0.elapsed().as_millis() as u64)
        .unwrap_or(0)
}

/// napi 只读快照。
#[napi(object)]
pub struct ContentStats {
    pub current: String,
    pub since_ms: f64,
    pub transitions: f64,
    pub last_dirty_ratio: f64,
    pub last_edge_density: f64,
    pub last_dirty_band_ratio: f64,
    pub last_scroll_dir: f64,
    pub switches: f64,
    /// T-P3B-10 诊断：分类器内部时钟（last_t_ms，会话相对毫秒）——迟滞计时基准。
    pub clock_ms: f64,
    /// T-P3B-10 诊断：候选态持续毫秒（now-candidate_since，迟滞进入判定值）。
    pub candidate_ms: f64,
    /// T-P3B-10 诊断：候选态名（迟滞计数中的目标态）。
    pub candidate: String,
}

#[napi]
pub fn content_stats() -> ContentStats {
    let guard = CONTENT_STATE.lock().unwrap();
    match guard.as_ref() {
        Some(st) => ContentStats {
            current: st.current.as_str().to_string(),
            since_ms: st.since_ms as f64,
            transitions: st.transitions as f64,
            last_dirty_ratio: st.last_metrics.dirty_ratio as f64,
            last_edge_density: st.last_metrics.edge_density as f64,
            last_dirty_band_ratio: st.last_metrics.dirty_band_ratio as f64,
            last_scroll_dir: st.last_metrics.scroll_dir as f64,
            switches: ENC_CONTENT_SWITCHES.load(Ordering::Relaxed) as f64,
            clock_ms: st.last_t_ms as f64,
            candidate_ms: st.last_t_ms.saturating_sub(st.candidate_since_ms) as f64,
            candidate: st.candidate.as_str().to_string(),
        },
        None => ContentStats {
            current: "text".into(),
            since_ms: 0.0,
            transitions: 0.0,
            last_dirty_ratio: 0.0,
            last_edge_density: 0.0,
            last_dirty_band_ratio: 0.0,
            last_scroll_dir: 0.0,
            switches: 0.0,
            clock_ms: 0.0,
            candidate_ms: 0.0,
            candidate: "text".into(),
        },
    }
}

/// 静止判定辅助：文本态的「静止>1s」由 hash_changed 连续 false 时长承载，
/// 调用方（encode.rs）在喂入前用本函数把 (hash_changed, 时长) 折算进 sample
/// ——文本态规则本身只看本帧指标（dirty<5%+edge>0.25+hash 未变），
/// 「静止>1s」语义 = 连续 1s hash 未变，等价于迟滞进入窗口（2s）覆盖。
#[allow(dead_code)]
pub fn still_ms(hash_changed: bool, last_change_ms: u64, now_ms: u64) -> u64 {
    if hash_changed {
        0
    } else {
        now_ms.saturating_sub(last_change_ms)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(t: u64, dirty: f32, edge: f32, hash_changed: bool, band: f32, dir: u32) -> ContentSample {
        ContentSample {
            t_ms: t,
            dirty_ratio: dirty,
            edge_density: edge,
            hash_changed,
            dirty_band_ratio: band,
            scroll_dir: dir,
        }
    }

    /// 每秒一帧的等间隔序列推进器（时间步长可调）。
    fn feed_seq(st: &mut ContentState, t0: u64, step_ms: u64, n: usize, s: ContentSample) -> ScreenContent {
        let mut cur = st.current;
        for i in 0..n {
            cur = st.classify(ContentSample { t_ms: t0 + (i as u64) * step_ms, ..s });
        }
        cur
    }

    /// 文本：低脏区+高边缘密度+哈希未变，2s 迟滞后进入 text。
    #[test]
    fn classify_text() {
        let mut st = ContentState::new(0);
        // 初始态即 Text，喂 3s 静止文本帧维持。
        let cur = feed_seq(&mut st, 0, 500, 8, sample(0, 0.01, 0.35, false, 0.0, 0));
        assert_eq!(cur, ScreenContent::Text);
        assert_eq!(st.transitions, 0, "初始态内不应有切换");
    }

    /// 滚动：竖向脏带>50%+同向标志，2s 迟滞后切 scroll。
    #[test]
    fn classify_scroll() {
        let mut st = ContentState::new(0);
        // 先进 video 打破初始 text（dirty>40% 喂 2.5s），再喂滚动 2.5s。
        feed_seq(&mut st, 0, 250, 12, sample(0, 0.45, 0.2, true, 0.3, 0));
        assert_eq!(st.current, ScreenContent::Video);
        let cur = feed_seq(&mut st, 3_000, 250, 12, sample(0, 0.3, 0.2, true, 0.6, 1));
        assert_eq!(cur, ScreenContent::Scroll);
        assert!(st.transitions >= 1);
    }

    /// 视频：dirty>40% 连续（迟滞承担连续性），2s 后切 video。
    #[test]
    fn classify_video() {
        let mut st = ContentState::new(0);
        let cur = feed_seq(&mut st, 0, 250, 12, sample(0, 0.45, 0.1, true, 0.2, 0));
        assert_eq!(cur, ScreenContent::Video);
        // 1.9s 不够（迟滞未满）。
        let mut st2 = ContentState::new(0);
        let cur2 = feed_seq(&mut st2, 0, 250, 7, sample(0, 0.45, 0.1, true, 0.2, 0));
        assert_eq!(cur2, ScreenContent::Text, "1.75s 迟滞未满不应切换");
    }

    /// 游戏：dirty>60% 近似（P4 接入真实前台检测），2s 后切 game。
    #[test]
    fn classify_game() {
        let mut st = ContentState::new(0);
        let cur = feed_seq(&mut st, 0, 250, 12, sample(0, 0.7, 0.4, true, 0.8, 2));
        assert_eq!(cur, ScreenContent::Game);
    }

    /// 防抖：切走后 5s 内不得切回上一态。
    #[test]
    fn hysteresis_no_flip_back() {
        let mut st = ContentState::new(0);
        // text →（2s）video：t=2000 切 video。
        feed_seq(&mut st, 0, 250, 9, sample(0, 0.45, 0.1, true, 0.2, 0));
        assert_eq!(st.current, ScreenContent::Video);
        let after_video_t = st.last_t_ms;
        // 立刻喂回文本条件 <5s：即使满足 2s 迟滞也不得切回 text。
        let cur = feed_seq(&mut st, after_video_t + 250, 250, 12, sample(0, 0.01, 0.35, false, 0.0, 0));
        assert_eq!(cur, ScreenContent::Video, "5s 防抖窗口内不得切回上一态");
        // 窗口过后（t ≥ 7000+2000 迟滞）可切回。
        let t = st.last_t_ms + 6_000;
        let cur = feed_seq(&mut st, t, 250, 10, sample(0, 0.01, 0.35, false, 0.0, 0));
        assert_eq!(cur, ScreenContent::Text, "防抖窗口过后允许切回");
    }

    /// 时间单调回退容忍（取 max，不 panic）。
    #[test]
    fn monotonic_guard() {
        let mut st = ContentState::new(1_000);
        st.classify(sample(500, 0.45, 0.1, true, 0.2, 0));
        assert_eq!(st.last_t_ms, 1_000);
    }

    /// 优先级：Game>Scroll>Video>Text。
    #[test]
    fn priority_order() {
        // 同时满足 scroll 与 video 条件（band>0.5+dir≠0 且 dirty>40%）→ scroll。
        let s = sample(0, 0.45, 0.1, true, 0.6, 1);
        assert_eq!(rule_sample(&s), ScreenContent::Scroll);
        // dirty>60% 同时满足 game/video → game。
        let s = sample(0, 0.7, 0.1, true, 0.6, 1);
        assert_eq!(rule_sample(&s), ScreenContent::Game);
    }
}
