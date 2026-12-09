/**
 * 托盘图标生成脚本（2026-12-03 重设计：单一状态，主界面深色底 + 灰绿山脊线）
 *
 * 职责：
 *   1. 把 build/icons/tray/tray-icon.svg 渲染为 PNG 四档（16/20/24/32px），输出到同目录（dark 套）；
 *   2. 把 build/icons/tray/tray-icon-light.svg 渲染为 PNG 四档（light 套）；
 *   3. 兼容旧引用：把 tray-icon-32.png 复制为 build/tray-icon.png（main.ts 历史加载路径 / electron-builder extraResources 不破坏）。
 *
 * 用法：npm run gen:tray（或 node scripts/gen-tray-icons.mjs）
 *
 * 依赖：@resvg/resvg-js（MIT/Apache 双许可，napi 预编译二进制，无原生编译）
 */
import { Resvg } from '@resvg/resvg-js'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const _dirname = path.dirname(fileURLToPath(import.meta.url))
const TRAY_DIR = path.resolve(_dirname, '../build/icons/tray')

// 渲染尺寸档位：16 为主显示尺寸，20/24/32 供系统 DPI 缩放选择（Windows 托盘取最接近档）
const SIZES = [16, 20, 24, 32]

/** 把 SVG 文本渲染为指定宽高的 PNG 并写盘 */
function renderPng(svgText, size, outFile) {
  const resvg = new Resvg(svgText, {
    fitTo: { mode: 'width', value: size },
    // 托盘图标透明背景（SVG 自带圆角底，四周留透明）
    background: 'rgba(0,0,0,0)',
  })
  const png = resvg.render().asPng()
  fs.writeFileSync(outFile, png)
  return png.length
}

function main() {
  if (!fs.existsSync(TRAY_DIR)) {
    console.error(`[gen-tray] 目录不存在: ${TRAY_DIR}`)
    process.exit(1)
  }

  let produced = []

  // Dark 套：tray-icon-<size>.png
  const darkSvgPath = path.join(TRAY_DIR, 'tray-icon.svg')
  if (!fs.existsSync(darkSvgPath)) {
    console.error(`[gen-tray] 缺少 ${darkSvgPath}`)
    process.exit(1)
  }
  const darkSvg = fs.readFileSync(darkSvgPath, 'utf-8')
  for (const size of SIZES) {
    const out = path.join(TRAY_DIR, `tray-icon-${size}.png`)
    const bytes = renderPng(darkSvg, size, out)
    produced.push(`tray-icon-${size}.png (${bytes} B)`)
  }

  // Light 套：tray-icon-light-<size>.png
  const lightSvgPath = path.join(TRAY_DIR, 'tray-icon-light.svg')
  if (!fs.existsSync(lightSvgPath)) {
    console.error(`[gen-tray] 缺少 ${lightSvgPath}`)
    process.exit(1)
  }
  const lightSvg = fs.readFileSync(lightSvgPath, 'utf-8')
  for (const size of SIZES) {
    const out = path.join(TRAY_DIR, `tray-icon-light-${size}.png`)
    const bytes = renderPng(lightSvg, size, out)
    produced.push(`tray-icon-light-${size}.png (${bytes} B)`)
  }

  // 兼容旧引用：tray-icon-32px → build/tray-icon.png（历史打包/加载路径不变）
  const icon32 = path.join(TRAY_DIR, 'tray-icon-32.png')
  const legacy = path.resolve(_dirname, '../build/tray-icon.png')
  if (fs.existsSync(icon32)) {
    fs.copyFileSync(icon32, legacy)
    produced.push(`build/tray-icon.png (= tray-icon-32.png)`)
  } else {
    console.warn('[gen-tray] 未找到 tray-icon-32.png，跳过 tray-icon.png 回写')
  }

  console.log(`[gen-tray] 产出 ${produced.length} 个文件:`)
  for (const f of produced) console.log('  - ' + f)
}

main()
