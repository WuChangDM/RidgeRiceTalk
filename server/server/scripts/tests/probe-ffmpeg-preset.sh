#!/usr/bin/env bash
# 回归探针（DES-20261205-01 §8 Q1 / NJ-41）：deploy-embedded.sh 的 FFmpeg 快源预置段。
#
# 缺陷（本探针对改动前版本必须失败，先红后绿）：服务端 EnsureFFmpeg 在 PATH 无
# ffmpeg/ffprobe 时从 johnvansickle.com 下载（国内真机 39.9MiB / 27 分 52 秒），且是
# 服务端启动期同步下载 → 部署健康轮询与新手等待全卡在这里。部署脚本此前对
# ffmpeg 零处理（HEAD 版 grep ffmpeg 零命中）。
# 修复后：Stage 6 把 ffmpeg+ffprobe 预置到 <RRT_THIRD_PARTY_DIR>/ffmpeg/bin/，
# 服务端文件都在即不下载。下载物按 sha256 严格校验，不符即丢弃。
#
# 被测对象：deploy-embedded.sh 里 Q1 段的原文（按锚点抽取，不手抄）。
# 桩：curl（按计划可控）、rrt_install_sysdeps、rrt_mirror_urls、uname（架构可控）。
# 不桩：tar / sha256sum / find / cp / mv —— 解压、校验、落位用真工具走通。
# 用法：bash probe-ffmpeg-preset.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# ---- 抽取真源 Q1 段：从「Storage directory writable」的下一行到 Q2 标题上方 ----
S="$(grep -n '^ok "Storage directory writable' "$SRC" | cut -d: -f1)"
E="$(grep -n '^# DES-20261205-01 §8 Q2（NJ-39）：TTS 运行目录就绪' "$SRC" | cut -d: -f1)"
if [[ -z "$S" || -z "$E" ]]; then
    echo "FAIL 先红：改动前的版本没有 Q1 段（anchors S=$S E=$E）"
    exit 1
fi
BLOCK="$(sed -n "$((S+1)),$((E-2))p" "$SRC")"
printf '%s\n' "$BLOCK" | grep -q '^RRT_FFMPEG_SHA256=' || { echo "extract: missing pinned sha256"; exit 2; }
printf '%s\n' "$BLOCK" | grep -q 'rrt_sha256 ' || { echo "extract: missing sha256 verify"; exit 2; }
printf '%s\n' "$BLOCK" | grep -q 'rrt_github_download ' || { echo "extract: missing download call"; exit 2; }
echo "抽出 Q1 段 L$((S+1))-L$((E-2))（$(printf '%s\n' "$BLOCK" | wc -l) 行）"

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-ffp-$$)"
trap 'rm -rf "$W"' EXIT
mkdir -p "$W/bin" "$W/server/third_party"

# 假包：真 tar.xz，内含 pack/bin/{ffmpeg,ffprobe}（可执行小脚本）+ LICENSE.txt
make_pack() { # make_pack <输出文件> <标记>
    local out="$1" tag="$2" d
    d="$(mktemp -d)"
    mkdir -p "$d/pack/bin"
    printf '#!/bin/sh\necho fake-ffmpeg %s\n' "$tag" > "$d/pack/bin/ffmpeg"
    printf '#!/bin/sh\necho fake-ffprobe %s\n' "$tag" > "$d/pack/bin/ffprobe"
    chmod +x "$d/pack/bin/ffmpeg" "$d/pack/bin/ffprobe"
    printf 'FAKE LICENSE %s\n' "$tag" > "$d/pack/LICENSE.txt"
    tar -cJf "$out" -C "$d" pack
    rm -rf "$d"
}

# 桩 curl：读 CURL_PLAN（文件路径=复制该文件；fail=返回 22；trash=写非 tar 内容）。
# 记录请求的 URL 到 URL_LOG（验证镜像前缀拼接）。DIRECT_BLOCKED=1 时直连 github 失败。
cat > "$W/bin/curl" <<'STUB'
#!/usr/bin/env bash
dst=""
url=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        -o) dst="$2"; shift 2 ;;
        -*) shift ;;
        *)  url="$1"; shift ;;
    esac
