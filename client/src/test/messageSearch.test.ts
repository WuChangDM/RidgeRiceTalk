import { describe, it, expect } from 'vitest'
import { buildSearchFilters, dateToRFC3339 } from '@lib/messageSearch'

/**
 * U18 边界接 UI（M1 顺手批）：过滤参数构造纯函数。
 * 服务端契约（server/internal/message/handler.go SearchAllMessages）：
 * from=作者 user_id；before/after=RFC3339（严格 < 与 >）。空条件不透传。
 */
describe('messageSearch 过滤参数构造（纯函数）', () => {
  it('dateToRFC3339：startOfDay 取当日 00:00:00.000，否则 23:59:59.999（本地时区 → ISO）', () => {
    expect(dateToRFC3339('2026-09-01', true)).toBe(new Date('2026-09-01T00:00:00.000').toISOString())
    expect(dateToRFC3339('2026-09-30', false)).toBe(new Date('2026-09-30T23:59:59.999').toISOString())
  })

  it('dateToRFC3339：空串/非法串返回 null（调用方不透传）', () => {
    expect(dateToRFC3339('', true)).toBeNull()
    expect(dateToRFC3339('不是日期', true)).toBeNull()
  })

  it('buildSearchFilters：全空条件 → 空对象（不加过滤）', () => {
    expect(buildSearchFilters({ authorId: '', startDate: '', endDate: '' })).toEqual({})
  })

  it('buildSearchFilters：作者 → from；起止日期 → after/before，各自独立可选', () => {
    expect(buildSearchFilters({ authorId: 'u2', startDate: '', endDate: '' })).toEqual({ from: 'u2' })
    expect(buildSearchFilters({ authorId: '', startDate: '2026-09-01', endDate: '2026-09-30' })).toEqual({
      after: new Date('2026-09-01T00:00:00.000').toISOString(),
      before: new Date('2026-09-30T23:59:59.999').toISOString(),
    })
    expect(buildSearchFilters({ authorId: 'u3', startDate: '2026-09-01', endDate: '' })).toEqual({
      from: 'u3',
      after: new Date('2026-09-01T00:00:00.000').toISOString(),
    })
  })
})
