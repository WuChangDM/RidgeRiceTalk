// A4-S3（DES-20261001-01 §5.3）：IP 脱敏纯函数表驱动测试。
// 变异基线：若 desensitizeIp 直接返回原文（去掉脱敏），本文件用例必红。

import { describe, it, expect } from 'vitest'
import { desensitizeIp, IP_PLACEHOLDER } from '@lib/ipMask'

describe('desensitizeIp（A4-S3 登录设备 IP 脱敏）', () => {
  it('IPv4 保留前两段与末段、中段打星（与设计示例一致）', () => {
    expect(desensitizeIp('198.51.100.133')).toBe('198.51.*.133')
    expect(desensitizeIp('8.8.8.8')).toBe('8.8.*.8')
    expect(desensitizeIp('192.168.1.1')).toBe('192.168.*.1')
  })

  it('对已脱敏输入幂等（服务端 WS 已脱敏形态不应被二次破坏）', () => {
    expect(desensitizeIp('115.231.*.133')).toBe('115.231.*.133')
  })

  it('IPv6 保留前 2 组，其余组打星', () => {
    expect(desensitizeIp('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:*:*:*:*:*:*')
    expect(desensitizeIp('fe80::1')).toBe('fe80:1:*')
  })

  it('非 4 段点分串：保留前两段其余打星（防御兜底）', () => {
    expect(desensitizeIp('10.0.1')).toBe('10.0.*')
  })

  it('空/非法输入显示「—」', () => {
    expect(desensitizeIp('')).toBe(IP_PLACEHOLDER)
    expect(desensitizeIp('   ')).toBe(IP_PLACEHOLDER)
    expect(desensitizeIp(undefined)).toBe(IP_PLACEHOLDER)
    expect(desensitizeIp(null)).toBe(IP_PLACEHOLDER)
    expect(desensitizeIp('not-an-ip')).toBe(IP_PLACEHOLDER)
  })

  it('变异验证：去掉脱敏（返回原文）时用例必红', () => {
    // 该断言同时锁定「原文不落地到 UI」的契约：任何把原文直接透传的回归都会破坏它。
    const out = desensitizeIp('198.51.100.133')
    expect(out).not.toBe('198.51.100.133')
    expect(out).toContain('*')
  })
})