done
echo "$url" >> "$URL_LOG"
if [[ "${DIRECT_BLOCKED:-0}" == "1" && "$url" == https://github.com/* ]]; then
    echo "stub: direct blocked" >&2
    exit 22
fi
if [[ "$CURL_PLAN" == "fail" ]]; then echo "stub: network failure" >&2; exit 22; fi
if [[ "$CURL_PLAN" == "trash" ]]; then echo "this is not a tarball" > "$dst"; exit 0; fi
cp "$CURL_PLAN" "$dst"
STUB
# 桩 uname：只拦截 -m（架构可控），其余透传
cat > "$W/bin/uname" <<'STUB'
#!/usr/bin/env bash
if [[ "${1:-}" == "-m" ]]; then echo "$STUB_ARCH"; exit 0; fi
uname "$@"
STUB
chmod +x "$W/bin/curl" "$W/bin/uname"

# run <label>；行为由以下全局变量控制（调用前设置）：
#   CURL_PLAN / STUB_ARCH / MIRROR_FILE / PKG_RC / PKG_YIELDS_FFMPEG / OFFLINE / DIRECT_BLOCKED
# 构造「不含 ffmpeg 的干净 PATH」：从宿主 PATH 逐目录剔除任何含 ffmpeg/ffprobe 可执行文件的目录。
# 不能直接继承宿主 PATH —— 宿主（Windows/Git Bash）PATH 上可能真有 ffmpeg，会让所有用例
# 都走「已在 PATH」分支、一个都测不到（本探针第一版就栽在这）。也不硬编码 /usr/bin ——
# 保持宿主的工具可见性（tar/sha256sum/find 等用真工具），只拿掉 ffmpeg。
CLEAN_PATH=""
_ifs="$IFS"; IFS=":"
for _d in $PATH; do
    IFS="$_ifs"
    [[ -d "$_d" ]] || continue
    if [[ -e "$_d/ffmpeg" || -e "$_d/ffmpeg.exe" || -e "$_d/ffprobe" || -e "$_d/ffprobe.exe" ]]; then
        continue
    fi
    CLEAN_PATH="${CLEAN_PATH:+$CLEAN_PATH:}$_d"
done
IFS="$_ifs"
command -v tar >/dev/null 2>&1 || { echo "构造 CLEAN_PATH 后找不到 tar（探针环境问题）"; exit 2; }

run() {
    local label="$1" out rc=0
    out="$( (
        set -euo pipefail
        # PATH 顺序：桩目录 → 受控的系统包目录 → 剔除了 ffmpeg 的宿主 PATH
        export PATH="$W/bin:$W/sysbin:$CLEAN_PATH"
        export CURL_PLAN="$CURL_PLAN" URL_LOG="$W/urls.log" STUB_ARCH="$STUB_ARCH"
        export DIRECT_BLOCKED="${DIRECT_BLOCKED:-0}"
        # 真源读的是 RRT_OFFLINE（离线标记）。探针用 OFFLINE 控制，这里映射过去。
        export RRT_OFFLINE="$OFFLINE"
        : > "$URL_LOG"
        SERVER_DIR="$W/server"
        info() { echo "[INFO] $*"; }
        warn() { echo "[WARN] $*"; }
        ok()   { echo "[OK] $*"; }
        fail() { echo "[FAIL] $*"; }
        rrt_install_sysdeps() {
            echo "[STUB] rrt_install_sysdeps $*"
            [[ "$PKG_RC" -eq 0 ]] || return "$PKG_RC"
            # 模拟包管理器装完：往 sysbin 放可执行文件
            if [[ "${PKG_YIELDS_FFMPEG:-0}" == "1" ]]; then
                mkdir -p "$W/sysbin"
                printf '#!/bin/sh\n' > "$W/sysbin/ffmpeg"
                printf '#!/bin/sh\n' > "$W/sysbin/ffprobe"
                chmod +x "$W/sysbin/ffmpeg" "$W/sysbin/ffprobe"
            fi
            return 0
        }
        rrt_mirror_urls() { cat "$MIRROR_FILE"; }
        eval "$BLOCK"
        echo "SURVIVED-SET-E"
    ) 2>&1 )" || rc=$?
    LAST_OUT="$out"; LAST_RC="$rc"
    printf '=== %-52s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|INFO|STUB)\]' | cut -c1-150 | sed 's/^/    /' | head -6
}
has()   { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && ok_ || bad "应包含: $1"; }
lacks() { printf '%s' "$LAST_OUT" | grep -qF -- "$1" && bad "不应包含: $1" || ok_; }
survived() { has 'SURVIVED-SET-E'; [[ "$LAST_RC" -eq 0 ]] && ok_ || bad "期望 rc=0（段内不应 exit），实际 $LAST_RC"; }
placed() { [[ -x "$W/server/third_party/ffmpeg/bin/ffmpeg" && -x "$W/server/third_party/ffmpeg/bin/ffprobe" ]] && ok_ || bad "应已落位 ffmpeg+ffprobe"; }
not_placed() { [[ ! -e "$W/server/third_party/ffmpeg/bin/ffmpeg" ]] && ok_ || bad "不应落位 ffmpeg"; }
dl_count() { local n; n="$(wc -l < "$W/urls.log" | tr -d ' ')"; [[ "$n" -eq "$2" ]] && ok_ || bad "$1: 应下载 $2 次，实际 $n"; }
# 每个用例前的统一复位
reset() {
    rm -rf "$W/server/third_party/ffmpeg" "$W/sysbin"
    CURL_PLAN=""; STUB_ARCH="x86_64"; PKG_RC="1"; PKG_YIELDS_FFMPEG="0"
    OFFLINE="0"; DIRECT_BLOCKED="0"
    printf '%s\n' "" > "$MIRROR_FILE"
}

