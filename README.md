# RidgeRiceTalk

自托管的团队语音与协作平台：语音频道、屏幕共享、文字/私信、云文件、共享文档、日程、小游戏、虚拟局域网与远程协助，全部跑在你自己的服务器上。

- 官网/源码：<https://github.com/WuChangDM/RidgeRiceTalk>
- 客户端下载：<https://github.com/WuChangDM/RidgeRiceTalk/releases>
- 许可：**AGPL-3.0**（见 [LICENSE](LICENSE)）

## 仓库结构

```
client/    Windows 桌面客户端（Electron + React + Rust 原生音频/屏幕共享）
web/shared/ 跨端共享源（client/src/shared 由它同步）
server/    Go 服务端（REST/WS + LiveKit 语音 + 网易云 API + TTS + 部署脚本）
```

| 目录 | 说明 |
|---|---|
| `client/src/main` | Electron 主进程、原生模块加载、EasyTier/WireGuard、更新检查 |
| `client/src/renderer` | React 界面（语音房间、聊天、设置、功能面板） |
| `client/native-screenshare` | Rust 原生模块：NAE 音频引擎、屏幕共享编解码 |
| `server/server` | Go 源码（internal/、cmd/、middleware/、migrations/） |
| `server/services/netease-api` | 网易云音乐 API 服务（Node） |
| `server/livekit` | LiveKit 配置与内置二进制 |
| `server/install.sh` | 服务端一键部署入口 |

## 快速开始

### 服务端（Linux）

```bash
git clone https://github.com/WuChangDM/RidgeRiceTalk.git
cd RidgeRiceTalk/server
sudo bash install.sh
```

首次运行会生成 `server/.env.production`、初始化数据库并启动服务；管理后台 `http://<服务器>:9090/admin`，客户端连接 `http://<服务器>:8080`。需要放行的端口：

| 端口 | 用途 |
|---|---|
| 8080/tcp | API（客户端连接） |
| 9090/tcp | 管理后台 |
| 7880/tcp | LiveKit 信令 |
| 7881/tcp | LiveKit TCP 回退 |
| 7882/udp | LiveKit 媒体（**云防火墙需单独放行 UDP**） |
| 5007/udp | EasyTier 虚拟局域网（可选） |

离线安装包（含 TTS 模型、内置二进制、网易云依赖）见 Releases。

### 客户端（Windows）

从 Releases 下载 `RidgeRiceTalk-<版本>-portable.exe` 直接运行（绿色版，免安装）。

从源码构建（需 Node 18+、Rust MSVC 工具链）：

```bash
cd client
npm ci
npm run build:portable   # 产物在 release/<版本>/
```

## 版本与发布

- 开发版本：客户端 `client/package.json`（2.4.x）、服务端 `server/core/version/version.go`（0.4.x）
- 正式发布版本：仓库根 `official-version.json`（1.0.0 起），仅正式出包使用
- 正式版只在维护者确认后打 tag 并发布到 GitHub Releases；日常提交不产生正式版

## 更新

客户端启动时会检查本仓库的最新 Release；发现新版本会在右下角提示并给出下载页（绿色版不自动安装，下载后覆盖即可）。

## 已知限制

- **未签名**：Windows 首次运行可能弹出 SmartScreen 提示，请选择「更多信息 → 仍要运行」；请用 Releases 提供的 sha256 校验文件完整性。
- 客户端目前仅支持 Windows。
- 语音需要可用的麦克风设备；虚拟音频设备可能导致采集不可用。
- 音乐机器人的网易云功能需要服务端安装 Node 并启动 netease-api（一键部署/离线包已包含）。

## 参与贡献

见 [server/CONTRIBUTING.md](server/CONTRIBUTING.md)。安全问题请通过 GitHub Security Advisories 私下报告，不要公开提交 issue。
