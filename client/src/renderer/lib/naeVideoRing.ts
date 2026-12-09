/**
 * T-P41-03：NAE 视频环形缓冲共享布局常量 + I420 绘制纯函数。
 *
 * 布局契约与 Rust 侧 `native-screenshare/src/nae/video.rs` 的
 * `NAE_VIDEO_RING_LAYOUT = "v1:4slot:hdr32"` 逐字段一致（设计增量 §C）：
 * - 控制块 64B：seq u64@0 / head u32@8 / written u64@16 / dropped u64@24 /
 *   magic u32@32 / writer_pid u32@36；
 * - 槽头 32B：magic u32 / width u32 / height u32 / format u32 /
 *   seq u64 / timestamp_us u64；
 * - 槽体：I420 紧凑平面（Y w×h + U cw×ch + V cw×ch），槽距 = 32 + 容量向上 8B 取整；
 * - 命名共享内存 `rrt-nae-video-<pid>`。
 *
 * 机制裁决（记档）：本客户端 renderer 为 sandbox:true 沙箱进程，无法打开
 * Windows 命名共享内存——「renderer 直读共享内存」由 main 进程 napi 读环 +
 * MessagePort transferable 推帧等价实现（见 preload openVideoFrameChannel）。
 * 本文件保留布局常量用于：帧合法性校验（seq/w/h 范围）、单测锚点、与 Rust
 * 契约漂移时的显式断言点。
 */

/** 布局版本（与 Rust NAE_VIDEO_RING_LAYOUT 一致；漂移即缺陷） */
export const NAE_VIDEO_RING_LAYOUT = 'v1:4slot:hdr32'
export const NAE_VIDEO_RING_SLOTS = 4
export const NAE_VIDEO_RING_HEADER_SIZE = 32
export const NAE_VIDEO_RING_CTRL_SIZE = 64
export const NAE_VIDEO_RING_MAGIC = 0x52525456 // 'RRTV'
export const NAE_VIDEO_CTRL_MAGIC = 0x52525463 // 'RRTc'
export const VIDEO_RING_FORMAT_I420 = 1

/**
 * I420 紧凑平面容量：w*h*3/2。
 * 与 Rust `video.rs i420_slot_bytes`（usize 整数除法，w*h*3/2 向下取整）逐字同式；
 * 奇数 w*h 时 JS 浮点除法会产生 .5 小数导致与 Rust 容量校验漂移，故显式 floor。
 */
export function i420SlotBytes(width: number, height: number): number {
  return Math.floor((width * height * 3) / 2)
}

/** 槽距：32B 槽头 + 容量向上取整到 8B（u64 对齐；Rust video_ring_slot_stride 同式）。 */
export function videoRingSlotStride(slotBytes: number): number {
  return NAE_VIDEO_RING_HEADER_SIZE + Math.ceil(slotBytes / 8) * 8
}

/**
 * 读侧帧验收（纯函数）：给定通知元数据，判定是否可直接绘制。
 * - seq 必须为正整数（0=尚无帧）；
 * - w/h 必须 >0 且不超过建池上限（T-P43-04 起 4K，防越界/脏帧）；
 * - planes 字节数必须恰为该分辨率 I420 容量（防半帧）。
 */
export function isDrawableFrame(
  f: { seq: number; width: number; height: number },
  planesLen: number,
  poolMaxWidth = 3840,
  poolMaxHeight = 2160,
): boolean {
  if (!Number.isInteger(f.seq) || f.seq <= 0) return false
  if (!(f.width > 0) || !(f.height > 0)) return false
  if (f.width > poolMaxWidth || f.height > poolMaxHeight) return false
  return planesLen === i420SlotBytes(f.width, f.height)
}

/**
 * T-P41-05 缺陷修复：I420 紧凑平面三平面切片（纯函数，读侧统一走此函数）。
 * U/V 各为 w*h/4（cw*ch），不是 (w*h)/2——此前调用方把两色度平面之和
 * 误当单平面大小，V 切片越界为空数组 → vv=NaN → R/G 归零全画面纯蓝
 * （T-P41-05 台架截图实证：白底时钟页渲染为亮蓝、黑字为暗蓝）。
 * 输入总长必须恰为 i420SlotBytes（isDrawableFrame 已保证）。
 */
