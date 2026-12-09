/**
 * M2-7（task-177 P1）：`state` / `stats` 契约收敛。
 *
 * 2.2.0 删旧线：legacy 音频编排器（audio-processor .node + JS 泵）已整体移除，
 * 本文件原「start(legacy) 后 status/running 一致性」组随链路退役；NAE 路径的
 * 状态契约由 `nativeVoiceNaeSession.test.ts` / `nativeVoiceEngineState.test.ts` 承接。
 * 存活部分：
 * ① normalizeActiveEngine 纯函数口径（旧 .node 兼容兜底仍被 NAE stats 复用）；
 * ② legacy 入口移除契约：startLegacySession 恒拒绝、诊断开关失效（防复活回归）。
 */
import { describe, expect, it } from 'vitest'
import {
  createNativeVoiceOrchestrator,
  normalizeActiveEngine,
} from '../main/nativeVoice'

describe('M2-7 activeEngine 归一化', () => {
  it('未上报字段时按 running 兜底（旧 .node 兼容）', () => {
    expect(normalizeActiveEngine({ running: true })).toBe('legacy-native')
    expect(normalizeActiveEngine({ running: false })).toBe('none')
    expect(normalizeActiveEngine(null)).toBe('none')
  })

  it('已知三态原样透出，未知值按 running 兜底', () => {
    expect(normalizeActiveEngine({ activeEngine: 'nae', running: true })).toBe('nae')
    expect(normalizeActiveEngine({ activeEngine: 'legacy-native', running: true })).toBe('legacy-native')
    expect(normalizeActiveEngine({ activeEngine: 'none', running: false })).toBe('none')
    expect(normalizeActiveEngine({ activeEngine: 'weird', running: true })).toBe('legacy-native')
    expect(normalizeActiveEngine({ activeEngine: 'weird', running: false })).toBe('none')
  })
})

describe('M2-7 删旧线移除契约', () => {
  it('startLegacySession 恒拒绝（legacy 链路已移除，不留后门）', async () => {
    const orch = createNativeVoiceOrchestrator({ resolveModules: () => ({ audio: null, share: null }) })
    const r = await orch.startLegacySession({ url: 'wss://x', token: 't', identity: 'u:voice-native' } as any)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('已移除')
    // 未启动任何会话：stats 停留在 idle 口径
    const stats = orch.getStats()
    expect(stats.running).toBe(false)
    expect(stats.activeEngine).toBe('none')
  })

  it('RRT_NAE_LEGACY_DIAGNOSTIC 环境变量不再解锁 legacy 链路', async () => {
    process.env.RRT_NAE_LEGACY_DIAGNOSTIC = '1'
    try {
      const orch = createNativeVoiceOrchestrator({ resolveModules: () => ({ audio: null, share: null }) })
      const r = await orch.startSession({ url: 'wss://x', token: 't', identity: 'u:voice-native' } as any)
      // 无 NAE 可用（share null）→ 拒绝或 renderer-owner，绝不因诊断开关放行 legacy
      expect(r.ok).toBe(false)
      expect(orch.getStats().running).toBe(false)
    } finally {
      delete process.env.RRT_NAE_LEGACY_DIAGNOSTIC
    }
  })

  it('未 start 就 stop / 二次 stop 都保持 idle（早退分支）', () => {
    const orch = createNativeVoiceOrchestrator({ resolveModules: () => ({ audio: null, share: null }) })
    orch.stopSession()
    const a = orch.getStats()
    expect(a.running).toBe(false)
    expect(a.publishedFrames).toBe(0)
    expect(a.activeEngine).toBe('none')

    orch.stopSession()
    const b = orch.getStats()
    expect(b.running).toBe(false)
    expect(b.publishedFrames).toBe(0)
    expect(b.activeEngine).toBe('none')
  })
})
