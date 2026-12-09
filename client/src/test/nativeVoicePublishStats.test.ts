import { describe, expect, it } from 'vitest'
import { createNativeVoiceOrchestrator, readVoicePublishStats } from '../main/nativeVoice'

// task-73：napi-rs 把 Rust `voice_publish_stats` 导出为 camelCase `voicePublishStats`，
// 历史代码按 snake_case 读取 → 统计恒 null（原生发布断连无法回退 WebRTC）。这条用例锁死两种命名。
// 2.2.0 删旧线：编排器 stats 已统一走 Rust 侧 nae_stats（voicePublishStats 不再喂
// currentStats），但 readVoicePublishStats 纯函数保留导出（M27 归一化兼容层）。

const CAMEL_STATS = {
  running: true,
  connected: true,
  publishedFrames: 137,
  droppedChunks: 2,
  durationMs: 4200,
  lastError: null,
}

const SNAKE_STATS = {
  running: true,
  connected: false,
  publishedFrames: 9,
  droppedChunks: 0,
  durationMs: 900,
  lastError: 'connection lost',
}

function makeOrchestrator(share: any) {
  return createNativeVoiceOrchestrator({
    resolveModules: () => ({ audio: null, share }),
    log: () => {},
  })
}

describe('nativeVoice publish stats（task-73）', () => {
  it('readVoicePublishStats 双命名兼容：camelCase 原样透出', () => {
    expect(readVoicePublishStats({ voicePublishStats: () => CAMEL_STATS })).toEqual(CAMEL_STATS)
  })

  it('只暴露 snake_case voice_publish_stats 时仍可读取（兼容旧 .node 产物）', () => {
    expect(readVoicePublishStats({ voice_publish_stats: () => SNAKE_STATS })).toEqual(SNAKE_STATS)
  })

  it('删旧线契约：无 NAE 会话时 getStats 恒 idle，voicePublishStats 不再喂 stats', () => {
    // legacy 已删：即使 share 暴露 voicePublishStats（running=true），编排器也必须
    // 报 idle——stats 的唯一权威是 Rust 侧 nae_stats，防旧链路复活回归。
    const share = { voicePublishStats: () => CAMEL_STATS }
    const stats = makeOrchestrator(share).getStats()
    expect(stats.running).toBe(false)
    expect(stats.publishedFrames).toBe(0)
    expect(stats.activeEngine).toBe('none')
  })

  it('方法缺失或抛错时安全降级为 null（不中断编排器）', () => {
    expect(readVoicePublishStats(null)).toBeNull()
    expect(readVoicePublishStats({})).toBeNull()
    expect(readVoicePublishStats({ voicePublishStats: () => { throw new Error('boom') } })).toBeNull()
    expect(readVoicePublishStats({ voicePublishStats: 123 })).toBeNull()
    // camelCase 优先于 snake_case
    expect(readVoicePublishStats({
      voicePublishStats: () => CAMEL_STATS,
      voice_publish_stats: () => SNAKE_STATS,
    })).toEqual(CAMEL_STATS)
  })
})
