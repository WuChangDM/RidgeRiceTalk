// 构建发布脚本：按 package.json 版本号将产物输出到 release/<version>/ 目录
// 用法：node scripts/build-release.mjs [target] [--official]
//   target 可选：portable | nsis | 不传则按 electron-builder.json 配置构建全部目标
//   --official：使用 official-version.json 的正式版本号构建（与内部开发版本分离；
//               构建期间临时改写 package.json，结束后恢复，开发树版本不变）
import { execSync } from 'child_process'
import { readFileSync, writeFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const pkgPath = join(root, 'package.json')
const pkgRaw = readFileSync(pkgPath, 'utf-8')
const pkg = JSON.parse(pkgRaw)

const args = process.argv.slice(2)
const official = args.includes('--official')
const target = args.find((a) => !a.startsWith('--'))
const targetFlag = target ? ` --win ${target}` : ''

let version = pkg.version
if (official) {
  const officialFile = join(root, 'official-version.json')
  const officialJson = JSON.parse(readFileSync(officialFile, 'utf-8'))
  version = String(officialJson.version || '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    console.error(`[build-release] official-version.json 版本号无效: ${version}`)
    process.exit(1)
  }
}
const outputDir = `release/${version}`

console.log(`\n📦 构建 RidgeRiceTalk v${version}${official ? '（正式发布构建）' : '（开发构建）'}`)
console.log(`   输出目录: ${outputDir}\n`)

try {
  if (official) {
    // 临时把正式版本号写入 package.json：electron-builder 的产物命名/app 版本都读它
    writeFileSync(pkgPath, JSON.stringify({ ...pkg, version }, null, 2) + '\n')
  }
  execSync(
    `electron-builder --config electron-builder.json --config.directories.output=${outputDir}${targetFlag}`,
    { stdio: 'inherit', cwd: root }
  )
} finally {
  if (official) {
    writeFileSync(pkgPath, pkgRaw)
    console.log(`[build-release] 已恢复开发版本 ${pkg.version}`)
  }
}
