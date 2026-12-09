export interface BotSubscriptionSocket {
  readyState: number
  send: (data: string) => void
}

export interface BotSubscriptionRef {
  current: string | null
}

// 同一连接内切换频道时先退订旧频道；每次新连接必须先清空 ref，
// 再调用本函数订阅 store 中的当前频道。
export function syncBotChannelSubscription(
  ws: BotSubscriptionSocket,
  channelId: string,
  subscribedRef: BotSubscriptionRef,
): boolean {
  if (ws.readyState !== WebSocket.OPEN || !channelId || channelId === 'default') {
    return false
  }
  if (subscribedRef.current === channelId) return false

  if (subscribedRef.current) {
    ws.send(JSON.stringify({
      type: 'unsubscribe',
      payload: { channelId: subscribedRef.current },
    }))
  }
  ws.send(JSON.stringify({
    type: 'subscribe',
    payload: { channelId },
  }))
  subscribedRef.current = channelId
  return true
}
