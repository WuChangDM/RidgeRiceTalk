// A4-S3（DES-20261001-01 §5.3）：IP 脱敏展示。
// 背景：GET /auth/sessions 返回的 ip 是服务端采集的原文（WS security_alert 的 ip
// 已在服务端脱敏，无需再处理）；登录设备列表属「展示面」，客户端必须自脱敏后再渲染。
//
// 规则（与设计文档示例 115.231.*.133 对齐）：
//   * IPv4（4 段）——保留前两段与末段，中间段替换为 *：<REDACTED-PRODUCTION-IP> → 115.231.*.133；
//     对已脱敏输入幂等（中段已是 * 则保持）。
//   * 段数非 4 的点分串——保留前两段，其余段各替换为 *（防御性兜底）。
//   * IPv6——保留前 2 组，其余组各替换为 *：2001:db8:1:2:3:4:5:6 → 2001:db8:*:*:*:*:*:*。
//   * 空串 / 非字符串 / 无法识别 → 「—」（设置页行内统一占位）。

export const IP_PLACEHOLDER = '—'

export function desensitizeIp(ip: unknown): string {
  if (typeof ip !== 'string') return IP_PLACEHOLDER
  const raw = ip.trim()
  if (!raw) return IP_PLACEHOLDER

  if (raw.includes(':')) {
    // IPv6：保留前 2 组，其余组各打星（容忍 :: 缩写——按现存组切片；
    // 现存组 ≤2 时也补一颗星，保证输出至少有一处脱敏）
    const groups = raw.split(':').filter((g) => g.length > 0)
    if (groups.length === 0) return IP_PLACEHOLDER
    const head = groups.slice(0, 2)
    const stars = groups.slice(2).map(() => '*')
    if (stars.length === 0) stars.push('*')
    return [...head, ...stars].join(':')
  }

  if (raw.includes('.')) {
    const segs = raw.split('.')
    if (segs.length === 4) {
      // 标准 IPv4：a.b.*.d（中间段打星，末段保留——与设计示例一致）
      return `${segs[0]}.${segs[1]}.*.${segs[3]}`
    }
    // 非 4 段：保留前两段，其余打星
    return segs.map((s, i) => (i < 2 ? s : '*')).join('.')
  }

  // 既无 . 也无 :：无法按 IP 语义脱敏，宁可整体隐藏也不原样暴露
  return IP_PLACEHOLDER
}
