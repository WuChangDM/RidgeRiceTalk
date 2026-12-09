/**
 * B1 验证脚本：在 Electron（Node 环境）中加载 native_screenshare .node，
 * 调用 moduleVersion/probeEncoderBackends/selfCheck 并输出结果。
 * 用法：electron scripts/smoke-native-screenshare.js
 */
const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')

const candidates = [
  path.join(__dirname, '..', 'native-screenshare', 'native_screenshare.win32-x64-msvc.node'),
]
if (process.resourcesPath) {
  candidates.push(path.join(process.resourcesPath, 'native-screenshare', 'native_screenshare.win32-x64-msvc.node'))
}

let resolved = null
for (const p of candidates) {
  if (fs.existsSync(p)) { resolved = p; break }
}
if (!resolved) {
  console.error('SMOKE_FAIL: .node not found in', candidates)
  process.exit(1)
}

const sha256 = crypto.createHash('sha256').update(fs.readFileSync(resolved)).digest('hex')
console.log('SMOKE_MODULE_PATH:', resolved)
console.log('SMOKE_MODULE_SHA256:', sha256)

const mod = require(resolved)
console.log('SMOKE_VERSION:', mod.moduleVersion())
console.log('SMOKE_ENCODERS:', JSON.stringify(mod.probeEncoderBackends()))
console.log('SMOKE_SELF_CHECK:', mod.selfCheck())

if (mod.selfCheck() !== true) {
  console.error('SMOKE_FAIL: selfCheck returned false')
  process.exit(1)
}
console.log('SMOKE_OK')
process.exit(0)
