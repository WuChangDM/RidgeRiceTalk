/**
 * A3/N29 服务器配置热刷新辅助（DES-20261002-01 §3.3）
 *
 * - 服务端 PUT /api/v1/admin/network 保存成功后经 WS 广播全局事件 `server_config_updated`
 *   （payload 只带变更键名不给值）；广播缓冲满可能丢失 → 客户端保留 WS 断连期 5 分钟轮询兜底。
 * - 横幅/锁图标均随 serverStore.info 响应式更新，无需手动改 UI 状态。
 */

/** webVoiceEnabled=false 时的统一文案（横幅 / Sidebar toast / voiceStore 锁定 throw 共用）。
 *  按 DES §3.3 去掉「Web」误导词：该开关对客户端语音整体生效，不仅限于网页端。 */
export const WEB_VOICE_LOCKED_TEXT =
  '语音功能已被服务器管理员关闭。管理员可在管理后台 → 网络配置中开启。'

/** server_config_updated 广播事件名（与服务端 hub.go 广播保持一致） */
export const SERVER_CONFIG_UPDATED_EVENT = 'server_config_updated'

/** 横幅高亮强调事件：Sidebar 点击锁定语音频道时派发，MainLayout 横幅消费（2s 强调样式） */
export const VOICE_BANNER_HIGHLIGHT_EVENT = 'rrt:voice-banner-highlight'

/** 判断一条 WS 消息是否为配置热刷新广播（未知事件仍由 App.tsx 白名单忽略，此函数只做类型收敛） */
export function isServerConfigUpdated(msg: unknown): boolean {
  return (
    !!msg &&
    typeof msg === 'object' &&
    (msg as { type?: unknown }).type === SERVER_CONFIG_UPDATED_EVENT
  )
}

/**
 * 防抖刷新器：500ms 窗口内多次触发只执行一次（服务端批量改配置会连发多条广播）。
 * 纯函数便于单测；App.tsx 经 useRef 持有，组件卸载时 cancel 防泄漏。
 */
export function createDebouncedRefresher(fn: () => void, delayMs: number) {
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    trigger() {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        fn()
      }, delayMs)
    },
    cancel() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}
