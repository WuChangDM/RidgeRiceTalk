import { describe, it, expect } from 'vitest'
import { normalizeUrl, hasExplicitPort, defaultProtocolForPort } from '../main/url-resolve'

describe('url-resolve', () => {
  describe('normalizeUrl', () => {
    it('核心修复场景：无协议 + 非标端口 → 拼接 http://', () => {
      expect(normalizeUrl('<REDACTED-OLD-SERVER-IP>:50100')).toBe('http://<REDACTED-OLD-SERVER-IP>:50100')
    })

    it('无协议 + 端口 443 → 拼接 https://', () => {
      expect(normalizeUrl('example.com:443')).toBe('https://example.com:443')
    })

    it('无协议 + 端口 8443 → 拼接 https://', () => {
      expect(normalizeUrl('example.com:8443')).toBe('https://example.com:8443')
    })

    it('无协议 + 普通端口 8080 → 拼接 http://', () => {
      expect(normalizeUrl('example.com:8080')).toBe('http://example.com:8080')
    })

    it('已有 http:// 前缀 → 保持不变', () => {
      expect(normalizeUrl('http://<REDACTED-OLD-SERVER-IP>:50100')).toBe('http://<REDACTED-OLD-SERVER-IP>:50100')
    })

    it('已有 https:// 前缀 + 端口 → 保持不变', () => {
      expect(normalizeUrl('https://example.com:443')).toBe('https://example.com:443')
    })

    it('已有 https:// 前缀 + 无端口 → 保持不变', () => {
      expect(normalizeUrl('https://example.com')).toBe('https://example.com')
    })

    it('纯 IP 无端口 → 保持原样，不拼接协议（交由 fallback 链处理）', () => {
      expect(normalizeUrl('<REDACTED-OLD-SERVER-IP>')).toBe('<REDACTED-OLD-SERVER-IP>')
    })

    it('末尾斜杠 → 去除斜杠并拼接 http://', () => {
      expect(normalizeUrl('<REDACTED-OLD-SERVER-IP>:50100/')).toBe('http://<REDACTED-OLD-SERVER-IP>:50100')
    })

    it('前后空格 → trim 后拼接 http://', () => {
      expect(normalizeUrl('  <REDACTED-OLD-SERVER-IP>:50100  ')).toBe('http://<REDACTED-OLD-SERVER-IP>:50100')
    })

    it('空字符串 → 返回空字符串', () => {
      expect(normalizeUrl('')).toBe('')
    })

    it('IPv6 [::1]:8443 → 拼接 https://', () => {
      expect(normalizeUrl('[::1]:8443')).toBe('https://[::1]:8443')
    })
  })

  describe('hasExplicitPort', () => {
    it('纯 IP 无端口 → false', () => {
      expect(hasExplicitPort('<REDACTED-OLD-SERVER-IP>')).toBe(false)
    })

    it('IPv4 + 端口 → true', () => {
      expect(hasExplicitPort('<REDACTED-OLD-SERVER-IP>:50100')).toBe(true)
    })

    it('域名 + 端口 → true', () => {
      expect(hasExplicitPort('example.com:443')).toBe(true)
    })

    it('IPv6 [::1]:8443 → true', () => {
      expect(hasExplicitPort('[::1]:8443')).toBe(true)
    })

    it('带协议前缀 + 端口 → true', () => {
      expect(hasExplicitPort('http://example.com:8080')).toBe(true)
    })

    it('路径尾部包含 :数字 → 当前实现会匹配（边界情况记录）', () => {
      // 当前正则 `:\d+$` 仅看末尾，example.com/path:8080 末尾是 :8080，因此匹配为 true。
      // 这是已知边界行为，按当前实现记录，避免回归时被悄悄改动。
      expect(hasExplicitPort('example.com/path:8080')).toBe(true)
    })
  })

  describe('defaultProtocolForPort', () => {
    it('端口 443 → https', () => {
      expect(defaultProtocolForPort('example.com:443')).toBe('https')
    })

    it('端口 8443 → https', () => {
      expect(defaultProtocolForPort('example.com:8443')).toBe('https')
    })

    it('其他端口 → http', () => {
      expect(defaultProtocolForPort('example.com:8080')).toBe('http')
    })

    it('无端口 → http（fallback 默认）', () => {
      expect(defaultProtocolForPort('example.com')).toBe('http')
    })
  })
})
