// E2EE 状态面（T-P42-05 / DES-20261124-01）。
//
// 会话启用 passphrase E2EE 时，livekit SDK 在加解密状态变化时发
// `RoomEvent::E2eeStateChanged{participant, state}`；本模块把它落成会话级计数器
// （会话线程写、napi 读，仿 [`super::video::VideoShared`] 范式），
// 经 `NaeStats.e2ee` 快照出 JSONL——验收判据「FrameCryptor Ok(JSONL)」的取数点。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// 加密状态计数器（per-participant 最新状态 + 状态迁移累计）。
#[derive(Default)]
pub struct E2eeShared {
    /// 本会话是否启用 E2EE（连接前由 NaeStartOptions.e2ee_key 写入）。
    enabled: AtomicBool,
    /// 各 participant 的最新 FrameCryptor 状态（Ok/MissingKey/…，字符串用 SDK 的 Debug 形态）。
    states: Mutex<HashMap<String, String>>,
    /// 每个状态名累计出现的次数（state→count；Into 累计不重置）。
    transitions: Mutex<HashMap<String, u64>>,
    /// 最近一次状态变化的 Unix 毫秒（0=从未）。
    last_state_at_ms: AtomicU64,
}

impl E2eeShared {
    pub fn new() -> Self {
        Self::default()
    }

    /// 连接前标记启用。
    pub fn set_enabled(&self, v: bool) {
        self.enabled.store(v, Ordering::Relaxed);
    }

    pub fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    /// 记一次状态变化（会话线程；participant 身份为键，后写覆盖）。
    pub fn note_state(&self, participant: &str, state: &str) {
        self.states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(participant.to_string(), state.to_string());
        *self
            .transitions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(state.to_string())
            .or_insert(0) += 1;
        self.last_state_at_ms.store(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0),
            Ordering::Relaxed,
        );
    }

    /// 指定 participant 的最新状态（None=未见该参与者/未启用）。
    pub fn state_of(&self, participant: &str) -> Option<String> {
        self.states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(participant)
            .cloned()
    }

    /// 会话收尾清（统计口径与 video::VideoShared::clear 一致：累计迁移不重置）。
    pub fn clear(&self) {
        self.states
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}

/// E2EE 统计快照（SessionStatsSnapshot.e2ee 字段）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct E2eeStatsSnapshot {
    /// 本会话是否启用 E2EE。
    pub enabled: bool,
    /// 自身（local）participant 的最新状态（None=未收到事件）。
    pub local_state: Option<String>,
    /// 全部参与者的最新状态（identity→state）。
    pub states: HashMap<String, String>,
    /// 状态迁移累计（state→count），如 {"Ok": 6}。
    pub transitions: HashMap<String, u64>,
    /// 最近一次状态变化的 Unix 毫秒（0=从未）。
    pub last_state_at_ms: u64,
}

impl From<&E2eeShared> for E2eeStatsSnapshot {
    fn from(e: &E2eeShared) -> Self {
        Self {
            enabled: e.enabled(),
            local_state: e.state_of("local"),
            states: e
                .states
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .clone(),
            transitions: e
                .transitions
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .clone(),
            last_state_at_ms: e.last_state_at_ms.load(Ordering::Relaxed),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn e2ee_shared_note_and_snapshot() {
        let e = E2eeShared::new();
        assert!(!e.enabled());
        e.set_enabled(true);
        assert!(e.enabled());

        e.note_state("local", "Ok");
        e.note_state("local", "Ok");
        e.note_state("p-b", "MissingKey");

        assert_eq!(e.state_of("local").as_deref(), Some("Ok"));
        assert_eq!(e.state_of("p-b").as_deref(), Some("MissingKey"));
        assert_eq!(e.state_of("p-none"), None);

        let snap = E2eeStatsSnapshot::from(&e);
        assert!(snap.enabled);
        assert_eq!(snap.local_state.as_deref(), Some("Ok"));
        assert_eq!(snap.transitions.get("Ok"), Some(&2));
        assert_eq!(snap.transitions.get("MissingKey"), Some(&1));
        assert!(snap.last_state_at_ms > 0);
    }

    #[test]
    fn e2ee_shared_clear_keeps_transitions() {
        let e = E2eeShared::new();
        e.note_state("local", "Ok");
        e.clear();
        assert_eq!(e.state_of("local"), None);
        let snap = E2eeStatsSnapshot::from(&e);
        assert_eq!(snap.transitions.get("Ok"), Some(&1), "累计迁移不因会话收尾重置");
    }
}
