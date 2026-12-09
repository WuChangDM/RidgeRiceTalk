import { describe, it, expect } from 'vitest'
// N8（审查-2026-0930）TTS 音色真实化：音色归一化纯函数用例。
// 直接从 botStore 导入源函数（非复制逻辑），保证测试与实现同步。
// 注意：本机 NAS 映射盘 vitest 不可用，用例在正常本地/CI 环境运行。
import { normalizeVoiceSelection, type TTSVoiceOption } from '@stores/bot/botStore'

const voices: TTSVoiceOption[] = [
  { id: '0', name: '默认音色' },
  { id: '1', name: '音色 2' },
  { id: '2', name: '音色 3' },
]

describe('normalizeVoiceSelection', () => {
  it('keeps current selection when it exists in the server list', () => {
    expect(normalizeVoiceSelection(voices, '1')).toBe('1')
    expect(normalizeVoiceSelection(voices, '0')).toBe('0')
  })

  it('falls back to the first voice when current is stale (e.g. leftover Azure name)', () => {
    // 旧版硬编码的 Azure 音色名不在服务端清单中，应回落到第一项
    expect(normalizeVoiceSelection(voices, 'zh-CN-XiaoxiaoNeural')).toBe('0')
    expect(normalizeVoiceSelection(voices, '')).toBe('0')
  })

  it('returns empty string for an empty list (engine unavailable / not loaded)', () => {
    expect(normalizeVoiceSelection([], '0')).toBe('')
    expect(normalizeVoiceSelection([], '')).toBe('')
  })

  it('returns empty string when voices is null/undefined (defensive)', () => {
    expect(normalizeVoiceSelection(null as unknown as TTSVoiceOption[], '0')).toBe('')
    expect(normalizeVoiceSelection(undefined as unknown as TTSVoiceOption[], '')).toBe('')
  })

  it('handles a single-voice list (MeloTTS zh_en real shape)', () => {
    const single: TTSVoiceOption[] = [{ id: '0', name: '默认音色' }]
    expect(normalizeVoiceSelection(single, '')).toBe('0')
    expect(normalizeVoiceSelection(single, '0')).toBe('0')
    expect(normalizeVoiceSelection(single, 'x')).toBe('0')
  })
})
