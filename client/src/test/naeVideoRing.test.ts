/**
 * T-P41-03：NAE 视频帧环读侧纯函数单测（验收①「含帧环纯逻辑新用例」）。
 * 覆盖：i420SlotBytes（与 Rust video.rs 整数除法同式）/ isDrawableFrame（帧验收）
 * / seqGate（乱序/回退/跳变三分支）/ i420ToRgba（BT.601 limited 往返）。
 * 布局常量契约与 native-screenshare/src/nae/video.rs 漂移即缺陷（记档）。
 */
import { describe, it, expect } from 'vitest'
import {
  NAE_VIDEO_RING_LAYOUT,
  NAE_VIDEO_RING_SLOTS,
  NAE_VIDEO_RING_HEADER_SIZE,
  NAE_VIDEO_RING_CTRL_SIZE,
  i420SlotBytes,
  videoRingSlotStride,
  isDrawableFrame,
  seqGate,
  i420PlaneSlices,
  i420ToRgba,
  NAE_GL_VS_SRC,
  NAE_GL_FS_SRC,
  NaeVideoGlRenderer,
} from '@lib/naeVideoRing'

describe('naeVideoRing 布局常量（契约锚点）', () => {
  it('布局版本与 4 槽/32B 槽头/64B 控制块与 Rust v1 契约一致', () => {
    expect(NAE_VIDEO_RING_LAYOUT).toBe('v1:4slot:hdr32')
    expect(NAE_VIDEO_RING_SLOTS).toBe(4)
    expect(NAE_VIDEO_RING_HEADER_SIZE).toBe(32)
    expect(NAE_VIDEO_RING_CTRL_SIZE).toBe(64)
  })

  it('i420SlotBytes 与 Rust usize 整数除法同式（奇数 w*h 向下取整）', () => {
    expect(i420SlotBytes(1920, 1080)).toBe(3110400)
    expect(i420SlotBytes(640, 480)).toBe(460800)
    // 3×3 像素：3*3*3/2 = 13.5 → Rust usize 除法得 13（JS 必须同样 floor，否则容量校验漂移）
    expect(i420SlotBytes(3, 3)).toBe(13)
    expect(i420SlotBytes(1, 1)).toBe(1)
  })

  it('videoRingSlotStride：槽头 + 容量向上 8B 取整', () => {
    expect(videoRingSlotStride(460800)).toBe(460800 + 32) // 460800 % 8 === 0
    expect(videoRingSlotStride(13)).toBe(32 + 16) // 13 → 16（8B 对齐）
  })
})

describe('isDrawableFrame（读侧帧验收）', () => {
  it('合法 1080p 帧通过', () => {
    expect(isDrawableFrame({ seq: 1, width: 1920, height: 1080 }, i420SlotBytes(1920, 1080))).toBe(true)
  })

  it('seq=0（尚无帧）/负数/非整数拒绝', () => {
    const okLen = i420SlotBytes(1920, 1080)
    expect(isDrawableFrame({ seq: 0, width: 1920, height: 1080 }, okLen)).toBe(false)
    expect(isDrawableFrame({ seq: -1, width: 1920, height: 1080 }, okLen)).toBe(false)
    expect(isDrawableFrame({ seq: 1.5, width: 1920, height: 1080 }, okLen)).toBe(false)
    expect(Number.isNaN(seqGate(0, Number.NaN).delta)).toBe(true) // NaN 输入由 isDrawableFrame 拦截
  })

  it('w/h 非法或超建池上限拒绝（防越界/脏帧）', () => {
    const okLen = i420SlotBytes(1920, 1080)
    expect(isDrawableFrame({ seq: 1, width: 0, height: 1080 }, okLen)).toBe(false)
    expect(isDrawableFrame({ seq: 1, width: 1920, height: 0 }, okLen)).toBe(false)
    expect(isDrawableFrame({ seq: 1, width: 1921, height: 1080 }, okLen)).toBe(false)
    expect(isDrawableFrame({ seq: 1, width: 1920, height: 1081 }, okLen)).toBe(false)
  })

  it('planes 字节数与分辨率容量不符拒绝（半帧/脏帧）', () => {
    expect(isDrawableFrame({ seq: 1, width: 640, height: 480 }, 460799)).toBe(false)
    expect(isDrawableFrame({ seq: 1, width: 640, height: 480 }, 460801)).toBe(false)
    expect(isDrawableFrame({ seq: 1, width: 640, height: 480 }, 460800)).toBe(true)
  })
})