export function i420PlaneSlices(
  planes: Uint8Array,
  width: number,
  height: number,
): { y: Uint8Array; u: Uint8Array; v: Uint8Array } {
  const yBytes = width * height
  const cw = Math.ceil(width / 2)
  const ch = Math.ceil(height / 2)
  const cBytes = cw * ch
  return {
    y: planes.subarray(0, yBytes),
    u: planes.subarray(yBytes, yBytes + cBytes),
    v: planes.subarray(yBytes + cBytes, yBytes + cBytes * 2),
  }
}

/**
 * T-P41-03 验收④：seq 乱序/缺帧不撕裂——读侧跳帧判定（纯函数）。
 * 单调递增才画；回退（写者环回覆盖窗口内重复读）或跳变 >SLOTS×K（解码断层）
 * 时接受最新帧但计数，由调用方决定丢帧处理。
 */
export interface SeqGateResult {
  accept: boolean
  /** 相邻两帧推进量（seq 乱序时为负/大跳） */
  delta: number
  /** 跳变超过单调窗口（≥SLOTS 视为流断层，接受但计数） */
  discontinuity: boolean
}

export function seqGate(lastSeq: number, nextSeq: number): SeqGateResult {
  const delta = nextSeq - lastSeq
  if (lastSeq === 0) return { accept: true, delta, discontinuity: false }
  // 回退序（旧帧重放）：拒绝——canvas 保持上一帧，绝不回画旧内容（防撕裂/闪烁）。
  if (delta <= 0) return { accept: false, delta, discontinuity: false }
  // 前跳超窗（丢帧 > 4 槽容量 = 解码流断层）：接受（保持最新画面）但标记。
  const discontinuity = delta > NAE_VIDEO_RING_SLOTS
  return { accept: true, delta, discontinuity }
}

/**
 * I420 紧凑平面 → RGBA（软转换，绘制兜底路径；webgl 未就绪时用）。
 * BT.601 limited-range（libyuv/YUV 标准电视范围：Y 16-235，UV 128±）。
 * 返回 RGBA 字节序（canvas ImageData 原生格式），长度 w*h*4。
 */
export function i420ToRgba(
  y: Uint8Array | Uint8ClampedArray,
  u: Uint8Array | Uint8ClampedArray,
  v: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  out: Uint8ClampedArray,
): void {
  const cw = Math.ceil(width / 2)
  let di = 0
  for (let row = 0; row < height; row++) {
    const uvRow = row >> 1
    const yRow = row * width
    for (let col = 0; col < width; col++) {
      const uvCol = col >> 1
      const yy = y[yRow + col] - 16
      const uu = u[uvRow * cw + uvCol] - 128
      const vv = v[uvRow * cw + uvCol] - 128
      // BT.601 limited：R = 1.164Y + 1.596V；G = 1.164Y - 0.391U - 0.813V；B = 1.164Y + 2.018U
      let r = (1192 * yy + 1634 * vv) >> 10
      let g = (1192 * yy - 400 * uu - 833 * vv) >> 10
      let b = (1192 * yy + 2066 * uu) >> 10
      if (r < 0) r = 0
      else if (r > 255) r = 255
      if (g < 0) g = 0
      else if (g > 255) g = 255
      if (b < 0) b = 0
      else if (b > 255) b = 255
      out[di] = r
      out[di + 1] = g
      out[di + 2] = b
      out[di + 3] = 255
      di += 4
    }
  }
}

/**
 * T-P43-02：WebGL I420 三纹理直绘（G-P41-05-A 主刀，DES-20261215-01 方案 B）。
 *
 * YUV→RGB 组合在 fragment shader（GPU，ANGLE→Chromium GPU 进程 D3D11 后端）完成，
 * CPU 侧零逐像素转换（软转换 i420ToRgba 单帧 36.2ms → 0ms；上传 texImage2D 三次
 * ~1-3ms）。BT.601 limited 系数与 i420ToRgba 同表（定点 <<10 精度一致）。
 *
 * 可测性：WebGL 上下文构造注入（jsdom 无 WebGL——单测以 stub gl 断言调用序列
 * 与 shader 常量）；drawI420 纯编排。canvas2D 软转换保留为降级兜底（WebGL
 * 初始化失败时由调用方回落，本类不回落）。
 */

