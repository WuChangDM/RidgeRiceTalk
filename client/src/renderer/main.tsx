import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { setClientType, setDeviceName, setDeviceId } from '@shared/api-core'
import App from './App'
import { TooltipProvider } from './components/ui'
import './index.css'
import './styles.css'

// C33: 标识为桌面客户端，确保服务端屏幕共享等 Web 端限制场景不被误拒
// 必须在任何 API 请求前执行（main.tsx 为入口文件，最早执行）
setClientType('desktop')

// S-2 多设备标识：从主进程取本机主机名注入 api-core，登录/refresh 时作为
// deviceName 上报（写入会话行，供「登录设备」列表展示）。异步注入：早于
// 用户完成登录流程即可；注入前触发的请求回退为 UA 短描述。
try {
  window.electronAPI?.getDeviceInfo?.()
    .then((info) => { if (info?.hostname) setDeviceName(info.hostname) })
    .catch(() => {})
  // task-133：安装级稳定 deviceId（主进程持久化在 userData/device-id，同一机器重登复用），
  // 登录/refresh 时作为 body.deviceId 上报，服务端按 (user, device_id) 去重会话行。
  window.electronAPI?.getDeviceId?.()
    .then((id) => { if (id) setDeviceId(id) })
    .catch(() => {})
} catch {
  // 非 Electron 环境（测试台）静默跳过
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TooltipProvider delayDuration={300}>
      <App />
    </TooltipProvider>
  </StrictMode>,
)
