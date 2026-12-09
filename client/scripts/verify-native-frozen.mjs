#!/usr/bin/env node
/**
 * verify-native-frozen.mjs — fail-closed 校验「原生模块冻结构建件」是否与 `native.freeze.json` 一致。
 *
 * 校验项（任一 FAIL → exit 1）：
 *   1. freeze 文件存在、schema 合法、active 记录完整（sha256 64 hex / bytes>0 / buildId / mtime）。
 *   2. worktree `.node` 的 sha256/bytes 与 active 一致（mtime 默认 WARN，`--strict-mtime` 才 FAIL）。
 *   3. `git show HEAD:<path>` blob 的 sha256 与 active 一致（防止「仓内副本≠冻结件」或未提交），
 *      且该路径被 git 跟踪（防止被 .gitignore 后静默丢失）。
 *   4. `electron-builder.json` 的 extraResources 映射确实把 `module.path` → `module.packagedPath`
 *      （只读核对；electron-builder 配置是打包事实源）。
 *   5. `--extracted <win-unpacked|resources/native-screenshare>`：包内 `.node` sha 与 active（或
 *      `--expect-build` 指定的 history 条目）一致；解包 mtime 必然漂移，该模式默认 INFO 忽略 mtime。
 *   6. `--expect-config <file>`（外部期望锚，task-30/reviewer H1/H3）：`scripts/release-gate.json`
 *      的 buildId/sha256/bytes 必须与 freeze.active 逐项一致，否则 FAIL（freeze 不能自己证明自己）。
 *   7. `--gate`（发布门禁模式）：除上述外还强制 `--expect-config` 必须提供、active.status 在
 *      白名单内（frozen-*-anchor，如 frozen-2.0.0-anchor / frozen-m7-anchor）、evidence.buildLog/gateResult 非空且非占位、禁止用
 *      `--expect-build` 指向 history 条目当当前锚。
 *
 * 用法：
 *   node scripts/verify-native-frozen.mjs [--freeze <file>] [--node <file>]
 *        [--expect-config <file>] [--gate]
 *        [--expect-build <buildId>] [--extracted <dir>] [--strict-mtime]
 *        [--json] [--repo <dir>]
 *
 * 发布门禁（CI / 检查清单）统一使用：
 *   node scripts/verify-native-frozen.mjs --gate --expect-config scripts/release-gate.json
 *
 * 退出码：0 = 通过（允许 WARN/INFO）；1 = 校验失败；2 = 用法/IO 错误。
 *
 * 说明：本脚本只读，不修改 `.node`/仓库/包；负例自检请在 `C:/RiceTalk/tmp` 副本上做。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO = resolve(SCRIPT_DIR, '..')
const MAX_MTIME_SKEW_MS = 2000

function parseArgs(argv) {
  const out = {
    freeze: null,
    node: null,
    expectConfig: null,
    gate: false,
    expectBuild: null,
    extracted: null,
    strictMtime: false,
    json: false,
    repo: DEFAULT_REPO,
  }
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]
    const eq = raw.startsWith('--') ? raw.indexOf('=') : -1
    const a = eq > 0 ? raw.slice(0, eq) : raw
    const inline = eq > 0 ? raw.slice(eq + 1) : null
    const next = () => {
      if (inline !== null) return inline
      if (i + 1 >= argv.length) usage(`参数 ${a} 缺少值`)
      return argv[++i]
    }
    if (a === '--freeze') out.freeze = next()
    else if (a === '--node') out.node = next()
    else if (a === '--expect-config') out.expectConfig = next()
    else if (a === '--gate') {
      if (inline !== null) usage('--gate 不接受值')
      out.gate = true
    } else if (a === '--expect-build') out.expectBuild = next()
    else if (a === '--extracted') out.extracted = next()
    else if (a === '--strict-mtime') out.strictMtime = true
    else if (a === '--json') out.json = true
    else if (a === '--repo') out.repo = resolve(next())
    else if (a === '--help' || a === '-h') usage(null, 0)
    else usage(`未知参数: ${a}`)
  }
  // task-32/M4：--expect-config 隐含 --gate，避免「带外部锚但未启用 gate」的模糊状态；
  // 显式 --gate 仍必须带 --expect-config（见 gate.expectConfig.required）。
  if (out.expectConfig) out.gate = true
  return out
}

function usage(msg, code = 2) {
  const text = `用法: node scripts/verify-native-frozen.mjs [--freeze=<file>] [--node=<file>]
       [--expect-config=<file>] [--gate]
       [--expect-build=<buildId>] [--extracted=<dir>] [--strict-mtime] [--json] [--repo=<dir>]
      （同时兼容 --freeze <file> 空格形式）
  发布门禁: node scripts/verify-native-frozen.mjs --gate --expect-config=scripts/release-gate.json
      （--expect-config 隐含 --gate；单独 --gate 不提供外部锚会 FAIL）`
  if (msg) console.error(`[verify-native] ${msg}`)
  console.error(text)
  process.exit(code)
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function fmtMtime(ms) {
  if (!Number.isFinite(ms)) return 'unknown'
  return new Date(ms).toISOString()
}

/**
 * 核心校验（可被 build-native-screenshare.mjs 复用）。
 * @returns {{ok:boolean, checks:Array<{id:string,status:'PASS'|'FAIL'|'WARN'|'INFO',expected?:string,actual?:string,detail?:string}>}}
 */
