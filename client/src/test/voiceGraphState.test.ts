import { describe, it, expect } from 'vitest'
import {
  VOICE_GRAPH_DEVICE_ID_MAX,
  VOICE_GRAPH_REPORT_MIN_INTERVAL_MS,
  VOICE_GRAPH_STATE_SCHEMA_VERSION,
  createInitialVoiceGraphState,
  mergeVoiceGraphState,
  sanitizeDeviceId,
  shouldAcceptVoiceGraphReport,
} from '../main/voiceGraphState'

// M7-3（task-57）：main 侧播放图状态合并/脱敏/限频单测（M7 设计 §7 字段白名单）。

describe('voiceGraphState / M7-3 main 侧状态合并', () => {
  it('初始状态：off/legacy-elements/空设备', () => {
    const st = createInitialVoiceGraphState()
    expect(st).toEqual({
      schemaVersion: VOICE_GRAPH_STATE_SCHEMA_VERSION,
      mode: 'off',
      running: false,
      outputDeviceId: null,
      sinkSupported: false,
      backend: 'legacy-elements',
      activeEngine: 'unknown',
      activeSource: '',
      refSource: '',
      lastReportAt: 0,
    })
  })

  it('deviceId 脱敏：≤8 原样，>8 截断加省略号', () => {
    expect(VOICE_GRAPH_DEVICE_ID_MAX).toBe(8)
    expect(sanitizeDeviceId('dev-1')).toBe('dev-1')
    expect(sanitizeDeviceId('  dev-2  ')).toBe('dev-2')
    expect(sanitizeDeviceId('0123456789abcdef')).toBe('01234567…')
    expect(sanitizeDeviceId('')).toBeNull()
    expect(sanitizeDeviceId(null)).toBeNull()
    expect(sanitizeDeviceId(undefined)).toBeNull()
    expect(sanitizeDeviceId(123)).toBeNull()
  })

  it('合法上报合并 mode/running/sinkSupported，backend 由 mode 推导', () => {
    const now = 1_000_000
    const st = mergeVoiceGraphState(
      createInitialVoiceGraphState(),
      { mode: 'on', running: true, outputDeviceId: 'dev-abc', sinkSupported: true },
      { activeEngine: 'nae', activeSource: 'process-loopback', refSource: 'process-loopback' },
      now,
    )
    expect(st.mode).toBe('on')
    expect(st.running).toBe(true)
    expect(st.backend).toBe('web-graph')
    expect(st.outputDeviceId).toBe('dev-abc')
    expect(st.sinkSupported).toBe(true)
    expect(st.activeEngine).toBe('nae')
    expect(st.activeSource).toBe('process-loopback')
    expect(st.refSource).toBe('process-loopback')
    expect(st.lastReportAt).toBe(now)
  })

  it('mode=off 时 backend 强制 legacy-elements 且 running=false', () => {
    const st = mergeVoiceGraphState(
      createInitialVoiceGraphState(),
      { mode: 'off', running: true, backend: 'web-graph' },
      {},
      1,
    )
    expect(st.mode).toBe('off')
    expect(st.running).toBe(false)
    expect(st.backend).toBe('legacy-elements')
  })

  it('非法字段保留旧值（不因异常上报破坏状态）', () => {
    const prev = {
      ...createInitialVoiceGraphState(),
      mode: 'shadow' as const,
      running: true,
      outputDeviceId: 'dev-old',
      sinkSupported: true,
      lastReportAt: 50,
    }
    const st = mergeVoiceGraphState(
      prev,
      { mode: 'bogus' as never, running: 'yes' as never, outputDeviceId: 42 as never, sinkSupported: 'x' as never },
      {},
      100,
    )
    expect(st.mode).toBe('shadow')
    expect(st.running).toBe(true)
    expect(st.outputDeviceId).toBe('dev-old')
    expect(st.sinkSupported).toBe(true)
  })

  it('未上报 outputDeviceId 保留上一版；显式 null 清空为默认', () => {
    const first = mergeVoiceGraphState(
      createInitialVoiceGraphState(),
      { mode: 'on', outputDeviceId: 'dev-abc' },
      {},
      1,
    )
    const second = mergeVoiceGraphState(first, { mode: 'on' }, {}, 2)
    expect(second.outputDeviceId).toBe('dev-abc')
    const third = mergeVoiceGraphState(second, { mode: 'on', outputDeviceId: null }, {}, 3)
    expect(third.outputDeviceId).toBeNull()
  })

  it('上报限频：<1000ms 拒绝、≥1000ms 接受', () => {
    expect(VOICE_GRAPH_REPORT_MIN_INTERVAL_MS).toBe(1000)
    // 0=从未上报：首报永远接受（避免启动期丢状态）
    expect(shouldAcceptVoiceGraphReport(0, 1)).toBe(true)
    // 已上报：<1000ms 拒绝、≥1000ms 接受
    expect(shouldAcceptVoiceGraphReport(5000, 5999)).toBe(false)
    expect(shouldAcceptVoiceGraphReport(5000, 6000)).toBe(true)
    expect(shouldAcceptVoiceGraphReport(5000, 6001)).toBe(true)
  })

})
