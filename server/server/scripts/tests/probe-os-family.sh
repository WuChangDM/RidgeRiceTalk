#!/usr/bin/env bash
# 回归探针：lib/os.sh 的 rrt_os_family() 对云厂商镜像与主流发行版的归族。
# 通过 RRT_OS_RELEASE_FILE 注入 os-release 桩（能力层自带的测试注入口）。
# 样本的 ID / ID_LIKE 取自各发行版 /etc/os-release 的真实格式。
# 来源：DES-20261205-01 S5（目标 G2：云厂商镜像放行）。
# 用法：bash probe-os-family.sh <path-to-server/scripts/lib/os.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OS_SH="${1:-$_TROOT/lib/os.sh}"
[[ -f "$OS_SH" ]] || { echo "os.sh not found: $OS_SH"; exit 2; }
PASS=0; FAIL=0
T=/tmp/rrt-osfamily-$$; mkdir -p "$T"

# sample <label> <os-release body> <expected family> [expected id]
sample() {
    local label="$1" body="$2" want="$3" wantid="${4:-}"
    printf '%s\n' "$body" > "$T/os-release"
    # 每个样本必须在全新 shell 里求值（能力层带缓存 RRT_OS_LOADED）
    local got id
    got="$(RRT_OS_RELEASE_FILE="$T/os-release" bash -c ". '$OS_SH'; rrt_os_family")"
    id="$(RRT_OS_RELEASE_FILE="$T/os-release" bash -c ". '$OS_SH'; rrt_os_id")"
    if [[ "$got" == "$want" ]]; then PASS=$((PASS+1)); printf '  ✅ %-34s → %-8s (id=%s)\n' "$label" "$got" "$id"
    else FAIL=$((FAIL+1)); printf '  ❌ %-34s → %-8s 期望 %s (id=%s)\n' "$label" "$got" "$want" "$id"; fi
    if [[ -n "$wantid" && "$id" != "$wantid" ]]; then FAIL=$((FAIL+1)); echo "     ❌ id 解析错误: $id 期望 $wantid"; fi
}

echo "== 云厂商镜像（本期目标 G2：此前被闸门误杀）=="
sample "Alibaba Cloud Linux 3" 'NAME="Alibaba Cloud Linux"
VERSION="3 (Soaring Falcon)"
ID="alinux"
ID_LIKE="rhel fedora"
VERSION_ID="3"
PRETTY_NAME="Alibaba Cloud Linux 3.2104"' rhel alinux
sample "TencentOS Server 3" 'NAME="TencentOS Server"
VERSION="3.1"
ID="tencentos"
ID_LIKE="rhel fedora centos"
VERSION_ID="3.1"
PRETTY_NAME="TencentOS Server 3.1"' rhel tencentos
sample "openEuler 22.03" 'NAME="openEuler"
VERSION="22.03 LTS"
ID="openeuler"
VERSION_ID="22.03"
PRETTY_NAME="openEuler 22.03 LTS"' rhel openeuler
# 真机实证（2026-12-06 演练机容器矩阵）：openEuler 24.03 的 os-release 写的是 ID="openEuler"
#（大写 E —— 违反 os-release 规范的小写约定，但真实镜像就这么写）。
# rrt_os_id 不做小写化时直配名单（全小写 openeuler）失配 → 家族 unknown →
# rrt_os_is_rhel_family 判假 → EPEL/SELinux 等 RHEL 系分支被跳过。
# 修复后 ID 统一小写化输出（rrt_os_id 契约即「小写」），期望 id=openeuler。
sample "openEuler 24.03 (ID 大写E)" 'NAME="openEuler"
VERSION="24.03 (LTS)"
ID="openEuler"
VERSION_ID="24.03"
PRETTY_NAME="openEuler 24.03 (LTS)"' rhel openeuler
sample "Huawei Cloud EulerOS 2.0" 'NAME="Huawei Cloud EulerOS"
VERSION="2.0"
ID="euleros"
ID_LIKE="rhel fedora"
VERSION_ID="2.0"
PRETTY_NAME="Huawei Cloud EulerOS 2.0"' rhel euleros
sample "Amazon Linux 2023" 'NAME="Amazon Linux"
VERSION="2023"
ID="amzn"
ID_LIKE="fedora"
VERSION_ID="2023"
PRETTY_NAME="Amazon Linux 2023"' rhel amzn
sample "OpenAnolis 8" 'NAME="Anolis OS"
VERSION="8"
ID="anolis"
ID_LIKE="rhel fedora centos"
VERSION_ID="8"
PRETTY_NAME="Anolis OS 8"' rhel anolis
sample "OpenCloudOS 9" 'NAME="OpenCloudOS"
VERSION="9"
ID="opencloudos"
ID_LIKE="rhel fedora"
VERSION_ID="9"' rhel opencloudos

