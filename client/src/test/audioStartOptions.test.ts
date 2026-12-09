// P0-1/P0-5/P0-7 集成回归：原生发布的启动参数形态。
// 2.2.0 删旧线：legacy `startVoicePublish`（JS 侧三参数→对象调用）与 JS 泵
// 已移除——发布参数现由 NAE Rust 侧 `nae_start_capture`（napi 对象）承接。
// 2.2.0 W3 修正：napi-rs 2.16 按 camelCase 生成对象属性，TS 必须传 camelCase
// （历史 bug：snake_case 入参被静默忽略）；本文件同时钉住设备名字段。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveAudioBitrate, DEFAULT_AUDIO_BITRATE } from '@lib/voiceQuality'

const nativeVoiceSrc = readFileSync(join(process.cwd(), 'src/main/nativeVoice.ts'), 'utf8')
const voiceStoreSrc = readFileSync(
  join(process.cwd(), 'src/renderer/stores/voice/voiceStore.ts'),
  'utf8',
)

describe('原生发布启动参数（P0-1/P0-5/P0-7）', () => {
  // 2.2.0 删旧线：legacy startVoicePublish 调用已移除；NAE 启动走 naeStartCapture，
  // 参数由编排器映射（max_bitrate/dtx/queue_size_ms 在 Rust 侧 clamp）。
  it('编排器不再持有 legacy startVoicePublish 调用（删旧线契约）', () => {
    expect(nativeVoiceSrc).not.toMatch(/share\.startVoicePublish\(/)
    expect(nativeVoiceSrc).not.toMatch(/startVoicePublish\(opts\.url\s*,/)
  })

  it('NativeVoiceStartOptions 暴露 maxBitrate/dtx/queueSizeMs/deviceName/renderDeviceName', () => {
    for (const field of [
      'maxBitrate?: number',
      'dtx?: boolean',
      'queueSizeMs?: number',
      'deviceName?: string',
      'renderDeviceName?: string',
      'downlink?: boolean',
      'aecRef?: string',
    ]) {
      expect(nativeVoiceSrc).toContain(field)
    }
  })

  it('W3：NAE 启动实参用 camelCase，且不再出现 snake_case 入参', () => {
    const naeSrc = readFileSync(join(process.cwd(), 'src/main/nativeVoiceNae.ts'), 'utf8')
    // Rust napi 对象字段：deviceName/renderDeviceName/maxBitrate/queueSizeMs/gainDb
    for (const bad of ['device_id', 'max_bitrate', 'queue_size_ms', 'gain_db', 'render_device_id']) {
      // 允许注释里出现历史字段名，禁止任何对象字面量/接口声明
      expect(naeSrc).not.toMatch(new RegExp(`${bad}\\s*[?:]`))
      expect(nativeVoiceSrc).not.toMatch(new RegExp(`${bad}\\s*[?:]`))
    }
    expect(nativeVoiceSrc).toMatch(/deviceName:\s*opts\.deviceName/)
    expect(nativeVoiceSrc).toMatch(/maxBitrate:\s*opts\.maxBitrate/)
    expect(nativeVoiceSrc).toMatch(/queueSizeMs:\s*opts\.queueSizeMs/)
  })

  it('W3：render 参考源进入 canonical 白名单（UI/诊断不再回落 off）', () => {
    expect(nativeVoiceSrc).toContain("'render',")
  })

  it('voiceStore 两处原生启动都传码率档位与 20ms 队列', () => {
    // 只统计 nvApi.start({…}) 的原生启动实参：joinVoice 与 setInputDevice 的
    // startNae（2.2.0 删旧线后为两处；M7-3 的第三处即 startNae 本身）。
    const nativeStarts = [...voiceStoreSrc.matchAll(/nvApi(?:Checked)?\.start\(\{/g)]
    expect(nativeStarts).toHaveLength(2)
    for (const m of nativeStarts) {
      const block = voiceStoreSrc.slice(m.index!, voiceStoreSrc.indexOf('})', m.index!))
      expect(block).toMatch(/maxBitrate:\s*(?:audioBitrate|resolveAudioBitrate\()/)
      expect(block).toMatch(/queueSizeMs:\s*20/)
      expect(block).toMatch(/dtx:\s*true/)
      expect(block).toContain('gainDb: micVolumeToDb(')
    }
  })

  it('静音语义已移至 NAE（P0-5）：JS 泵与零帧推送不再存在', () => {
    expect(nativeVoiceSrc).not.toContain('Buffer.alloc(EXPECTED_SAMPLES_PER_TICK')
    expect(nativeVoiceSrc).not.toContain('function pumpTick()')
    expect(nativeVoiceSrc).not.toContain('pushVoicePcm(zeros)')
    // NAE 静音 = 停引擎（stopNae），由 nativeVoiceNaeSession 钉住行为
    expect(nativeVoiceSrc).toMatch(/stopNae\(/)
  })

  it('码率档位映射仍是 32k/64k/96k/128k（Rust 侧 clamp 8k..512k）', () => {
    expect(resolveAudioBitrate('auto', 'fluent')).toBe(32000)
    expect(resolveAudioBitrate('auto', 'standard')).toBe(64000)
    expect(resolveAudioBitrate('high', null)).toBe(96000)
    expect(resolveAudioBitrate('ultra', null)).toBe(128000)
    expect(DEFAULT_AUDIO_BITRATE).toBe(64000)
  })
})
