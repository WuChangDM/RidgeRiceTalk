# RidgeRiceTalk

**可自托管的团队语音与协作平台** —— 语音频道、屏幕共享、文字聊天、云文件、共享文档、日程、小游戏、虚拟局域网与远程协助，全部运行在你自己的服务器上。数据不经过任何第三方 SaaS。

[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](LICENSE)
[![Release](https://img.shields.io/badge/release-v1.0.0-green.svg)](https://github.com/WuChangDM/RidgeRiceTalk/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-lightgrey.svg)](#系统要求)
[![Made with](https://img.shields.io/badge/stack-Electron%20%7C%20React%20%7C%20Rust%20%7C%20Go%20%7C%20LiveKit-9cf.svg)](#技术栈)

> 如果你在找 **Discord / TeamSpeak / KOOK 的自托管替代品**，希望语音、屏幕共享、文字和轻量协作在一个应用里完成，并且数据完全归自己掌控，RidgeRiceTalk 就是为此做的。

---

## 目录

- [为什么选择 RidgeRiceTalk](#为什么选择-ridgericetalk)
- [功能](#功能)
- [与同类产品对比](#与同类产品对比)
- [架构与技术栈](#架构与技术栈)
- [仓库结构](#仓库结构)
- [系统要求](#系统要求)
- [服务器规格与带宽要求](#服务器规格与带宽要求)
- [快速开始](#快速开始)
  - [普通用户：下载客户端](#一普通用户下载客户端)
  - [管理员：在线一键部署](#二管理员在线一键部署推荐)
  - [管理员：离线包安装](#三管理员离线包安装无外网环境)
  - [从源码构建](#四从源码构建)
- [首次初始化](#首次初始化)
- [服务端配置](#服务端配置)
- [升级](#升级)
- [常见问题](#常见问题)
- [安全与隐私](#安全与隐私)
- [版本与发布策略](#版本与发布策略)
- [参与贡献](#参与贡献)
- [许可证与致谢](#许可证与致谢)

---

## 为什么选择 RidgeRiceTalk

- **数据主权**：服务端、LiveKit 媒体服务器、网易云 API、TTS 全部部署在你自己的机器上；没有遥测上报，没有第三方云依赖。
- **一体化协作**：语音、屏幕共享、文字/私信、云文件、共享文档、日程、小游戏、虚拟局域网、远程协助，一个客户端全包，不用在多个工具间切换。
- **自研媒体栈**：Rust 原生音频引擎（AEC3 回声消除 / 降噪 / AGC2 自动增益）与原生屏幕共享编码，1080p30 起步，优先硬件编码，低配机器也能软编回退。
- **部署门槛低**：一条命令完成在线部署；同时提供**自包含离线包**（内置 Node、LiveKit、ffmpeg、TTS 模型、网易云依赖、EasyTier），无外网机器也能安装。
- **开源可控**：AGPL-3.0，可自建、修改、二次分发；接口契约（OpenAPI）与数据库迁移随仓库提供。

## 功能

### 语音与媒体

- 🎙️ **语音频道**：48kHz Opus；自研 NAE 音频引擎负责采集、回声消除、降噪、自动增益与扬声器播放
- 🖥️ **屏幕共享**：整屏/窗口；最高 2K/60fps；H.264/VP9，硬件编码优先（QSV/NVENC/AMF），失败自动软编
- 🔊 **音量控制**：全局音量 + 按人音量；静音、拒听、管理员禁言/踢人；说话高亮

### 沟通与协作

- 💬 **文字频道与私信**：@提及、未读计数、系统通知、消息搜索
- 📁 **云文件**：上传、目录、回收站、分享链接（可设密码与有效期）、空间配额
- 📄 **共享文档**：多人协作编辑的云端文档
- 🗓️ **日程**：事件、提醒、成员邀请
- 🎮 **小游戏**：五子棋、斗地主、日麻、2048 等，房间内联机

### 扩展能力

- 🎵 **音乐机器人**：网易云搜索/歌单/播放、本地上传播放、TTS 语音播报（服务端内置网易云 API 与 sherpa-onnx TTS）
- 🌐 **虚拟局域网**：基于 EasyTier 组网，用于局域网联机、内网访问
- 🛠️ **远程协助**：屏幕查看与远程控制（被控端显式授权）

## 与同类产品对比

| | RidgeRiceTalk | Discord | TeamSpeak | KOOK | Mumble |
|---|---|---|---|---|---|
| 自托管 | ✅ | ❌ | ✅（自建服务器） | ❌ | ✅ |
| 开源 | ✅ AGPL-3.0 | ❌ | 服务端闭源 | ❌ | ✅ BSD |
| 文字/文件/协作 | ✅ 内置 | ✅ | 有限 | ✅ | ❌ |
| 屏幕共享 | ✅ 内置 | ✅ | 有限 | ✅ | ❌ |
| 移动端 | ❌（当前仅 Windows） | ✅ | ✅ | ✅ | ✅ |

> RidgeRiceTalk 的定位是「小团队/社群自建」：功能面更接近 Discord，但部署与数据完全由自己掌握。

## 架构与技术栈

```
┌──────────────────────────────┐
│  Windows 客户端（Electron）   │
│  React UI + Rust 原生模块     │
└──────────────┬───────────────┘
               │ HTTPS / WSS / WebRTC（DTLS-SRTP）
┌──────────────▼───────────────┐
│  Go 服务端（单进程）          │
│  REST + WebSocket + 管理后台  │
│  ├─ LiveKit（内嵌/独立）       │
│  ├─ 网易云 API（Node）        │
│  ├─ TTS Worker（sherpa-onnx） │
│  └─ SQLite + 文件存储         │
└──────────────────────────────┘
```

| 层 | 技术 |
|---|---|
| 客户端 | Electron 35、React 19、TypeScript、Zustand、Rust（NAE 音频 / 屏幕共享编解码） |
| 服务端 | Go 1.25、Gin、GORM、SQLite（WAL） |
| 媒体 | LiveKit（SFU，WebRTC）、Opus、H.264/VP9 |
| 音乐 / TTS | NeteaseCloudMusicApi（Node）、sherpa-onnx |
| 组网 | EasyTier（UDP 5007） |

### 端口

| 端口 | 协议 | 用途 |
|---|---|---|
| 8080 | TCP | 客户端 API / WebSocket |
| 9090 | TCP | 管理后台 |
| 7880 | TCP | LiveKit 信令 |
| 7881 | TCP | LiveKit TCP 回退 |
| 7882 | **UDP** | LiveKit 媒体（云防火墙需单独放行） |
| 5007 | **UDP** | EasyTier 虚拟局域网（可选） |

## 仓库结构

```
client/        Windows 桌面客户端（Electron + React + Rust 原生模块）
server/        Go 服务端、LiveKit 配置、网易云 API、TTS、部署脚本
web/shared/    跨端共享 API/类型（client/src/shared 由它同步）
```

| 目录 | 说明 |
|---|---|
| `client/src/main` | Electron 主进程、原生模块加载、EasyTier/WireGuard、更新检查 |
| `client/src/renderer` | React 界面（语音房间、聊天、设置、功能面板） |
| `client/native-screenshare` | Rust 原生模块：NAE 音频引擎、屏幕共享编解码 |
| `server/server` | Go 源码（cmd/、internal/、middleware/、migrations） |
| `server/services/netease-api` | 网易云音乐 API 服务（Node） |
| `server/install.sh` | 服务端一键部署入口 |

## 系统要求

**服务端**

- Linux x86_64（arm64 亦可构建）；推荐 2 核 2GB 起，磁盘 10GB 以上（含 TTS 模型与二进制）
- 需要 root（或可提权的 sudo）；放行上表端口
- 在线部署需要访问软件源与 GitHub；无外网请使用离线包

**客户端**

- Windows 10/11 x64
- 语音需要可用的麦克风/扬声器；虚拟局域网首次使用需要管理员授权（UAC）

## 服务器规格与带宽要求

### 规格建议

| 场景 | CPU | 内存 | 磁盘 | 上行带宽 |
|---|---|---|---|---|
| 体验 / 3-5 人语音 | 2 vCPU | 2GB | 20GB | 2-3 Mbps |
| 小团队 10-20 人语音 + 偶尔共享 | 2-4 vCPU | 4GB | 40GB | 10 Mbps |
| 多人共享（1080p30，3 人以上观看） | 4 vCPU | 8GB | 80GB | 按「共享码率 × 观看人数」预留（见下） |

- **磁盘**：完整安装（Node、ffmpeg、LiveKit、TTS 模型、数据库）约 1.5-2GB；另需为日志、上传文件与备份留空间。
- **系统**：Linux x86_64（arm64 可构建）；2C2G 机器编译时脚本会自动 `-p 1` 压低内存峰值。
- **架构**：必须能安装 Docker 以外的原生依赖（Go、ffmpeg、opus）；纯容器平台（如仅提供容器的托管服务）需要额外改造。

### 带宽怎么算

- **语音**：每人约 40-64kbps；服务器上行 ≈ 参与人数 × 转发人数 × 码率（按约 30% 同时说话估算）。
- **屏幕共享**：720p30 ≈ 2.5Mbps、1080p30 ≈ 5Mbps、1080p60 ≈ 10Mbps（单路）；**服务器上行 ≈ 共享码率 × 观看人数**。
  - 例：1 路 1080p30 + 3 人观看 = 持续约 15Mbps 上行。
- **月流量粗算**：
  - 10 人语音、每天 4 小时：约 **50-100GB/月**；
  - 每天 2 小时 1080p30 共享、3 人观看：约 **400GB/月**。

> 提示：**屏幕共享是带宽大头**。观看人数多时优先选择「大带宽峰值 + 流量包」或按流量计费的实例。

## 快速开始

### 一、普通用户：下载客户端

1. 打开 [Releases](https://github.com/WuChangDM/RidgeRiceTalk/releases)，下载 `RidgeRiceTalk-<版本>-portable.exe`（或 `win64.zip`）。
2. 双击运行；首次启动可能弹出 SmartScreen 提示（未签名），选择 **更多信息 → 仍要运行**。
3. 在登录页填写服务器地址（例如 `http://你的服务器:8080`），登录或注册。

### 二、管理员：在线一键部署（推荐）

适用于可访问 GitHub 与软件源的 Linux 服务器：

```bash
git clone https://github.com/WuChangDM/RidgeRiceTalk.git
cd RidgeRiceTalk/server
sudo bash install.sh
```

脚本会自动：

- 安装/校验系统依赖（Go、ffmpeg 等，按发行版）
- 编译服务端与 TTS worker
- 初始化数据库、生成 `.env.production` 与 LiveKit 密钥
- 拉起服务端与 LiveKit，并做健康检查

结束时输出管理后台地址与 Owner 初始化 token。**部署后请到云厂商控制台放行 8080/9090/7880/7881 与 UDP 7882（虚拟局域网另加 UDP 5007）。**

### 三、管理员：离线包安装（无外网环境）

1. 从 Releases 下载 `ridgetalk-offline-<版本>.tar.gz`，拷到目标机；
2. 执行：

```bash
tar -xzf ridgetalk-offline-1.0.0.tar.gz
cd ridgetalk-offline-1.0.0
sudo ./install-offline.sh --deploy-dir /opt/ridgericetalk
```

离线包已内置：Node 运行时、网易云 API 依赖、ffmpeg/ffprobe、LiveKit、TTS worker/模型/运行库、EasyTier。安装过程不联网。

### 四、从源码构建

**客户端（Windows）**

```bash
cd client
npm ci
npm run build:portable      # 产物：release/<版本>/RidgeRiceTalk-<版本>-portable.exe
```

需要 Node 18+ 与 Rust MSVC 工具链（原生模块已随仓库提供预编译产物，直接出包不强制重编）。

**服务端（Linux）**

```bash
cd server/server
go build -o ridgericetalk ./cmd/server
```

或直接使用 `server/install.sh` 完成依赖、编译与部署。

## 首次初始化

1. 打开 `http://<服务器>:9090/admin`；
2. 使用安装结束打印的 **bootstrap token** 创建 Owner 账号（token 在 `server/storage/.bootstrap_token`，重启会重新签发）；
3. 创建空间/频道后，客户端用 `http://<服务器>:8080` 连接并登录。

> 公开部署建议在 `.env.production` 设置 `RRT_ALLOW_REGISTER=false`，关闭自助注册。

## 服务端配置

部署后编辑 `server/.env.production`：

| 变量 | 说明 |
|---|---|
| `RRT_PUBLIC_ADDRESS` | 对外地址（客户端连接与文件 URL），如 `http://你的服务器:8080` |
| `RRT_LIVEKIT_PUBLIC_URL` | 客户端连接的 LiveKit 地址，如 `ws://你的服务器:7880` |
| `RRT_LIVEKIT_NODE_IP` | LiveKit 对外通告 IP（NAT/EIP 部署必填） |
| `RRT_ALLOW_REGISTER` | 是否允许自助注册（公开部署建议 `false`） |
| `RRT_NETEASE_API_ENDPOINT` | 网易云 API 地址，默认 `http://127.0.0.1:3300` |
| `RRT_EASYTIER_SECRET` | 虚拟局域网网络密钥（部署时自动生成） |

- **HTTPS / 域名**：可前置 Nginx/Caddy 反向代理到 8080/9090，并按需配置证书；LiveKit 需相应调整为 `wss://`。
- **数据位置**：数据库与上传文件在 `server/storage/`；备份该目录即可保存全部业务数据。
- **日志**：`server/logs/`；部署脚本会尝试配置 logrotate。

重启服务：`kill $(cat server/storage/server.pid)`，再按安装结束提示的启动命令拉起；或重跑 `install.sh`（幂等，保留数据与配置）。

## 升级

- **客户端**：下载新版本覆盖旧文件即可；应用启动时会检查本仓库 Release 并提示「前往下载」。
- **服务端**：拉取新代码后重跑 `sudo bash server/install.sh`（幂等）；离线环境用新版离线包重复安装步骤。
- **数据库迁移**：服务端启动/安装时自动执行迁移；升级前建议先备份 `server/storage/`。

## 常见问题

**Q：Windows 提示「已保护你的电脑」？**
A：首版未做代码签名，属预期行为。点「更多信息 → 仍要运行」；可用 Release 说明中的 sha256 校验文件完整性。

**Q：能进频道但听不到声音 / 语音连接超时？**
A：优先检查云厂商防火墙是否放行 **UDP 7882**，以及 TCP 7880/7881。客户端报「媒体连接超时」基本都是这一条。

**Q：网易云音乐不可用？**
A：服务端需要 Node 与 `services/netease-api` 在 3300 端口运行。一键部署/离线包会自动处理；手动部署可检查 `curl http://127.0.0.1:3300/`。

**Q：虚拟局域网连接失败？**
A：首次连接需要 Windows 管理员授权（UAC 弹窗点「是」）；服务器需放行 UDP 5007。

**Q：TTS 没声音？**
A：确认服务端 TTS 状态为「已就绪」（安装日志/管理后台）；首次合成加载模型会稍慢。

**Q：能关闭自助注册吗？**
A：可以，`.env.production` 设置 `RRT_ALLOW_REGISTER=false` 后重启。

**Q：数据存在哪里？怎么备份？**
A：全部在 `server/storage/`（SQLite + 上传文件 + 密钥）；定期备份该目录即可。

## 安全与隐私

- 服务端不收集遥测；所有数据保存在你的部署目录。
- 客户端与服务器之间使用 HTTPS/WSS/DTLS-SRTP 加密传输。
- 房间级端到端加密可由部署方按需评估（当前版本默认使用传输层加密）。
- 发现安全问题请通过 GitHub Security Advisories 私下报告，不要公开提交 issue。

## 版本与发布策略

- **正式版**：`v1.0.0` 起，按 `vMAJOR.MINOR.PATCH` 发布到 GitHub Releases；**客户端与服务端同版本号**（1.0.0 起）。
- Release 资产：客户端 portable/zip、服务端离线包。
- 客户端启动时检查本仓库 Release，发现新版本提示「前往下载」。
- 日常提交不产生正式 Release；正式发布需维护者确认。

## 参与贡献

见 [server/CONTRIBUTING.md](server/CONTRIBUTING.md)。提交前请确保：

- 客户端 `npx tsc --noEmit` 通过
- 服务端 `cd server/server && go build ./cmd/server && go test ./...` 通过
- 不提交任何密钥、真实服务器地址或个人数据

## 许可证与致谢

[GNU AGPL-3.0](LICENSE)。第三方组件许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

感谢 LiveKit、Electron、React、FFmpeg、sherpa-onnx、NeteaseCloudMusicApi、EasyTier 等开源项目。
