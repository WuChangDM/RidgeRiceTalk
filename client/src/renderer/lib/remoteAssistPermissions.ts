// 远程协助权限模型（DES-2026-0912-07 §4.1）。
//
// 服务端 Permissions 以 JSON 存在 model.RemoteAssistSession.Permissions 列，
// 新增 screen 字段是**加法**改动：旧客户端下发的载荷、以及数据库里已有的
// 会话行都不含该字段，反序列化后为 undefined。这里统一收敛成一个归一化函数，
// 使组件任何位置读权限都得到明确的布尔值（缺省 = false = 老行为：控制端盲操作）。

export interface RemoteAssistPermissions {
  mouse: boolean
  keyboard: boolean
  /** 画面回传：被控端是否同意把屏幕画面单向回传给请求方。 */
  screen: boolean
}

/** 未授权 / 无法解析时的权限快照：全部关闭。 */
export const NO_PERMISSIONS: RemoteAssistPermissions = {
  mouse: false,
  keyboard: false,
  screen: false,
}

/**
 * 请求发起时的默认勾选（§4.4）：鼠标 + 画面，键盘默认关闭。
 * screen 默认 true 只是**请求方**的默认意图——是否真的共享仍由被控端在授权弹窗上
 * 明确同意（`incoming.permissions.screen`），不会自动开启。
 */
export const DEFAULT_REQUEST_PERMISSIONS: RemoteAssistPermissions = {
  mouse: true,
  keyboard: false,
  screen: true,
}

/**
 * 归一化权限载荷，保证向后兼容：
 * - 旧服务端 / 旧客户端不含 `screen` → false（保持盲操作老行为）；
 * - 非布尔值（null / 字符串 / 缺字段）一律按 false 处理，避免 "undefined 为真" 之类的误判。
 */
export function normalizePermissions(raw: any): RemoteAssistPermissions {
  return {
    mouse: raw?.mouse === true,
    keyboard: raw?.keyboard === true,
    screen: raw?.screen === true,
  }
}

/** 权限的中文摘要（授权弹窗 / 会话视图复用，避免多处各写一份拼接）。 */
export function describePermissions(p: RemoteAssistPermissions): string {
  const parts: string[] = []
  if (p.mouse) parts.push('鼠标')
  if (p.keyboard) parts.push('键盘')
  if (p.screen) parts.push('屏幕画面')
  return parts.length > 0 ? parts.join('、') : '无'
}
