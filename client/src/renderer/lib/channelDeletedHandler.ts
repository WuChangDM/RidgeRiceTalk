// H3（task-186）：`channel_deleted` 事件的副作用编排。
//
// 为什么单独一个模块而不是塞进 App.tsx：
//   · App.tsx 的 WS onmessage 已 200+ 行分支，塞进去会让单测只能靠「读源码断言」；
//   · 这里把「规划→状态清理→离开语音→提示」收敛成一个可被 vitest 直接调用的函数
//     （测试里用 `useXStore.setState` 预置状态即可，不需 Electron/WebRTC）。
//
// 依赖方向：本模块 → channel/message/voice/ui 四个 store。
// 反向依赖（voiceStore → channelStore）存在，所以「离开语音」的编排必须放在这一层，
// 不能写进 channelStore 自己的 action。

import { planChannelDeleted, type ChannelDeletedPayload } from './channelDeleted'
import { useChannelStore } from '@stores/channel/channelStore'
import { useMessageStore } from '@stores/message/messageStore'
import { useVoiceStore } from '@stores/voice/voiceStore'
import { useUIStore } from '@stores/ui/uiStore'

export interface ChannelDeletedResult {
  /** 事件是否真的移除了本地已知频道（false = 幂等返回） */
  removed: boolean
  /** 当前频道被删时切到的目标频道（未切则为原值） */
  nextActiveChannelId: string | null
  /** 是否触发了离开语音 */
  leftVoice: boolean
}

const NOOP: ChannelDeletedResult = { removed: false, nextActiveChannelId: null, leftVoice: false }

export function handleChannelDeletedEvent(payload: ChannelDeletedPayload | null | undefined): ChannelDeletedResult {
  const channelState = useChannelStore.getState()
  const voiceState = useVoiceStore.getState()

  const plan = planChannelDeleted({
    payload,
    channels: channelState.channels,
    activeChannelId: channelState.activeChannelId,
    voiceChannelId: voiceState.voiceChannelId,
  })
  // 幂等：未知频道 / 重复广播 / 自己删除后本地已移除 → 什么都不做。
  if (!plan.removed || !plan.channelId) return NOOP

  const channelId = plan.channelId
  channelState.applyChannelRemoval(channelId, plan.nextActiveChannelId)

  // 停在被删频道：清掉该频道的消息缓存（草稿是 ChannelPanel 组件内 state，
  // 切频道时由组件自身 effect 重置，无需在此处理）与置顶缓存（applyChannelRemoval 内）。
  if (plan.wasActive) {
    try { useMessageStore.getState().clearChannelMessages(channelId) } catch (err) {
      console.warn('[channel_deleted] 清理消息缓存失败', channelId, err)
    }
  }

  let leftVoice = false
  if (plan.wasInVoice) {
    leftVoice = true
    // 语音失败只 WARN，不弹错误对话框：频道已经不存在，用户能做的只有「重新选频道」。
    Promise.resolve()
      .then(() => useVoiceStore.getState().leaveVoice())
      .catch((err) => console.warn('[channel_deleted] 离开已删除频道的语音失败', channelId, err))
  }

  useUIStore.getState().addToast({
    type: 'info',
    title: '频道已删除',
    content: plan.wasActive
      ? `「${plan.name}」已被管理员删除，已切换到其他频道`
      : `「${plan.name}」已被管理员删除`,
    duration: 5000,
  })

  return { removed: true, nextActiveChannelId: plan.nextActiveChannelId, leftVoice }
}
