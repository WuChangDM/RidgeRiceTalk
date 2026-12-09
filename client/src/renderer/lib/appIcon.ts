// 应用图标统一出口（1.9.5：用户要求改用托盘图标作为软件图标）。
//
// 设计真源（2026-12-03 重设计）：黑底（--bg-primary #0e1013）+ 灰色山脊线（--text-secondary #8d9991）。
//   - `build/icon-256.png`（256×256，主图）：登录页 / 关于页 / 服务器选择页等 ≥24px 的展示位，
//     也是 electron-builder 的 win.icon（exe / 安装包 / 任务栏快捷方式图标）；
//   - `build/tray-icon.png`（32×32，由 tray-icon-32.png 复制）：系统托盘、标题栏左上角 16px 展示位。
// 两张图来自同一套矢量（build/icons/tray/tray-icon.svg 与 build/generate_tray_icon.ps1），视觉一致。
//
// 打包时 electron-builder 的 extraResources 会把这些文件复制到 `resources/icons/`
// （见 electron-builder.json），主进程窗口图标取 256 档，托盘取 32 档。
// 渲染层通过 Vite 资源导入拿到带 hash 的 URL，保证 dev / 打包后都能取到同一张图——
// 不要改成运行时拼字符串路径（`<img src="./build/...">`），打包后文件不在同一目录会 404。
import appIconUrl from '../../../build/tray-icon.png?url'
import appIconLargeUrl from '../../../build/icon-256.png?url'

/** 小尺寸展示用图标 URL（标题栏左上角 16px 等；对应系统托盘同一张 32px 图）。 */
export const APP_ICON_URL: string = appIconUrl

/** 大尺寸展示用图标 URL（登录页 / 关于页 / 服务器选择页等，256×256 高清）。 */
export const APP_ICON_LARGE_URL: string = appIconLargeUrl
