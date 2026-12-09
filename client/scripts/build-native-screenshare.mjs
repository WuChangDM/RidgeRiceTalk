/**
 * build:native — 构建屏幕共享原生模块（native-screenshare）并做产物校验。
 *
 * 吸取 audio-processor 教训（.node 从未从代码到安装包闭环）：本脚本
 * 1. 构建前置校验：除非显式 `--update-freeze`，否则 worktree 内 `.node` 与
 *    HEAD 内 `.node` 必须与 `native.freeze.json` 的 active 锚逐字节一致，且 freeze.active
 *    必须与外部期望锚 `scripts/release-gate.json` 一致（`--gate-config=<file>` 可覆盖），
 *    否则直接中止（fail-closed，防止「未记录的重建」或「自填 freeze」把锚悄悄换掉）。
 * 2. 用 cargo 直接构建 cdylib（不依赖 @napi-rs/cli 下载，中国网络更稳）
 * 3. 把 DLL 复制为 napi 约定的 native_screenshare.win32-x64-msvc.node
 * 4. 打印 sha256，供打包/发布侧比对
 * 5. `--update-freeze`：把本次产物登记为新的 active 锚，旧 active 移入
 *    history[] 并标记 superseded（供历史安装包核对）。
 *
 * electron-builder 的 extraResources 会把该 .node 打进安装包
 * （见 electron-builder.json），main 进程 loadNativeShareModuleMain 按候选路径加载。
 *
 * 用法：npm run build:native                       # release 构建（带前置校验）
 *       node scripts/build-native-screenshare.mjs --debug
 *       node scripts/build-native-screenshare.mjs --update-freeze --build-id=build#10 \
 *         --log=C:/RiceTalk/tmp/build10.log        # 构建后登记新锚
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyNativeFrozen } from './verify-native-frozen.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const moduleDir = join(root, 'native-screenshare')
const dest = join(moduleDir, 'native_screenshare.win32-x64-msvc.node')
const freezePath = process.argv.find((a) => a.startsWith('--freeze='))?.slice('--freeze='.length) ||
  join(root, 'native.freeze.json')
// 外部期望锚（task-30/reviewer H1/H3）：构建前置同时要求 freeze 与 release-gate.json 一致，
// 否则「合成 .node + 自填 freeze」即可自证通过。
const gateConfigPath = process.argv.find((a) => a.startsWith('--gate-config='))?.slice('--gate-config='.length) ||
  join(root, 'scripts', 'release-gate.json')
const debug = process.argv.includes('--debug')
const checkOnly = process.argv.includes('--check-only')
const updateFreeze = process.argv.includes('--update-freeze')
const buildIdArg = process.argv.find((a) => a.startsWith('--build-id='))?.slice('--build-id='.length)
const logArg = process.argv.find((a) => a.startsWith('--log='))?.slice('--log='.length)

const sha256Of = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
const isoCst = (d) => {
  const t = new Date(d)
  const pad = (n) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}T${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}+08:00`
}

// ---------- 1. 前置校验（除非显式登记新锚） ----------
if (!updateFreeze) {
  if (!existsSync(freezePath)) {
    console.error(`[build:native] 缺少冻结锚 ${freezePath}；请先从仓库恢复，或显式 --update-freeze 登记新锚。`)
    process.exit(1)
  }
  const pre = verifyNativeFrozen({
    freeze: freezePath,
    node: dest,
    repo: root,
    // 构建前置=发布门禁：必须同时满足外部期望锚（不存在则由 gate 报 FAIL，fail-closed）
    expectConfig: existsSync(gateConfigPath) ? gateConfigPath : null,
    gate: true,
  })
  for (const c of pre.checks) {
    const line = `[pre] ${c.status} ${c.id}: expected=${c.expected} actual=${c.actual}`
    if (c.status === 'FAIL') console.error(line)
    else if (c.status === 'WARN') console.warn(line)
  }
  const fails = pre.checks.filter((c) => c.status === 'FAIL')
  if (fails.length > 0) {
    console.error(`[build:native] 冻结锚校验失败（${fails.length} 项）。`)
    console.error('[build:native] worktree/HEAD 与 native.freeze.json 不一致＝存在未记录的重建；')
    console.error('[build:native] 如确需重建并登记，请显式追加 --update-freeze --build-id=<id>。已中止。')
    process.exit(1)
  }
  console.log(`[build:native] 冻结锚校验 PASS（${pre.checks.length} 项检查）`)
  if (checkOnly) {
    console.log('[build:native] --check-only：仅校验，不构建、不改 .node。')
    process.exit(0)
  }
}

// ---------- 2. 构建 ----------
const cargoArgs = ['build', '--message-format=short']
if (!debug) cargoArgs.push('--release')

console.log(`[build:native] cargo ${cargoArgs.join(' ')} (${moduleDir})`)
execFileSync('cargo', cargoArgs, { cwd: moduleDir, stdio: 'inherit' })

const profileDir = debug ? 'debug' : 'release'
const dll = join(moduleDir, 'target', profileDir, 'native_screenshare.dll')
if (!existsSync(dll)) {
  console.error(`[build:native] 构建产物不存在: ${dll}`)
  process.exit(1)
}

// ---------- 3. 复制 + 打印 ----------
copyFileSync(dll, dest)
const sha256 = sha256Of(dest)
const bytes = statSync(dest).size
console.log(`[build:native] 产物: ${dest}`)
console.log(`[build:native] sha256: ${sha256}`)
console.log(`[build:native] bytes: ${bytes}`)

// ---------- 4. 可选：登记新冻结锚 ----------
if (updateFreeze) {
  if (!buildIdArg) {
    console.error('[build:native] --update-freeze 必须同时给出 --build-id=<id>（如 build#10）。')
    process.exit(1)
  }
  let freeze
  try {
    freeze = JSON.parse(readFileSync(freezePath, 'utf8'))
  } catch (e) {
    console.error(`[build:native] 无法读取冻结锚 ${freezePath}: ${e.message}`)
    process.exit(1)
  }
  if (freeze.active?.sha256 === sha256) {
    console.log('[build:native] 本次产物与当前 active 锚一致，无需更新 freeze。')
    process.exit(0)
  }
  const buildHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
  const toolchain = {
    cargo: execFileSync('cargo', ['--version'], { encoding: 'utf8' }).trim().replace(/^cargo\s+/, ''),
    rustToolchain: process.env.RUSTUP_TOOLCHAIN || 'unknown',
    msvc: process.env.VSCMD_VER ? `VS Build Tools ${process.env.VSCMD_VER} (vcvars64)` : 'unknown',
    node: process.version,
  }
  const next = {
    buildId: buildIdArg,
    sha256,
    bytes,
    mtime: isoCst(statSync(dest).mtimeMs),
    buildHead,
    buildSourceNote: `build 树=${buildHead.slice(0, 7)}；由 --update-freeze 登记`,
    builtAt: isoCst(Date.now()),
    builder: 'build-native-screenshare.mjs --update-freeze',
    toolchain,
    command: `node scripts/build-native-screenshare.mjs${debug ? ' --debug' : ''} --update-freeze --build-id=${buildIdArg}`,
    evidence: {
      buildLog: logArg || '(未提供 --log)',
      matrixLog: null,
      gateLog: null,
      injectLog: null,
      cargoLog: null,
      gateResult: '未验证（登记新锚后需补跑矩阵/闸门并回填证据）',
    },
    status: 'frozen-pending-verification',
  }
  const history = Array.isArray(freeze.history) ? freeze.history : []
  const superseded = freeze.active
    ? [{ ...freeze.active, supersededBy: buildIdArg, supersededAt: next.builtAt }]
    : []
  freeze.schema = freeze.schema || 'rrt-native-freeze/v1'
  freeze.module = freeze.module || {
    name: 'native-screenshare',
    path: 'native-screenshare/native_screenshare.win32-x64-msvc.node',
    packagedPath: 'resources/native-screenshare/native_screenshare.win32-x64-msvc.node',
  }
  freeze.active = next
  freeze.history = [...superseded, ...history]
  writeFileSync(freezePath, `${JSON.stringify(freeze, null, 2)}\n`)
  console.log(`[build:native] 已登记新锚 ${buildIdArg} 到 ${freezePath}（旧锚移入 history[]）`)
  console.log('[build:native] 下一步：补跑矩阵/严格闸门，回填 evidence，再与 .node 一并提交。')
}
