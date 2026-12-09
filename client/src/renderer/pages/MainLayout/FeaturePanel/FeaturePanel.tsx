import { useEffect } from 'react'
import { useChannelStore } from '@stores/channel/channelStore'
import { useUIStore } from '@stores/ui/uiStore'
import { FEATURE_MODULES } from '@pages/MainLayout/Sidebar/Sidebar'
import CloudFilesPanel from '@components/CloudFilesPanel'
import SharedDocsPanel from '@components/shared-docs/SharedDocsPanel'
import SchedulePanel from '@components/SchedulePanel'
import MinigamesPanel from '@components/MinigamesPanel'
import WhiteboardPanel from '@components/WhiteboardPanel'
import VirtualNetPanel from '@components/VirtualNetPanel'
import RemoteAssistPanel from '@components/RemoteAssistPanel'

const TAB_LABELS: Record<string, string> = {
  whiteboard: '白板',
  cloudfs: '云文件',
  sharedoc: '文档',
  schedule: '日程',
  minigames: '小游戏',
  virtualnet: '虚拟网络',
  remoteassist: '远程协助',
}

export default function FeaturePanel() {
  const { featurePanelTab, setFeaturePanelTab } = useChannelStore()
  const featureModules = useUIStore((s) => s.featureModules)
  // 未指定 tab（首次打开功能区）不是「全部关闭」：优先第一个已启用模块，
  // 只有确实全关时才渲染空态（旧实现 null 直接落空态，fresh profile 打不开任何功能）。
  const firstEnabledId = featureModules === null
    ? 'whiteboard'
    : (FEATURE_MODULES.find((f) => featureModules[f.id] !== false)?.id ?? null)
  const tab = featurePanelTab === null ? firstEnabledId : (featurePanelTab || firstEnabledId)
  const label = tab === null ? '' : (TAB_LABELS[tab] || tab)
  // DES-20261202-01 §二：未启用模块不渲染面板本体（防状态直入——侧栏入口已隐藏，
  // 但 featurePanelTab 可能残留旧值/被外部 set）。null（未初始化）视为启用，防闪空。
  const moduleEnabled = tab === null || featureModules === null || featureModules[tab] !== false

  // B3 走查反馈（2026-12-03）：设置里关掉当前正在看的功能后，tab 残留在已关闭模块
  // 上、面板停留在 🔒 提示页——观感等同「关闭的功能还有入口」。关闭即切走：
  // 自动跳到第一个启用模块；全部关闭则退到 null（面板空态），不留可达的死 tab。
  useEffect(() => {
    if (featureModules === null || moduleEnabled) return
    const firstEnabled = FEATURE_MODULES.find((f) => featureModules[f.id] !== false)
    setFeaturePanelTab(firstEnabled ? firstEnabled.id : null)
  }, [featureModules, moduleEnabled, tab, setFeaturePanelTab])

  // tab === null（全部功能被关闭）时的空态；此时 useEffect 已把 tab 归 null。
  if (tab === null) {
    return (
      <div className="feature-panel" role="main" aria-label="功能面板">
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', height: '100%', gap: 12, color: 'var(--text-secondary)' }}>
          <span style={{ fontSize: 40 }}>📭</span>
          <span style={{ fontSize: 14 }}>所有功能模块均已关闭</span>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>可在 设置 → 功能管理 中开启</span>
        </div>
      </div>
    )
  }

  return (
    <div className="feature-panel-host" role="main" aria-label={`${label} 功能面板`}>
      {tab === 'whiteboard' && <WhiteboardPanel />}
      {tab === 'cloudfs' && <CloudFilesPanel />}
      {tab === 'sharedoc' && <SharedDocsPanel />}
      {tab === 'schedule' && <SchedulePanel />}
      {tab === 'minigames' && <MinigamesPanel />}
      {tab === 'virtualnet' && <VirtualNetPanel />}
      {tab === 'remoteassist' && <RemoteAssistPanel />}
    </div>
  )
}
