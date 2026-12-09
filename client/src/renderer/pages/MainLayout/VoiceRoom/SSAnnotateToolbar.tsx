import { Pencil, MoveUpRight, Square, Eraser, Trash2 } from 'lucide-react'
import { ANNOTATE_COLORS, DEFAULT_ANNOTATE_COLOR, type AnnotateSegmentTool } from '@lib/screenAnnotate'

// A5-S2（DES-20261001-01 §6.3）—— 屏幕共享标注工具条。
// 仅共享者渲染（VoiceRoom 条件挂载），悬浮于 ss-bottom-bar 上方。
// 工具：笔/箭头/矩形/橡皮/清空；色板固定 3 色（红/黄/青绿）。

// 供工具条选择的工具（clear 是按钮动作而非持久工具态，不进工具单选）
export type SSAnnotateToolOption = AnnotateSegmentTool | 'eraser'

interface Props {
  tool: SSAnnotateToolOption
  color: string
  onToolChange: (tool: SSAnnotateToolOption) => void
  onColorChange: (color: string) => void
  onClear: () => void
}

const TOOL_ITEMS: { key: SSAnnotateToolOption; label: string; Icon: typeof Pencil }[] = [
  { key: 'pen', label: '笔', Icon: Pencil },
  { key: 'arrow', label: '箭头', Icon: MoveUpRight },
  { key: 'rect', label: '矩形', Icon: Square },
  { key: 'eraser', label: '橡皮', Icon: Eraser },
]

export default function SSAnnotateToolbar({ tool, color, onToolChange, onColorChange, onClear }: Props) {
  return (
    <div
      className="ss-annotate-toolbar"
      role="toolbar"
      aria-label="标注工具"
      style={{
        position: 'absolute',
        bottom: 64,
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: 20,
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        background: 'rgba(0,0,0,0.6)',
        backdropFilter: 'blur(4px)',
        padding: '6px 14px',
        borderRadius: 20,
      }}
    >
      {TOOL_ITEMS.map(({ key, label, Icon }) => (
        <button
          key={key}
          type="button"
          aria-label={label}
          aria-pressed={tool === key}
          onClick={() => onToolChange(key)}
          style={{
            background: 'transparent',
            border: 'none',
            color: '#e0e0e0',
            cursor: 'pointer',
            padding: '4px 8px',
            borderRadius: 6,
            display: 'flex',
            alignItems: 'center',
            opacity: tool === key ? 1 : 0.6,
            borderBottom: tool === key ? '2px solid var(--accent)' : '2px solid transparent',
          }}
        >
          <Icon size={14} /> {label}
        </button>
      ))}
      <span style={{ display: 'flex', gap: 6, alignItems: 'center', margin: '0 4px' }} role="group" aria-label="标注颜色">
        {ANNOTATE_COLORS.map((c) => (
          <button
            key={c}
            type="button"
            aria-label={`颜色 ${c}`}
            aria-pressed={color === c}
            onClick={() => onColorChange(c)}
            style={{
              width: 16,
              height: 16,
              borderRadius: '50%',
              border: color === c ? '2px solid #fff' : '1px solid rgba(255,255,255,0.4)',
              background: c,
              cursor: 'pointer',
              padding: 0,
            }}
          />
        ))}
      </span>
      <button
        type="button"
        aria-label="清空标注"
        onClick={onClear}
        style={{
          background: 'transparent',
          border: 'none',
          color: '#e0e0e0',
          cursor: 'pointer',
          padding: '4px 8px',
          borderRadius: 6,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
        }}
      >
        <Trash2 size={14} /> 清空
      </button>
    </div>
  )
}

export { DEFAULT_ANNOTATE_COLOR }
