// ============================================
// Zustand Store Shared Types
// Based on zustand状态管理规范.md
// ============================================

import type { VoiceQuality } from '../../shared/types';

export type UserRole = 'owner' | 'admin' | 'moderator' | 'member';

export type UserStatus = 'online' | 'away' | 'dnd' | 'offline' | 'invisible';

export interface User {
  id: string;
  username: string;
  displayName: string;
  email: string;
  avatarUrl?: string;
  role: UserRole;
  status: UserStatus;
  customStatus?: string;
  theme?: 'dark' | 'light';
  gameStatus?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SecurityQuestion {
  question: string;
  answer: string;
}

export type ChannelType = 'text' | 'voice' | 'feature';

export type FeatureType = 'whiteboard' | 'cloudfs' | 'sharedoc' | 'schedule' | 'minigames' | 'virtualnet' | 'remoteassist';

export interface Channel {
  id: string;
  name: string;
  type: ChannelType;
  featureType?: FeatureType;
  position: number;
  /** A1-S1 分组名：空/undefined = 未分组（服务端 sort_group，trim 后 ≤32 rune） */
  sortGroup?: string;
  description?: string;
  iconUrl?: string;
  isPrivate: boolean;
  /** 可见性（服务端枚举）：public / admin-only / role-specific */
  visibility?: string;
  /**
   * 语音频道音质档（服务端权威：voice_quality 落库，GET /channels 回传；
   * 枚举真源 @shared/types VoiceQuality）。joinVoice 据此覆盖全局音质档，
   * 口径见 lib/voiceQuality.resolveAudioBitrate。
   */
  voiceQuality?: VoiceQuality;
  createdAt?: string;
  updatedAt?: string;
  pinnedMessageIds?: string[];
  memberCount?: number;
}

export interface CreateChannelInput {
  name: string;
  type: ChannelType;
  featureType?: FeatureType;
  description?: string;
  isPrivate?: boolean;
  /** A1-S2：可见性三态，缺省由服务端按 isPrivate 解析 */
  visibility?: string;
  /** 语音频道音质档（服务端枚举）：fluent / standard / high / ultra */
  audioQuality?: string;
  /** A1-S1：可选分组名，不传 = 未分组 */
  sortGroup?: string;
}

/** 频道可见性枚举（与服务端 channel.CreateChannel 校验一致） */
export type ChannelVisibility = 'public' | 'admin-only' | 'role-specific';

/** 语音频道音质档枚举（与服务端 channel audioQuality 校验一致） */
export type ChannelAudioQuality = 'fluent' | 'standard' | 'high' | 'ultra';

export type MessageType = 'text' | 'image' | 'file' | 'system' | 'voice';

export interface Reaction {
  emoji: string;
  userIds: string[];
  count: number;
}

export interface MessageAttachment {
  id: string;
  messageId: string;
  type: 'image' | 'video' | 'file';
  fileName: string;
  fileSize: number;
  mimeType: string;
  fileUrl: string;
  thumbUrl?: string;
  width?: number;
  height?: number;
  cloudFileId: string;
  createdAt: string;
}

// 回复引用（线程）：服务端 GET /channels/:id/messages 对带 parentId 的消息下发
// replyTo{id,username,content,createdAt}，用于渲染气泡上方的引用条，无需再查一次父消息。
export interface ReplyTo {
  id: string;
  username: string;
  displayName?: string;
  content: string;
  createdAt: string;
}

export interface Message {
  id: string;
  channelId: string;
  userId: string;
  username: string;
  displayName?: string;
  avatar?: string;
  content: string;
  type: string;
  parentId?: string | null;
  /**
   * A9 二期（DES-20261029-01 §7.7）：线程回复总数，服务端随消息批量下发（thread_reply_count）。
   * undefined = 老服务端未下发 → 主消息胶囊回退「已加载消息本地统计」。
   */
  threadReplyCount?: number;
  replyTo?: ReplyTo | null;
  /**
   * 消息转发（一期）：转发来源作者显示名快照（服务端 forward_from）。
   * 空或 undefined = 非转发消息；仅用于气泡「转发自 xxx」标识展示，
   * 不含被转发消息的引用（服务端不做反向链接）。
   */
  forwardFrom?: string | null;
  clientMessageId?: string | null;
  createdAt: string;
  updatedAt?: string;
  /** A1 发送 pending 状态机：仅本地未确认条目携带——sending（REST 在途）/ failed（REST 失败）；服务端消息无此字段 */
  status?: 'sending' | 'failed';
  isDeleted?: boolean;
  reactions?: Reaction[];
  attachments?: MessageAttachment[];
  embeds?: Embed[];
}

export interface Embed {
  type: 'link_preview' | 'image' | 'video';
  url: string;
  title?: string;
  description?: string;
  imageUrl?: string;
  siteName?: string;
}

export interface ReactionUpdate {
  messageId: string;
  userId: string;
  emoji: string;
  action: 'added' | 'removed';
}

export interface UnreadUpdate {
  channelId: string;
  unread: number;
  mentions: number;
  firstUnreadId?: string | null;
}

export interface OGPreview {
  url: string;
  title: string;
  description?: string;
  image?: string;
  siteName?: string;
}

export interface VoiceParticipant {
  userId: string;
  username: string;
  displayName?: string;
  avatarUrl?: string;
  speaking: boolean;
  muted: boolean;
  deafened: boolean;
  isScreenSharing: boolean;
  joinedAt?: Date;
  // TeamSpeak 本地事件音模型：服务端成员快照携带每人绑定的进出音效 ID，
  // 客户端据此在成员 diff 时本地播放（不再服务端广播音频）。
  joinSoundId?: string;
  leaveSoundId?: string;
}

// 显示名辅助：优先 displayName，回退 username（对齐文字频道的展示逻辑）
export function participantDisplayName(p: { displayName?: string; username: string }): string {
  return (p.displayName && p.displayName.trim() !== '') ? p.displayName : p.username;
}

export type BotStatus = 'joined' | 'left';

export type MusicSource = 'netease' | 'qq' | 'upload' | 'tts';

export interface Track {
  id: string;
  title: string;
  artist: string;
  duration: number;
  source?: MusicSource;
  thumbnailUrl?: string;
  cover?: string;
  album?: string;
  requestedBy?: string;
  url?: string;
}

export interface Presence {
  userId: string;
  username: string;
  avatarUrl?: string;
  status: UserStatus;
  customStatus?: string;
  role: UserRole;
  gameStatus?: string;
  lastSeen?: Date;
}

export type ToastType = 'info' | 'success' | 'warning' | 'error';

/**
 * U20（DES-20261002-01 §5）：应用内确认对话框选项。
 * confirmDialog(opts) 的入参；渲染与交互由 ConfirmHost 组件承担（store 不操作 UI）。
 */
export interface ConfirmOptions {
  /** 对话框标题（同时作为 Radix Dialog.Title 的无障碍名） */
  title: string;
  /** 正文说明（保留 \n 换行） */
  message: string;
  /** 确认按钮文案，默认「确定」 */
  confirmText?: string;
  /** 取消按钮文案，默认「取消」 */
  cancelText?: string;
  /** 危险操作（删除/撤销等不可逆动作）：确认按钮显示红色变体 */
  danger?: boolean;
}

/** 队列中的确认请求（内部：requestConfirm 生成自增 id）。 */
export interface ConfirmRequest extends ConfirmOptions {
  id: number;
}

/**
 * U20 遗留（M1 顺手批）：应用内输入对话框选项，替代原生 window.prompt
 * （原生弹窗在 Electron 下样式割裂且窗口标题会泄漏开发名）。
 * inputDialog(opts) 的入参；渲染与交互由 InputHost 组件承担（store 不操作 UI），
 * 与 ConfirmOptions/ConfirmHost 同一模式。
 */
export interface InputOptions {
  /** 对话框标题（同时作为 Radix Dialog.Title 的无障碍名） */
  title: string;
  /** 正文说明（可省略） */
  message?: string;
  /** 输入框占位文案 */
  placeholder?: string;
  /** 输入框初始值（默认空串） */
  initialValue?: string;
  /** 确认按钮文案，默认「确定」 */
  confirmText?: string;
  /** 取消按钮文案，默认「取消」 */
  cancelText?: string;
}

/** 队列中的输入请求（内部：requestInput 生成自增 id）。 */
export interface InputRequest extends InputOptions {
  id: number;
}

export interface ToastItem {
  id: string;
  type: ToastType;
  title: string;
  content?: string;
  duration?: number;
  channelId?: string;
  /** 1.9.5：正在播放退出动画（右移滑出），动画结束后由 store 真正移除。 */
  leaving?: boolean;
}

export interface MenuItem {
  id: string;
  label: string;
  icon?: string;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  action: () => void;
  children?: MenuItem[];
}

export type ActiveArea = 'voice' | 'feature';

export type VoiceConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'reconnect_failed';

export interface ServerEntry {
  id: string;
  name: string;
  url: string;
}
