/**
 * B1-2（FIX-20261003-01）：WS 断线重连成功（App onopen）后的统一补订事件名。
 *
 * App 在 onopen 直接处理：文字频道全量补订（N19）、语音频道、bot 频道、
 * 小游戏房间订阅（subscribe_room）+ 权威 state 重拉、表情列表重拉。
 *
 * 面板自持订阅状态的两处由本事件驱动面板自行恢复：
 *   - WhiteboardPanel：协作态时重发 subscribe_whiteboard + 强制重拉笔画
 *     （服务端 BroadcastToWhiteboard 按白板订阅投递，断线期间的笔画广播已丢）；
 *   - SharedDocsPanel：打开文档时重发 subscribe doc_<id> + 编辑者进出通知 +
 *     重拉编辑者列表（doc_op/光标按文档订阅投递；sharedoc_updated 虽按用户
 *     投递但断线期间同样丢失，靠版本对比静默对齐）。
 */
export const WS_RESUBSCRIBE_EVENT = 'rrt:ws_resubscribe'
