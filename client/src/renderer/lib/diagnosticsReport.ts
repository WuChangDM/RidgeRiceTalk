/**
 * task-151：诊断信息的「展示文案 / 复制文本」格式化（渲染层纯函数，无 node 依赖）。
 *
 * 背景：task-134 已把失败原因与诊断日志路径显示在设置页，但用户/支持人员仍拿不到
 * 「候选路径有哪些、每个是否存在、resourcesPath、版本」这些定位绿色包缺失的关键字段。
 * 这里把主进程诊断对象格式化成可读文本，供「复制诊断原因 / 查看原因」使用；
 * 纯函数便于单测（原因映射与文案断言不依赖 Electron）。
 */

/** 主进程上报的候选路径 + 是否存在（`diagnostics:native` 的 candidates 字段）。 */
export interface DiagnosticCandidate {
  path: string
  exists: boolean
}

export interface NativeAudioFailureView {
  /** 主进程给出的错误原文（可能就是「原生降噪模块未编译（.node 文件不存在）」）。 */
  reason: string | null
  appVersion?: string
  /** 命中的 .node 路径，未命中为 null。 */
  resolvedPath?: string | null
  resourcesPath?: string
  /** 打包后主进程 __dirname。 */
  dirname?: string
  logFile?: string
  candidates?: DiagnosticCandidate[]
}

export interface EasyTierFailureView {
  binPath: string
  exists: boolean
  resourcesPath?: string
  appVersion?: string
  at?: string
}

const NA = '(未提供)'

export function formatCandidateLine(c: DiagnosticCandidate): string {
  return `${c.exists ? '[存在]' : '[不存在]'} ${c.path}`
}

/**
 * 卡片内逐行展示的字段（不含候选路径，候选路径单独渲染以免撑高卡片）。
 * @deprecated 2.2.0 删旧线：audio-processor 下线后生产无调用方（NAE 失败原因走
 * nativeVoiceStatus/reason）；保留纯函数供历史诊断包文本口径回归。
 */
export function nativeAudioFailureDetailLines(view: NativeAudioFailureView): string[] {
  const lines: string[] = []
  lines.push(`命中文件：${view.resolvedPath || '未找到可加载的 .node'}`)
  if (view.resourcesPath) lines.push(`资源目录：${view.resourcesPath}`)
  if (view.dirname) lines.push(`主进程目录：${view.dirname}`)
  if (view.appVersion) lines.push(`版本：v${view.appVersion}`)
  return lines
}

/**
 * 「复制诊断原因」按钮写入剪贴板的完整文本。
 * @deprecated 2.2.0 删旧线：同 nativeAudioFailureDetailLines——生产无调用方，纯函数保留。
 */
export function formatNativeAudioFailureReport(view: NativeAudioFailureView): string {
  const candidates = view.candidates ?? []
  const lines: string[] = [
    'RidgeRiceTalk 原生音频诊断',
    '模块：原生音频处理（Rust + RNNoise）',
    `状态：回退浏览器内置处理`,
    `错误原文：${view.reason || '未知原因'}`,
    `命中文件：${view.resolvedPath || '未找到可加载的 .node'}`,
    `资源目录：${view.resourcesPath || NA}`,
    `主进程目录：${view.dirname || NA}`,
    `候选路径（${candidates.length}）：`,
    ...(candidates.length ? candidates.map((c) => `  ${formatCandidateLine(c)}`) : ['  (未上报候选路径)']),
    `诊断日志：${view.logFile || NA}`,
    `版本：${view.appVersion ? `v${view.appVersion}` : NA}`,
  ]
  return lines.join('\n')
}

/** EasyTier 组件缺失 banner「查看原因 / 复制诊断」文本。 */
export function formatEasyTierFailureReport(view: EasyTierFailureView): string {
  return [
    'RidgeRiceTalk EasyTier 诊断',
    '模块：虚拟局域网（EasyTier 组件）',
    `二进制路径：${view.binPath || NA}`,
    `是否存在：${view.exists ? '存在' : '不存在（组件缺失）'}`,
    `资源目录：${view.resourcesPath || NA}`,
    `版本：${view.appVersion ? `v${view.appVersion}` : NA}`,
    `时间：${view.at || NA}`,
  ].join('\n')
}
