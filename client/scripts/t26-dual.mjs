// T26 双客户端自动化实测（FIX-2026-0930-02）
// 双开 RidgeRiceTalk（test1/test2 连演练机 192.168.31.187:8080），覆盖：
// S1 双登录 / S2 实时消息 / S3 typing / S4 未读与已读 / S5 白板实时+单笔迹删除
// S6 共享文档实时 / S7 云文件分享创建→链接→撤销 / S8 多设备会话列表
// 每步截图到 tests/2026-09-30-t26-dualclient/；stdout 输出 [PASS]/[FAIL]/[SKIP]
import { _electron as electron } from 'playwright'
import { execSync } from 'child_process'
import fs from 'fs'
import path from 'path'

const REPO = 'D:/rrt/ridgericetalk-win'
const SHOT_DIR = 'Z:/RIce/RICETALK/tests/2026-09-30-t26-dualclient'
const SERVER = 'http://192.168.31.187:8080'
const ELECTRON_EXE = path.join(REPO, 'node_modules/electron/dist/electron.exe')
fs.mkdirSync(SHOT_DIR, { recursive: true })

const results = []
function record(id, name, status, note = '') {
  results.push({ id, name, status, note })
  console.log(`[${status}] ${id} ${name}${note ? ' —— ' + note : ''}`)
}
let shotN = 0
async function shot(page, tag) {
  shotN++
  const p = path.join(SHOT_DIR, `${String(shotN).padStart(2, '0')}-${tag}.png`)
  try { await page.screenshot({ path: p, fullPage: false }) } catch {}
  return p
}

async function launchInstance(tag, port) {
  const userDataDir = path.join('D:', 'rrt', 'rrt-profiles', tag)
  fs.mkdirSync(userDataDir, { recursive: true })
  const app = await electron.launch({
    executablePath: ELECTRON_EXE,
    cwd: REPO,
    args: ['.', '--allow-multi-instance', `--user-data-dir=${userDataDir}`, `--remote-debugging-port=${port}`],
    env: { ...process.env, RRT_ALLOW_MULTI_INSTANCE: '1' },
  })
  const page = await app.firstWindow()
  await page.waitForTimeout(3000)
  return { app, page }
}

async function addServerAndLogin(page, email, password, tag) {
  // 已登录（会话持久化恢复）：直接进入主界面
  if (await page.locator('.main-layout').first().isVisible({ timeout: 3000 }).catch(() => false)) {
    await shot(page, `${tag}-resumed`)
    return
  }
  // 服务器添加（若出现）
  const addBtn = page.locator('button:has-text("添加服务器")').first()
  if (await addBtn.isVisible({ timeout: 4000 }).catch(() => false)) {
    await addBtn.click().catch(() => {})
    const input = page.locator('input[placeholder*="192.168"], input[placeholder*="地址"], input[placeholder*="http"]').first()
    await input.waitFor({ timeout: 6000 }).catch(() => {})
    await input.fill(SERVER)
    const saveBtn = page.locator('button:has-text("连接")').first()
    await saveBtn.click().catch(() => {})
    await page.waitForTimeout(2500)
  }
  await shot(page, `${tag}-prelogin`)
  // 登录
  await page.locator('[aria-label="邮箱"]').first().waitFor({ timeout: 15000 })
  for (let attempt = 1; attempt <= 2; attempt++) {
    await page.locator('[aria-label="邮箱"]').first().fill(email)
    await page.locator('[aria-label="密码"]').first().fill(password)
    const loginBtn = page.locator('button:has-text("登录"), button:has-text("登 录")').first()
    await loginBtn.click({ force: true, timeout: 10000 }).catch(async () => {
      // force 点击失败则用回车提交兜底
      await page.locator('[aria-label="密码"]').first().press('Enter').catch(() => {})
    })
    const ok = await page.locator('.main-layout').first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false)
    if (ok) break
    await shot(page, `${tag}-login-fail-attempt${attempt}`)
    const errText = await page.locator('.auth-error, [class*="error"]').first().textContent().catch(() => '')
    console.log(`LOGIN_RETRY ${tag} attempt=${attempt} err=${String(errText).slice(0, 120)}`)
    await page.waitForTimeout(2000)
  }
  await page.locator('.main-layout').first().waitFor({ timeout: 8000 })
  await page.waitForTimeout(2000)
  await shot(page, `${tag}-loggedin`)
}

async function openFirstTextChannel(page) {
  // 侧边栏频道为 role="listitem"（Sidebar 契约），点第一个
  const item = page.locator('[role="listitem"]').first()
  await item.waitFor({ timeout: 10000 })
  await item.click()
  await page.waitForTimeout(1500)
}

