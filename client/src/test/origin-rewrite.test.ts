import { describe, it, expect } from 'vitest'
import { rewriteDesktopOrigin } from '../main/origin-rewrite'

describe('origin-rewrite', () => {
  describe('rewriteDesktopOrigin', () => {
    it('file:// 来源 + http 目标 → 改写为目标服务器 Origin', () => {
      expect(rewriteDesktopOrigin('http://203.0.113.10:50100/api/v1/server/info', 'file://')).toBe('http://203.0.113.10:50100')
    })

    it("'null' 来源 + http 目标 → 改写为目标服务器 Origin", () => {
      expect(rewriteDesktopOrigin('http://203.0.113.10:50100/api/v1/server/info', 'null')).toBe('http://203.0.113.10:50100')
    })

    it('空 Origin + http 目标 → 改写为目标服务器 Origin', () => {
      expect(rewriteDesktopOrigin('http://203.0.113.10:50100/api/v1/server/info', '')).toBe('http://203.0.113.10:50100')
    })

    it('dev localhost 来源 + localhost 目标 → 改写为同值 Origin（dev 模式重写）', () => {
      expect(rewriteDesktopOrigin('http://localhost:5173', 'http://localhost:5173')).toBe('http://localhost:5173')
    })

    it('file:// 来源 + ws 目标 → 改写为 http Origin', () => {
      expect(rewriteDesktopOrigin('ws://203.0.113.10:50100/ws', 'file://')).toBe('http://203.0.113.10:50100')
    })

    it('file:// 来源 + wss 目标 → 改写为 https Origin', () => {
      expect(rewriteDesktopOrigin('wss://203.0.113.10:50100/ws', 'file://')).toBe('https://203.0.113.10:50100')
    })

    it('已是服务器 Origin（与目标同源）→ 不改写返回 null', () => {
      expect(rewriteDesktopOrigin('http://203.0.113.10:50100/api/v1/server/info', 'http://203.0.113.10:50100')).toBeNull()
    })

    it('非桌面来源（远程 Origin）→ 不改写返回 null', () => {
      expect(rewriteDesktopOrigin('http://203.0.113.10:50100/api/v1/server/info', 'http://example.com')).toBeNull()
    })

    it('URL 解析失败 → 不改写返回 null', () => {
      expect(rewriteDesktopOrigin('not-a-url', 'file://')).toBeNull()
    })
  })
})