describe('seqGate（乱序/缺帧不撕裂——验收④）', () => {
  it('首帧（lastSeq=0）接受', () => {
    expect(seqGate(0, 1)).toEqual({ accept: true, delta: 1, discontinuity: false })
  })

  it('单调推进接受', () => {
    expect(seqGate(10, 11)).toEqual({ accept: true, delta: 1, discontinuity: false })
    expect(seqGate(10, 14)).toEqual({ accept: true, delta: 4, discontinuity: false }) // ≤4 槽容量
  })

  it('回退序（旧帧重放）拒绝——canvas 不回画防撕裂', () => {
    expect(seqGate(10, 9).accept).toBe(false)
    expect(seqGate(10, 10).accept).toBe(false) // 重复帧同样拒绝（main 泵已门控，双保险）
  })

  it('前跳超窗（>4 槽=流断层）接受但标记 discontinuity', () => {
    const r = seqGate(10, 15)
    expect(r.accept).toBe(true)
    expect(r.discontinuity).toBe(true)
    expect(r.delta).toBe(5)
    const r2 = seqGate(10, 1000)
    expect(r2.accept).toBe(true)
    expect(r2.discontinuity).toBe(true)
  })
})

describe('i420ToRgba（BT.601 limited 软转换）', () => {
  it('输出长度 w*h*4 且 alpha 恒 255', () => {
    const w = 4
    const h = 4
    const y = new Uint8Array(16).fill(128)
    const u = new Uint8Array(4).fill(128)
    const v = new Uint8Array(4).fill(128)
    const out = new Uint8ClampedArray(64)
    i420ToRgba(y, u, v, w, h, out)
    expect(out.length).toBe(64)
    for (let i = 3; i < 64; i += 4) expect(out[i]).toBe(255)
  })

  it('黑色（Y=16,UV=128）→ RGB≈0；白色（Y=235,UV=128）→ RGB≈255', () => {
    const black = new Uint8ClampedArray(4)
    i420ToRgba(new Uint8Array([16]), new Uint8Array([128]), new Uint8Array([128]), 1, 1, black)
    expect(black[0]).toBeLessThanOrEqual(2)
    expect(black[1]).toBeLessThanOrEqual(2)
    expect(black[2]).toBeLessThanOrEqual(2)
    const white = new Uint8ClampedArray(4)
    i420ToRgba(new Uint8Array([235]), new Uint8Array([128]), new Uint8Array([128]), 1, 1, white)
    expect(white[0]).toBeGreaterThanOrEqual(253)
    expect(white[1]).toBeGreaterThanOrEqual(253)
    expect(white[2]).toBeGreaterThanOrEqual(253)
  })

  it('色度方向正确：V 偏高→偏红，U 偏高→偏蓝', () => {
    const r = new Uint8ClampedArray(4)
    i420ToRgba(new Uint8Array([128]), new Uint8Array([128]), new Uint8Array([200]), 1, 1, r)
    expect(r[0]).toBeGreaterThan(r[1])
    expect(r[0]).toBeGreaterThan(r[2])
    const b = new Uint8ClampedArray(4)
    i420ToRgba(new Uint8Array([128]), new Uint8Array([200]), new Uint8Array([128]), 1, 1, b)
    expect(b[2]).toBeGreaterThan(b[0])
    expect(b[2]).toBeGreaterThan(b[1])
  })

  it('2×2 灰阶往返：U/V 子采样取 (row>>1, col>>1) 对应像素', () => {
    // Y 平面 [16, 128, 128, 235]，UV 全 128 → 各像素灰阶独立
    const y = new Uint8Array([16, 128, 128, 235])
    const u = new Uint8Array([128])
    const v = new Uint8Array([128])
    const out = new Uint8ClampedArray(16)
    i420ToRgba(y, u, v, 2, 2, out)
    expect(out[0]).toBeLessThanOrEqual(2) // 左上黑
    expect(out[4]).toBeGreaterThanOrEqual(120) // 右上中灰
    expect(out[4]).toBeLessThanOrEqual(136)
    expect(out[8]).toBeGreaterThanOrEqual(120) // 左下中灰
    expect(out[12]).toBeGreaterThanOrEqual(253) // 右下白
  })
})

