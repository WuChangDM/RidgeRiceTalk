import { useState } from 'react'
import { AlertTriangle, Settings } from 'lucide-react'
import {
  adminBootstrapVerify, adminBootstrapRegister, adminLogin,
  detectAdminNetwork, updateAdminNetwork, getServerInfo,
} from '../../../shared/api-core'
import type { AdminSession } from '../../../shared/types'
import type { ServerInfoResponse } from '../../../shared/types'
import type { NetworkConfig } from '../types/admin'
import { EMPTY_NETWORK_CONFIG } from '../types/admin'

type ServerInfoData = ServerInfoResponse['data']

// 从 ws(s)://host:port 形态的 LiveKit 地址解析端口；解析失败返回 0（由调用方兜底）。
const portFromUrl = (url: string): number => {
  try { return Number(new URL(url).port) || 0 } catch { return 0 }
}

// DES-20261205-01 S6：一次性令牌在服务器上的位置（服务端写入 LocalDataPath/.bootstrap_token，
// 默认部署下即 <部署目录>/server/storage/）。前端无法得知真实部署目录，按默认部署路径提示。
const BOOTSTRAP_TOKEN_PATH = '<部署目录>/server/storage/.bootstrap_token'

// DES-20261205-01 S6（复审 FE-6）：重启指引给出两种部署形态下的具体命令，不让新手猜。
const BOOTSTRAP_RESTART_HINT = '重启服务端进程（systemd 部署：sudo systemctl restart ridgericetalk；脚本部署：按部署脚本收尾打印的重启命令执行）'

interface LoginFormProps {
  bootstrapInitialized: boolean | null
  // 对抗式复审 FE-1：未初始化时服务端当前是否有可用的一次性令牌。
  //   true  → 令牌输入步骤（服务器尚未初始化，手头有令牌可用）
  //   false → 「令牌已过期，请重启服务」指引页（未初始化但没有可用令牌）
  //   null  → 未知/不适用（已初始化，或旧调用方未传）→ 维持原令牌步骤
  bootstrapTokenAvailable?: boolean | null
  onSessionChange: (session: AdminSession | null) => void
}

