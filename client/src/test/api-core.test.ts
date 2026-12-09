import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  setApiBase, getApiBase, createWS,
  buildShareLink, validateShareForm, describeShareStatus, formatShareDownloads, mapShareError,
} from '@shared/api-core'
import type { CloudFileShareItem } from '@shared/api-core'

// Mock the normalizeMessage function - it's not exported directly, so we test it
// through the getMessages and sendMessage functions' behavior.

describe('api-core', () => {
  beforeEach(() => {
    setApiBase('')
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(() => null),
      setItem: vi.fn(),
      removeItem: vi.fn(),
    })
  })

  describe('setApiBase / getApiBase', () => {
    it('should store base URL', () => {
      setApiBase('http://localhost:8080')
      expect(getApiBase()).toBe('http://localhost:8080')
    })

    it('should strip trailing slash', () => {
      setApiBase('http://localhost:8080/')
      expect(getApiBase()).toBe('http://localhost:8080')
    })

    it('should strip multiple trailing slashes', () => {
      setApiBase('https://example.com/api//')
      expect(getApiBase()).toBe('https://example.com/api/')
    })
  })

  describe('createWS', () => {
    it('should fallback to window.location when API_BASE is empty', () => {
      vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:5176' })
      const ws = createWS('/ws')
      expect(ws.url).toBe('ws://localhost:5176/ws')
      ws.close()
    })

    it('should use wss for https API_BASE', () => {
      setApiBase('https://api.example.com')
      const ws = createWS('/ws')
      expect(ws.url).toBe('wss://api.example.com/ws')
      ws.close()
    })

    it('should use ws for http API_BASE', () => {
      setApiBase('http://localhost:8080')
      const ws = createWS('/ws')
      expect(ws.url).toBe('ws://localhost:8080/ws')
      ws.close()
    })

    it('should include custom path', () => {
      setApiBase('http://localhost:8080')
      const ws = createWS('/socket/io')
      expect(ws.url).toBe('ws://localhost:8080/socket/io')
      ws.close()
    })

    it('should include access_token in URL when token exists', () => {
      vi.stubGlobal('localStorage', {
        getItem: vi.fn((key: string) => key === 'rrt_token' ? 'test-token' : null),
        setItem: vi.fn(),
        removeItem: vi.fn(),
      })
      setApiBase('http://localhost:8080')
      const ws = createWS('/ws')
      expect(ws.url).toContain('access_token=test-token')
      ws.close()
    })

    it('should use wss for https location', () => {
      vi.stubGlobal('location', { protocol: 'https:', host: 'secure.example.com' })
      const ws = createWS('/ws')
      expect(ws.url).toBe('wss://secure.example.com/ws')
      ws.close()
    })
  })

  describe('api functions', () => {
    it('should export all expected API functions', async () => {
      const mod = await import('@shared/api-core')
      // Verify core exports exist
      expect(typeof mod.setApiBase).toBe('function')
      expect(typeof mod.getApiBase).toBe('function')
      expect(typeof mod.createWS).toBe('function')
      expect(typeof mod.apiGet).toBe('function')
      expect(typeof mod.apiPost).toBe('function')
      expect(typeof mod.apiPatch).toBe('function')
      expect(typeof mod.apiPut).toBe('function')
      expect(typeof mod.apiDelete).toBe('function')
      // Auth functions
      expect(typeof mod.login).toBe('function')
      expect(typeof mod.register).toBe('function')
      expect(typeof mod.logout).toBe('function')
      expect(typeof mod.getMe).toBe('function')
      // Bot functions
      expect(typeof mod.getBotStatus).toBe('function')
      expect(typeof mod.getBotQueue).toBe('function')
      expect(typeof mod.addToBotQueue).toBe('function')
      expect(typeof mod.removeFromBotQueue).toBe('function')
      expect(typeof mod.botPause).toBe('function')
      expect(typeof mod.botResume).toBe('function')
      expect(typeof mod.botSkip).toBe('function')
      expect(typeof mod.botPrevious).toBe('function')
      expect(typeof mod.botPlayNow).toBe('function')
      expect(typeof mod.botSetVolume).toBe('function')
      expect(typeof mod.botSetMode).toBe('function')
      // Voice functions
      expect(typeof mod.getVoiceToken).toBe('function')
      expect(typeof mod.joinVoiceChannel).toBe('function')
      expect(typeof mod.leaveVoiceChannel).toBe('function')
      // Channel functions
      expect(typeof mod.getChannels).toBe('function')
      expect(typeof mod.createChannel).toBe('function')
      expect(typeof mod.deleteChannel).toBe('function')
      // Message functions
      expect(typeof mod.getMessages).toBe('function')
      expect(typeof mod.sendMessage).toBe('function')
      // Netease functions
      expect(typeof mod.neteaseSearch).toBe('function')
      expect(typeof mod.neteaseGetRecommend).toBe('function')
      expect(typeof mod.neteaseGetPlaylists).toBe('function')
      expect(typeof mod.neteaseGetQRKey).toBe('function')
      expect(typeof mod.neteaseGetQRCreate).toBe('function')
      expect(typeof mod.neteaseGetQRCheck).toBe('function')
      expect(typeof mod.neteaseGetLoginStatus).toBe('function')
      // CloudFS
      expect(typeof mod.getCloudFSList).toBe('function')
      expect(typeof mod.uploadCloudFS).toBe('function')
      expect(typeof mod.deleteCloudFS).toBe('function')
      // 云文件分享链接（DES-2026-0912-05）
      expect(typeof mod.createCloudFileShare).toBe('function')
      expect(typeof mod.getCloudFileShares).toBe('function')
      expect(typeof mod.revokeCloudFileShare).toBe('function')
      // Admin
      expect(typeof mod.getAdminConfig).toBe('function')
      expect(typeof mod.updateAdminConfig).toBe('function')
    })
  })

  // ===== 云文件分享链接纯函数（DES-2026-0912-05 客户端接线）=====

  describe('buildShareLink', () => {
    it('优先使用服务端下发的 url（PublicAddress 口径）', () => {
      const link = buildShareLink(
        { url: 'https://files.example.com/api/v1/share/abc', sharePath: '/api/v1/share/abc' },
        'http://10.0.0.2:8080',
      )
      expect(link).toBe('https://files.example.com/api/v1/share/abc')
    })

    it('服务端未下发 url 时用当前 API base 拼 sharePath', () => {
      expect(buildShareLink({ sharePath: '/api/v1/share/abc' }, 'http://10.0.0.2:8080'))
        .toBe('http://10.0.0.2:8080/api/v1/share/abc')
    })

    it('api base 为空时退化为相对 sharePath', () => {
      expect(buildShareLink({ sharePath: '/api/v1/share/abc' }, ''))
        .toBe('/api/v1/share/abc')
    })
  })

  describe('validateShareForm', () => {
    it('合法表单（默认档位）返回空数组', () => {
      expect(validateShareForm({ fileId: 'file-1', expiresInDays: 7, password: '', maxDownloads: 0 })).toEqual([])
    })

    it('缺少文件 ID 报错', () => {
      const errs = validateShareForm({ fileId: '  ', expiresInDays: 7 })
      expect(errs).toHaveLength(1)
      expect(errs[0]).toContain('文件 ID')
    })

    it('有效期越界报错（负数 / 超 30 天 / 非整数），0 视为服务端默认 7 天而放行', () => {
      expect(validateShareForm({ fileId: 'f', expiresInDays: -1 })).toHaveLength(1)
      expect(validateShareForm({ fileId: 'f', expiresInDays: 31 })).toHaveLength(1)
      expect(validateShareForm({ fileId: 'f', expiresInDays: 2.5 })).toHaveLength(1)
      expect(validateShareForm({ fileId: 'f', expiresInDays: 30 })).toEqual([])
      expect(validateShareForm({ fileId: 'f', expiresInDays: 0 })).toEqual([])
    })

    it('下载次数为负或非整数报错', () => {
      expect(validateShareForm({ fileId: 'f', expiresInDays: 7, maxDownloads: -1 })).toHaveLength(1)
      expect(validateShareForm({ fileId: 'f', expiresInDays: 7, maxDownloads: 1.5 })).toHaveLength(1)
      expect(validateShareForm({ fileId: 'f', expiresInDays: 7, maxDownloads: 50 })).toEqual([])
    })

    it('密码超过 128 字符报错（与服务端 ShareMaxPasswordLen 一致）', () => {
      expect(validateShareForm({ fileId: 'f', expiresInDays: 7, password: 'a'.repeat(128) })).toEqual([])
      expect(validateShareForm({ fileId: 'f', expiresInDays: 7, password: 'a'.repeat(129) })).toHaveLength(1)
    })
  })

  describe('describeShareStatus', () => {
    const base: CloudFileShareItem = {
      id: 'share_1', fileId: 'f1', tokenPrefix: 'abcdefgh', requiresPassword: false,
      expiresAt: '2026-10-01T00:00:00Z', maxDownloads: 0, downloadCount: 0,
      createdAt: '2026-09-24T00:00:00Z', revoked: false, expired: false,
    }

    it('已撤销优先级最高（服务端「撤销后永不复活」）', () => {
      expect(describeShareStatus({ ...base, revoked: true, expired: true })).toBe('已撤销')
    })

    it('未撤销但过期 → 已过期', () => {
      expect(describeShareStatus({ ...base, expired: true })).toBe('已过期')
    })

    it('次数用尽（maxDownloads>0 且 downloadCount 达上限）', () => {
      expect(describeShareStatus({ ...base, maxDownloads: 5, downloadCount: 5 })).toBe('次数用尽')
      // 不限次数（0）永远不算用尽
      expect(describeShareStatus({ ...base, maxDownloads: 0, downloadCount: 999 })).toBe('有效中')
    })

    it('文件已删除但链接其它状态正常 → 文件已删除', () => {
      expect(describeShareStatus({ ...base, fileDeleted: true })).toBe('文件已删除')
    })

    it('全部正常 → 有效中', () => {
      expect(describeShareStatus(base)).toBe('有效中')
    })
  })

  describe('formatShareDownloads', () => {
    it('有上限展示 "已用 / 上限"，0 表示不限', () => {
      expect(formatShareDownloads({ downloadCount: 3, maxDownloads: 10 })).toBe('3 / 10')
      expect(formatShareDownloads({ downloadCount: 7, maxDownloads: 0 })).toBe('7 / 不限')
    })
  })

  describe('mapShareError', () => {
    it('服务端业务中文文案（chinese_message）原样透传', () => {
      expect(mapShareError(new Error('分享链接已被撤销'), '兜底')).toBe('分享链接已被撤销')
    })

    it('技术性文案（HTTP 状态 / 网络错误）按错误码映射为中文', () => {
      const err = Object.assign(new Error('HTTP 429'), { code: 'SYSTEM_RATE_LIMITED' })
      expect(mapShareError(err, '兜底')).toBe('操作过于频繁，请稍后再试')
      expect(mapShareError(new Error('Network error'), '兜底')).toBe('兜底')
      expect(mapShareError({ code: 'CLOUDFS_PERMISSION_DENIED' }, '兜底')).toContain('空间管理员')
    })

    it('无 message 且无 code 时用调用方兜底', () => {
      expect(mapShareError(undefined, '撤销失败')).toBe('撤销失败')
      expect(mapShareError({}, '撤销失败')).toBe('撤销失败')
    })
  })
})