describe('i420PlaneSlices（T-P41-05 缺陷修复锚点：三平面切片）', () => {
  it('4×4：U/V 各 4 字节（cw*ch），不是 (w*h)/2=8——回归纯蓝缺陷', () => {
    // 缺陷回归锚点：旧代码 uvBytes=(yStride+1)>>1=8 → v=planes.subarray(16, 24)
    // 越界（总长 24）→ 空 v → vv=NaN → R/G 归零全画面纯蓝。
    const planes = new Uint8Array(24) // 4*4*1.5
    for (let i = 0; i < 24; i++) planes[i] = i + 1
    const { y, u, v } = i420PlaneSlices(planes, 4, 4)
    expect(y.length).toBe(16)
    expect(u.length).toBe(4)
    expect(v.length).toBe(4)
    expect(Array.from(y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16])
    expect(Array.from(u)).toEqual([17, 18, 19, 20])
    expect(Array.from(v)).toEqual([21, 22, 23, 24])
  })

  it('1920×1080：Y 2073600 + U/V 各 518400 = 恰为 i420SlotBytes', () => {
    const planes = new Uint8Array(i420SlotBytes(1920, 1080))
    const { y, u, v } = i420PlaneSlices(planes, 1920, 1080)
    expect(y.length).toBe(1920 * 1080)
    expect(u.length).toBe(960 * 540)
    expect(v.length).toBe(960 * 540)
    expect(y.length + u.length + v.length).toBe(planes.length)
  })

  it('切片后接 i420ToRgba：白像素（Y=235 UV=128）不再纯蓝（缺陷回归）', () => {
    // 2×2 全白帧：修复前 v 为空 → NaN → R/G=0 只有 B；修复后 R=G=B≈255。
    const { y, u, v } = i420PlaneSlices(new Uint8Array([235, 235, 235, 235, 128, 128]), 2, 2)
    const out = new Uint8ClampedArray(16)
    i420ToRgba(y, u, v, 2, 2, out)
    for (let px = 0; px < 4; px++) {
      expect(out[px * 4]).toBeGreaterThanOrEqual(250) // R
      expect(out[px * 4 + 1]).toBeGreaterThanOrEqual(250) // G
      expect(out[px * 4 + 2]).toBeGreaterThanOrEqual(250) // B
    }
  })
})


/**
 * T-P43-02：WebGL I420 三纹理直绘单测（G-P41-05-A 主刀）。
 * jsdom 无 WebGL——以 stub GlLike 注入断言调用序列与 shader 常量；
 * 像素正确性由 shader 常量与 i420ToRgba 同表锚定（真机走查验像素）。
 */
