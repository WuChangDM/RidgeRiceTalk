import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  DISCONNECT_REASON_PARTICIPANT_REMOVED,
  DISCONNECT_REASON_SERVER_SHUTDOWN,
  explainVoiceDisconnect,
  shouldFlagAdminMuted,
} from '@lib/voiceAdminState'

// H3（task-186）：管理员踢人 / 静音的判定逻辑。
// 断开原因枚举取自 livekit-client 的 `livekit.DisconnectReason`
// （node_modules/livekit-client/dist/livekit-client.esm.mjs：SERVER_SHUTDOWN=3、
// PARTICIPANT_REMOVED=4，由服务端 RemoveParticipant API 触发）。

const voiceStoreSrc = readFileSync(join(process.cwd(), 'src/renderer/stores/voice/voiceStore.ts'), 'utf8')
const appSrc = readFileSync(join(process.cwd(), 'src/renderer/App.tsx'), 'utf8')
const mainLayoutSrc = readFileSync(join(process.cwd(), 'src/renderer/pages/MainLayout/MainLayout.tsx'), 'utf8')

describe('explainVoiceDisconnect（断线原因分档）', () => {
  it('被管理员踢出（PARTICIPANT_REMOVED=4）→ 明确提示，且提示「不会自动重连」', () => {
    const e = explainVoiceDisconnect(DISCONNECT_REASON_PARTICIPANT_REMOVED)
    expect(e.category).toBe('kick')
    expect(e.title).toBe('你已被移出语音频道')
    expect(e.content).toContain('不会自动重连')
  })

  it('服务端关停（SERVER_SHUTDOWN=3）→ 与服务中断开区分开，同样不自动重连', () => {
    const e = explainVoiceDisconnect(DISCONNECT_REASON_SERVER_SHUTDOWN)
    expect(e.category).toBe('server-shutdown')
    expect(e.content).toContain('不会自动重连')
  })

  it('用户自己离开（CLIENT_INITIATED=1）→ 不弹提示', () => {
    const e = explainVoiceDisconnect(1)
    expect(e.category).toBe('self')
    expect(e.title).toBe('')
  })

  it('未知原因 / 网络断 → 通用「非预期断线」提示', () => {
    expect(explainVoiceDisconnect(undefined).category).toBe('network')
    expect(explainVoiceDisconnect(8).title).toBe('语音连接已断开')
  })
})

describe('shouldFlagAdminMuted（管理员静音判定）', () => {
  it('本地未静音 + 服务端说静音 + 之前不是 → 翻转', () => {
    expect(shouldFlagAdminMuted({ localMuted: false, remoteMuted: true, previousAdminMuted: false })).toBe(true)
  })

  it('用户自己点了静音 → 不误标成管理员静音', () => {
    expect(shouldFlagAdminMuted({ localMuted: true, remoteMuted: true, previousAdminMuted: false })).toBe(false)
  })

  it('已经是管理员静音态 → 不重复翻转（避免每次全量广播重复弹提示）', () => {
    expect(shouldFlagAdminMuted({ localMuted: false, remoteMuted: true, previousAdminMuted: true })).toBe(false)
  })

  it('服务端说未静音 / 字段缺失 → 不翻转', () => {
    expect(shouldFlagAdminMuted({ localMuted: false, remoteMuted: false, previousAdminMuted: true })).toBe(false)
    expect(shouldFlagAdminMuted({ localMuted: false, remoteMuted: undefined, previousAdminMuted: false })).toBe(false)
  })
})

describe('接线（源码级，防逻辑被绕过）', () => {
  it('voiceStore 用 explainVoiceDisconnect 处理 Disconnected，并声明 adminMuted 状态', () => {
    expect(voiceStoreSrc).toContain('explainVoiceDisconnect(')
    expect(voiceStoreSrc).toContain('adminMuted: boolean')
    expect(voiceStoreSrc).toContain('noteAdminMuted: (muted: boolean) => void')
    // 踢人分支不允许出现「自动重连」：确认没有在 Disconnected 里调用 joinVoice
    const disconnectedBlock = voiceStoreSrc.slice(
      voiceStoreSrc.indexOf('RoomEvent.Disconnected'),
      voiceStoreSrc.indexOf('RoomEvent.Reconnecting'),
    )
    expect(disconnectedBlock).not.toContain('joinVoice(')
  })

  it('App.tsx 消费 channel_deleted，并把参与者快照里自己的 isMuted 同步给 noteAdminMuted', () => {
    expect(appSrc).toContain("data.type === 'channel_deleted'")
    expect(appSrc).toContain('handleChannelDeletedEvent(data.payload || {})')
    expect(appSrc).toContain('noteAdminMuted(')
  })

  it('MainLayout 有可见的「管理员静音」徽标（不是静默失声）', () => {
    expect(mainLayoutSrc).toContain('mic-admin-muted-badge')
    expect(mainLayoutSrc).toContain('管理员已静音')
  })
})