export function verifyNativeFrozen(opts = {}) {
  const o = {
    freeze: null,
    node: null,
    expectConfig: null,
    gate: false,
    expectBuild: null,
    extracted: null,
    strictMtime: false,
    repo: DEFAULT_REPO,
    ...opts,
  }
  // task-32/M4：外部期望锚存在即按 gate 执行（CLI 与 API 行为一致）。
  if (o.expectConfig) o.gate = true
  const checks = []
  const add = (id, status, expected, actual, detail) =>
    checks.push({ id, status, expected, actual, detail })
  const finish = () => ({ ok: checks.every((c) => c.status !== 'FAIL'), checks })

  const freezePath = o.freeze ? resolve(o.freeze) : join(o.repo, 'native.freeze.json')
  if (!existsSync(freezePath)) {
    add('freeze.exists', 'FAIL', freezePath, 'missing', '冻结清单缺失：原生模块不得在无 freeze 记录下发布')
    return finish()
  }
  let freeze
  try {
    freeze = JSON.parse(readFileSync(freezePath, 'utf8'))
  } catch (e) {
    add('freeze.parse', 'FAIL', 'valid JSON', String(e.message).slice(0, 160))
    return finish()
  }
  add('freeze.parse', 'PASS', 'valid JSON', 'ok', freezePath)

  if (freeze.schema !== 'rrt-native-freeze/v1') add('freeze.schema', 'FAIL', 'rrt-native-freeze/v1', String(freeze.schema))
  else add('freeze.schema', 'PASS', 'rrt-native-freeze/v1', 'ok')

  const mod = freeze.module || {}
  const active = freeze.active || {}
  const relPath = mod.path
  if (!relPath) add('freeze.module.path', 'FAIL', 'present', 'missing')
  if (!/^[0-9a-f]{64}$/.test(String(active.sha256 || ''))) {
    add('freeze.active.sha256', 'FAIL', '64 hex', String(active.sha256 || 'missing'))
  } else add('freeze.active.sha256', 'PASS', active.sha256, active.sha256)
  if (!Number.isInteger(active.bytes) || active.bytes <= 0) {
    add('freeze.active.bytes', 'FAIL', 'positive integer', String(active.bytes))
  } else add('freeze.active.bytes', 'PASS', String(active.bytes), String(active.bytes))
  if (!active.buildId) add('freeze.active.buildId', 'FAIL', 'present', 'missing')
  else add('freeze.active.buildId', 'PASS', active.buildId, active.buildId)

  // ---- active.mtime 必填（task-30 M1）----
  // mtime 是「同一 sha 的未记录重建」的辅助证据；缺失即无法区分 re-build，必须 FAIL。
  if (!active.mtime || !Number.isFinite(Date.parse(String(active.mtime)))) {
    add('freeze.active.mtime', 'FAIL', 'ISO-8601 mtime', String(active.mtime || 'missing'))
  } else {
    add('freeze.active.mtime', 'PASS', String(active.mtime), String(active.mtime))
  }

  // ---- 外部期望锚（task-30 / reviewer H1/H3）----
  // freeze 是仓内文件，可被「合成 .node + 自填 freeze」自证；release-gate.json 是独立信任根，
  // 发布门禁要求 freeze.active 与本文件逐项一致。
  if (o.expectConfig) {
    const cfgPath = resolve(o.expectConfig)
    if (!existsSync(cfgPath)) {
      add('gate.expectConfig.exists', 'FAIL', cfgPath, 'missing', '外部期望锚缺失：freeze 不能自己证明自己')
    } else {
      let gateCfg = null
      try {
        gateCfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
      } catch (e) {
        add('gate.expectConfig.parse', 'FAIL', 'valid JSON', String(e.message).slice(0, 160))
      }
      if (gateCfg) {
        add('gate.expectConfig.parse', 'PASS', 'valid JSON', 'ok', cfgPath)
        if (gateCfg.schema !== 'rrt-release-gate/v1') {
          add('gate.expectConfig.schema', 'FAIL', 'rrt-release-gate/v1', String(gateCfg.schema))
        } else add('gate.expectConfig.schema', 'PASS', 'rrt-release-gate/v1', 'ok')
        add(
          'gate.expect.buildId',
          gateCfg.buildId === active.buildId ? 'PASS' : 'FAIL',
          String(gateCfg.buildId || 'missing'),
          String(active.buildId || 'missing'),
        )
        add(
          'gate.expect.sha256',
          gateCfg.sha256 === active.sha256 ? 'PASS' : 'FAIL',
          String(gateCfg.sha256 || 'missing'),
          String(active.sha256 || 'missing'),
        )
        add(
          'gate.expect.bytes',
          Number(gateCfg.bytes) === Number(active.bytes) ? 'PASS' : 'FAIL',
          String(gateCfg.bytes ?? 'missing'),
          String(active.bytes ?? 'missing'),
        )
        if (gateCfg.appVersion) {
          add('gate.expect.appVersion', 'INFO', String(gateCfg.appVersion), String(gateCfg.appVersion), '发布版本声明，不参与二进制比对')
        }
      }
    }
  }
  if (o.gate && !o.expectConfig) {
    add(
      'gate.expectConfig.required',
      'FAIL',
      '--expect-config <file>',
      'not provided',
      '--gate 是发布门禁，必须同时提供外部期望锚（scripts/release-gate.json）；否则 freeze 可自证',
    )
  }
  if (o.gate) {
    if (!/^frozen-[a-z0-9.-]+-anchor$/.test(String(active.status || ''))) {
      add('gate.active.status', 'FAIL', 'frozen-*-anchor', String(active.status || 'missing'), '待验证/占位状态不得用于发布')
    } else add('gate.active.status', 'PASS', 'frozen-*-anchor', active.status)
    const ev = active.evidence || {}
    if (typeof ev !== 'object' || Object.keys(ev).length === 0) {
      add('gate.evidence.present', 'FAIL', 'non-empty object', 'missing', '冻结证据缺失：不得用占位/空证据发布')
    } else {
      add('gate.evidence.present', 'PASS', 'non-empty object', String(Object.keys(ev).length) + ' keys')
      if (!String(ev.buildLog || '').trim()) {
        add('gate.evidence.buildLog', 'FAIL', 'non-empty path', String(ev.buildLog || 'missing'))
      } else add('gate.evidence.buildLog', 'PASS', 'non-empty path', String(ev.buildLog))
      const gateResult = String(ev.gateResult || '').trim()
      if (!gateResult || /未验证|pending|placeholder|tbd/i.test(gateResult)) {
        add('gate.evidence.gateResult', 'FAIL', 'non-placeholder result', gateResult || 'missing', 'evidence 标 pending/未验证 不得发布')
      } else add('gate.evidence.gateResult', 'PASS', 'non-placeholder result', gateResult)
    }
  }

  // 期望锚：默认 active；--expect-build 可指向 history（历史包核对）。
  let expectEntry = active
  if (o.expectBuild && o.expectBuild !== active.buildId) {
    const h = (freeze.history || []).find((x) => x.buildId === o.expectBuild)
    if (!h) {
      add('freeze.expectBuild', 'FAIL', `active=${active.buildId} 或 history 命中`, `unknown ${o.expectBuild}`)
      return finish()
    }
    expectEntry = h
    add('freeze.expectBuild', 'PASS', o.expectBuild, 'history entry', '按 history 核对（非当前锚）')
  }
  if (o.gate && o.expectBuild && o.expectBuild !== active.buildId) {
    add(
      'gate.history.not-allowed',
      'FAIL',
      String(active.buildId || 'active'),
      o.expectBuild,
      '--gate 只允许当前 active 锚；历史包核对请去掉 --gate',
    )
  }

  if (!relPath) return finish()
  const nodePath = o.node ? resolve(o.node) : join(o.repo, relPath)

  // ---- worktree ----
  if (!existsSync(nodePath)) {
    add('worktree.exists', 'FAIL', nodePath, 'missing', '工作区 .node 缺失（被删/未 checkout）')
  } else {
    const st = statSync(nodePath)
    const sha = sha256File(nodePath)
    add('worktree.sha256', sha === expectEntry.sha256 ? 'PASS' : 'FAIL', expectEntry.sha256, sha)
    add('worktree.bytes', st.size === expectEntry.bytes ? 'PASS' : 'FAIL', String(expectEntry.bytes), String(st.size))
    if (expectEntry.mtime) {
      const want = Date.parse(expectEntry.mtime)
      const skew = Math.abs(st.mtimeMs - want)
      const mtimeStatus = skew <= MAX_MTIME_SKEW_MS ? 'PASS' : o.strictMtime ? 'FAIL' : 'WARN'
      add(
        'worktree.mtime',
        mtimeStatus,
        expectEntry.mtime,
        fmtMtime(st.mtimeMs),
        mtimeStatus === 'WARN' ? 'mtime 漂移（git clone/checkout 常见）；如为镜像分发属正常' : undefined,
      )
    }
  }

  // ---- git HEAD blob ----
  let tracked = false
  try {
    execFileSync('git', ['-C', o.repo, 'ls-files', '--error-unmatch', relPath], { stdio: 'pipe' })
    tracked = true
  } catch {
    tracked = false
  }
  add('git.tracked', tracked ? 'PASS' : 'FAIL', 'tracked', tracked ? 'tracked' : 'untracked')
  if (tracked) {
    try {
      const blob = execFileSync('git', ['-C', o.repo, 'show', `HEAD:${relPath}`], {
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024,
      })
      const headSha = createHash('sha256').update(blob).digest('hex')
      add(
        'git.head.sha256',
        headSha === expectEntry.sha256 ? 'PASS' : 'FAIL',
        expectEntry.sha256,
        headSha,
        'HEAD 内 .node 与 freeze 不一致＝提交了另一份二进制或 freeze 过期',
      )
    } catch (e) {
      add('git.head.sha256', 'FAIL', expectEntry.sha256, 'git show failed', String(e.message).slice(0, 160))
    }
  }

  // ---- electron-builder 映射只读核对 ----
  const builderPath = join(o.repo, 'electron-builder.json')
  if (!existsSync(builderPath)) {
    add('builder.config', 'FAIL', builderPath, 'missing')
  } else {
    try {
      const cfg = JSON.parse(readFileSync(builderPath, 'utf8'))
      const entries = Array.isArray(cfg.extraResources) ? cfg.extraResources : []
      // electron-builder：extraResources 的 `to` 相对包内 `resources/` 目录；
      // 因此 `resources/native-screenshare/x.node` 对应 `to = "native-screenshare/x.node"`。
      const packaged = String(mod.packagedPath || '')
      const expectedTo = packaged.startsWith('resources/') ? packaged.slice('resources/'.length) : packaged
      const hit = entries.find(
        (e) => e && e.from === relPath && (e.to === expectedTo || e.to === packaged),
      )
      add(
        'builder.extraResources.mapping',
        hit ? 'PASS' : 'FAIL',
        `${relPath} -> ${expectedTo}`,
        hit ? 'found' : JSON.stringify(entries.map((e) => `${e.from}->${e.to}`)).slice(0, 240),
      )
    } catch (e) {
      add('builder.config', 'FAIL', 'valid JSON', String(e.message).slice(0, 160))
    }
  }

  // ---- 解包目录（extraResources 不在 asar 内；默认忽略 mtime）----
  if (o.extracted) {
    const dir = resolve(o.extracted)
    const candidates = [
      join(dir, 'resources', 'native-screenshare', 'native_screenshare.win32-x64-msvc.node'),
      join(dir, 'native-screenshare', 'native_screenshare.win32-x64-msvc.node'),
      join(dir, 'native_screenshare.win32-x64-msvc.node'),
    ]
    const found = candidates.find((p) => existsSync(p))
    if (!found) {
      add('extracted.node', 'FAIL', 'resources/native-screenshare/...node', `not found under ${dir}`)
    } else {
      const sha = sha256File(found)
      add('extracted.sha256', sha === expectEntry.sha256 ? 'PASS' : 'FAIL', expectEntry.sha256, sha, found)
      const st = statSync(found)
      add('extracted.bytes', st.size === expectEntry.bytes ? 'PASS' : 'FAIL', String(expectEntry.bytes), String(st.size))
      add('extracted.mtime', 'INFO', 'ignored in extracted mode', fmtMtime(st.mtimeMs), '解包 mtime 必然漂移，不作为判据')
    }
  }

  return finish()
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const result = verifyNativeFrozen(opts)
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const c of result.checks) {
      const line = `[${c.status}] ${c.id}: expected=${c.expected ?? ''} actual=${c.actual ?? ''}`
      console.log(c.detail ? `${line}  # ${c.detail}` : line)
    }
    console.log(result.ok ? '[verify-native] PASS' : '[verify-native] FAIL')
  }
  process.exit(result.ok ? 0 : 1)
}

// UNC/盘符路径大小写不敏感，且 fileURLToPath 会把 UNC host 小写化；
// 用 pathToFileURL 归一后做大小写不敏感比较，避免「直接运行却静默不执行 main」。
const invokedDirectly = (() => {
  if (!process.argv[1]) return false
  try {
    const a = pathToFileURL(resolve(process.argv[1])).href
    const b = new URL(import.meta.url).href
    return a.toLowerCase() === b.toLowerCase()
  } catch {
    return false
  }
})()
if (invokedDirectly) main()
