/**
 * P4-1 T-P41-04：nativeVideoV2 视频下行 owner 判定（DES-20261116-02 WBS 卡面 +
 * 设计增量 §D，2026-11-22 用户确认）。
 *
 * 纯函数、零副作用、可直接单测：输入「nativeVideoV2 三态开关 + 原生模块能力探测 +
 * E2EE 房间标志」，输出唯一 owner（native | renderer）与可解释 reason。
 *
 * 三态语义（设计增量 §D；T-P42-05 修订）：
 * - off（默认）：NAE 不订阅远端视频（video_downlink=false），观看走 renderer <video>
 *   旧路径（2.3.x 行为不变）；
 * - shadow：NAE 解码+统计（video_downlink=true，帧入共享内存环），呈现仍走 <video>，
 *   canvas 只画不显示（对比统计）；
 * - on：呈现切换 canvas（native 帧直绘）。
 * shadow/on 都订阅（区别仅在 renderer 呈现路径）。
 * T-P42-05（DES-20261124-01 §2-3）：旧「E2EE 房不订阅视频」分支删除——共享视频
 * 已并入 NAE 主会话（T-P42-02 收口），加密房视频由 NAE 全轨加密承载（slice_type
 * 重写对冲 rust-sdks#1573），视频判定不再看 E2EE 位。
 *
 * 与音频开关解耦（设计增量 §D）：nativeAudioV2=off + nativeVideoV2=on 合法——
 * 音频走 Chromium 时 videoDownlink=false，视频仍走 <video>；组合矩阵 4 格全支持。
 *
 * KV-RELEASE-01 修订（DES-20261129-01，2026-11-30 用户确认）：DES-20261124-01
 * §2-3「视频判定不再看 E2EE 位」对本文件判定纯函数继续成立（decideVideoOwner
 * 零改动、既有用例零反转）；会话裁决层（main.ts decideVideoDownlink）新增加密房
 * 强制：e2eeKey 非空白 → effectiveVideoSwitchMode 把用户 off 顶替为 shadow 订阅
 * （reason 后缀 ';forced=e2ee'）。env RRT_NATIVE_VIDEO_V2=off 在加密房同样被顶替
 * （加密房无 Chromium 回退，关=黑屏；紧急止损用 RRT_NAE_SWITCH 总开关）。
 * probe 检查保留在 decideVideoOwner 内——旧 .node 加密房仍如实 nae-unavailable，
 * 不谎报订阅成功。
 *
 * 注意：本文件只做判定，不执行订阅/启动；执行由 voiceStore nativeVoice.start({
 * videoDownlink }) 与 attachNativeVideo 编排。
 */

/** nativeVideoV2 三态开关（视频侧 shadow 是新语义，与音频二态不同）。 */
export type VideoSwitchMode = 'off' | 'shadow' | 'on'

/** 视频下行 owner：NAE 订阅解码（帧入环）或渲染层 LiveKit SDK（<video> 旧路径）。 */
export type VideoOwner = 'native' | 'renderer'

/** 原生模块能力探测的最小输入（模块加载 + naeVideoReadLatest 导出可用）。 */
export interface VideoOwnerProbe {
  moduleLoadOk: boolean
  /** naeVideoReadLatest 可调用（T-P41-02 后的 .node 才有；旧 .node 视为不可用）。 */
  videoReadOk: boolean
}

export interface DecideVideoOwnerInput {
  /** nativeVideoV2 三态模式（env / 用户设置解析后的生效值）。 */
  switchMode: VideoSwitchMode
  /** 原生能力探测结果；未探测/模块未加载时传 null。 */
  probe?: VideoOwnerProbe | null
  /**
   * @deprecated T-P42-05：旧「E2EE 房不订阅视频」语义废除（DES §2-3）。字段保留
   * 仅为兼容既有调用方/测试签名，判定不再消费（恒被忽略）。
   */
  e2ee?: boolean
}

export interface VideoOwnerDecision {
  owner: VideoOwner
  /** 空串=健康（owner=native）；renderer 时代表走 <video> 旧路径的具体原因。 */
  reason: string
}