describe('NaeVideoGlRenderer（T-P43-02 WebGL 直绘）', () => {
  function mkStubGl() {
    const calls: string[] = []
    let nextId = 1
    const id = () => ({ __id: nextId++ })
    const gl: any = {
      TEXTURE0: 33984, TEXTURE1: 33985, TEXTURE2: 33986, TEXTURE_2D: 3553,
      RGB: 6407, RGBA: 6408, UNSIGNED_BYTE: 5121, LUMINANCE: 6409,
      COMPILE_STATUS: 35713, LINK_STATUS: 35714, ARRAY_BUFFER: 34962,
      STATIC_DRAW: 35044, FLOAT: 5126, TRIANGLES: 4,
      TEXTURE_MIN_FILTER: 10241, TEXTURE_MAG_FILTER: 10240,
      TEXTURE_WRAP_S: 10242, TEXTURE_WRAP_T: 10243,
      LINEAR: 9729, CLAMP_TO_EDGE: 33071,
      VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632,
      createShader: (t: number) => { calls.push('createShader' + t); return id() },
      shaderSource: () => calls.push('shaderSource'),
      compileShader: () => calls.push('compileShader'),
      getShaderParameter: () => true,
      createProgram: () => { calls.push('createProgram'); return id() },
      attachShader: () => calls.push('attachShader'),
      linkProgram: () => calls.push('linkProgram'),
      getProgramParameter: () => true,
      useProgram: () => calls.push('useProgram'),
      createBuffer: () => id(),
      bindBuffer: () => calls.push('bindBuffer'),
      bufferData: () => calls.push('bufferData'),
      getAttribLocation: () => 0,
      enableVertexAttribArray: () => calls.push('enableVertexAttribArray'),
      vertexAttribPointer: () => calls.push('vertexAttribPointer'),
      createTexture: () => id(),
      bindTexture: () => calls.push('bindTexture'),
      texParameteri: () => {},
      texImage2D: () => calls.push('texImage2D'),
      texSubImage2D: () => calls.push('texSubImage2D'),
      uniform1i: () => calls.push('uniform1i'),
      getUniformLocation: () => id(),
      viewport: () => calls.push('viewport'),
      drawArrays: () => calls.push('drawArrays'),
      activeTexture: () => calls.push('activeTexture'),
    }
    return { gl, calls }
  }

  it('shader 常量与 i420ToRgba 同表（BT.601 limited 系数）', () => {
    expect(NAE_GL_VS_SRC).toContain('a_pos')
    expect(NAE_GL_FS_SRC).toContain('1.164')
    expect(NAE_GL_FS_SRC).toContain('1.596')
    expect(NAE_GL_FS_SRC).toContain('0.391')
    expect(NAE_GL_FS_SRC).toContain('0.813')
    expect(NAE_GL_FS_SRC).toContain('2.018')
    expect(NAE_GL_FS_SRC).toContain('16.0 / 255.0')
    expect(NAE_GL_FS_SRC).toContain('128.0 / 255.0')
  })

  it('首帧 texImage2D 三次（Y/U/V 各一）+ drawArrays 一次', () => {
    const { gl, calls } = mkStubGl()
    const r = new NaeVideoGlRenderer(gl)
    const ok = r.drawI420({
      y: new Uint8Array(4 * 4), u: new Uint8Array(2 * 2), v: new Uint8Array(2 * 2),
      width: 4, height: 4,
    })
    expect(ok).toBe(true)
    expect(calls.filter((c) => c === 'texImage2D').length).toBe(3)
    expect(calls.filter((c) => c === 'drawArrays').length).toBe(1)
    expect(r.uploaded).toBe(1)
  })

  it('同分辨率第二帧走 texSubImage2D（存储复用）+ 再上传计数', () => {
    const { gl, calls } = mkStubGl()
    const r = new NaeVideoGlRenderer(gl)
    const f = { y: new Uint8Array(4 * 4), u: new Uint8Array(2 * 2), v: new Uint8Array(2 * 2), width: 4, height: 4 }
    r.drawI420(f)
    calls.length = 0
    r.drawI420(f)
    expect(calls.filter((c) => c === 'texImage2D').length).toBe(0)
    expect(calls.filter((c) => c === 'texSubImage2D').length).toBe(3)
    expect(r.uploaded).toBe(2)
  })

  it('分辨率变化回 texImage2D 重建（存储尺寸重分配）', () => {
    const { gl, calls } = mkStubGl()
    const r = new NaeVideoGlRenderer(gl)
    r.drawI420({ y: new Uint8Array(4 * 4), u: new Uint8Array(2 * 2), v: new Uint8Array(2 * 2), width: 4, height: 4 })
    calls.length = 0
    r.drawI420({ y: new Uint8Array(8 * 8), u: new Uint8Array(4 * 4), v: new Uint8Array(4 * 4), width: 8, height: 8 })
    expect(calls.filter((c) => c === 'texImage2D').length).toBe(3)
  })

  it('上传抛错 → drawI420 返回 false（调用方降级软转换，不崩溃）', () => {
    const { gl } = mkStubGl()
    const r = new NaeVideoGlRenderer(gl)
    gl.texImage2D = () => { throw new Error('GL_CONTEXT_LOST') }
    expect(r.drawI420({ y: new Uint8Array(4), u: new Uint8Array(1), v: new Uint8Array(1), width: 2, height: 2 })).toBe(false)
  })

  it('shader 编译失败构造抛错（attach 时捕获降级）', () => {
    const { gl } = mkStubGl()
    gl.getShaderParameter = () => false
    expect(() => new NaeVideoGlRenderer(gl)).toThrow(/shader compile failed/)
  })
})
