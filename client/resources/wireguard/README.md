# WireGuard 组件目录

此目录用于放置 WireGuard 相关二进制文件，electron-builder 会通过 `extraResources` 配置将此目录内容捆绑到安装包的 `resources/wireguard/` 下。

## 需要放置的文件

从官方下载页获取：https://www.wireguard.com/install/

- `wireguard.exe` — WireGuard for Windows 客户端（wireguard-amd64.exe）
- `wireguard-go.exe` — 用户态 WireGuard 实现（可选，用于 wireguard-go 隧道）
- `wintun.dll` — Wintun 虚拟网卡驱动

## 说明

实际生产打包时，electron-builder.json 中的 `node_modules/the-wireguard-effect/dist/` 条目会提供上述二进制文件（通过 npm 包 `the-wireguard-effect` 依赖）。

此目录作为占位与备选放置路径存在：若需要替换为特定版本的 WireGuard 二进制，可将对应文件放入此目录，extraResources 会将其复制到安装包的 `resources/wireguard/` 下。

## 不随仓库提交二进制

WireGuard 二进制文件较大且受网络限制，不随源码仓库提交。开发/打包环境通过 `npm install` 安装 `the-wireguard-effect` 依赖即可自动获取。
