// P0-4 回归：麦克风增益由「0–2 线性倍率 + 硬削波」改为「dB + 软限幅」。
// 渲染侧只负责滑块 % → dB；主进程负责 dB → 线性 + tanh 软限幅
// （软限幅实现留在 src/main/nativeVoice.ts，避免 renderer/main 交叉引用，
//   这里用源码级断言钉住它没有被改回硬 clamp）。
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MIC_GAIN_MAX_DB, MIC_GAIN_MIN_DB, clampGainDb, micVolumeToDb } from '@lib/micGain'

const nativeVoiceSrc = readFileSync(join(process.cwd(), 'src/main/nativeVoice.ts'), 'utf8')
const voiceStoreSrc = readFileSync(
  join(process.cwd(), 'src/renderer/stores/voice/voiceStore.ts'),
  'utf8',
)

describe('micVolumeToDb（P0-4）', () => {
  it('100% = 0 dB，200% ≈ +6.02 dB，50% ≈ -6.02 dB', () => {
    expect(micVolumeToDb(100)).toBeCloseTo(0, 6)
    expect(micVolumeToDb(200)).toBeCloseTo(6.0206, 3)
    expect(micVolumeToDb(50)).toBeCloseTo(-6.0206, 3)
  })

  it('0% 与非法值落到下限而不是 -Infinity', () => {
    expect(micVolumeToDb(0)).toBe(MIC_GAIN_MIN_DB)
    expect(micVolumeToDb(-5)).toBe(MIC_GAIN_MIN_DB)
    expect(micVolumeToDb(Number.NaN)).toBe(MIC_GAIN_MIN_DB)
  })

  it('clampGainDb 把越界值压到 -20..+12', () => {
    expect(clampGainDb(50)).toBe(MIC_GAIN_MAX_DB)
    expect(clampGainDb(-50)).toBe(MIC_GAIN_MIN_DB)
    expect(clampGainDb(Number.POSITIVE_INFINITY)).toBe(0)
    expect(clampGainDb(3)).toBe(3)
  })
})

describe('主进程增益/限幅接线（P0-4）', () => {
  // 2.2.0 删旧线：JS 泵（pumpTick/dbToLinear 接线）已移除——增益/限幅在 NAE Rust 内
  // 应用；本条改为钉住纯函数仍在导出（软限幅公式供 M27 与历史口径回归）。
  it('dbToLinear/softLimitSample 纯函数保留导出且公式未被改回硬 clamp', () => {
    expect(nativeVoiceSrc).toMatch(/export function dbToLinear\(/)
    expect(nativeVoiceSrc).toMatch(/export function softLimitSample\(/)
    expect(nativeVoiceSrc).not.toMatch(/v\s*>\s*1\s*\?\s*1\s*:/)
  })

  it('软限幅 -1 dBFS 以下线性、以上单调压峰且不越过 0 dBFS', async () => {
    // 直接复用 main 侧实现的公式语义（与 nativeVoice.ts 中 SOFT_LIMIT_KNEE 同值）。
    // 修正记录（2026-11-04）：原断言 `limit(8) < 1` 与实现语义不符——f64 下
    // tanh((|x|-knee)/head) 在 |x| ≳ 1.5 时就返回 1，于是输出恰好等于 ceiling 1.0
    // （=0 dBFS，不是溢出，也不会被 i16 转换回绕）。契约应表述为：
    //   · knee 以下严格线性；· 之上单调不减；· 任何输入都 ≤ 1.0 且 ≥ -1.0。
    const knee = 0.891251
    const limit = (x: number) => {
      const a = Math.abs(x)
      if (a <= knee) return x
      const head = 1 - knee
      const y = knee + head * Math.tanh((a - knee) / head)
      return x < 0 ? -y : y
    }
    // ① knee 以下线性
    expect(limit(0.5)).toBe(0.5)
    expect(limit(-0.8)).toBe(-0.8)
    expect(limit(knee)).toBe(knee)
    // ② knee 上方仍有「压峰」：刚过膝点处输出小于原值、且小于 ceiling
    expect(limit(1.0)).toBeGreaterThan(knee)
    expect(limit(1.0)).toBeLessThan(1.0)
    expect(limit(-1.0)).toBeGreaterThan(-1.0)
    // ③ 单调不减 + 永不越界（含极端输入）
    let prev = -Infinity
    for (const x of [0, 0.5, knee, 1.0, 1.2, 2, 4, 8, 20, 100]) {
      const y = limit(x)
      expect(y).toBeGreaterThanOrEqual(prev)
      expect(y).toBeLessThanOrEqual(1.0)
      prev = y
    }
    // ④ 负半轴对称
    for (const x of [1.0, 2, 8, 100]) expect(limit(-x)).toBeCloseTo(-limit(x), 12)
    // ⑤ 与生产实现同源：knee 常量与 tanh 形状必须一致，防止测试公式漂移
    expect(nativeVoiceSrc).toContain('const SOFT_LIMIT_KNEE = 0.891251')
    expect(nativeVoiceSrc).toMatch(/Math\.tanh\(\(a - SOFT_LIMIT_KNEE\) \/ head\)/)
  })

  it('voiceStore 传 dB（gainDb）而不是 0-2 倍率', () => {
    expect(voiceStoreSrc).not.toMatch(/gain:\s*(voiceState|get\(\))\.micVolume\s*\/\s*100/)
    // 2.2.0 删旧线：joinVoice 与 setInputDevice/startNae 两处原生启动传 gainDb
    //（第三处 setMicVolume 走 setGain(micVolumeToDb(clamped))，见下）。
    // T-P42-03：joinVoice 全原生分支 nvApiFull.start 为第四处——三条原生启动链
    //（legacy fallback / 全原生直连 / 设备热切换重启）同传 dB 口径。
    expect((voiceStoreSrc.match(/gainDb:\s*micVolumeToDb\(/g) ?? []).length).toBe(3)
    expect(voiceStoreSrc).toContain('setGain(micVolumeToDb(clamped))')
  })
})
