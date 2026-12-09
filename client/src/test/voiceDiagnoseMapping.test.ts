import { describe, it, expect } from 'vitest'

/**
 * A4/N28（DES-20261002-01 §3.4 (3)）：语音连接诊断结果 → 文案映射纯函数
 * 与主进程端点解析纯函数（net/dgram 探测本体不做回放）。
 */

import {
  formatDiagnoseItem,
  describeDiagnoseResults,
  DIAGNOSE_TARGETS,
  VOICE_FIREWALL_GUIDE,
} from '../renderer/lib/voiceDiagnose'
import { parseLivekitEndpoint } from '../main/voiceDiagnose'

describe('formatDiagnoseItem（诊断单项文案）', () => {
  it('成功项 → ✓ + 名称 + 延迟', () => {
    const line = formatDiagnoseItem({ key: 'api', label: 'API 服务（HTTP）', ok: true, latencyMs: 42 })
    expect(line.startsWith('✓')).toBe(true)
    expect(line).toContain('API 服务')
    expect(line).toContain('42ms')
  })

  it('成功项无延迟数据 → 不渲染延迟段', () => {
    const line = formatDiagnoseItem({ key: 'media', label: '语音媒体（UDP 7882）', ok: true, latencyMs: null })
    expect(line.startsWith('✓')).toBe(true)
    expect(line).not.toContain('ms')
  })

  it('失败项 → ✗ + 名称 + 不可达 + 原因', () => {
    const line = formatDiagnoseItem({ key: 'signaling', label: 'LiveKit 信令（TCP 7880）', ok: false, detail: 'connect ETIMEDOUT' })
    expect(line.startsWith('✗')).toBe(true)
    expect(line).toContain('不可达')
    expect(line).toContain('ETIMEDOUT')
  })

  it('label 缺失 → 回退 DIAGNOSE_TARGETS 注册名', () => {
    const line = formatDiagnoseItem({ key: 'media', label: '', ok: false })
    expect(line).toContain(DIAGNOSE_TARGETS.find((t) => t.key === 'media')!.label)
  })
})

describe('describeDiagnoseResults（全量摘要）', () => {
  const allOkItems = [
    { key: 'api' as const, label: 'API', ok: true, latencyMs: 10 },
    { key: 'signaling' as const, label: '信令', ok: true, latencyMs: 20 },
    { key: 'media' as const, label: '媒体', ok: true, latencyMs: 30 },
  ]

  it('全通 → headline 全部连通 + allOk true + 三行', () => {
    const r = describeDiagnoseResults(allOkItems)
    expect(r.allOk).toBe(true)
    expect(r.headline).toContain('全部连通')
    expect(r.lines).toHaveLength(3)
  })

  it('媒体不通 → allOk false + headline 指引排查', () => {
    const r = describeDiagnoseResults([
      { key: 'api', label: 'API', ok: true },
      { key: 'signaling', label: '信令', ok: true },
      { key: 'media', label: '媒体', ok: false, detail: 'UDP 无响应' },
    ])
    expect(r.allOk).toBe(false)
    expect(r.headline).toContain('排查')
    expect(r.lines[2]).toContain('UDP 无响应')
  })

  it('空结果 → allOk false（不误报全通）', () => {
    expect(describeDiagnoseResults([]).allOk).toBe(false)
  })

  it('防火墙指引包含端口与 TURN 说明', () => {
    expect(VOICE_FIREWALL_GUIDE).toContain('7880')
    expect(VOICE_FIREWALL_GUIDE).toContain('7882')
    expect(VOICE_FIREWALL_GUIDE).toContain('--enable-turn')
  })
})

describe('parseLivekitEndpoint（主进程端点解析）', () => {
  it('ws://host:7880 → host + 7880', () => {
    expect(parseLivekitEndpoint('ws://192.168.1.10:7880')).toEqual({ host: '192.168.1.10', port: 7880 })
  })

  it('ws://host 无端口 → 默认 7880', () => {
    expect(parseLivekitEndpoint('ws://voice.example.com')).toEqual({ host: 'voice.example.com', port: 7880 })
  })

  it('wss://host 无端口 → 443（nginx 反代场景）', () => {
    expect(parseLivekitEndpoint('wss://voice.example.com/livekit')).toEqual({ host: 'voice.example.com', port: 443 })
  })

  it('空/非法输入 → null（诊断项降级为「未配置」）', () => {
    expect(parseLivekitEndpoint(undefined)).toBeNull()
    expect(parseLivekitEndpoint('')).toBeNull()
    expect(parseLivekitEndpoint('not a url')).toBeNull()
  })
})
