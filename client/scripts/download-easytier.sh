#!/usr/bin/env bash
# EasyTier 二进制下载脚本（Windows 客户端）
# DES-2026-0731-02: 虚拟局域网从 WireGuard+Headscale 切换到 EasyTier
#
# 用法：在 ridgericetalk-win 目录下执行
#   bash scripts/download-easytier.sh
#
# 下载内容（v2.6.0 Windows x86_64 全部必需文件）：
#   - easytier-core.exe（主程序，PE 导入表依赖 Packet.dll，缺失会启动即崩溃）
#   - wintun.dll（TUN 网卡驱动库，创建虚拟网卡必需）
#   - Packet.dll（Npcap 兼容库，easytier-core 加载时依赖，缺它进程无法启动）
#   - WinDivert64.sys（WinDivert 驱动，某些转发模式需要；TUN 模式可选，保险带上）
#
# 目标位置：
#   resources/easytier/{easytier-core.exe,wintun.dll,Packet.dll,WinDivert64.sys}

set -euo pipefail

# 颜色输出
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[0;33m'
CYAN='\033[0;36m'
NC='\033[0m'

info()  { echo -e "${CYAN}[INFO]${NC} $1"; }
ok()    { echo -e "${GREEN}[OK]${NC} $1"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $1"; }
fail()  { echo -e "${RED}[FAIL]${NC} $1"; }

# 配置
EASYTIER_VERSION="v2.6.0"
EASYTIER_ARCH="x86_64"
EASYTIER_PACKAGE="easytier-windows-${EASYTIER_ARCH}-${EASYTIER_VERSION}.zip"
EASYTIER_URL="https://github.com/EasyTier/EasyTier/releases/download/${EASYTIER_VERSION}/${EASYTIER_PACKAGE}"

# 脚本所在目录（用于定位项目根目录）
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TARGET_DIR="$PROJECT_ROOT/resources/easytier"

# 必需文件清单（缺一不可：easytier-core 的 PE 导入表依赖 Packet.dll，
# TUN 网卡创建依赖 wintun.dll；WinDivert64.sys 为转发模式备用）
REQUIRED_FILES=("easytier-core.exe" "wintun.dll" "Packet.dll" "WinDivert64.sys")

all_present() {
  local f
  for f in "${REQUIRED_FILES[@]}"; do
    [[ -f "$TARGET_DIR/$f" ]] || return 1
  done
  return 0
}

# 检查目标文件是否已齐全（全部存在才跳过）
if all_present; then
    ok "EasyTier 文件已齐全: $TARGET_DIR"
    info "如需重新下载，请先删除上述 4 个文件"
    exit 0
fi

# 创建目标目录
mkdir -p "$TARGET_DIR"

info "开始下载 EasyTier $EASYTIER_VERSION..."
info "目标目录: $TARGET_DIR"
info "下载地址: $EASYTIER_URL"

# 临时文件
TMP_DIR=$(mktemp -d)
TMP_ZIP="$TMP_DIR/easytier.zip"

# 尝试直接下载
DOWNLOAD_SUCCESS=false
if curl -fSL --connect-timeout 15 --progress-bar -o "$TMP_ZIP" "$EASYTIER_URL"; then
    ok "GitHub 直连下载成功"
    DOWNLOAD_SUCCESS=true
else
    warn "GitHub 直连失败，尝试镜像下载..."
    # 镜像列表
    MIRRORS=(
        "https://ghfast.top/"
        "https://gh-proxy.com/"
        "https://ghproxy.net/"
        "https://mirror.ghproxy.com/"
    )
    for MIRROR in "${MIRRORS[@]}"; do
        info "尝试镜像: $MIRROR"
        if curl -fSL --connect-timeout 15 --progress-bar -o "$TMP_ZIP" "${MIRROR}${EASYTIER_URL}"; then
            ok "镜像下载成功: $MIRROR"
            DOWNLOAD_SUCCESS=true
            break
        fi
    done
fi

if [[ "$DOWNLOAD_SUCCESS" != "true" ]]; then
    fail "所有下载方式均失败"
    info "请手动下载: $EASYTIER_URL"
    info "解压后将 easytier-core.exe/wintun.dll/Packet.dll/WinDivert64.sys 放入: $TARGET_DIR"
    rm -rf "$TMP_DIR"
    exit 1
fi

# 检查 unzip 是否可用
if ! command -v unzip &>/dev/null; then
    if command -v apt-get &>/dev/null; then
        info "安装 unzip..."
        sudo apt-get install -y unzip >/dev/null 2>&1 || true
    elif command -v brew &>/dev/null; then
        info "安装 unzip..."
        brew install unzip >/dev/null 2>&1 || true
    else
        fail "unzip 未安装，请手动解压: $TMP_ZIP"
        info "将所需文件放入: $TARGET_DIR"
        exit 1
    fi
fi

# 解压并复制全部必需文件
info "解压中..."
if unzip -o "$TMP_ZIP" -d "$TMP_DIR" >/dev/null 2>&1; then
    MISSING=""
    for f in "${REQUIRED_FILES[@]}"; do
        # 注意：zip 内 Packet.dll 为大写 P，find 区分大小写，按精确名查找
        EXTRACTED_BIN=$(find "$TMP_DIR" -name "$f" -type f | head -1)
        if [[ -n "$EXTRACTED_BIN" ]]; then
            cp "$EXTRACTED_BIN" "$TARGET_DIR/$f"
            chmod 644 "$TARGET_DIR/$f"
            FILE_SIZE=$(stat -f%z "$TARGET_DIR/$f" 2>/dev/null || stat -c%s "$TARGET_DIR/$f" 2>/dev/null || echo "0")
            ok "已复制: $f ($((FILE_SIZE / 1024)) KB)"
        else
            fail "解压后未找到: $f"
            MISSING="$MISSING $f"
        fi
    done
    if [[ -n "$MISSING" ]]; then
        info "缺少: $MISSING"
        info "请手动检查: $TMP_ZIP"
        exit 1
    fi
else
    fail "解压失败"
    info "请手动解压: $TMP_ZIP"
    exit 1
fi

# 清理临时文件
rm -rf "$TMP_DIR"

# 验证
if all_present; then
    ok "EasyTier 文件齐全:"
    for f in "${REQUIRED_FILES[@]}"; do
        FILE_SIZE=$(stat -f%z "$TARGET_DIR/$f" 2>/dev/null || stat -c%s "$TARGET_DIR/$f" 2>/dev/null || echo "0")
        info "  $f  ($((FILE_SIZE / 1024)) KB)"
    done
    ok "EasyTier 下载完成，可执行 npm run build 打包"
else
    fail "目标文件不完整: $TARGET_DIR"
    exit 1
fi
