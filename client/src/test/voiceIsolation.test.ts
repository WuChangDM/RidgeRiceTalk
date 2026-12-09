// P0-3 回归：Room 的 audioCaptureDefaults 必须显式关闭浏览器原生「语音隔离」。
// livekit-client 的 defaultCaptureOptions 会注入 voiceIsolation:true，与降噪叠加
// 会出现「水下感/吞字」，且设置页的 AEC/NS/AGC 开关覆盖不到它。
// 这里不做完整 store 装配（需要 mock livekit-client / token API / 音频设备），
// 而是直接校验构造参数来源，防止后续重构时被误改回默认值。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SRC = readFileSync(join(process.cwd(), 'src/renderer/stores/voice/voiceStore.ts'), 'utf8')

describe('voiceStore Room 捕获参数（P0-3）', () => {
  it('audioCaptureDefaults 显式设置 voiceIsolation:false', () => {
    const start = SRC.indexOf('audioCaptureDefaults: {')
    expect(start).toBeGreaterThan(-1)
    // 取到该对象结束：从 start 起找第一个 `},`（缩进对齐的对象闭合）
    const end = SRC.indexOf('\n              },', start)
    expect(end).toBeGreaterThan(start)
    const block = SRC.slice(start, end)
    expect(block).toContain('voiceIsolation: false')
    // 只允许一处「行首即 voiceIsolation 键」的写法（注释里提到 voiceIsolation:true 不算）。
    // 不能用 `/voiceIsolation:\s*(true|[^f])/`：`\s*` 可匹配零个字符，
    // 于是 `[^f]` 会匹配到值前面的空格，对正确的 `false` 也误报（2026-11-04 修正）。
    expect(block.match(/^\s*voiceIsolation\s*:/gm) ?? []).toHaveLength(1)
    expect(block).not.toMatch(/^\s*voiceIsolation\s*:\s*true/m)
  })

  it('NS 仍由设置项 agc 输入（不被 voiceIsolation 改动连带影响）', () => {
    const start = SRC.indexOf('audioCaptureDefaults: {')
    const block = SRC.slice(start, SRC.indexOf('\n              },', start))
    expect(block).toContain('noiseSuppression: get().agc !== false')
    expect(block).toContain('echoCancellation: get().aec !== false')
  })
})
