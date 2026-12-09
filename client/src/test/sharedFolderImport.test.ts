import { describe, it, expect } from 'vitest'
// T11（审查-2026-0930）共享文件夹音频导入：纯函数用例。
// 直接从 botStore 导入源函数（非复制逻辑），保证测试与实现同步（同 ttsVoices.test.ts 模式）。
// 注意：本机 NAS 映射盘（Z:）vitest 不可用，用例在本地测试台（C:\rrt-n3-test）/CI 运行。
import {
  toggleSharedFolderSelection,
  describeSharedFolderImportError,
  buildSharedFolderImportSummary,
  formatSharedFolderImportToast,
  type SharedFolderImportFailure,
} from '@stores/bot/botStore'

describe('toggleSharedFolderSelection', () => {
  it('adds a path when not selected', () => {
    expect(toggleSharedFolderSelection([], '/shared/a.mp3')).toEqual(['/shared/a.mp3'])
    expect(toggleSharedFolderSelection(['/a.mp3'], '/b.mp3')).toEqual(['/a.mp3', '/b.mp3'])
  })

  it('removes a path when already selected, preserving the order of the rest', () => {
    const selected = ['/a.mp3', '/b.mp3', '/c.mp3']
    expect(toggleSharedFolderSelection(selected, '/b.mp3')).toEqual(['/a.mp3', '/c.mp3'])
  })

  it('toggling the same path twice returns to the original set', () => {
    let selected = toggleSharedFolderSelection([], '/a.mp3')
    selected = toggleSharedFolderSelection(selected, '/a.mp3')
    expect(selected).toEqual([])
  })

  it('does not mutate the input array', () => {
    const original = ['/a.mp3']
    const next = toggleSharedFolderSelection(original, '/b.mp3')
    expect(original).toEqual(['/a.mp3'])
    expect(next).not.toBe(original)
  })
})

describe('describeSharedFolderImportError', () => {
  it('maps server error codes to readable Chinese reasons', () => {
    expect(describeSharedFolderImportError({ code: 'NOT_FOUND' })).toBe('文件不存在，可能已被移动或删除')
    expect(describeSharedFolderImportError({ code: 'FORBIDDEN' })).toBe('文件路径不在共享文件夹内，已拒绝导入')
    expect(describeSharedFolderImportError({ code: 'BAD_REQUEST' })).toBe('无效的文件路径')
  })

  it('falls back to err.message for unknown codes', () => {
    expect(describeSharedFolderImportError({ code: 'SOMETHING_ELSE', message: '网络超时' })).toBe('网络超时')
    expect(describeSharedFolderImportError(new Error('boom'))).toBe('boom')
  })

  it('falls back to 未知错误 for empty/undefined errors', () => {
    expect(describeSharedFolderImportError(undefined)).toBe('未知错误')
    expect(describeSharedFolderImportError({})).toBe('未知错误')
  })
})

describe('buildSharedFolderImportSummary', () => {
  const files = [{ name: 'a.mp3' }, { name: 'b.mp3' }, { name: 'c.mp3' }]

  it('reports full success when no failures', () => {
    const r = buildSharedFolderImportSummary(files, [])
    expect(r).toEqual({ total: 3, succeeded: 3, failed: [] })
  })

  it('reports partial failure', () => {
    const failures: SharedFolderImportFailure[] = [{ name: 'b.mp3', reason: '文件不存在' }]
    const r = buildSharedFolderImportSummary(files, failures)
    expect(r.total).toBe(3)
    expect(r.succeeded).toBe(2)
    expect(r.failed).toEqual(failures)
  })

  it('reports all failed', () => {
    const failures: SharedFolderImportFailure[] = files.map((f) => ({ name: f.name, reason: 'x' }))
    const r = buildSharedFolderImportSummary(files, failures)
    expect(r.succeeded).toBe(0)
    expect(r.failed).toHaveLength(3)
  })

  it('handles empty selection', () => {
    expect(buildSharedFolderImportSummary([], [])).toEqual({ total: 0, succeeded: 0, failed: [] })
  })

  it('copies the failures array (no shared reference with the caller)', () => {
    const failures: SharedFolderImportFailure[] = [{ name: 'b.mp3', reason: 'x' }]
    const r = buildSharedFolderImportSummary(files, failures)
    expect(r.failed).not.toBe(failures)
  })
})

describe('formatSharedFolderImportToast', () => {
  it('handles empty selection', () => {
    expect(formatSharedFolderImportToast({ total: 0, succeeded: 0, failed: [] })).toBe('未选择任何文件')
  })

  it('handles full success', () => {
    expect(formatSharedFolderImportToast({ total: 3, succeeded: 3, failed: [] })).toBe('成功导入 3 个文件')
  })

  it('handles partial failure with counts', () => {
    const r = { total: 3, succeeded: 2, failed: [{ name: 'b.mp3', reason: 'x' }] }
    expect(formatSharedFolderImportToast(r)).toBe('成功导入 2 个，失败 1 个')
  })

  it('handles total failure', () => {
    const r = { total: 2, succeeded: 0, failed: [{ name: 'a.mp3', reason: 'x' }, { name: 'b.mp3', reason: 'x' }] }
    expect(formatSharedFolderImportToast(r)).toBe('导入失败（2 个文件全部失败）')
  })
})