MIRROR_FILE="$W/mirrors.txt"
reset
GOOD="$W/good.tar.xz";   make_pack "$GOOD" good
GOOD2="$W/good2.tar.xz"; make_pack "$GOOD2" tampered
GOOD_SHA="$(sha256sum "$GOOD" | cut -d' ' -f1)"

# 把真源里的钉版哈希替换成假包的哈希（其余原文不动）：校验逻辑走真代码，期望值对得上假包。
BLOCK="$(printf '%s\n' "$BLOCK" | sed "s|^RRT_FFMPEG_SHA256=.*|RRT_FFMPEG_SHA256=\"$GOOD_SHA\"|")"
printf '%s\n' "$BLOCK" | grep -q "^RRT_FFMPEG_SHA256=\"$GOOD_SHA\"" || { echo "替换哈希失败"; exit 2; }

echo "F1 已就位 → OK；不下载、不调包管理器"
reset
mkdir -p "$W/server/third_party/ffmpeg/bin"
printf '#!/bin/sh\n' > "$W/server/third_party/ffmpeg/bin/ffmpeg"
printf '#!/bin/sh\n' > "$W/server/third_party/ffmpeg/bin/ffprobe"
chmod +x "$W/server/third_party/ffmpeg/bin/"*
run "F1"
survived; has 'FFmpeg 已就位'; lacks 'rrt_install_sysdeps'
[[ ! -s "$W/urls.log" ]] && ok_ || bad "F1: 不应发起任何下载"

echo "F2 空环境 + 下载成功 + 哈希符 → 落位"
reset; CURL_PLAN="$GOOD"
run "F2"
survived; has 'FFmpeg 已预置'; placed; dl_count "F2" 1
grep -q '/releases/download/autobuild-' "$W/urls.log" && ok_ || bad "F2: URL 应指向不可变的 autobuild 发布"
head -1 "$W/urls.log" | grep -q '^https://github.com/FFmpeg-Builds/FFmpeg-Builds/' && ok_ || bad "F2: 第 1 次应直连 GitHub"
grep -q 'FAKE LICENSE good' "$W/server/third_party/ffmpeg/bin/LICENSE.txt" 2>/dev/null && ok_ || bad "F2: 应随二进制落 LICENSE.txt"
"$W/server/third_party/ffmpeg/bin/ffmpeg" | grep -q 'fake-ffmpeg good' && ok_ || bad "F2: 落位的 ffmpeg 应可执行"

echo "F3 下载成功但内容被换（哈希不符）→ 丢弃，不落位，不阻断"
reset; CURL_PLAN="$GOOD2"
run "F3"
survived; has '校验失败'; not_placed