/** reason 常量（写入 JSONL / 诊断；不得随意改名，测试与证据脚本按此匹配）。 */
export const VIDEO_OWNER_REASON = {
  /** switchMode=off：用户/环境关闭视频下行（默认态，2.3.x 行为）。 */
  SWITCH_OFF: 'switch-off',
  /**
   * @deprecated T-P42-05：E2EE 房视频不订阅语义废除（DES §2-3）；常量保留仅为
   * 既有证据脚本可读性，decideVideoOwner 不再产出。
   */
  E2EE_ROOM: 'e2ee-room',
  /** 原生模块缺失或 naeVideoReadLatest 不可用（旧 .node）。 */
  NAE_UNAVAILABLE: 'nae-unavailable',
  /** 健康：NAE 拥有视频下行。 */
  OK: '',
} as const

/**
 * 判定视频下行 owner。优先级（设计增量 §D；T-P42-05 修订）：
 * 1. switchMode === 'off' → renderer（switch-off，默认态）
 * 2. 原生模块未加载 / videoReadOk=false → renderer（nae-unavailable）
 * 3. 否则 → native（shadow/on 同判：区别只在 renderer 呈现路径，不影响订阅决策；
 *    E2EE 房与非加密房同判——加密房视频由 NAE 全轨加密承载）
 */
export function decideVideoOwner(x: DecideVideoOwnerInput): VideoOwnerDecision {
  if (x.switchMode !== 'shadow' && x.switchMode !== 'on') {
    return { owner: 'renderer', reason: VIDEO_OWNER_REASON.SWITCH_OFF }
  }
  const probe = x.probe
  if (!probe || !probe.moduleLoadOk || !probe.videoReadOk) {
    return { owner: 'renderer', reason: VIDEO_OWNER_REASON.NAE_UNAVAILABLE }
  }
  return { owner: 'native', reason: VIDEO_OWNER_REASON.OK }
}

/**
 * 解析 nativeVideoV2 生效值。优先级：env RRT_NATIVE_VIDEO_V2 > 用户设置 > 默认 off。
 * env 只接受 off/shadow/on（大小写不敏感），其他值忽略（回落用户设置）——
 * env 是联调/灰度紧急开关，写错不应把用户设置顶掉。
 * 用户设置非法值由调用方先迁移 off（voiceStore 加载迁移），此处再兜底一次。
 */
export function resolveVideoSwitchMode(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  userSetting: string | undefined | null,
): VideoSwitchMode {
  const raw = (env.RRT_NATIVE_VIDEO_V2 ?? '').trim().toLowerCase()
  if (raw === 'off' || raw === 'shadow' || raw === 'on') return raw
  if (userSetting === 'shadow' || userSetting === 'on' || userSetting === 'off') return userSetting
  return 'off'
}

/**
 * 迁移非法持久化值为合法三态（voiceStore 加载时调用）。
 * 非法/缺失 → 'off'；合法值原样返回。与 voiceStore L1214 迁移口径一致，抽出来可单测。
 */
export function migrateVideoSwitchMode(saved: unknown): VideoSwitchMode {
  return saved === 'shadow' || saved === 'on' || saved === 'off' ? saved : 'off'
}

/**
 * KV-RELEASE-01（DES-20261129-01）：加密会话密钥判定。与 nativeVoice.ts 编排器
 * naeSessionE2ee 判定同口径（非空白串即加密会话，不校验 hex 格式）——
 * 从 B 方案嫁接单点化，防 main.ts 与编排器两处字面量漂移。
 */
export function isE2eeSessionKey(key: string | null | undefined): boolean {
  return typeof key === 'string' && key.trim() !== ''
}

/**
 * KV-RELEASE-01（DES-20261129-01）：加密房把用户 off 顶替为 shadow（仅订阅语义——
 * shadow/on 本就同判 native，见 decideVideoOwner）。明文房（e2ee=false）恒等返回：
 * 明文房逐位不变的结构性保证。加密房内 shadow 呈现语义 ≡ on（VoiceRoom display
 * 豁免），见 DES-20261129-01 §5。
 */
export function effectiveVideoSwitchMode(mode: VideoSwitchMode, e2ee: boolean): VideoSwitchMode {
  return e2ee && mode === 'off' ? 'shadow' : mode
}