export default function LoginForm({ bootstrapInitialized, bootstrapTokenAvailable = null, onSessionChange }: LoginFormProps) {
  const [loginError, setLoginError] = useState('')
  const [loginEmail, setLoginEmail] = useState('')
  const [loginPassword, setLoginPassword] = useState('')

  // Bootstrap flow states
  const [bootstrapStep, setBootstrapStep] = useState<1 | 2 | 3>(1)
  const [bootstrapToken, setBootstrapToken] = useState('')
  const [bootstrapUsername, setBootstrapUsername] = useState('')
  const [bootstrapDisplayName, setBootstrapDisplayName] = useState('')
  const [bootstrapEmail, setBootstrapEmail] = useState('')
  const [bootstrapPassword, setBootstrapPassword] = useState('')
  const [bootstrapSpaceName, setBootstrapSpaceName] = useState('')
  const [bootstrapError, setBootstrapError] = useState('')
  const [verifyingToken, setVerifyingToken] = useState(false)
  const [creatingOwner, setCreatingOwner] = useState(false)
  const [bootstrapUser, setBootstrapUser] = useState<{ id: string; username: string; role: string } | null>(null)
  const [bootstrapNetwork, setBootstrapNetwork] = useState<NetworkConfig>(EMPTY_NETWORK_CONFIG)
  const [detectingNetwork, setDetectingNetwork] = useState(false)

  // U14：网络步初值不再使用 443+HTTPS 假值（会覆盖服务端智能默认，远程部署必错）。
  // 从 /server/info（公开接口，返回服务端实际配置端口）推导；拉取失败时至少用
  // admin 页自身地址填 host，端口留待人工核对。
  // 注意：该接口响应为裸字段对象（无 {code,data} 信封），做双形态兼容。
  const applyNetworkDefaults = async () => {
    let info: ServerInfoData | null = null
    try {
      const raw: any = await getServerInfo()
      const cand = raw && raw.apiPort != null ? raw : raw?.data
      info = cand && cand.apiPort != null ? (cand as ServerInfoData) : null
    } catch { /* /server/info 不可达，走 location 兜底 */ }
    setBootstrapNetwork(prev => ({
      ...prev,
      externalHost: prev.externalHost || window.location.hostname,
      externalHttpPort: Number(info?.apiPort) || prev.externalHttpPort,
      externalAdminPort: Number(info?.adminPort) || prev.externalAdminPort,
      externalLiveKitWsPort: Number(info?.livekitPort) || portFromUrl(String(info?.livekitUrl || '')) || 7880,
      externalMediaUdpPort: Number(info?.mediaUdpPort) || prev.externalMediaUdpPort,
      useHttps: typeof info?.useHttps === 'boolean' ? info.useHttps : prev.useHttps,
    }))
  }

  // DES-20261205-01 S6（审计 F-06）：一次性令牌失效时给出「原因 + 可操作的下一步」。
  // 此前只显示「令牌无效或已过期」，新手（部署次日才来初始化）不知道令牌只有 24 小时有效期，
  // 也不知道重启服务即可换新 —— 卡死在第一步。服务端区分不了「过期」与「从未存在」，
  // 文案如实说「无效或已过期」。处置指引与服务端实现一致（auth.RotateBootstrapTokenIfFileMissing：
  // 令牌过期或被吊销后重启，服务端会自动签发新令牌并写入 .bootstrap_token）。
  const describeBootstrapTokenError = (err: any): string => {
    const code: string | undefined = err?.code
    if (code === 'AUTH_BOOTSTRAP_TOKEN_USED') {
      return '该令牌已被使用过。若服务器其实已初始化，请刷新页面直接登录。'
    }
    if (code === 'AUTH_BOOTSTRAP_TOKEN_INVALID') {
      // 复审 FE-3：服务器若其实已完成初始化，重启不会再签发令牌（且令牌文件已被删除），
      // 照旧文案去重启 + cat 必然落空 —— 这里必须先给出「刷新即可登录」这条最短出路。
      return `令牌无效或已过期。若服务器已完成初始化（Owner 已创建），直接刷新页面登录即可，无需重启。令牌有效期为 24 小时 —— 若尚未初始化，请在服务器上${BOOTSTRAP_RESTART_HINT}（会自动生成新令牌），再用 sudo cat ${BOOTSTRAP_TOKEN_PATH} 读取新令牌后重试。`
    }
    if (!code) {
      // 复审 FE-2：「无错误码」有两种来源，处置完全相反 ——
      //   (a) fetch 本身抛 TypeError（浏览器根本没拿到 HTTP 响应）→ 才是「网络不通」；
      //   (b) 拿到了 HTTP 响应但响应体不是 JSON（反代/网关在后端进程挂掉时返回的 502/503/504
      //       默认 HTML 页）→ api() 里 res.json().catch(() => ({})) 得到空对象，于是 new Error(`HTTP ${status}`)
      //       且不带 code。此时服务器是**可达的**，叫人「检查网络」会把新手引向排查自己的电脑/防火墙。
      // 判别依据：api() 构造的消息形如 "HTTP 502"；网络层失败的消息是 "Failed to fetch" /
      // "Load failed" / "NetworkError when attempting to fetch resource."。
      const msg: string = String(err?.message ?? '')
      if (/^HTTP\s+5\d\d\b/.test(msg)) {
        return `${msg}：服务器地址是通的，但后端服务没有正常响应（通常是服务端进程已停止或正在重启）。请到服务器上查看服务状态与日志，恢复后再点「重试」。`
      }
      return '无法连接服务器，请检查网络后重试。'
    }
    return err?.message || '令牌验证失败，请重试。'
  }

  const handleLogin = async () => {
    setLoginError('')
    try {
      const res = await adminLogin(loginEmail, loginPassword)
      if (res.data?.accessToken || res.data?.token) {
        localStorage.setItem('rrt_admin_token', res.data.accessToken || res.data.token)
      }
      const user = res.data?.user
      if (user) {
        onSessionChange({ id: user.id, username: user.username, role: user.role })
      }
    } catch (err: any) {
      setLoginError(err.message || '登录失败')
    }
  }

  return (
    <div className="auth-screen">
      <div className="auth-box">
        {bootstrapInitialized === false && bootstrapTokenAvailable === false ? (
          // 复审 FE-1：未初始化 + 没有可用令牌（已过期或尚未生成）。此前落到登录框。
          <>
            <h1 style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              <AlertTriangle size={22} aria-hidden="true" /> 服务器尚未初始化
            </h1>
            <div className="auth-hint" style={{ marginBottom: 12, textAlign: 'center' }}>
              服务器还没有创建管理员账号，且当前没有可用的一次性设置令牌（已过期或尚未生成）。
            </div>
            <div className="auth-hint" style={{ marginBottom: 12, textAlign: 'center', opacity: 0.8 }}>
              令牌有效期为 24 小时 —— 请在服务器上{BOOTSTRAP_RESTART_HINT}，服务重启后会自动生成新令牌，再用 sudo cat {BOOTSTRAP_TOKEN_PATH} 读取。
            </div>
            <div className="auth-hint" style={{ marginBottom: 12, fontSize: 12, textAlign: 'center' }}>
              重启完成后回到本页刷新即可继续初始化。
            </div>
          </>
        ) : bootstrapInitialized === false ? (
          <>
            <h1 style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              <Settings size={22} aria-hidden="true" /> RidgeRiceTalk 管理端初始化
            </h1>
            {bootstrapStep === 1 ? (
              <>
                <div className="auth-hint" style={{ marginBottom: 12 }}>服务器尚未初始化，请输入一次性设置令牌</div>
                <div className="auth-hint" style={{ marginBottom: 12, opacity: 0.8 }}>令牌在服务器上的 <code>{BOOTSTRAP_TOKEN_PATH}</code>，有效期 24 小时；过期后重启服务即可自动生成新令牌</div>
                {bootstrapError && <div style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 8, textAlign: 'center' }}>{bootstrapError}</div>}
                <input
                  className="auth-input"
                  aria-label="一次性设置令牌"
                  placeholder="一次性设置令牌"
                  value={bootstrapToken}
                  onChange={e => setBootstrapToken(e.target.value)}
                  disabled={verifyingToken}
                />
                <button
                  className="auth-btn"
                  disabled={verifyingToken || !bootstrapToken.trim()}
                  onClick={async () => {
                    setBootstrapError('')
                    setVerifyingToken(true)
                    try {
                      const res = await adminBootstrapVerify(bootstrapToken.trim())
                      if (res.data?.valid === true) {
                        setBootstrapStep(2)
                      } else {
                        // 服务端返回了信封但 valid 不为 true（理论上不应出现）：按「无效」给出可操作的处置
                        setBootstrapError(describeBootstrapTokenError({ code: 'AUTH_BOOTSTRAP_TOKEN_INVALID' }))
                      }
                    } catch (err: any) {
                      setBootstrapError(describeBootstrapTokenError(err))
                    } finally {
                      setVerifyingToken(false)
                    }
                  }}
                >
                  {verifyingToken ? '验证中...' : '验证令牌'}
                </button>
              </>
            ) : bootstrapStep === 2 ? (
              <>
                <div className="auth-hint" style={{ marginBottom: 12 }}>令牌验证通过，请创建 Owner 账户</div>
                {bootstrapError && <div style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 8, textAlign: 'center' }}>{bootstrapError}</div>}
                <input className="auth-input" aria-label="用户名" placeholder="用户名" value={bootstrapUsername} onChange={e => setBootstrapUsername(e.target.value)} />
                <input className="auth-input" aria-label="显示名" placeholder="显示名（可选，默认同用户名）" value={bootstrapDisplayName} onChange={e => setBootstrapDisplayName(e.target.value)} />
                <input className="auth-input" aria-label="邮箱" placeholder="邮箱" value={bootstrapEmail} onChange={e => setBootstrapEmail(e.target.value)} />
                <input className="auth-input" aria-label="密码" placeholder="密码（至少 12 位，建议字母+数字）" type="password" value={bootstrapPassword} onChange={e => setBootstrapPassword(e.target.value)} />
                <input className="auth-input" aria-label="空间名称" placeholder="空间名称（可选，默认 RidgeRiceTalk）" value={bootstrapSpaceName} onChange={e => setBootstrapSpaceName(e.target.value)} />
                <button
                  className="auth-btn"
                  disabled={creatingOwner}
                  onClick={async () => {
                    setBootstrapError('')
                    if (!bootstrapUsername.trim() || !bootstrapEmail.trim() || !bootstrapPassword.trim()) {
                      setBootstrapError('请填写所有必填字段')
                      return
                    }
                    if (bootstrapPassword.length < 12) {
                      setBootstrapError('密码至少 12 位（服务端要求，建议字母+数字组合）')
                      return
                    }
                    setCreatingOwner(true)
                    try {
                      const res = await adminBootstrapRegister({
                        bootstrapToken: bootstrapToken.trim(),
                        username: bootstrapUsername.trim(),
                        displayName: bootstrapDisplayName.trim() || bootstrapUsername.trim(),
                        email: bootstrapEmail.trim(),
                        password: bootstrapPassword,
                        spaceName: bootstrapSpaceName.trim() || undefined,
                      })
                      const d = res.data
                      const user = d?.user
                      if (user) {
                        setBootstrapUser({ id: user.id, username: user.username, role: user.role as 'OWNER' | 'ADMIN' })
                      }
                      if (d?.accessToken || d?.token) {
                        localStorage.setItem('rrt_admin_token', d.accessToken || d.token)
                        setBootstrapStep(3)
                        void applyNetworkDefaults()
                      } else {
                        setBootstrapError('初始化响应异常')
                      }
                    } catch (err: any) {
                      // 服务端校验失败时优先展示 details 的中文解释，避免界面只显示 “bad request”
                      const raw = String(err?.details || err?.message || '')
                      let hint = ''
                      if (/password must be at least (\d+)/i.test(raw)) hint = '密码长度不足（服务端要求至少 12 位，建议字母+数字组合）'
                      else if (/invalid email/i.test(raw)) hint = '邮箱格式不正确，请填写完整邮箱地址'
                      else if (/already initialized/i.test(raw)) hint = '服务端已经初始化过了，请直接登录'
                      else if (/security question/i.test(raw)) hint = '安全问答未通过校验'
                      setBootstrapError(hint || err?.message || '初始化失败')
                    } finally {
                      setCreatingOwner(false)
                    }
                  }}
                >
                  {creatingOwner ? '初始化中...' : '下一步：配置网络'}
                </button>
                <button className="auth-link" onClick={() => { setBootstrapStep(1); setBootstrapError('') }}>返回令牌验证</button>
              </>
            ) : bootstrapStep === 3 ? (
              <>
                <div className="auth-hint" style={{ marginBottom: 12 }}>Owner 账户已创建，请配置服务器外部网络</div>
                {bootstrapError && <div style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 8, textAlign: 'center' }}>{bootstrapError}</div>}
                <div style={{ display: 'flex', gap: 8, marginBottom: 12 }}>
                  <button
                    className="track-btn"
                    disabled={detectingNetwork}
                    onClick={async () => {
                      setDetectingNetwork(true)
                      setBootstrapError('')
                      try {
                        const res = await detectAdminNetwork()
                        const result = res.result || {}
                        // FIX-20261208-01：探测不到公网 IP 时不得回退本机内网网卡
                        // 地址（真机实证会把 172.x 写进 server-state）；保留用户
                        // 所填地址并显式提示手工填写。
                        const detectedPublic = typeof result.publicIpv4 === 'string' ? result.publicIpv4.trim() : ''
                        if (detectedPublic) {
                          setBootstrapNetwork(prev => ({ ...prev, externalHost: detectedPublic }))
                        } else {
                          setBootstrapError('未能探测到公网 IP，请手动填写服务器公网 IP 或域名（勿填内网地址）')
                        }
                      } catch (err: any) {
                        setBootstrapError(err.message || '网络探测失败')
                      } finally {
                        setDetectingNetwork(false)
                      }
                    }}
                  >
                    {detectingNetwork ? '探测中...' : '自动探测'}
                  </button>
                </div>
                <input className="auth-input" aria-label="外部域名或IP" placeholder="外部域名或公网 IP" value={bootstrapNetwork.externalHost} onChange={e => setBootstrapNetwork({ ...bootstrapNetwork, externalHost: e.target.value })} />
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <input className="auth-input" aria-label="HTTP端口" type="number" placeholder="HTTP 端口" value={bootstrapNetwork.externalHttpPort} onChange={e => setBootstrapNetwork({ ...bootstrapNetwork, externalHttpPort: Number(e.target.value) })} />
                  <input className="auth-input" aria-label="LiveKit WS端口" type="number" placeholder="LiveKit WS 端口" value={bootstrapNetwork.externalLiveKitWsPort} onChange={e => setBootstrapNetwork({ ...bootstrapNetwork, externalLiveKitWsPort: Number(e.target.value) })} />
                </div>
                <input className="auth-input" aria-label="媒体UDP端口" type="number" placeholder="媒体 UDP 端口" value={bootstrapNetwork.externalMediaUdpPort} onChange={e => setBootstrapNetwork({ ...bootstrapNetwork, externalMediaUdpPort: Number(e.target.value) })} />
                <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 4 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
                    <input type="checkbox" checked={bootstrapNetwork.useHttps} onChange={e => setBootstrapNetwork({ ...bootstrapNetwork, useHttps: e.target.checked })} /> 使用 HTTPS
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--text-secondary)' }}>
                    <input type="checkbox" checked={bootstrapNetwork.webVoiceEnabled} onChange={e => setBootstrapNetwork({ ...bootstrapNetwork, webVoiceEnabled: e.target.checked })} /> 启用 Web 语音
                  </label>
                </div>
                <button
                  className="auth-btn"
                  disabled={creatingOwner || !bootstrapNetwork.externalHost.trim()}
                  onClick={async () => {
                    setBootstrapError('')
                    setCreatingOwner(true)
                    try {
                      await updateAdminNetwork(bootstrapNetwork)
                      if (bootstrapUser) {
                        onSessionChange({ id: bootstrapUser.id, username: bootstrapUser.username, role: bootstrapUser.role as 'OWNER' | 'ADMIN' })
                      }
                    } catch (err: any) {
                      setBootstrapError(err.message || '网络配置保存失败')
                    } finally {
                      setCreatingOwner(false)
                    }
                  }}
                >
                  {creatingOwner ? '保存中...' : '完成初始化'}
                </button>
              </>
            ) : null}
          </>
        ) : (
          <>
            <h1 style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              <Settings size={22} aria-hidden="true" /> RidgeRiceTalk 管理端
            </h1>
            {loginError && <div style={{ color: 'var(--danger)', fontSize: 13, marginBottom: 8, textAlign: 'center' }}>{loginError}</div>}
            <input className="auth-input" aria-label="用户名或邮箱" placeholder="用户名或邮箱" type="text" autoComplete="username" value={loginEmail} onChange={e => setLoginEmail(e.target.value)} />
            <input className="auth-input" aria-label="密码" placeholder="密码" type="password" autoComplete="current-password" value={loginPassword} onChange={e => setLoginPassword(e.target.value)} />
            <button className="auth-btn" onClick={handleLogin}>登录</button>
            <div className="auth-hint">请输入管理员账号密码登录</div>
          </>
        )}
      </div>
    </div>
  )
}
