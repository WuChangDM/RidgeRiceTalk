// Z: 网络盘（\\Dx4600pro-fb7d\磁盘d → Z:）上 vite dev 的 resolve 崩溃规避（K-P3A-07 家族）
//
// 根因（2026-12-03 实证，probe13-37）：vite 的 optimizeSafeRealPathSync 异步执行
// `exec('net use')` 探测网络盘映射，随后把 safeRealpathSync 切换为 windowsMappedRealpathSync
// （→ fs.realpathSync.native）。问题链：
//   1. `net use` 输出是 GBK（OEM 代码页 936），共享名「磁盘d」被 node 按 UTF-8 解码成
//      mojibake（U+FFFD 串），windowsNetworkMap 的键是坏键；
//   2. fs.realpathSync.native('Z:/…') 返回真实 UNC `\\Dx4600pro-fb7d\磁盘d\…`（合法），
//      mojibake 键不命中 → replace 无操作 → UNC 泄漏进解析链；
//   3. UNC 路径在后续某环节前缀塌缩成单反斜杠 `\Dx4600pro-fb7d\…` → ENOENT →
//      resolvePackageEntry 全部 entry 尝试失败 →
//      "Failed to resolve entry for package react"。
//   （probe28 fs 打点实录：statSync `\Dx4600pro-fb7d\磁盘d\...\index.js` → undef）
//
// 修复思路（不动 vite 本体）：import vite 之前 patch fs.realpathSync.native——
// 输入是盘符路径而输出是 UNC 时，把返回值换回等效盘符绝对路径。这样
// windowsMappedRealpathSync 拿到的 realPath 不以 `\\` 开头 → 不查 networkMap →
// 全程盘符路径，与 vite 在本地盘的行为一致。probe37 验证：react / react-dom/client
// 两条失败解析全部恢复。
//
// 仅 Z:（网络盘）开发环境需要；本地 C: 盘上 realpathSync.native 输入输出同形，patch 恒不命中。

import fs from 'node:fs'
import path from 'node:path'

const origNative = fs.realpathSync.native.bind(fs)
fs.realpathSync.native = function (p, ...a) {
  const r = origNative(p, ...a)
  if (typeof r === 'string' && r.startsWith('\\\\') && /^[A-Za-z]:[\\/]/.test(String(p))) {
    return path.win32.resolve(String(p))
  }
  return r
}

process.env.VITE_uncPatch = '1'

// 转交 vite CLI（bin 子路径不在 exports 白名单里，绕过解析直接拼路径）
const createRequire = (await import('node:module')).createRequire
const { pathToFileURL } = await import('node:url')
const req = createRequire(pathToFileURL(import.meta.url).href) // 以本模块位置解析 vite
const viteDir = path.dirname(req.resolve('vite/package.json'))
await import(pathToFileURL(path.join(viteDir, 'bin', 'vite.js')).href)
