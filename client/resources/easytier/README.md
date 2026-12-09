# EasyTier 组件目录

此目录用于放置 EasyTier 相关二进制文件，electron-builder 会通过 `extraResources` 配置将此目录内容捆绑到安装包的 `resources/easytier/` 下。

## 需要放置的文件

从 GitHub Release 下载：https://github.com/EasyTier/EasyTier/releases

- `easytier-core.exe` — EasyTier 客户端二进制（Windows x86_64）

## 下载方式

### 方式一：手动下载

1. 访问 https://github.com/EasyTier/EasyTier/releases
2. 下载 `easytier-windows-x86_64-v2.6.0.zip`
3. 解压后将 `easytier-core.exe` 放入此目录

### 方式二：使用下载脚本

在项目根目录执行：

```bash
bash scripts/download-easytier.sh
```

脚本会自动下载并解压 EasyTier 二进制到此目录。

### 方式三：镜像下载（中国大陆）

GitHub 直连不可达时，使用镜像：

```bash
# 使用 ghfast.top 镜像
curl -L -o easytier.zip https://ghfast.top/https://github.com/EasyTier/EasyTier/releases/download/v2.6.0/easytier-windows-x86_64-v2.6.0.zip
unzip easytier.zip -d resources/easytier/
rm easytier.zip
```

## 不随仓库提交二进制

EasyTier 二进制文件较大（约 20MB）且受网络限制，不随源码仓库提交。开发/打包环境通过 `scripts/download-easytier.sh` 脚本自动下载。

## 版本

当前支持版本：v2.6.0

升级版本时需同步更新：
- `scripts/download-easytier.sh` 中的版本号
- `src/main/easytier.ts` 中的路径解析逻辑（如需）
- 服务端 `deploy-baremetal.sh` 中的 `EASYTIER_VERSION` 常量

## LGPL-3.0 合规

EasyTier 采用 LGPL-3.0 协议。本项目通过子进程方式调用，不修改其源码，不触发协议传染义务。
仅需在客户端 About 页面和服务器文档中声明使用 EasyTier 并提供源码链接：
https://github.com/EasyTier/EasyTier
