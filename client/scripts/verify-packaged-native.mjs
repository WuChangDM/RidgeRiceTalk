/**
 * verify-packaged-native — 打包产物（解包目录或安装包 exe）内 native 模块锚校验。
 *
 * 判据（全部 fail-closed）：
 * 1. 包内 `resources/native-screenshare/native_screenshare.win32-x64-msvc.node`
 *    的 sha256/bytes 必须与 `native.freeze.json` 的 active（或 --expect-build 指定的历史锚）一致；
 * 2. 同一份 freeze 同时核仓库内 `.node`（worktree 与 HEAD blob），保证「包内 == freeze == 仓库」；
 * 3. 只读核对 `electron-builder.json` 的 extraResources 映射，确认该 .node 确实会被打进包；
 * 4. 可选用 @electron/asar 检查 `app.asar` 内没有同名 native 模块副本（防止包内双份 .node 产生歧义）。
 * 5. **隔离解包（task-30 / reviewer H2）**：`--exe` 解包必须到「不存在或空」的目录（默认自动
 *    mkdtemp 到 `C:/RiceTalk/tmp`，可用 `RRT_TMP` 覆盖），解包前断言空、退出后清理。
 *    非空 `--work` 默认 FAIL（防止预置正确 .node 的 work 目录伪造 PASS）；
 *    `--allow-nonempty-work` 仅用于人工诊断，发布门禁禁用。
 *    electron-builder 的 portable/nsis 产物把应用树再包一层（`$PLUGINSDIR/app-*.7z`），
 *    脚本会自动解出内层并对内层做锚校验。
 *
 * 用法：
 *   node scripts/verify-packaged-native.mjs --unpacked=release/win-unpacked
 *   node scripts/verify-packaged-native.mjs --exe=release/RidgeRiceTalk-2.0.0-portable.exe [--work=<不存在或空目录>]
 *   node scripts/verify-packaged-native.mjs --unpacked=<dir> --expect-build=build#8   # 历史包
 *   node scripts/verify-packaged-native.mjs --unpacked=<dir> --gate --expect-config=scripts/release-gate.json
 *   可选：--freeze=<path> --json --repo=<客户端仓路径> --keep-work --allow-nonempty-work
 * 退出码：0=PASS（WARN/INFO 允许） 1=FAIL 2=用法错误
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyNativeFrozen } from './verify-native-frozen.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const arg = (name) => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null
const has = (name) => argv.includes(`--${name}`)
const json = has('json')
const freezePath = arg('freeze') || join(root, 'native.freeze.json')
// task-P4：--repo 用于「在镜像目录校验打包件、以源仓为 git/freeze 基准」；
// 不传时保持历史行为（脚本所在仓）。
const repoArg = arg('repo') || root
const expectConfig = arg('expect-config') || null
// task-32/M4：--expect-config 隐含 gate（与 verify-native-frozen 一致）
const gate = has('gate') || Boolean(expectConfig)
const unpackedArg = arg('unpacked')
const exeArg = arg('exe')
const workArg = arg('work') || null
const expectBuild = arg('expect-build')
const allowNonemptyWork = has('allow-nonempty-work')
const keepWork = has('keep-work')

const checks = []
const add = (id, status, expected, actual, detail) =>
  checks.push({ id, status, expected, actual, detail })
const failUsage = (msg) => {
  console.error(`[verify-packaged] ${msg}`)
  process.exit(2)
}
const finish = (code) => {
  const fails = checks.filter((c) => c.status === 'FAIL')
  if (json) {
    console.log(JSON.stringify({ ok: fails.length === 0, checks }, null, 2))
  } else {
    for (const c of checks) {
      console.log(`[${c.status}] ${c.id}: expected=${c.expected} actual=${c.actual}${c.detail ? `  # ${c.detail}` : ''}`)
    }
    console.log(fails.length === 0 ? '[verify-packaged] PASS' : `[verify-packaged] FAIL (${fails.length})`)
  }
  process.exit(code ?? (fails.length === 0 ? 0 : 1))
}

if (!unpackedArg && !exeArg) failUsage('需要 --unpacked=<dir> 或 --exe=<path>')

// task-32/M2：gate（含 --expect-config 隐含）下禁止 --allow-nonempty-work，
// 否则「预置正确 .node 的 work 目录」仍可能被用于伪造 PASS。
if (gate && allowNonemptyWork) {
  add(
    'work.allow-nonempty-under-gate',
    'FAIL',
    'not allowed under gate',
    '--allow-nonempty-work',
    '发布门禁（--gate 或 --expect-config）下禁止 --allow-nonempty-work；该参数仅供人工诊断',
  )
  finish(1)
}

// ---- work 目录：不存在或空；自动 mkdtemp；退出清理（task-30 H2）----
function tempBase() {
  const preferred = process.env.RRT_TMP || 'C:/RiceTalk/tmp'
  try {
    mkdirSync(preferred, { recursive: true })
    return preferred
  } catch {
    return tmpdir()
  }
}
function prepareWork() {
  if (!workArg) {
    const dir = mkdtempSync(join(tempBase(), 'rrt-pkg-verify-'))
    add('work.dir.autocreated', 'PASS', 'mkdtemp', dir, '自动创建隔离解包目录')
    return dir
  }
  const dir = resolve(workArg)
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true })
    add('work.dir.empty', 'PASS', 'nonexistent/empty', 'created', dir)
    return dir
  }
  const entries = readdirSync(dir)
  if (entries.length > 0 && !allowNonemptyWork) {
    add(
      'work.dir.empty',
      'FAIL',
      'nonexistent/empty',
      `${entries.length} entries`,
      '解包目录必须为空，否则可能用预置文件伪造 PASS；--allow-nonempty-work 仅诊断用，发布门禁禁用',
    )
    finish(1)
  }
  add(
    'work.dir.empty',
    entries.length === 0 ? 'PASS' : 'INFO',
    'nonexistent/empty',
    entries.length === 0 ? 'empty' : `${entries.length} entries (allowed by --allow-nonempty-work)`,
  )
  return dir
}

let target = unpackedArg
let work = null
if (exeArg) {
  if (!existsSync(exeArg)) failUsage(`安装包不存在: ${exeArg}`)
  const sevenZip = process.env.SEVENZIP || 'C:/Program Files/7-Zip/7z.exe'
  if (!existsSync(sevenZip)) failUsage(`找不到 7z（可用 SEVENZIP 环境变量指定）: ${sevenZip}`)
  work = prepareWork()
  console.log(`[verify-packaged] 解包 ${exeArg} -> ${work}`)
  try {
    execFileSync(sevenZip, ['x', '-y', '-o' + work, exeArg], { stdio: 'inherit' })
    add('exe.extracted', 'PASS', exeArg, work, '7z 解包完成')
  } catch (e) {
    add('exe.extracted', 'FAIL', exeArg, 'extract failed', String(e.message).slice(0, 160))
    if (!keepWork) rmSync(work, { recursive: true, force: true })
    finish(1)
  }
  // electron-builder 的 portable/nsis 产物把应用树再包一层 7z
  // （`$PLUGINSDIR/app-64.7z`）；解出内层，target 指到真正的 resources/ 顶层。
  const nested = findAppArchive(work)
  if (nested) {
    const appDir = join(work, 'app')
    try {
      execFileSync(sevenZip, ['x', '-y', '-o' + appDir, nested], { stdio: 'inherit' })
      add('exe.appArchive.extracted', 'PASS', nested, appDir, '安装包内层 app-*.7z')
      target = appDir
    } catch (e) {
      add('exe.appArchive.extracted', 'FAIL', nested, 'extract failed', String(e.message).slice(0, 160))
      if (!keepWork) rmSync(work, { recursive: true, force: true })
      finish(1)
    }
  } else {
    target = work
  }
}

try {
  // 1) 包内锚：复用 verifyNativeFrozen 的 extracted 校验（含 freeze schema/active/映射/gate 检查）
  const frozen = verifyNativeFrozen({
    freeze: freezePath,
    repo: repoArg,
    extracted: resolve(target),
    expectBuild: expectBuild || null,
    expectConfig,
    gate,
  })
  checks.push(...frozen.checks)

  // 2) 包内模块确实出现在 resources/native-screenshare（可被 Electron extraResources 加载）
  const rel = 'resources/native-screenshare/native_screenshare.win32-x64-msvc.node'
  const packaged = join(resolve(target), rel)
  add('package.module.present', existsSync(packaged) ? 'PASS' : 'FAIL', rel, existsSync(packaged) ? 'present' : 'missing')

  // 3) 可选：app.asar 内不应再有同名 native 模块副本
  try {
    const { createRequire } = await import('node:module')
    const req = createRequire(import.meta.url)
    let asar = null
    for (const c of [
      join(root, 'node_modules/@electron/asar'),
      'C:/RiceTalk/tmp/audio-harness/client/node_modules/@electron/asar',
    ]) {
      try {
        asar = req(c)
        break
      } catch {
        /* 继续尝试下一个候选 */
      }
    }
    const asarFile = join(resolve(target), 'resources/app.asar')
    if (!asar) {
      add('package.asar.duplicate-check', 'INFO', 'n/a', 'skipped', '@electron/asar 不可用，跳过 asar 内重复模块检查')
    } else if (!existsSync(asarFile)) {
      add('package.asar.duplicate-check', 'INFO', 'n/a', 'no app.asar', asarFile)
    } else {
      const files = asar.listPackage(asarFile).map((f) => String(f).replace(/\\\\/g, '/'))
      const dup = files.filter((f) => /native_screenshare\.win32-x64-msvc\.node$/.test(f))
      add(
        'package.asar.duplicate-check',
        dup.length === 0 ? 'PASS' : 'FAIL',
        '0 duplicate native module in app.asar',
        dup.length === 0 ? 'none' : dup.join(', '),
      )
    }
  } catch (e) {
    add('package.asar.duplicate-check', 'INFO', 'n/a', 'skipped', String(e.message).slice(0, 160))
  }
} finally {
  if (work && !keepWork) rmSync(work, { recursive: true, force: true })
}

finish()

/** 在解包目录中查找 electron-builder 内层应用归档（portable/nsis 的 app-*.7z）。 */
function findAppArchive(dir) {
  for (const root of [dir, join(dir, '$PLUGINSDIR')]) {
    if (!existsSync(root)) continue
    for (const name of readdirSync(root)) {
      if (/^app-.*\.7z$/i.test(name)) return join(root, name)
    }
  }
  return null
}