echo "== 仅靠 ID_LIKE 兜底的样本（白名单未列、ID_LIKE 命中）=="
sample "unknown-id w/ ID_LIKE rhel" 'ID=somecloudlinux
ID_LIKE="rhel fedora"
VERSION_ID="1"' rhel
sample "Kylin (ID=kylin)" 'NAME="Kylin Linux Advanced Server"
ID="kylin"
ID_LIKE="rhel fedora centos"
VERSION_ID="V10"' debian kylin   # 注意：kylin 在白名单归 debian 族（历史口径），见下方说明

echo "== 回归：主流发行版不破 =="
sample "Debian 12" 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"
NAME="Debian GNU/Linux"
ID=debian
VERSION_ID="12"' debian debian
sample "Ubuntu 22.04" 'PRETTY_NAME="Ubuntu 22.04.3 LTS"
NAME="Ubuntu"
ID=ubuntu
ID_LIKE=debian
VERSION_ID="22.04"' debian ubuntu
sample "Rocky 9" 'NAME="Rocky Linux"
ID="rocky"
ID_LIKE="rhel centos fedora"
VERSION_ID="9.3"' rhel rocky
sample "AlmaLinux 9" 'NAME="AlmaLinux"
ID="almalinux"
ID_LIKE="rhel centos fedora"
VERSION_ID="9.2"' rhel almalinux
sample "CentOS Stream 9" 'NAME="CentOS Stream"
ID=centos
ID_LIKE="rhel fedora"
VERSION_ID=9' rhel centos
sample "Fedora 39" 'NAME="Fedora Linux"
ID=fedora
VERSION_ID=39' rhel fedora
sample "RHEL 9" 'NAME="Red Hat Enterprise Linux"
ID=rhel
VERSION_ID="9.2"' rhel rhel
sample "Alpine 3.19" 'NAME="Alpine Linux"
ID=alpine
VERSION_ID=3.19.1' alpine alpine
sample "Deepin" 'NAME="Deepin"
ID=deepin
ID_LIKE="debian"
VERSION_ID="23"' debian deepin
sample "UOS" 'NAME="UnionTech OS Desktop"
ID=uos
ID_LIKE="debian"
VERSION_ID="20"' debian uos
sample "openSUSE 15" 'NAME="openSUSE Leap"
ID=opensuse-leap
ID_LIKE="suse opensuse"
VERSION_ID="15.5"' suse opensuse-leap

echo "== 仍应拒绝（未验证平台）=="
sample "NixOS" 'ID=nixos
VERSION_ID="23.11"' unknown
sample "Arch" 'ID=arch
ID_LIKE=archlinux' unknown
sample "Void (musl, 非 alpine)" 'ID=void' unknown
sample "无 ID_LIKE 的未知 ID" 'ID=myspinoff
VERSION_ID="1"' unknown

rm -rf "$T"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ rrt_os_family 归族 PASS"
exit "$FAIL"
