import { useState, useRef, useEffect } from 'react'
import { Eye, EyeOff, ExternalLink, Copy, Check, ShieldQuestion, CheckCircle2, ArrowLeft } from 'lucide-react'
import { useAuthStore } from '@stores/auth/authStore'
import { UiCheckbox } from '@components/ui'
import { APP_ICON_LARGE_URL } from '@lib/appIcon'
import type { SecurityQuestion } from '@shared/types'

const PREDEFINED_SECURITY_QUESTIONS = [
  '您父亲的生日是哪一天？',
  '您母亲的娘家姓是什么？',
  '您的第一只宠物叫什么名字？',
  '您小学班主任的姓氏是什么？',
  '您出生城市是哪里？',
  '您最喜欢的书是什么？',
  '您学会驾驶的年份是哪一年？',
  '您童年最要好的朋友叫什么名字？',
]

interface AuthScreenProps {
  serverName: string
  serverUrl: string
  adminUrl?: string
  initialized?: boolean
  // ISSUE-081: server-info 下发的 serverUrl 与用户输入协议不一致时的提示信息；
  // ignored=true 表示已忽略下发地址，false 表示双方均不可达
  serverUrlMismatch?: { userUrl: string; reportedUrl: string; ignored: boolean } | null
  onBack: () => void
  onLoginSuccess: () => void
}

function ForgotStepBar({ step }: { step: 1 | 2 | 3 }) {
  const itemStyle = (s: 1 | 2 | 3) => ({
    color: step === s ? 'var(--accent)' : 'var(--text-secondary)',
    borderBottom: `2px solid ${step === s ? 'var(--accent)' : 'transparent'}`,
    paddingBottom: 4,
    flex: 1,
    textAlign: 'center' as const,
    fontSize: 12,
  })
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
      <span style={itemStyle(1)}>1. 输入邮箱</span>
      <span style={itemStyle(2)}>2. 验证密保</span>
      <span style={itemStyle(3)}>3. 重置密码</span>
    </div>
  )
}

