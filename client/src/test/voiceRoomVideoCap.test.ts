import { describe, expect, it } from 'vitest'
import { parseVideoCapFromToken, clampBitrateToCap } from '../renderer/stores/voice/voiceStore'

// T-P3C-08：房间视频码率上限（token metadata video_max_kbps）解析与档位钳制纯函数。
// 服务端 T-P3C-03 在 token metadata 写 {voice_quality, video_max_kbps,
// video_source_policy, video_cap_enforced?}；客户端解析后对屏幕共享两路径
// （原生 nativePreset.encoding.maxBitrate / Chromium screenShareEncoding）
// 取 min(preset, cap*1000)，共享不断流只降画质。

/** 构造形如服务端签发的 JWT（header.payload.signature；不验签，payload base64url）。 */
function makeToken(metadata: Record<string, unknown> | string | null): string {
  const header = { alg: 'HS256', typ: 'JWT' }
  const payload: Record<string, unknown> = { iss: 'rrt', exp: 9999999999 }
  if (metadata !== null) payload.metadata = metadata
  const enc = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  return `${enc(header)}.${enc(payload)}.sig`
}

describe('T-P3C-08 parseVideoCapFromToken', () => {
  it('解析服务端 metadata 三键中的 video_max_kbps（数字字符串形式）', () => {
    const token = makeToken(JSON.stringify({ voice_quality: 'standard', video_max_kbps: '4500', video_source_policy: 'coexist' }))
    expect(parseVideoCapFromToken(token)).toBe(4500)
  })

  it('video_max_kbps 为数字字面量时同样解析', () => {
    const token = makeToken(JSON.stringify({ video_max_kbps: 3000 }))
    expect(parseVideoCapFromToken(token)).toBe(3000)
  })

  it('cap=0（服务端「不限」语义）原样返回 0', () => {
    const token = makeToken(JSON.stringify({ video_max_kbps: '0' }))
    expect(parseVideoCapFromToken(token)).toBe(0)
  })

  it('无 metadata 键 / metadata 非 JSON / token 残缺 → 0（不限，静默降级）', () => {
    expect(parseVideoCapFromToken(makeToken(null))).toBe(0)
    expect(parseVideoCapFromToken(makeToken('not-json'))).toBe(0)
    expect(parseVideoCapFromToken(makeToken(JSON.stringify({ voice_quality: 'high' })))).toBe(0)
    expect(parseVideoCapFromToken('garbage')).toBe(0)
    expect(parseVideoCapFromToken('a.b')).toBe(0)
  })

  it('负值视为非法回落 0', () => {
    const token = makeToken(JSON.stringify({ video_max_kbps: '-100' }))
    expect(parseVideoCapFromToken(token)).toBe(0)
  })
})

describe('T-P3C-08 clampBitrateToCap', () => {
  it('档位超过上限：取 min 并标记被钳制（5000k 档遇 3000k cap → 3000_000）', () => {
    const r = clampBitrateToCap(5_000_000, 3000)
    expect(r.bitrate).toBe(3_000_000)
    expect(r.clamped).toBe(true)
  })

  it('档位低于上限：原样通过不标记', () => {
    const r = clampBitrateToCap(2_500_000, 3000)
    expect(r.bitrate).toBe(2_500_000)
    expect(r.clamped).toBe(false)
  })

  it('cap=0（不限）：任何档位原样通过', () => {
    const r = clampBitrateToCap(15_000_000, 0)
    expect(r.bitrate).toBe(15_000_000)
    expect(r.clamped).toBe(false)
  })

  it('恰好等于上限：不视为被钳制（≤ 边界放行）', () => {
    const r = clampBitrateToCap(3_000_000, 3000)
    expect(r.bitrate).toBe(3_000_000)
    expect(r.clamped).toBe(false)
  })
})
