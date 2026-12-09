import { useState } from 'react'
import { Volume2 } from 'lucide-react'
import { UiSlider } from './ui/UiSlider'
import { useVoiceStore } from '@stores/voice/voiceStore'

/**
 * A3 按人独立音量控件（DES-20261001-01 §四，Discord 标配）。
 *
 * 两处入口共用本组件：
 * - VoiceRoom 参与者瓦片（默认）：hover 卡片出现小喇叭图标 → 点击展开内联横滑条 + 重置；
 *   音量 ≠100% 时图标常显并带百分比角标（哪怕未 hover）。
 * - Sidebar 参与者行（compact=true）：hover 行直接展开横滑条（窄版仅滑条）。
 *
 * 约束：
 * - 范围 0-100%，M7-2 内部经 percentToDb 映射为 dB（0→-Infinity、100→0dB），不再有 el.volume 1 上限。
 * - 全局静音（speakerMuted）时滑条置灰；静音优先级最高（el.muted），与按人音量（el.volume）正交。
 * - 音量的持久化（rrt_voice_volumes_v2，300ms 防抖）与应用到播放图全部在 voiceStore，
 *   本组件纯展示与交互，不自持任何音量状态。
 * - bot 瓦片不使用本控件（bot 有既有频道级音量入口，不混用）。
 */
export function UserVolumeControl({ userId, displayName, speakerMuted, visible, compact = false, open, onToggleOpen }: {
  userId: string
  displayName?: string
  /** 全局静音开启时置灰（toggleSpeaker 优先级最高） */
  speakerMuted: boolean
  /** 父级 hover 状态：true 显示入口（瓦片=喇叭图标，compact=横滑条） */
  visible: boolean
  compact?: boolean
  /** 瓦片模式：滑条面板展开态由父级持有（保证同时最多一个展开） */
  open?: boolean
  onToggleOpen?: () => void
}) {
  const { userVolumes, setUserVolume, resetUserVolume, soloUserId, toggleSolo } = useVoiceStore()
  const volume = (userVolumes && userVolumes[userId]) ?? 100
  const modified = volume !== 100
  const label = `${displayName || '成员'}音量`

  const pctText = speakerMuted ? (compact ? '静音' : '已静音') : `${volume}%`

  // —— Sidebar 窄行：hover 行直接显示横滑条，无图标入口 ——
  if (compact) {
    if (!visible) return null
    return (
      <span
        style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 6 }}
        onClick={(e) => e.stopPropagation()}
      >
        <span style={{ width: 64, display: 'inline-flex' }}>
          <UiSlider
            value={volume}
            onChange={(v) => setUserVolume(userId, v)}
            min={0}
            max={100}
            step={1}
            disabled={speakerMuted}
            label={label}
          />
        </span>
        <span style={{ fontSize: 10, color: 'var(--text-secondary)', minWidth: 28, textAlign: 'right' }}>{pctText}</span>
        {modified && !speakerMuted && (
          <button
            type="button"
            aria-label={`重置${label}`}
            title="重置为 100%"
            onClick={() => resetUserVolume(userId)}
            style={{
              fontSize: 10, lineHeight: 1.4, padding: '1px 5px', cursor: 'pointer',
              background: 'transparent', border: '1px solid var(--border)', borderRadius: 6,
              color: 'var(--text-secondary)',
            }}
          >
            重置
          </button>
        )}
      </span>
    )
  }

  // —— VoiceRoom 参与者瓦片：hover 出喇叭图标，点击展开内联横滑条 + 重置 ——
  const expanded = open ?? false
  const showIcon = visible || modified
  return (
    <span style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
      {showIcon && (
        <button
          type="button"
          aria-label={label}
          aria-expanded={expanded}
          title="调整此人音量"
          onClick={() => onToggleOpen?.()}
          style={{
            position: 'relative', display: 'inline-flex', alignItems: 'center',
            background: 'none', border: 'none', cursor: 'pointer', padding: 2,
            color: modified ? 'var(--accent)' : 'var(--text-secondary)',
          }}
        >
          <Volume2 size={12} />
          {modified && (
            <span
              aria-hidden
              style={{
                position: 'absolute', top: -5, right: -8, fontSize: 9, lineHeight: 1.2,
                background: 'var(--accent)', color: '#fff', borderRadius: 7, padding: '0 3px',
              }}
            >
              {volume}
            </span>
          )}
        </button>
      )}
      {expanded && (
        <span
          style={{
            position: 'absolute', top: '100%', left: '50%', transform: 'translateX(-50%)',
            marginTop: 4, zIndex: 30, display: 'inline-flex', alignItems: 'center', gap: 8,
            background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 'var(--radius)',
            padding: '8px 10px', boxShadow: 'var(--shadow)', whiteSpace: 'nowrap',
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <span style={{ width: 96, display: 'inline-flex' }}>
            <UiSlider
              value={volume}
              onChange={(v) => setUserVolume(userId, v)}
              min={0}
              max={100}
              step={1}
              disabled={speakerMuted}
              label={label}
            />
          </span>
          <span style={{ fontSize: 11, color: 'var(--text-secondary)', minWidth: 34, textAlign: 'right' }}>{pctText}</span>
          <button
            type="button"
            aria-label={`重置${label}`}
            onClick={() => resetUserVolume(userId)}
            disabled={!modified || speakerMuted}
            style={{
              fontSize: 11, lineHeight: 1.4, padding: '2px 8px', cursor: !modified || speakerMuted ? 'default' : 'pointer',
              background: 'transparent', border: '1px solid var(--border)', borderRadius: 6,
              color: 'var(--text-secondary)', opacity: !modified || speakerMuted ? 0.5 : 1,
            }}
          >
            重置
          </button>
          <button
            type="button"
            aria-label={`独奏${label}`}
            aria-pressed={soloUserId === userId}
            title={soloUserId === userId ? '取消独奏' : '独奏（其余成员 -60dB）'}
            onClick={() => toggleSolo(userId)}
            style={{
              fontSize: 11, lineHeight: 1.4, padding: '2px 8px', cursor: 'pointer',
              background: soloUserId === userId ? 'var(--accent)' : 'transparent',
              border: '1px solid var(--border)', borderRadius: 6,
              color: soloUserId === userId ? '#fff' : 'var(--text-secondary)',
            }}
          >
            独奏
          </button>
        </span>
      )}
    </span>
  )
}
