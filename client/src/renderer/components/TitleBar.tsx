import { useState, useEffect } from 'react'
import { Minus, Maximize2, X } from 'lucide-react'
import { APP_ICON_URL } from '../lib/appIcon'

export default function TitleBar() {
  const [isMaximized, setIsMaximized] = useState(false)

  useEffect(() => {
    const unsub = window.electronAPI?.onWindowStateChanged?.((state) => {
      setIsMaximized(state === 'maximized')
    })
    return () => unsub?.()
  }, [])

  const handleMinimize = () => window.electronAPI?.minimizeWindow?.()
  const handleMaximize = () => window.electronAPI?.maximizeWindow?.()
  const handleClose = () => window.electronAPI?.closeWindow?.()

  return (
    <div className="title-bar">
      <div className="title-bar-left">
        {/* 1.9.5：软件图标改用 build/tray-icon.png（与托盘同图），不再用 emoji 占位 */}
        <img className="title-bar-icon" src={APP_ICON_URL} alt="" aria-hidden="true" width={16} height={16} draggable={false} />
        <span className="title-bar-name">RidgeRiceTalk</span>
      </div>
      <div className="title-bar-buttons">
        {/* NJ-2（a11y）：无边框窗口控件为纯图标按钮，必须带 aria-label（title 不参与可达性树） */}
        <button className="title-bar-btn" onClick={handleMinimize} title="最小化" aria-label="最小化窗口">
          <Minus size={14} />
        </button>
        <button className="title-bar-btn" onClick={handleMaximize} title={isMaximized ? '还原' : '最大化'} aria-label={isMaximized ? '还原窗口' : '最大化窗口'}>
          <Maximize2 size={14} />
        </button>
        <button className="title-bar-btn title-bar-close" onClick={handleClose} title="关闭" aria-label="关闭窗口">
          <X size={14} />
        </button>
      </div>
    </div>
  )
}