/** shader 源（顶点全屏三角形；片元 YUV→RGB）。系数与 i420ToRgba 定点表一致（BT.601 limited）。 */
export const NAE_GL_VS_SRC = [
  'attribute vec2 a_pos;',
  'varying vec2 v_uv;',
  'void main() {',
  // 全屏四边形两个三角形（6 顶点，a_pos ∈ {0,1}²），uv 与 pos 同源；y 纹理下采样 0.5
  // DES-20261215-01 §5 flipY 风险实证：texImage2D 首行落 v=0（纹理底部），
  // I420 首行是画面顶行 → v 翻转（v_uv.y = 1.0 - a_pos.y），零上传开销修正垂直镜像。
  '  v_uv = vec2(a_pos.x, 1.0 - a_pos.y);',
  '  gl_Position = vec4(a_pos * 2.0 - 1.0, 0.0, 1.0);',
  '}',
].join('\n')

export const NAE_GL_FS_SRC = [
  'precision mediump float;',
  'varying vec2 v_uv;',
  'uniform sampler2D u_y;',
  'uniform sampler2D u_u;',
  'uniform sampler2D u_v;',
  'void main() {',
  '  float yy = texture2D(u_y, v_uv).r - 16.0 / 255.0;',
  '  float uu = texture2D(u_u, v_uv).r - 128.0 / 255.0;',
  '  float vv = texture2D(u_v, v_uv).r - 128.0 / 255.0;',
  // BT.601 limited（与 i420ToRgba 同表）：1.164 / 1.596 / 0.391 / 0.813 / 2.018
  '  float r = 1.164 * yy + 1.596 * vv;',
  '  float g = 1.164 * yy - 0.391 * uu - 0.813 * vv;',
  '  float b = 1.164 * yy + 2.018 * uu;',
  '  gl_FragColor = vec4(clamp(vec3(r, g, b), 0.0, 1.0), 1.0);',
  '}',
].join('\n')

/** WebGL1/2 上下文最小面（构造注入；jsdom stub 实现同一面即可单测）。 */
export interface GlLike {
  createShader(type: number): any
  shaderSource(shader: any, src: string): void
  compileShader(shader: any): void
  getShaderParameter(shader: any, pname: number): any
  createProgram(): any
  attachShader(program: any, shader: any): void
  linkProgram(program: any): void
  getProgramParameter(program: any, pname: number): any
  useProgram(program: any): void
  createBuffer(): any
  bindBuffer(target: number, buffer: any): void
  bufferData(target: number, data: Float32Array, usage: number): void
  getAttribLocation(program: any, name: string): number
  enableVertexAttribArray(index: number): void
  vertexAttribPointer(index: number, size: number, type: number, normalized: boolean, stride: number, offset: number): void
  createTexture(): any
  bindTexture(target: number, texture: any): void
  texParameteri(target: number, pname: number, param: number): void
  texImage2D(target: number, level: number, internalFormat: number, width: number, height: number, border: number, format: number, type: number, pixels: Uint8Array | null): void
  texSubImage2D(target: number, level: number, xoffset: number, yoffset: number, width: number, height: number, format: number, type: number, pixels: Uint8Array): void
  uniform1i(location: any, v: number): void
  getUniformLocation(program: any, name: string): any
  viewport(x: number, y: number, w: number, h: number): void
  drawArrays(mode: number, first: number, count: number): void
  activeTexture(texture: number): void
  readonly TEXTURE0: number
  readonly TEXTURE1: number
  readonly TEXTURE2: number
  readonly TEXTURE_2D: number
  readonly RGB: number
  readonly RGBA: number
  readonly UNSIGNED_BYTE: number
  readonly LUMINANCE: number
  readonly COMPILE_STATUS: number
  readonly LINK_STATUS: number
  readonly ARRAY_BUFFER: number
  readonly STATIC_DRAW: number
  readonly FLOAT: number
  readonly TRIANGLES: number
  readonly TEXTURE_MIN_FILTER: number
  readonly TEXTURE_MAG_FILTER: number
  readonly TEXTURE_WRAP_S: number
  readonly TEXTURE_WRAP_T: number
  readonly LINEAR: number
  readonly CLAMP_TO_EDGE: number
  readonly VERTEX_SHADER: number
  readonly FRAGMENT_SHADER: number
}

