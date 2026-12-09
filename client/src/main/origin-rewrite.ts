// 纯函数模块：桌面客户端 CORS Origin 改写。
// 从 main.ts 中抽取以便于在不依赖 Electron 的环境下进行单元测试。

/**
 * 判断给定的 Origin 头值是否为"桌面来源"。
 * 桌面来源包括：
 * - 空字符串 ''（无 Origin 头）
 * - 'null'（file:// 协议或部分浏览器在隐私/沙箱场景下发送的 Origin）
 * - 'file://'（文件协议来源）
 * - 以 'http://localhost:' 或 'https://localhost:' 开头（开发服务器来源）
 *
 * @param origin 当前请求的 Origin 头值
 * @returns true 表示是桌面来源，需要改写；false 表示已是服务器 Origin，不应改写
 */
function isDesktopOrigin(origin: string): boolean {
  if (origin === '' || origin === 'null' || origin === 'file://') {
    return true
  }
  if (origin.startsWith('http://localhost:') || origin.startsWith('https://localhost:')) {
    return true
  }
  return false
}

/**
 * 根据目标请求 URL 与当前 Origin 头值，计算需要改写的新 Origin。
 *
 * 桌面渲染进程来源（file:// / null / dev localhost）对服务器而言是跨域，
 * 服务器 CORS 白名单不含这些源。本函数将桌面来源改写为目标服务器自身的 Origin
 * （即 `<protocol>//<host>`，host 含端口），使其命中白名单。
 *
 * 协议映射：
 * - http:// → http://
 * - https:// → https://
 * - ws:// → http://
 * - wss:// → https://
 *
 * 不改写的情况（返回 null）：
 * - currentOrigin 不是桌面来源（已是服务器 Origin，避免误伤）
 * - URL 解析失败或协议不在 http/https/ws/wss 范围内
 *
 * @param url 目标请求 URL（含协议）
 * @param currentOrigin 当前 Origin 头值
 * @returns 需要改写的新 Origin 字符串；若不需改写返回 null
 */
export function rewriteDesktopOrigin(url: string, currentOrigin: string): string | null {
  // 仅当当前 Origin 为桌面来源时才改写，避免误伤已是服务器 Origin 的请求
  if (!isDesktopOrigin(currentOrigin)) {
    return null
  }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    // URL 解析失败：不改写，让原 Origin 通过
    return null
  }

  // 仅支持 http/https/ws/wss 四种协议；ws/wss 替换为对应的 http/https
  let proto = parsed.protocol
  if (proto === 'ws:') {
    proto = 'http:'
  } else if (proto === 'wss:') {
    proto = 'https:'
  } else if (proto !== 'http:' && proto !== 'https:') {
    // 不支持的协议：不改写
    return null
  }

  // 取 <protocol>//<host> 作为新 Origin（host 含端口）
  return `${proto}//${parsed.host}`
}
