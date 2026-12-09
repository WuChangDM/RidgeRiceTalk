// 纯函数模块：URL 协议归一化与显式端口检测。
// 从 main.ts 中抽取以便于在不依赖 Electron 的环境下进行单元测试。

/**
 * 根据主机串中可能携带的端口选择默认协议。
 * 443 / 8443 → https；其余端口（或无端口）→ http。
 */
export function defaultProtocolForPort(host: string): 'http' | 'https' {
  const m = host.match(/:(\d+)$/)
  if (m) {
    const port = parseInt(m[1], 10)
    if (port === 443 || port === 8443) return 'https'
  }
  return 'http'
}

/**
 * 归一化用户输入的服务器地址：
 * - 已有协议前缀（http:// 或 https://）保持不变
 * - 无协议前缀但有显式端口：根据端口选择 http/https 拼接
 * - 无协议前缀且无端口：保持原状（交由 fallback 链处理）
 * 同时执行 trim 与去除末尾斜杠。
 */
export function normalizeUrl(input: string): string {
  let url = input.trim()
  if (!url) return url
  // Remove trailing slash
  url = url.replace(/\/$/, '')
  // Ensure protocol
  if (!/^https?:\/\//i.test(url)) {
    // No protocol prefix: only prepend when an explicit port is present.
    // A bare domain (no port) is left as-is so the fallback chain can probe ports.
    if (hasExplicitPort(url)) {
      url = `${defaultProtocolForPort(url)}://${url}`
    }
  }
  return url
}

/**
 * 检测输入串中是否显式包含端口。
 * 支持 IPv4 host:port 与 IPv6 [..]:port 两种形式。
 */
export function hasExplicitPort(input: string): boolean {
  // Matches host:port or ]:port (IPv6)
  return /:\d+$/.test(input) || /\]:\d+$/.test(input)
}