/** 绘制一帧的输入（三平面切片 + 分辨率；planes 语义同 i420PlaneSlices 输出）。 */
export interface GlFrameInput {
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
  width: number
  height: number
}

/** 成功返回 true；初始化/上传失败返回 false（调用方回落 canvas2D 软转换）。 */
export class NaeVideoGlRenderer {
  private gl: GlLike
  private program: any
  private texY: any
  private texU: any
  private texV: any
  private texW = 0
  private texH = 0
  /** 帧上传计数（打点口径与软转换 drawn 对齐）。 */
  uploaded = 0

  constructor(gl: GlLike) {
    this.gl = gl
    const vs = this.compile(gl.VERTEX_SHADER, NAE_GL_VS_SRC)
    const fs = this.compile(gl.FRAGMENT_SHADER, NAE_GL_FS_SRC)
    const program = gl.createProgram()
    gl.attachShader(program, vs)
    gl.attachShader(program, fs)
    gl.linkProgram(program)
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error('nae GL program link failed')
    }
    this.program = program
    gl.useProgram(program)
    // 全屏三角形对（x,y ∈ {0,1}，两三角覆盖全屏）
    const quad = new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1])
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW)
    const aPos = gl.getAttribLocation(program, 'a_pos')
    gl.enableVertexAttribArray(aPos)
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0)
    // 三纹理（Y LUMINANCE 全分辨率；U/V LUMINANCE 半分辨率——GPU 采样器自然下采样）
    this.texY = this.mkTex()
    this.texU = this.mkTex()
    this.texV = this.mkTex()
    // 采样器绑定到固定单元（0/1/2）
    gl.uniform1i(gl.getUniformLocation(program, 'u_y'), 0)
    gl.uniform1i(gl.getUniformLocation(program, 'u_u'), 1)
    gl.uniform1i(gl.getUniformLocation(program, 'u_v'), 2)
  }

  private compile(type: number, src: string): any {
    const gl = this.gl
    const s = gl.createShader(type)
    gl.shaderSource(s, src)
    gl.compileShader(s)
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error('nae GL shader compile failed')
    }
    return s
  }

  private mkTex(): any {
    const gl = this.gl
    const t = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }

  /** I420 三平面 → GPU 三纹理 + 一次 drawArrays（YUV→RGB 组合在 shader）。 */
  drawI420(f: GlFrameInput): boolean {
    const gl = this.gl
    try {
      const cw = Math.ceil(f.width / 2)
      const ch = Math.ceil(f.height / 2)
      const first = this.texW !== f.width || this.texH !== f.height
      // Y（单元 0，全分辨率）
      gl.activeTexture(gl.TEXTURE0)
      gl.bindTexture(gl.TEXTURE_2D, this.texY)
      if (first) gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, f.width, f.height, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, f.y)
      else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, f.width, f.height, gl.LUMINANCE, gl.UNSIGNED_BYTE, f.y)
      // U（单元 1，半分辨率）
      gl.activeTexture(gl.TEXTURE1)
      gl.bindTexture(gl.TEXTURE_2D, this.texU)
      if (first) gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, cw, ch, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, f.u)
      else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cw, ch, gl.LUMINANCE, gl.UNSIGNED_BYTE, f.u)
      // V（单元 2，半分辨率）
      gl.activeTexture(gl.TEXTURE2)
      gl.bindTexture(gl.TEXTURE_2D, this.texV)
      if (first) gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, cw, ch, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, f.v)
      else gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cw, ch, gl.LUMINANCE, gl.UNSIGNED_BYTE, f.v)
      if (first) {
        this.texW = f.width
        this.texH = f.height
      }
      gl.viewport(0, 0, f.width, f.height)
      gl.drawArrays(gl.TRIANGLES, 0, 6)
      this.uploaded += 1
      return true
    } catch {
      return false
    }
  }
}