echo "F4 下载物不是 tar 包 → 哈希不符分支，不阻断"
reset; CURL_PLAN="trash"
run "F4"
survived; has '校验失败'; not_placed

echo "F5 下载失败 → WARN，不阻断"
reset; CURL_PLAN="fail"
run "F5"
survived; has '下载失败'; not_placed

echo "F6 离线模式 → 不下载，不阻断"
reset; OFFLINE="1"; CURL_PLAN="$GOOD"
run "F6"
survived; has '离线模式'; lacks 'rrt_install_sysdeps'
[[ ! -s "$W/urls.log" ]] && ok_ || bad "F6: 不应下载"

echo "F7 非 x86_64 → 跳过，不下载"
reset; STUB_ARCH="aarch64"; CURL_PLAN="$GOOD"
run "F7"
survived; has '非 x86_64 架构'
[[ ! -s "$W/urls.log" ]] && ok_ || bad "F7: 不应下载"

echo "F8 包管理器装成功且 PATH 出现 ffmpeg → 用系统包，不下载"
reset; PKG_RC="0"; PKG_YIELDS_FFMPEG="1"; CURL_PLAN="$GOOD"
run "F8"
survived; has '已通过系统包管理器安装'
[[ ! -s "$W/urls.log" ]] && ok_ || bad "F8: 不应下载"

echo "F8b 包管理器返回 0 但 PATH 上仍没有 ffmpeg（静默未装上）→ 不得当作成功，须继续下载"
# 这条用例是变异测试补出来的：把真源的复查条件改成恒真后探针仍全绿 —— 说明原先没有
# 用例覆盖「返回 0 但没装上」。rrt_install_sysdeps 返回 0 不等于 PATH 上一定有 ffmpeg。
reset; PKG_RC="0"; PKG_YIELDS_FFMPEG="0"; CURL_PLAN="$GOOD"
run "F8b"
survived; lacks '已通过系统包管理器安装'; has 'FFmpeg 已预置'; placed; dl_count "F8b" 1

echo "F8c PATH 上只有 ffmpeg 没有 ffprobe（半装）→ 视为未安装，走下载补齐成对"
reset
mkdir -p "$W/sysbin"; printf '#!/bin/sh\n' > "$W/sysbin/ffmpeg"; chmod +x "$W/sysbin/ffmpeg"
PKG_RC="1"; CURL_PLAN="$GOOD"
run "F8c"
survived; has 'FFmpeg 已预置'; placed

echo "F9 包管理器不可用（RHEL 系真实情形）→ 回退下载并落位"
reset; PKG_RC="1"; CURL_PLAN="$GOOD"
run "F9"
survived; has 'rrt_install_sysdeps'; has 'FFmpeg 已预置'; placed

echo "F10 --mirror-preset cn：直连失败 → 回退镜像前缀 → 落位"
reset; DIRECT_BLOCKED="1"; CURL_PLAN="$GOOD"
printf '%s\n' "" "https://gh-proxy.com/" > "$MIRROR_FILE"
run "F10"
survived; has 'FFmpeg 已预置'; placed; dl_count "F10" 2
head -1 "$W/urls.log" | grep -q '^https://github.com/' && ok_ || bad "F10: 第 1 次应直连"
tail -1 "$W/urls.log" | grep -q '^https://gh-proxy.com/https://github.com/' && ok_ || bad "F10: 第 2 次应为 镜像前缀+原 URL"

echo "F11 全部前缀都失败 → WARN，不阻断"
reset; DIRECT_BLOCKED="1"; CURL_PLAN="fail"
printf '%s\n' "" "https://gh-proxy.com/" "https://ghproxy.com/" > "$MIRROR_FILE"
run "F11"
survived; has '下载失败'; not_placed; dl_count "F11" 3

echo "F12 幂等：重复执行 Q1 段不报错、不重复下载"
reset; CURL_PLAN="$GOOD"
run "F12a 首次"
survived; placed
run "F12b 重跑"
survived; has 'FFmpeg 已就位'
[[ ! -s "$W/urls.log" ]] && ok_ || bad "F12b: 重跑不应再下载"

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ FFmpeg 预置段 PASS"
exit "$FAIL"
