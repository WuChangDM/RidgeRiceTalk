# ridgericetalk-win — Windows 桌面客户端

> RidgeRiceTalk 的 Windows 桌面客户端子仓库，基于 Electron + React 19，含原生音频处理（Rust + speexdsp）。

本 README 描述本仓库的目录结构与模块职责。完整 Agent 行为规范见 [../AGENTS.md](file:///c:/RICETALK/AGENTS.md)，项目总览见 [../README.md](file:///c:/RICETALK/README.md)。

## 仓库职责定位

- Electron 35 桌面客户端，接入真实 store/api/preload 桥接
- 渲染进程基于 React 19 + Vite + Zustand 5，UI 视觉源自 `web-win/` 原型；曾与网页版 `web/voice` 对齐（网页版 voice 已于 2026-09-09 归档，不再参与同步）
- 原生音频处理模块（Rust + speexdsp），通过 N-API 暴露给 Node/Electron
- 集成 WireGuard 虚拟网络（调用 `wireguard.exe`/`wintun.dll`）
- 内置更新提示（1.9.0 起**关闭自动更新通道**：无发布源、不自动下载，仅提示手动获取新版便携包）

## 用户数据与绿色版

- **安装版 / 开发模式**：数据在 Electron 默认目录 `%APPDATA%
idgericetalk-win`（`servers.json`、`credentials.json`、`window-state.json`、缓存等）。
- **便携版（`*-portable.exe`）**：数据在 **exe 同级 `data/` 目录**（实现 `src/main/portableData.ts`，`main.ts` 启动早期 `app.setPath` 生效）。
  - 目录判定：`RRT_USER_DATA_DIR` 显式指定 > exe 同级 `data/` > 默认目录；候选目录先做**可写探针**，不可写自动回退并在 `portable-mode.log` 记原因，启动不受影响。
  - 首次便携启动自动从旧 `%APPDATA%
idgericetalk-win` 迁移 `servers.json`/`credentials.json`/`window-state.json`（目标已有数据则跳过，不覆盖）。
  - `data/.portable` 记录版本与创建时间；整个客户端目录可直接拷贝/放 U 盘使用。
- 参考实现思路：[PCL2](https://github.com/Meloong-Git/PCL) 启动器的「exe 同级目录 + 可写校验」。

## 常见问题（FAQ）

### 提示「原生音频不可用」或「EasyTier 组件缺失」（多为安全软件拦截）

这两条提示表示**运行期包内文件不存在或不可读**，不是打包漏文件（常见原因：安全软件删除/隔离 `%TEMP%` 下未签名二进制、portable 自解压不完整、老系统缺 UCRT）。按顺序排查：

1. **改用 zip 绿色包**：`RidgeRiceTalk-<版本>-win64.zip` 解压到固定目录（如 `D:\RiceTalk`）后运行，避免 portable 在 `%TEMP%` 释放并执行未签名文件。
2. **杀软恢复并加白**：在安全软件「隔离区/保护记录」中恢复 `easytier-core.exe`（约 22 MB）与 `resources/audio-processor/index.node`，把整个解压目录加入白名单/信任目录。
3. **运行诊断脚本**：仓库路径 `tests/deploy-window/greenpkg-runtime-20261101/diagnose-greenpkg.ps1`，右键「使用 PowerShell 运行」或执行 `powershell -ExecutionPolicy Bypass -File .\diagnose-greenpkg.ps1`；结果写到桌面 `diagnose-greenpkg-<时间>.txt`，出现 `[MISSING]` 即确认为被删除/隔离。
4. **导出诊断包反馈**：客户端 **设置 → 关于 → 「导出诊断包」**；虚拟网络面板另有「复制诊断信息」。连同第 3 步的 txt 一起反馈。

### 首次使用虚拟局域网时 UAC 弹窗

EasyTier 以管理员权限启动，**首次组网请在 UAC 弹窗点「是」**；点「否」或被组策略禁止提权时组网不可用（属环境限制）。若长期被组策略限制，需管理员调整策略或改用其他网络方案。

## 目录结构

```
ridgericetalk-win/
├── src/                           # 源码主目录
│   ├── main/                      # Electron 主进程（详见下文）
│   ├── preload/                   # 预加载脚本（详见下文）
│   ├── renderer/                  # 渲染进程 React 应用（详见下文）
│   ├── audio-processor/           # Rust + speexdsp 原生音频处理（详见下文）
│   └── shared/                    # 跨端共享代码同步产物（详见下文，禁止手改）
├── build/                         # 构建辅助资源（generate_tray_icon.ps1、托盘图标 PNG）
├── dist/                          # Vite 渲染进程构建产物（index.html、assets/）
├── dist-electron/                 # Electron 编译产物（main/main.js、preload/preload.js）
├── docs/                          # 仓库级文档
│   └── CHANGELOG.md               # 本仓库变更日志
├── e2e/                           # Playwright 端到端测试用例
├── playwright-report/             # Playwright 测试报告
├── release/                       # 正式打包产物（win-unpacked/、Setup.exe、portable.exe）
├── release-dev/                   # 开发快速验证产物（unpacked 目录，gitignore 排除）
├── resources/                     # 打包资源（wireguard/README.md）
├── scripts/                       # 同步脚本（详见下文）
├── package.json                   # 项目配置（依赖、scripts）
├── package-lock.json              # npm 依赖锁
├── electron-builder.json          # electron-builder 正式打包配置
├── electron-builder.dev.json      # electron-builder 开发快速验证配置
├── playwright.config.ts           # Playwright 测试配置
└── index.html                     # Vite 渲染进程 HTML 入口
```

### `src/main/` — Electron 主进程

| 文件 | 职责 |
|------|------|
| `main.ts` | 主进程入口，创建 BrowserWindow、管理窗口生命周期、系统托盘、CDP 远程调试端口（`RRT_DEBUG_PORT`） |
| `wireguard.ts` | WireGuard 虚拟网络原生集成（调用 `wireguard.exe`/`wintun.dll`） |
| `easytier-join-verify.ts` | EasyTier 连接验证状态机（NJ-34）：可注入时钟的纯函数，连接超时回滚 + 日志尾部真实失败原因提炼（集成侧在 `easytier.ts` joinNetwork） |
| `origin-rewrite.ts` | 请求源重写逻辑（拦截/改写请求 origin） |
| `url-resolve.ts` | URL 解析工具（服务端地址归一化、相对路径解析） |
| `main.js` / `main.d.ts` | `main.ts` 编译产物及类型声明 |
| `wireguard.js` / `wireguard.d.ts` | `wireguard.ts` 编译产物及类型声明 |

### `src/preload/` — 预加载脚本

| 文件 | 职责 |
|------|------|
| `preload.ts` | 预加载脚本主体，通过 `contextBridge` 向渲染进程暴露 `window.electronAPI`（窗口控制、文件、托盘等） |
| `native-audio-loader.ts` | 原生音频处理器加载器，加载 `audio-processor` 编译的 Rust 模块并暴露给渲染进程使用 |
| `preload.js` / `preload.d.ts` | `preload.ts` 编译产物及类型声明 |

### `src/renderer/` — 渲染进程（React 19）

```
renderer/
├── App.tsx                        # 应用根组件，负责路由切换、监听 rrt:auth-expired 全局事件触发登出跳转
├── main.tsx                       # React 应用入口（createRoot 挂载）
├── index.css                      # 全局样式基础
├── styles.css                     # 主样式表（从 web-win 同步的 UI 视觉）
├── electron.d.ts                  # window.electronAPI 类型声明
├── components/                    # 功能面板组件（横切复用，详见下文）
├── pages/                         # 页面级组件（按路由/屏幕分层，详见下文）
├── stores/                        # Zustand 状态管理（按领域拆分，详见下文）
└── lib/                           # 渲染进程工具库
```

#### `src/renderer/components/` 组件列表

| 组件 | 职责 |
|------|------|
| `TitleBar.tsx` | 自定义标题栏（无边框窗口顶部） |
| `LoadingScreen.tsx` | 加载中过渡屏 |
| `ServerSelectScreen.tsx` | 服务器选择屏（登录前选择目标服务端） |
| `UpdateNotification.tsx` | 应用更新提示（本地版本比对，提示手动下载；不自动更新） |
| `DmPanel.tsx` | 私信抽屉（会话列表/消息流/输入框，Enter 发送） |
| `NotificationCenter.tsx` | 通知中心抽屉（分页加载、单条/全部已读） |
| `MediaLightbox.tsx` | 图片/视频灯箱 |
| `SearchPopover.tsx` | 聊天搜索弹层 |
| `BotsPanel.tsx` | 机器人面板（网易云音乐 bot、TTS 等） |
| `CloudFilesPanel.tsx` | 云文件面板 |
| `SharedDocsPanel.tsx` | 共享文档面板 |
| `SchedulePanel.tsx` | 日程管理面板 |
| `WhiteboardPanel.tsx` | 白板协作面板 |
| `MinigamesPanel.tsx` | 小游戏聚合面板（承载 games/ 子组件） |
| `RemoteAssistPanel.tsx` | 远程协助面板 |
| `VirtualNetPanel.tsx` | 虚拟网络面板（EasyTier 组网：连接状态机、失败原因透传与看门狗回滚、链路质量与节点表） |
| `ScreenSharePicker.tsx` | 屏幕共享源选择器 |
| `games/ChessLocalGame.tsx` | 本地国际象棋 |
| `games/GomokuGame.tsx` | 五子棋 |
| `games/Game2048.tsx` | 2048 |
| `games/TicTacToeLocal.tsx` | 本地井字棋 |
| `games/TicTacToeOnline.tsx` | 在线井字棋 |
| `games/XiangqiGame.tsx` | 中国象棋（联机/本地，含悔棋/求和/认输） |
| `games/RiichiMahjongGame.tsx` | 日本麻将（4 人东风战，结算面板） |
| `games/DoudizhuGame.tsx` | 斗地主 |
| `games/LudoGame.tsx` | 飞行棋 |
| `games/LeaderboardPanel.tsx` | 小游戏排行榜 |
| `games/GameAudioSettingsPanel.tsx` | 游戏音效设置 |

#### `src/renderer/pages/` 页面列表

```
pages/
├── Auth/
│   └── AuthScreen.tsx             # 登录/注册屏幕
└── MainLayout/
    ├── MainLayout.tsx             # 主布局容器（组合 Sidebar/ChannelPanel/FeaturePanel/VoiceRoom）
    ├── SettingsModal.tsx          # 设置弹窗
    ├── ChannelPanel/
    │   └── ChannelPanel.tsx       # 频道列表面板（中间栏）
    ├── FeaturePanel/
    │   └── FeaturePanel.tsx       # 功能面板（右侧主区域，承载各功能模块）
    ├── Sidebar/
    │   └── Sidebar.tsx            # 服务器/频道侧边导航（左栏）
    └── VoiceRoom/
        └── VoiceRoom.tsx          # 语音房间（livekit-client 接入）
```

#### `src/renderer/stores/` 状态管理（Zustand）

| 文件 | 职责 |
|------|------|
| `index.ts` | store 聚合导出 |
| `types.ts` | store 共享类型 |
| `auth/authStore.ts` | 认证状态（登录/登出、token） |
| `server/serverStore.ts` | 服务器列表与当前选中服务器 |
| `channel/channelStore.ts` | 频道列表与当前频道 |
| `message/messageStore.ts` | 消息列表与发送 |
| `voice/voiceStore.ts` | 语音房间状态（livekit 连接、麦克风/静音） |
| `presence/presenceStore.ts` | 在线状态 |
| `bot/botStore.ts` | 机器人状态 |
| `minigame/minigameStore.ts` | 小游戏状态 |
| `ui/uiStore.ts` | UI 状态（当前功能模块、模态框等） |

### `src/audio-processor/` — Rust 原生音频处理

Rust + speexdsp 实现的原生音频处理模块，通过 N-API 暴露给 Node/Electron：

| 条目 | 说明 |
|------|------|
| `Cargo.toml` | Rust 包配置（speexdsp-sys、napi 等依赖） |
| `Cargo.lock` | Rust 依赖锁 |
| `build.rs` | 构建脚本（speexdsp C 库编译绑定） |
| `src/lib.rs` | N-API 导出入口，将 Rust 函数暴露为 Node 原生模块 |
| `src/speex_pp.rs` | speexdsp 预处理封装（降噪、回声消除、AGC 等） |
| `target/` | Rust 构建缓存（debug/release，可忽略） |

渲染进程通过 `renderer/lib/nativeAudioProcessor.ts` 调用，并由 `preload/native-audio-loader.ts` 加载。

### `src/shared/` — 跨端共享代码同步产物

| 文件 | 职责 |
|------|------|
| `api-core.ts` | API 请求核心（fetch 封装、token 刷新、`notifyAuthExpired()` 派发 `rrt:auth-expired` 事件） |
| `types.ts` | 跨端共享类型定义 |
| `errors.ts` | 统一错误类型 |
| `useModalFocus.ts` | 模态框焦点管理 Hook |

**重要约束**：`src/shared/` 是从 `../web/shared/` 同步过来的**构建产物**，**禁止直接修改**。修改流程见 [../AGENTS.md → 跨端共享代码同步](file:///c:/RICETALK/AGENTS.md#跨端共享代码同步ridgericetalk-win)。CI 通过 `shared-consistency` job 校验一致性。

### `scripts/` — 同步脚本

| 脚本 | 职责 |
|------|------|
| `sync-from-web-win.sh` | 从 `web-win/` 单向同步 UI 组件（`components/*.tsx`、`styles.css`）到 `src/renderer/`，同步前打印 diff 预览并等待人工确认 |
| `sync-shared.mjs` | 从 `../web/shared/` 单向复制 `api-core.ts`、`types.ts`、`errors.ts`、`useModalFocus.ts` 到 `src/shared/`（由 `npm run sync:shared` 调用；不再追加桌面端补丁） |

## 本地开发流程

### 环境要求

- Node.js（推荐 LTS）
- Rust 工具链（用于 audio-processor 编译）
- Windows SDK（WireGuard 集成需要）

### 常用命令

| 用途 | 命令 |
|------|------|
| 安装依赖 | `npm install` |
| 开发服务 | `npm run dev`（Vite，renderer 热更新） |
| 结束残留进程 | `npm run kill:app`（强制关闭所有 `RidgeRiceTalk.exe`） |
| 清理构建产物 | `npm run clean`（删除 `release/`、`release-dev/`、`dist/`、`dist-electron/`） |
| 同步 shared | `npm run sync:shared`（从 `../web/shared/` 同步） |
| 快速验证构建（unpacked） | `npm run build:dir`（输出到 `release-dev/`，不打 exe/installer） |
| 构建完整发布包 | `npm run build`（清理后构建 nsis + portable，输出到 `release/`） |
| 构建 portable 包 | `npm run build:portable`（输出到 `release/`） |
| 构建 nsis 安装包 | `npm run build:nsis`（输出到 `release/`） |
| 预览构建 | `npm run preview` |
| 单元测试 | `npm run test`（Vitest） |
| 测试覆盖率 | `npm run test:coverage` |
| E2E 测试 | `npm run e2e`（Playwright electron 项目） |
| E2E 测试 UI | `npm run test:e2e:ui` |
| **提交前验证（AGENTS.md 规定）** | `npx tsc --noEmit` |

### 主要依赖

- **运行时**：electron-updater ^6.3.9、immer ^11.1.8、livekit-client ^2.19.0、lucide-react ^0.460.0、react ^19.0.0、react-dom ^19.0.0、react-router-dom ^7.16.0、zustand ^5.0.13
- **开发时**：@playwright/test ^1.60.0、@rollup/plugin-alias ^6.0.0、@testing-library/*、@types/react ^19.0.0、@vitejs/plugin-react ^4.3.0、@vitest/coverage-v8 ^4.1.7、@vitest/ui ^4.1.7、electron ^35.0.0、electron-builder ^25.0.0

### 入口

`package.json` 的 `"main": "dist-electron/main/main.js"` 指向 Electron 主进程入口。

## 与其他仓库的依赖关系

### 1. UI 设计原型同步（web-win → ridgericetalk-win）

- **上游**：`web-win/`（设计原型环境，Mock 数据，端口 5175）
- **下游**：本仓库 `src/renderer/components/*.tsx`、`src/renderer/styles.css`
- **同步脚本**：`scripts/sync-from-web-win.sh`（显示 diff 预览 → 等待人工确认 → 单向覆盖）
- **同步后必须手动适配**：替换 Mock 数据为 `@stores/*`、替换 Mock API 为 `@shared/api-core`、替换 Mock `electronAPI` 为真实 `window.electronAPI`，然后执行 `npm run build && npx tsc --noEmit` 验证
- **不同步内容**：`types.ts`（本仓库用 `@shared/types`）、`App.tsx`/`main.tsx`（入口不同）、Mock 数据常量

详见 [../AGENTS.md → web-win 设计原型同步脚本](file:///c:/RICETALK/AGENTS.md#web-win-设计原型同步脚本ridgericetalk-win)。

### 2. 跨端共享代码同步（web/shared → ridgericetalk-win/src/shared）

- **上游**：`web/shared/`（源码：`api-core.ts`、`types.ts`、`errors.ts`、`useModalFocus.ts`）
- **下游**：本仓库 `src/shared/`（构建产物，禁止手改）
- **同步脚本**：`scripts/sync-shared.mjs`（由 `npm run sync:shared` 调用，也被 `npm run build` 自动前置调用）

详见 [../AGENTS.md → 跨端共享代码同步](file:///c:/RICETALK/AGENTS.md#跨端共享代码同步ridgericetalk-win)。

## 变更日志

详见 [docs/CHANGELOG.md](file:///c:/RICETALK/ridgericetalk-win/docs/CHANGELOG.md)。

## 相关文档

- Windows 客户端 UI 详细设计：`../文档/02-UI设计/Windows客户端/Windows客户端UI详细设计文档.md`
- Windows 客户端开发：`../文档/04-客户端开发/`
- Web 端 UI 设计（视觉共享）：`../文档/02-UI设计/Web端/Web端 UI 设计文档 - Voice.md`

## License

MIT