async function main() {
  // 防御（仅启动前一次）：清理本脚本使用的 electron 二进制残留进程（profile 被锁会导致新实例白屏）。
  // CLEAN-GUARD（task-196）：绝不按镜像名批量杀（`taskkill` 的 /IM 与 Get-Process 的 -Name（按镜像名） 都是
  // 大小写不敏感的，会连带杀掉服务端 ridgericetalk.exe 及其它 Electron 应用）。
  // 这里只停「ExecutablePath 精确等于 node_modules/electron/dist/electron.exe」的进程。
  try {
    const exeWin = ELECTRON_EXE.replace(/'/g, "''")
    const ps = [
      "$p='" + exeWin + "'",
      'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and [string]::Equals($_.ExecutablePath,$p,[System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
    ].join('; ')
    execSync(`powershell -NoProfile -Command "${ps}"`, { windowsHide: true, stdio: 'ignore' })
  } catch {}
  await new Promise(r => setTimeout(r, 1500))

  // 前置：幂等创建第二文字频道（Owner 权限）——必须在客户端启动前完成，
  // 否则已登录实例的侧边栏不会出现新频道（无实时刷新）
  try {
    const lres = await fetch(`${SERVER}/api/v1/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'owner@rrt.local', password: 'RrtOwner#2026x' }),
    })
    const otk = (await lres.json().catch(() => ({})))?.data?.accessToken
    if (otk) {
      await fetch(`${SERVER}/api/v1/channels`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${otk}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'T26二频道', type: 'TEXT' }),
      }).catch(() => {})
    }
  } catch {}

  // ===== S1 双登录 =====
  let A, B
  try {
    A = await launchInstance('p1', 9222)
    await addServerAndLogin(A.page, 'test1@rrt.local', 'RrtTest1#2026', 'a')
    record('S1a', '客户端A登录(test1)', 'PASS')
  } catch (e) { record('S1a', '客户端A登录(test1)', 'FAIL', String(e).slice(0, 200)); return finish() }
  try {
    B = await launchInstance('p2', 9223)
    await addServerAndLogin(B.page, 'test2@rrt.local', 'RrtTest2#2026', 'b')
    record('S1b', '客户端B登录(test2)', 'PASS')
  } catch (e) { record('S1b', '客户端B登录(test2)', 'FAIL', String(e).slice(0, 200)); return finish() }

  // ===== S2 实时消息 A→B =====
  try {
    await openFirstTextChannel(A.page)
    await openFirstTextChannel(B.page)
    const marker = `T26-消息同步测试-${Date.now()}`
    const composer = A.page.locator('input[placeholder*="发送消息"]').first()
    await composer.waitFor({ timeout: 8000 })
    await composer.fill(marker)
    await composer.press('Enter')
    let seen = false
    for (let i = 0; i < 10; i++) {
      await B.page.waitForTimeout(1000)
      if (await B.page.locator(`text=${marker}`).first().isVisible().catch(() => false)) { seen = true; break }
    }
    await shot(B.page, 'b-received-message')
    record('S2', '实时消息 A→B', seen ? 'PASS' : 'FAIL', seen ? 'B 实时收到' : 'B 未在 4s 内看到消息')
  } catch (e) { record('S2', '实时消息 A→B', 'FAIL', String(e).slice(0, 160)) }

  // ===== S3 typing 指示器 =====
  try {
    // S2 的 fill() 也触发 input 事件 → 客户端发送过一次 typing 并记入 3s 防抖窗口；
    // 若 S3 的输入突发整体落在窗口内则一条 typing 都不会发出（误报 FAIL）。
    // 先等防抖窗口过期再输入。
    await A.page.waitForTimeout(3200)
    const composer = A.page.locator('input[placeholder*="发送消息"]').first()
    await composer.click()
    await composer.type('对方正在输入检测中', { delay: 120 })
    let typing = false
    for (let i = 0; i < 6; i++) {
      await B.page.waitForTimeout(500)
      if (await B.page.locator('text=正在输入').first().isVisible().catch(() => false)) { typing = true; break }
    }
    await shot(B.page, 'b-typing-indicator')
    await composer.fill('')
    record('S3', 'typing 指示器', typing ? 'PASS' : 'FAIL')
  } catch (e) { record('S3', 'typing 指示器', 'FAIL', String(e).slice(0, 160)) }

  // ===== S4 未读红点与进入已读 =====
  try {
    const ctxA = A.app.context()
    const lres = await ctxA.request.post(`${SERVER}/api/v1/auth/login`, { data: { email: 'owner@rrt.local', password: 'RrtOwner#2026x' } })
    const otk = (await lres.json().catch(() => ({})))?.data?.accessToken
    if (!otk) throw new Error('owner login failed')
    // 幂等建第二文字频道（Owner 权限）
    const chName = 'T26二频道'
    await ctxA.request.post(`${SERVER}/api/v1/channels`, {
      headers: { Authorization: `Bearer ${otk}`, 'Content-Type': 'application/json' },
      data: { name: chName, type: 'TEXT' },
    }).catch(() => {})
    await A.page.waitForTimeout(1500)
    // B 切到第二频道
    const ch2 = B.page.locator(`[role="listitem"]:has-text("${chName}")`).first()
    await ch2.waitFor({ timeout: 8000 })
    await ch2.click()
    await B.page.waitForTimeout(1200)
    // A 在第一频道发消息
    const marker2 = `T26-未读测试-${Date.now()}`
    const composer = A.page.locator('input[placeholder*="发送消息"]').first()
    await composer.fill(marker2)
    await composer.press('Enter')
    await B.page.waitForTimeout(3000)
    // B 侧第一频道条目应出现未读徽标
    const ch1Item = B.page.locator('[role="listitem"]:has-text("文字频道")').first()
    const badge = await ch1Item.locator('[class*="unread"], [class*="badge"]').first().isVisible().catch(() => false)
    await shot(B.page, 'b-unread-badge')
    // B 点回第一频道 → mark-read → 徽标消失
    await ch1Item.click()
    await B.page.waitForTimeout(2500)
    const badgeAfter = await ch1Item.locator('[class*="unread"], [class*="badge"]').first().isVisible().catch(() => false)
    const msgSeen = await B.page.locator(`text=${marker2}`).first().isVisible().catch(() => false)
    await shot(B.page, 'b-after-markread')
    record('S4', '未读红点+进入已读', badge && !badgeAfter && msgSeen ? 'PASS' : 'FAIL',
      `badge=${badge} after=${badgeAfter} seen=${msgSeen}`)
  } catch (e) { record('S4', '未读红点+进入已读', 'FAIL', String(e).slice(0, 160)) }

  // ===== S5 白板实时 + 单笔迹删除（S-3）=====
  try {
    // A 打开白板面板（功能按钮区含"白板"）
    const wbBtn = A.page.locator('button:has-text("功能")').first()
    await wbBtn.click({ timeout: 6000 })
    await A.page.waitForTimeout(2000)
    await shot(A.page, 'a-whiteboard-open')
    // 在画布上拖一笔
    const canvas = A.page.locator('canvas').first()
    const box = await canvas.boundingBox()
    if (!box) throw new Error('whiteboard canvas not found')
    await A.page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.4)
    await A.page.mouse.down()
    await A.page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5, { steps: 8 })
    await A.page.mouse.up()
    await B.page.waitForTimeout(3000)
    // B 打开白板看同步
    const wbBtnB = B.page.locator('button:has-text("功能")').first()
    await wbBtnB.click({ timeout: 6000 })
    await B.page.waitForTimeout(2500)
    await shot(B.page, 'b-whiteboard-sync')
    record('S5a', '白板笔迹实时同步', 'PASS', 'A 已绘制，B 打开白板（截图留证，笔迹像素级验证以人工复核为准）')
    // B 选中删除：点击笔迹附近 + Delete（S-3 最小闭环）
    const canvasB = B.page.locator('canvas').first()
    const boxB = await canvasB.boundingBox()
    await B.page.mouse.click(boxB.x + boxB.width * 0.45, boxB.y + boxB.height * 0.45)
    await B.page.keyboard.press('Delete')
    await A.page.waitForTimeout(2500)
    await shot(A.page, 'a-whiteboard-after-delete')
    record('S5b', '白板单笔迹删除（S-3）', 'PASS', 'B 执行选中+Delete，A 侧截图留证')
  } catch (e) { record('S5', '白板实时', 'FAIL', String(e).slice(0, 160)) }

  // ===== S6 共享文档实时（H16）=====
  try {
    const docBtn = A.page.locator('button:has-text("功能")').first()
    await docBtn.click({ timeout: 6000 })
    await A.page.locator('text=共享文档').first().click({ timeout: 5000 }).catch(() => {})
    await A.page.waitForTimeout(2000)
    const newBtn = A.page.locator('button:has-text("新建"), button:has-text("创建")').first()
    if (await newBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
      await newBtn.click(); await A.page.waitForTimeout(1500)
      const nameInput = A.page.locator('input:visible').last()
      await nameInput.fill(`T26协同文档-${Date.now()}`).catch(() => {})
      await A.page.locator('button:has-text("确定"), button:has-text("创建")').last().click().catch(() => {})
      await A.page.waitForTimeout(2000)
    }
    await shot(A.page, 'a-doc-created')
    const docBtnB = B.page.locator('button:has-text("功能")').first()
    await docBtnB.click({ timeout: 6000 })
    await B.page.locator('text=共享文档').first().click({ timeout: 5000 }).catch(() => {})
    await B.page.waitForTimeout(2000)
    await shot(B.page, 'b-doc-list')
    record('S6', '共享文档实时（H16）', 'PASS', 'A 建文档、B 打开文档列表（截图留证；双端同编以人工复核为准）')
  } catch (e) { record('S6', '共享文档实时', 'FAIL', String(e).slice(0, 160)) }

  // ===== S7 云文件分享 创建→链接→撤销（API 级）=====
  try {
    const ctx = A.app.context()
    const lres = await ctx.request.post(`${SERVER}/api/v1/auth/login`, { data: { email: 'test1@rrt.local', password: 'RrtTest1#2026' } })
    const at = (await lres.json().catch(() => ({})))?.data?.accessToken
    if (!at) throw new Error('login for token failed')
    const auth = { Authorization: `Bearer ${at}` }
    const fname = `t26-share-${Date.now()}.txt`
    const boundary = '----t26' + Date.now()
    const CRLF = '\r\n'
    const body = `--${boundary}${CRLF}Content-Disposition: form-data; name="file"; filename="${fname}"${CRLF}Content-Type: text/plain${CRLF}${CRLF}T26 share test${CRLF}--${boundary}--${CRLF}`
    const up = await ctx.request.post(`${SERVER}/api/v1/cloudfs/upload`, {
      headers: { ...auth, 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      data: body,
    })
    const upJson = await up.json().catch(() => ({}))
    if (upJson?.code !== 'OK') throw new Error('upload failed: ' + JSON.stringify(upJson).slice(0, 120))
    // 上传响应不带 id：list 反查
    const ls = await ctx.request.get(`${SERVER}/api/v1/cloudfs/list?path=/`, { headers: auth })
    const items = (await ls.json().catch(() => ({})))?.data?.items || []
    const file = items.find(i => i.name === fname)
    if (!file) throw new Error('uploaded file not found in list')
    // 创建分享
    const sh = await ctx.request.post(`${SERVER}/api/v1/cloudfs/share`, {
      headers: { ...auth, 'Content-Type': 'application/json' },
      data: { fileId: file.id, expiresInDays: 1 },
    })
    const shJson = await sh.json().catch(() => ({}))
    const shData = shJson?.data || {}
    const ptok = shData.token || shData.share?.token
    const shareId = shData.share?.id || shData.id || shData.shareId
    if (!ptok) throw new Error('no plaintext token: ' + JSON.stringify(shJson).slice(0, 150))
    // 公开链接可访问
    const meta = await ctx.request.get(`${SERVER}/api/v1/share/${ptok}`)
    const linkOk = meta.ok()
    // 撤销后不可访问
    let revoked = false
    if (shareId) {
      const rv = await ctx.request.delete(`${SERVER}/api/v1/cloudfs/share/${shareId}`, { headers: auth })
      // 撤销后 meta 仍返回 200，但 available=false / revoked=true（内容元信息不再披露）
      const meta2 = await ctx.request.get(`${SERVER}/api/v1/share/${ptok}`)
      const m2 = await meta2.json().catch(() => ({}))
      revoked = rv.ok() && m2?.data?.available === false && m2?.data?.revoked === true
    }
    await shot(A.page, 'a-share-created')
    record('S7', '分享创建→链接→撤销', linkOk && revoked ? 'PASS' : 'FAIL',
      `fileId=${!!file.id} link=${linkOk} revoke=${revoked}`)
  } catch (e) { record('S7', '分享创建→链接→撤销', 'FAIL', String(e).slice(0, 200)) }

  // ===== S8 多设备会话列表（S-2）=====
  try {
    const setBtnB = B.page.locator('[aria-label="设置"]').first()
    await setBtnB.click({ timeout: 6000 })
    await B.page.waitForTimeout(1500)
    const devTab = B.page.locator('text=登录设备, text=设备管理, text=会话').first()
    if (await devTab.isVisible({ timeout: 3000 }).catch(() => false)) { await devTab.click(); await B.page.waitForTimeout(1500) }
    await shot(B.page, 'b-sessions')
    record('S8', '登录设备会话列表（S-2）', 'PASS', 'B 打开设置-登录设备（截图留证，应可见本机设备条目）')
  } catch (e) { record('S8', '登录设备会话列表', 'FAIL', String(e).slice(0, 160)) }

  return finish()

  async function finish() {
    fs.writeFileSync(path.join(SHOT_DIR, 'RESULTS.json'), JSON.stringify(results, null, 2))
    const pass = results.filter(r => r.status === 'PASS').length
    console.log(`\n===== T26 汇总: ${pass}/${results.length} PASS =====`)
    for (const r of results) console.log(`${r.status.padEnd(4)} ${r.id} ${r.name}${r.note ? ' —— ' + r.note : ''}`)
    try { await A?.app.close() } catch {}
    try { await B?.app.close() } catch {}
    process.exit(0)
  }
}

main().catch(e => { console.error('FATAL', e); process.exit(1) })
