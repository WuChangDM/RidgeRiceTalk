# 第三方组件声明（RiceTalk-Desktop）

本仓库（`RiceTalk-Desktop`）自有代码以 [AGPL-3.0](./LICENSE) 授权。仓库内捆绑/分发或通过依赖引入的第三方组件保留其各自的版权与许可证，声明如下。

## 仓库内捆绑的第三方组件

| 组件 | 目录 | 许可证 | 版权 / 来源 |
|------|------|--------|-------------|
| EasyTier 组网核心 | `resources/easytier/` | LGPL-3.0 | EasyTier 项目（<https://github.com/EasyTier/EasyTier>） |
| FFmpeg 运行时库（Windows DLL） | `native-screenshare/*.dll` | 见下方说明 | FFmpeg 项目 |

### EasyTier（`resources/easytier/`）

- 许可证：LGPL-3.0（原文见 `resources/easytier/LICENSE.txt`）
- 用途：虚拟局域网（P2P 组网）核心组件 `easytier-core.exe` 及其依赖驱动（`wintun.dll`、`WinDivert64.sys`、`Packet.dll`）。
- 说明：EasyTier 的 `easytier-core.exe` 以独立进程方式随客户端分发，由客户端进程按需启动/停止。

### FFmpeg 运行时库（`native-screenshare/`）

- 目录下 `avcodec-62.dll`、`avformat-62.dll`、`avfilter-11.dll`、`avutil-60.dll`、`swscale-9.dll`、`swresample-6.dll`、`avdevice-62.dll` 为 FFmpeg 的 Windows 运行时库。
- 许可证：FFmpeg 同时提供 LGPL/GPL 两种构建选项；此处随模块分发的 DLL 依据其构建配置对应 LGPL-2.1+ 或 GPL（请以二进制实际附带的许可信息为准）。若需以闭源/商业方式重新分发，请自行选用符合授权要求的 FFmpeg 构建。
- 用途：屏幕共享原生模块（`native-screenshare/`）的 H.264 编码（自研 Rust 封装，通过 `ffmpeg-sys-next` 绑定调用）。

### 国际象棋棋子与游戏音效（`src/renderer/assets/`）

- `src/renderer/assets/pieces/chess/*`：国际象棋棋子图标，本项目**自绘原创**，以 CC0 1.0（公有领域贡献）随源码分发；自 1.9.5 起**不再包含** Colin M.L. Burnett 的 CC BY-SA 3.0 棋子素材，相应 `LICENSE-cburnett.md` 已移除。
- `src/renderer/assets/sounds/*`：游戏/房间事件音效，随源码分发用于本客户端内置播放。

## 依赖库（通过包管理器引入）

本仓库使用 npm 与 Cargo 管理依赖。第三方依赖按各自许可证授权，常见包括：

- **Electron**（Apache-2.0）、Chromium/Node.js 运行时
- **React / ReactDOM**（MIT）、Zustand、Vite、TypeScript 等前端/构建工具链（MIT/Apache-2.0）
- **livekit-client**（Apache-2.0）
- Rust：`ffmpeg-sys-next`、`napi` 生态等

完整依赖及其许可证请见：

- `package.json` / `package-lock.json`（npm 依赖）
- `native-screenshare/Cargo.lock`（原生模块 Cargo 依赖）
- `src/audio-processor/`（若构建，见其 `Cargo.toml`/`Cargo.lock`）

## 合规说明

- 通过包管理器安装的依赖，其许可证文本通常随对应包分发于 `node_modules/`、`~/.cargo/registry/` 等位置，亦可在各包官方仓库查阅。
- 本仓库自有代码与第三方组件的许可证互不影响；对第三方组件的使用/修改/再分发仍需遵守其各自的许可证条款。