export default function AuthScreen({ serverName, serverUrl, adminUrl, initialized = true, serverUrlMismatch, onBack, onLoginSuccess }: AuthScreenProps) {
  const [mode, setMode] = useState<'login' | 'register' | 'forgot'>('login')
  const [forgotStep, setForgotStep] = useState<1 | 2 | 3>(1)
  const [showLoginPassword, setShowLoginPassword] = useState(false)
  const [showRegisterPassword, setShowRegisterPassword] = useState(false)
  const [showForgotPassword, setShowForgotPassword] = useState(false)
  const [authLoading, setAuthLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<React.ReactNode>('')
  const [loginError, setLoginError] = useState<string | null>(null)
  const [registerError, setRegisterError] = useState<string | null>(null)
  const [registerFieldErrors, setRegisterFieldErrors] = useState<{ email?: string; username?: string; password?: string; confirmPassword?: string; security?: string }>({})
  const [successMsg, setSuccessMsg] = useState<React.ReactNode>('')
  const [copied, setCopied] = useState(false)
  const [securityQuestions, setSecurityQuestions] = useState<SecurityQuestion[]>([{ question: '', answer: '' }, { question: '', answer: '' }])
  const [forgotQuestions, setForgotQuestions] = useState<string[]>([])
  const [forgotEmail, setForgotEmail] = useState('')
  const [forgotResetToken, setForgotResetToken] = useState('')
  // 记住密码 + 自动登录（方案 A：密码经 safeStorage 加密落盘）
  const [rememberMe, setRememberMe] = useState(false)
  const [autoLoginChecked, setAutoLoginChecked] = useState(false)

  const switchMode = (next: 'login' | 'register' | 'forgot') => {
    setMode(next)
    setErrorMsg('')
    setLoginError(null)
    setRegisterError(null)
    setRegisterFieldErrors({})
    setSuccessMsg('')
    setForgotStep(1)
    setForgotQuestions([])
    setForgotEmail('')
    setForgotResetToken('')
    setShowForgotPassword(false)
    if (next === 'register') {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (registerUsernameRef.current) registerUsernameRef.current.value = ''
          if (registerEmailRef.current) registerEmailRef.current.value = ''
          if (registerPasswordRef.current) registerPasswordRef.current.value = ''
          setSecurityQuestions([{ question: '', answer: '' }, { question: '', answer: '' }])
        })
      })
    }
  }

  const loginEmailRef = useRef<HTMLInputElement>(null)
  const loginPasswordRef = useRef<HTMLInputElement>(null)
  const registerUsernameRef = useRef<HTMLInputElement>(null)
  const registerEmailRef = useRef<HTMLInputElement>(null)
  const registerPasswordRef = useRef<HTMLInputElement>(null)
  const registerConfirmPasswordRef = useRef<HTMLInputElement>(null)
  const forgotEmailRef = useRef<HTMLInputElement>(null)
  const forgotPasswordRef = useRef<HTMLInputElement>(null)
  const forgotConfirmRef = useRef<HTMLInputElement>(null)
  const securityQuestionAnswerRefs = useRef<HTMLInputElement[]>([])
  const forgotAnswerRefs = useRef<HTMLInputElement[]>([])

  const { login, register, forgotPassword, verifySecurityQuestions, resetPassword } = useAuthStore()

  // 进入登录页时回填本服务器已保存的凭据（email 始终回填；password 仅在勾选过"记住密码"时回填）
  useEffect(() => {
    let alive = true
    ;(async () => {
      try {
        const creds = (await window.electronAPI?.loadCreds?.(serverUrl)) || {}
        const c = creds?.[serverUrl]
        if (!alive || !c) return
        if (c.email && loginEmailRef.current) loginEmailRef.current.value = c.email
        if (c.password && loginPasswordRef.current) loginPasswordRef.current.value = c.password
        setRememberMe(!!c.rememberMe)
        setAutoLoginChecked(!!c.autoLogin)
      } catch {}
    })()
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverUrl])

  const setLoginEmail = (email: string) => {
    if (loginEmailRef.current) loginEmailRef.current.value = email
  }

  const validatePassword = (pw: string) => {
    if (pw.length < 12) return '密码至少需要 12 位'
    const hasUpper = /[A-Z]/.test(pw)
    const hasLower = /[a-z]/.test(pw)
    const hasDigit = /[0-9]/.test(pw)
    const hasSpecial = /[^A-Za-z0-9]/.test(pw)
    if ([hasUpper, hasLower, hasDigit, hasSpecial].filter(Boolean).length < 3) {
      return '密码需包含大写字母、小写字母、数字、特殊字符中的至少 3 种'
    }
    return null
  }

  const handleLogin = async () => {
    const email = loginEmailRef.current?.value || ''
    const password = loginPasswordRef.current?.value || ''
    if (!email || !password) { setLoginError('请输入用户名/邮箱和密码'); return }
    setAuthLoading(true); setErrorMsg(''); setLoginError(null)
    try {
      await login(email, password, serverUrl, { rememberMe, autoLogin: autoLoginChecked })
      onLoginSuccess()
    } catch (err: any) {
      const code = err?.code || ''
      const msg = err?.message || ''
      if (code === 'AUTH_SERVER_NOT_INITIALIZED' || msg.includes('NOT_INITIALIZED') || !initialized) {
        setErrorMsg(
          <span>
            服务器尚未初始化，请前往管理后台完成配置。
            {adminUrl ? (
              <>
                {' '}
                <a href={adminUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)', textDecoration: 'underline' }}>
                  打开管理后台 <ExternalLink size={10} style={{ display: 'inline' }} />
                </a>
              </>
            ) : null}
          </span>
        )
      } else if (code === 'AUTH_CLIENT_ACCESS_DISABLED' || msg.includes('CLIENT_ACCESS_DISABLED')) {
        setErrorMsg('该服务器当前禁止客户端接入')
      } else if (code === 'AUTH_WEB_VOICE_LOCKED' || msg.includes('WEB_VOICE_LOCKED')) {
        setErrorMsg('语音功能已被服务器管理员关闭：管理员可在管理后台 → 网络配置中开启。')
      } else {
        setLoginError(msg || '登录失败，请检查网络或账号信息')
      }
    } finally { setAuthLoading(false) }
  }

  const handleRegister = async () => {
    const username = registerUsernameRef.current?.value || ''
    const email = registerEmailRef.current?.value || ''
    const password = registerPasswordRef.current?.value || ''
    const confirmPassword = registerConfirmPasswordRef.current?.value || ''
    // 客户端逐字段校验：失败时给出表单内联错误并标红对应输入框（ISSUE-073，与 web 端行为一致）
    const fieldErrors: { email?: string; username?: string; password?: string; confirmPassword?: string; security?: string } = {}
    let formError: string | null = null
    const fail = (field: keyof typeof fieldErrors, msg: string) => {
      fieldErrors[field] = msg
      if (!formError) formError = msg
    }
    if (!email) fail('email', '请输入邮箱')
    else if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(email)) fail('email', '邮箱格式不正确')
    if (!username) fail('username', '请输入显示名')
    else if (username.length < 2 || username.length > 32) fail('username', '显示名长度需在 2-32 个字符之间')
    else if (!/^[a-zA-Z0-9_一-龥]+$/.test(username)) fail('username', '显示名只能包含字母、数字、下划线和中文')
    if (!password) fail('password', '请输入密码')
    else {
      // 本地密码强度预校验，避免弱密码发到服务端后只返回笼统提示
      const passwordReason = validatePassword(password)
      if (passwordReason) fail('password', passwordReason)
    }
    if (!confirmPassword) fail('confirmPassword', '请再次输入密码')
    else if (password && password !== confirmPassword) fail('confirmPassword', '两次输入的密码不一致')
    if (!formError) {
      const selectedQuestions = securityQuestions.filter(q => q.question && q.answer.trim())
      if (selectedQuestions.length < 1) {
        fail('security', '请至少设置一个密保问题')
      } else {
        const seen = new Set<string>()
        for (const q of selectedQuestions) {
          if (seen.has(q.question)) {
            fail('security', '密保问题不能重复')
            break
          }
          seen.add(q.question)
          if (q.answer.trim().length < 2 || q.answer.trim().length > 64) {
            fail('security', '密保答案长度需在 2-64 个字符之间')
            break
          }
        }
      }
    }
    if (formError) {
      setRegisterFieldErrors(fieldErrors)
      setRegisterError(formError)
      return
    }
    const selectedQuestions = securityQuestions.filter(q => q.question && q.answer.trim())
    setRegisterError(null)
    setRegisterFieldErrors({})
    setAuthLoading(true); setErrorMsg('')
    try {
      await register(username, email, password, selectedQuestions, serverUrl, { rememberMe, autoLogin: autoLoginChecked })
      onLoginSuccess()
    } catch (err: any) {
      const code = err?.code || ''
      const msg = err?.message || ''
      if (code === 'AUTH_SERVER_NOT_INITIALIZED' || msg.includes('NOT_INITIALIZED') || !initialized) {
        setErrorMsg(
          <span>
            服务器尚未初始化，请前往管理后台完成配置。
            {adminUrl ? (
              <>
                {' '}
                <a href={adminUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)', textDecoration: 'underline' }}>
                  打开管理后台 <ExternalLink size={10} style={{ display: 'inline' }} />
                </a>
              </>
            ) : null}
          </span>
        )
      } else if (code === 'AUTH_CLIENT_ACCESS_DISABLED' || msg.includes('CLIENT_ACCESS_DISABLED')) {
        setErrorMsg('该服务器当前禁止客户端接入')
      } else {
        // 服务端拒绝时回填标红对应字段（如邮箱已被占用 / 显示名非法）
        const serverFieldErrors: typeof fieldErrors = {}
        if (/username|display name|displayName/i.test(msg)) serverFieldErrors.username = msg
        if (/email/i.test(msg)) serverFieldErrors.email = msg
        setRegisterFieldErrors(serverFieldErrors)
        setRegisterError(msg || '注册失败，请检查网络或填写信息')
      }
    } finally { setAuthLoading(false) }
  }

  const copyAdminUrl = async () => {
    if (!adminUrl) return
    try {
      await navigator.clipboard.writeText(adminUrl)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {}
  }

  return (
    <div className="auth-screen" role="main" aria-label="登录页面">
      <div className="auth-box">
        <button className="auth-back-link" onClick={onBack}>← 返回服务器列表</button>
        {/* 图标统一：黑底 + 灰色山脊线（与托盘/标题栏/关于页同图，256px 主图） */}
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 10 }}>
          <img src={APP_ICON_LARGE_URL} alt="" aria-hidden="true" width={64} height={64} draggable={false} />
        </div>
        <h1>RidgeRiceTalk</h1>
        {serverUrlMismatch && (
          <div style={{ color: serverUrlMismatch.ignored ? '#e67e22' : 'var(--error)', fontSize: 13, marginBottom: 12, padding: '10px 12px', background: serverUrlMismatch.ignored ? 'rgba(230,126,34,0.1)' : 'rgba(255,107,107,0.1)', borderRadius: 6 }} role="alert">
            {serverUrlMismatch.ignored ? (
              <div>⚠️ 服务器下发的地址（{serverUrlMismatch.reportedUrl}）与当前连接协议不一致，已忽略并继续使用 {serverUrlMismatch.userUrl}</div>
            ) : (
              <div>⚠️ 服务器下发的地址（{serverUrlMismatch.reportedUrl}）与当前连接（{serverUrlMismatch.userUrl}）协议不一致且均不可达。请检查服务器地址的协议（http/https）是否填写正确，或联系管理员核对服务端 HTTPS 配置。</div>
            )}
          </div>
        )}
        {!initialized && (
          <div style={{ color: '#e67e22', fontSize: 13, marginBottom: 12, padding: '10px 12px', background: 'rgba(230,126,34,0.1)', borderRadius: 6 }} role="alert">
            <div>⚠️ 该服务器尚未完成初始化配置。</div>
            {adminUrl && (
              <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 8 }}>
                <a href={adminUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--accent)', textDecoration: 'underline' }}>
                  打开管理后台 <ExternalLink size={10} style={{ display: 'inline' }} />
                </a>
                <button onClick={copyAdminUrl} style={{ background: 'transparent', border: 'none', color: 'var(--accent)', cursor: 'pointer' }} title="复制地址">
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                </button>
              </div>
            )}
          </div>
        )}
        {errorMsg && (
          <div style={{ color: 'var(--error)', fontSize: 13, marginBottom: 12, padding: '8px 12px', background: 'rgba(255,107,107,0.1)', borderRadius: 6 }} role="alert">
            {errorMsg}
          </div>
        )}
        {successMsg && (
          <div style={{ color: 'var(--success, #4ade80)', fontSize: 13, marginBottom: 12, padding: '8px 12px', background: 'rgba(74,222,128,0.1)', borderRadius: 6 }} role="status">
            {successMsg}
          </div>
        )}

        {(mode === 'login' || mode === 'register' || mode === 'forgot') && (
          <>
            {mode === 'login' ? (
              <>
                <input className="auth-input" placeholder="用户名或邮箱" ref={loginEmailRef} aria-label="用户名或邮箱" type="text" autoComplete="username" onChange={() => loginError && setLoginError(null)} />
                <div style={{ position: 'relative' }}>
                  <input className="auth-input" placeholder="密码" type={showLoginPassword ? 'text' : 'password'} style={{ paddingRight: 36 }} ref={loginPasswordRef} aria-label="密码" autoComplete="current-password" onChange={() => loginError && setLoginError(null)} />
                  <button className="icon-btn" style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)' }} onClick={() => setShowLoginPassword(!showLoginPassword)} aria-label={showLoginPassword ? '隐藏密码' : '显示密码'}>
                    {showLoginPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                {loginError && (
                  <div style={{ color: 'var(--error)', fontSize: 12, marginBottom: 8, padding: '6px 10px', background: 'rgba(255,107,107,0.1)', borderRadius: 4, borderLeft: '3px solid var(--error)' }} role="alert">
                    {loginError}
                  </div>
                )}
                <div style={{ display: 'flex', alignItems: 'center', gap: 18, margin: '2px 0 12px' }}>
                  <UiCheckbox id="remember-me" checked={rememberMe} onCheckedChange={setRememberMe} label="记住密码" />
                  <UiCheckbox id="auto-login" checked={autoLoginChecked} onCheckedChange={setAutoLoginChecked} label="自动登录" />
                </div>
                <button className="auth-btn" onClick={handleLogin} disabled={authLoading}>{authLoading ? '登录中...' : '登录'}</button>
                <div className="auth-link-row">
                  <span>还没有账号？<button onClick={() => switchMode('register')}>立即注册</button></span>
                  <button onClick={() => switchMode('forgot')}>忘记密码？</button>
                </div>
              </>
            ) : mode === 'register' ? (
              <>
                <input className={`auth-input${registerFieldErrors.email ? ' auth-input-error' : ''}`} placeholder="邮箱" ref={registerEmailRef} aria-label="邮箱" type="email" autoComplete="email" name="registerEmail" aria-invalid={!!registerFieldErrors.email} onChange={() => { if (registerFieldErrors.email) setRegisterFieldErrors(prev => ({ ...prev, email: undefined })); if (registerError) setRegisterError(null) }} />
                {registerFieldErrors.email && <div role="alert" style={{ color: 'var(--error)', fontSize: 12, margin: '-8px 0 12px' }}>{registerFieldErrors.email}</div>}
                <input className={`auth-input${registerFieldErrors.username ? ' auth-input-error' : ''}`} placeholder="显示名（昵称，可随时修改）" ref={registerUsernameRef} aria-label="显示名" type="text" autoComplete="nickname" name="displayName" aria-invalid={!!registerFieldErrors.username} onChange={() => { if (registerFieldErrors.username) setRegisterFieldErrors(prev => ({ ...prev, username: undefined })); if (registerError) setRegisterError(null) }} />
                {registerFieldErrors.username && <div role="alert" style={{ color: 'var(--error)', fontSize: 12, margin: '-8px 0 12px' }}>{registerFieldErrors.username}</div>}
                <div style={{ position: 'relative' }}>
                  <input className={`auth-input${registerFieldErrors.password ? ' auth-input-error' : ''}`} placeholder="密码" type={showRegisterPassword ? 'text' : 'password'} style={{ paddingRight: 36 }} ref={registerPasswordRef} aria-label="密码" autoComplete="new-password" aria-invalid={!!registerFieldErrors.password} onChange={() => { if (registerFieldErrors.password) setRegisterFieldErrors(prev => ({ ...prev, password: undefined })); if (registerError) setRegisterError(null) }} />
                  <button className="icon-btn" style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)' }} onClick={() => setShowRegisterPassword(!showRegisterPassword)} aria-label={showRegisterPassword ? '隐藏密码' : '显示密码'}>
                    {showRegisterPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                {registerFieldErrors.password && <div role="alert" style={{ color: 'var(--error)', fontSize: 12, margin: '-8px 0 12px' }}>{registerFieldErrors.password}</div>}
                <div style={{ position: 'relative' }}>
                  <input className={`auth-input${registerFieldErrors.confirmPassword ? ' auth-input-error' : ''}`} placeholder="确认密码" type={showRegisterPassword ? 'text' : 'password'} style={{ paddingRight: 36 }} ref={registerConfirmPasswordRef} aria-label="确认密码" autoComplete="new-password" aria-invalid={!!registerFieldErrors.confirmPassword} onChange={() => { if (registerFieldErrors.confirmPassword) setRegisterFieldErrors(prev => ({ ...prev, confirmPassword: undefined })); if (registerError) setRegisterError(null) }} />
                  <button className="icon-btn" style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)' }} onClick={() => setShowRegisterPassword(!showRegisterPassword)} aria-label={showRegisterPassword ? '隐藏密码' : '显示密码'}>
                    {showRegisterPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                {registerFieldErrors.confirmPassword && <div role="alert" style={{ color: 'var(--error)', fontSize: 12, margin: '-8px 0 12px' }}>{registerFieldErrors.confirmPassword}</div>}
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 12 }}>密码至少 12 位，需包含大写字母、小写字母、数字、特殊字符中的至少 3 种</div>
                <div style={{ border: '1px solid var(--border-color, rgba(255,255,255,0.1))', borderRadius: 8, padding: 12, marginBottom: 12, background: 'var(--bg-secondary, rgba(0,0,0,0.2))' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 4 }}>
                    <ShieldQuestion aria-hidden="true" size={14} style={{ color: 'var(--accent)' }} />
                    <span>密保问题（至少设置 1 个）</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8 }}>用于找回密码，请牢记您设置的答案</div>
                  {securityQuestions.map((sq, i) => (
                    <div key={i} style={{ marginBottom: i === securityQuestions.length - 1 ? 0 : 8 }}>
                      <select
                        className="auth-input"
                        aria-label={`密保问题 ${i + 1}`}
                        value={sq.question}
                        onChange={e => {
                          const next = [...securityQuestions]
                          next[i] = { ...next[i], question: e.target.value }
                          setSecurityQuestions(next)
                          if (registerFieldErrors.security) setRegisterFieldErrors(prev => ({ ...prev, security: undefined }))
                          if (registerError) setRegisterError(null)
                        }}
                        style={{ marginBottom: 4 }}
                      >
                        <option value="">{`选择密保问题 ${i + 1}`}</option>
                        {PREDEFINED_SECURITY_QUESTIONS.map(q => (
                          <option key={q} value={q}>{q}</option>
                        ))}
                      </select>
                      <input
                        className="auth-input"
                        placeholder={`密保问题 ${i + 1} 答案`}
                        aria-label={`密保问题 ${i + 1} 答案`}
                        ref={el => { if (el) securityQuestionAnswerRefs.current[i] = el }}
                        value={sq.answer}
                        onChange={e => {
                          const next = [...securityQuestions]
                          next[i] = { ...next[i], answer: e.target.value }
                          setSecurityQuestions(next)
                          if (registerFieldErrors.security) setRegisterFieldErrors(prev => ({ ...prev, security: undefined }))
                          if (registerError) setRegisterError(null)
                        }}
                        autoComplete="off"
                      />
                    </div>
                  ))}
                  {registerFieldErrors.security && <div role="alert" style={{ color: 'var(--error)', fontSize: 12, marginTop: 4 }}>{registerFieldErrors.security}</div>}
                </div>
                {registerError && (
                  <div style={{ color: 'var(--error)', fontSize: 12, marginBottom: 8, padding: '6px 10px', background: 'rgba(255,107,107,0.1)', borderRadius: 4, borderLeft: '3px solid var(--error)' }} role="alert">
                    {registerError}
                  </div>
                )}
                <button className="auth-btn" onClick={handleRegister} disabled={authLoading}>{authLoading ? '注册中...' : '注册并登录'}</button>
                <div className="auth-link-row">
                  <span>已有账号？<button onClick={() => switchMode('login')}>返回登录</button></span>
                </div>
              </>
            ) : (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                  <ShieldQuestion aria-hidden="true" size={20} style={{ color: 'var(--accent)' }} />
                  <div style={{ fontSize: 16, fontWeight: 600, color: 'var(--text-primary)' }}>找回密码</div>
                </div>
                <ForgotStepBar step={forgotStep} />
                {forgotStep === 1 && (
                  <>
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8 }}>请输入注册邮箱，我们将通过密保问题验证身份</div>
                    <input className="auth-input" placeholder="请输入注册邮箱" ref={forgotEmailRef} autoComplete="email" />
                    <button className="auth-btn" onClick={async () => {
                      const email = forgotEmailRef.current?.value || ''
                      if (!email) { setErrorMsg('请输入邮箱'); return }
                      setAuthLoading(true); setErrorMsg(''); setSuccessMsg('')
                      try {
                        const questions = await forgotPassword(email)
                        if (questions.length === 0) {
                          setSuccessMsg('如果该邮箱已注册，将在此显示密保问题')
                          return
                        }
                        setForgotQuestions(questions)
                        setForgotEmail(email)
                        setForgotStep(2)
                      } catch (err: any) {
                        setErrorMsg(err?.message || '请求失败')
                      } finally { setAuthLoading(false) }
                    }} disabled={authLoading}>{authLoading ? '处理中...' : '下一步'}</button>
                  </>
                )}
                {forgotStep === 2 && (
                  <>
                    <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 8 }}>请回答您注册时设置的密保问题</div>
                    {forgotQuestions.map((q, i) => (
                      <div key={i} style={{ marginBottom: 10 }}>
                        <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 4 }}>{i + 1}. {q}</div>
                        <input
                          className="auth-input"
                          placeholder={`密保问题 ${i + 1} 答案`}
                          aria-label={`密保问题 ${i + 1} 答案`}
                          ref={el => { if (el) forgotAnswerRefs.current[i] = el }}
                          autoComplete="off"
                        />
                      </div>
                    ))}
                    <button className="auth-btn" onClick={async () => {
                      const answers = forgotQuestions.map((q, i) => ({
                        question: q,
                        answer: forgotAnswerRefs.current[i]?.value || '',
                      }))
                      if (answers.some(a => !a.answer.trim())) { setErrorMsg('请填写所有密保答案'); return }
                      setAuthLoading(true); setErrorMsg('')
                      try {
                        const token = await verifySecurityQuestions(forgotEmail, answers)
                        setForgotResetToken(token)
                        setForgotStep(3)
                      } catch (err: any) {
                        setErrorMsg(err?.message || '密保答案验证失败')
                      } finally { setAuthLoading(false) }
                    }} disabled={authLoading}>{authLoading ? '验证中...' : '验证密保'}</button>
                    <button className="auth-link-back" onClick={() => { setForgotStep(1); setErrorMsg(''); setSuccessMsg('') }}>← 返回上一步</button>
                  </>
                )}
                {forgotStep === 3 && (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13, color: 'var(--success, #4ade80)', marginBottom: 8 }}>
                      <CheckCircle2 aria-hidden="true" size={14} />
                      <span>验证通过，请设置新密码</span>
                    </div>
                    <div style={{ position: 'relative' }}>
                      <input className="auth-input" placeholder="新密码" aria-label="新密码" type={showForgotPassword ? 'text' : 'password'} style={{ paddingRight: 36 }} ref={forgotPasswordRef} autoComplete="new-password" />
                      <button className="icon-btn" style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)' }} aria-label={showForgotPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowForgotPassword(!showForgotPassword)}>
                        {showForgotPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                    <div style={{ position: 'relative' }}>
                      <input className="auth-input" placeholder="确认新密码" aria-label="确认新密码" type={showForgotPassword ? 'text' : 'password'} style={{ paddingRight: 36 }} ref={forgotConfirmRef} autoComplete="new-password" />
                      <button className="icon-btn" style={{ position: 'absolute', right: 4, top: '50%', transform: 'translateY(-50%)' }} aria-label={showForgotPassword ? '隐藏密码' : '显示密码'} onClick={() => setShowForgotPassword(!showForgotPassword)}>
                        {showForgotPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                      </button>
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>密码至少 12 位，需包含大写字母、小写字母、数字、特殊字符中的至少 3 种</div>
                    <button className="auth-btn" onClick={async () => {
                      const pw = forgotPasswordRef.current?.value || ''
                      const confirm = forgotConfirmRef.current?.value || ''
                      if (!pw || !confirm) { setErrorMsg('请填写所有字段'); return }
                      if (pw !== confirm) { setErrorMsg('两次输入的密码不一致'); return }
                      const reason = validatePassword(pw)
                      if (reason) { setErrorMsg(reason); return }
                      setAuthLoading(true); setErrorMsg('')
                      try {
                        await resetPassword(forgotResetToken, pw, forgotEmail)
                        setSuccessMsg('密码重置成功，请使用新密码登录')
                        setMode('login')
                        setForgotStep(1)
                        setLoginEmail(forgotEmail)
                      } catch (err: any) {
                        setErrorMsg(err?.message || '重置失败')
                      } finally { setAuthLoading(false) }
                    }} disabled={authLoading}>{authLoading ? '处理中...' : '重置密码'}</button>
                  </>
                )}
                {forgotStep === 1 && (
                  <button className="auth-link-back" onClick={() => { switchMode('login'); setForgotStep(1) }}>
                    <ArrowLeft aria-hidden="true" size={12} style={{ marginRight: 4 }} /> 返回登录
                  </button>
                )}
              </>
            )}
          </>
        )}

        <div className="auth-server-info">⚡ 已连接到 {serverName} ({serverUrl})</div>
      </div>
    </div>
  )
}
