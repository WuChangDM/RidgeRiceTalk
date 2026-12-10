#!/usr/bin/env bash
# RidgeRiceTalk 嵌入式依赖一键部署脚本（Linux/macOS）
# 不依赖 systemd，适合单台 VPS、树莓派、WSL、macOS 等环境
# ---------------------------------------------------------------
# 用法：
#   sudo ./deploy-embedded.sh                          # 自动探测公网 IP
#   sudo ./deploy-embedded.sh --public-address http://YOUR_IP:8080
#   ./deploy-embedded.sh --public-address http://localhost:8080

set -euo pipefail

# ============================================================
# 颜色输出
# ============================================================
C_RESET='\033[0m'
C_RED='\033[91m'
C_GREEN='\033[92m'
C_YELLOW='\033[93m'
C_CYAN='\033[96m'
C_WHITE='\033[97m'
C_GRAY='\033[90m'
C_BLUE='\033[94m'
C_MAGENTA='\033[95m'

stage()  { echo -e "\n${C_BLUE}[$1/$2]${C_RESET} ${C_CYAN}$3${C_RESET}"; }
ok()     { echo -e "  ${C_GREEN}[OK]${C_RESET} $1"; }
warn()   { echo -e "  ${C_YELLOW}[WARN]${C_RESET} $1"; }
fail()   { echo -e "  ${C_RED}[FAIL]${C_RESET} $1"; }
info()   { echo -e "  ${C_GRAY}[INFO]${C_RESET} $1"; }
banner() {
    echo -e "\n${C_MAGENTA}========================================${C_RESET}"
    echo -e "${C_MAGENTA}  $1${C_RESET}"
    echo -e "${C_MAGENTA}========================================${C_RESET}"
}

# A2（FIX-20261003-01 NJS-1）：sudo / 非登录 shell 下 PATH 常不含已装 Go 的
# 标准安装位置（Go 实际在 /usr/local/go/bin，用户 PATH 有、root PATH 无），
# 只查 PATH 会误判「未安装」并中止部署，报错文案引导 go.dev 在无外网 VM 是死路。
# 失败前依次探测标准位置，找到即前置并入 PATH（复验即可用）；PATH 正常者零变化。
rrt_ensure_go_on_path() {
    command -v go &>/dev/null && return 0
    local cand dir
    for cand in \
        "/usr/local/go/bin" \
        /usr/lib/go*/bin \
        "${HOME:-/root}/go/bin" \
        "/opt/homebrew/bin"; do
        # /usr/lib/go*/bin 需经 glob 展开；未命中时字面量传入，-x 判定自然失败
        for dir in $cand; do
            if [[ -x "$dir/go" ]]; then
                local gv
                gv="$("$dir/go" version 2>/dev/null || echo 'go')"
                export PATH="$dir:$PATH"
                info "PATH 中无 go，已从标准位置并入: $dir（$gv）"
                return 0
            fi
        done
    done
    return 1
}

# ============================================================
# 常量与默认值
# ============================================================
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
# task-96：LiveKit API 密钥助手（生成/幂等校验/轮换提示）。缺失时不影响部署主流程，
# 只在环境配置阶段给出告警 —— 部署脚本本身的健壮性优先于新特性。
if [[ -f "$SCRIPT_DIR/lib/livekit-keys.sh" ]]; then
    # shellcheck source=lib/livekit-keys.sh
    source "$SCRIPT_DIR/lib/livekit-keys.sh"
fi
DEPLOY_DIR="${DEPLOY_DIR:-/opt/ridgericetalk}"
SERVER_DIR="$DEPLOY_DIR/server"
WEB_DIR="$DEPLOY_DIR/web"
STORAGE_DIR="$SERVER_DIR/storage"
ENV_FILE="$SERVER_DIR/.env.production"
# H-1（reviewer 20261029 审查）：在线构建产物名 `ridgericetalk`、离线包内交付名
# `ridgericetalk-server`（build-offline-bundle.sh 只打后者）。两者都必须认，否则
# --skip-build 路径（install-offline.sh 恒走此路）离线安装 100% 失败。
# 具体取值在 Stage 4（构建/复用后端）结束时确定。
SERVER_BIN=""

PUBLIC_ADDRESS=""
PUBLIC_ADDRESS_EXPLICIT=false
# G-5（网络适配收口）：与 deploy-baremetal.sh 同口径的参数。
# 全部默认空 / false —— 不传时生成的 .env 与改动前逐字节一致（可回滚）。
PUBLIC_ADMIN_ADDRESS_ARG=""
PUBLIC_LK_URL_ARG=""
MIRROR_PRESET_ARG=""
HTTP_PROXY_ARG=""
HTTPS_PROXY_ARG=""
NAT_MODE=false
SYSTEM_PROXY=false
PORT_API=8080
PORT_ADMIN=9090
PORT_LK_WS=7880
PORT_LK_TCP=7881
PORT_LK_UDP=7882
FORCE=false
SKIP_FRONTEND=false
SKIP_BUILD=false
# task-49（rc3 真机实测）：离线安装下 RRT_EMBEDDED_DEPS 默认 false —— 离线包自带/
# 系统预置依赖，若仍让服务端启动期联网下载（FFmpeg/LiveKit/netease），无外网机器
# 会卡在下载（进程活着但不监听 API）→ 健康检查 60s 超时 → 安装 RC=1。
# 在线安装/开发者路径默认仍为 true（行为不变）。本开关仅用于离线场景显式放行下载。
ALLOW_EMBEDDED_DEPS_DOWNLOAD=false
# N28（DES-20261002-01 §3.4）：TURN 参数化开关（--enable-turn），**默认关**。
# 本脚本不直接生成 livekit.yaml —— 服务端首次启动按 livekit/livekit.yaml.template
# 渲染（文件已存在则跳过渲染）。开启时在部署树内的模板追加 turn 块（udp 3478），
# 首启渲染即带出；证书场景（tls_port 5349）需要证书文件路径，embedded 轻量定位
# 不内置 TLS 三档，暂只支持 TURN over UDP。
ENABLE_TURN=false
TURN_UDP_PORT=3478
TURN_TLS_PORT=5349

# ============================================================
# 帮助信息
# ============================================================
show_help() {
    cat <<'EOF'
Usage: deploy-embedded.sh [OPTIONS]

RidgeRiceTalk 嵌入式依赖一键部署脚本（Linux/macOS）

Options:
  --help                    显示此帮助
  --public-address <url>    对外访问地址（可省略，自动探测；例如 http://203.0.113.7:8080）
  --public-admin-address <url> G-5：Admin 对外地址（默认不加入 CORS 白名单；显式给出才加，
                            例如 NAT 下 Admin 外部端口与 API 不同时）
  --public-lk-url <ws-url>  G-5：LiveKit 对外 WebSocket URL（默认 ws://127.0.0.1:<ws>，
                            桌面端会把 localhost 重写为 API 主机；反代/独立域名场景显式给）
  --mirror-preset <mode>    G-5：下载镜像预设 cn|global|auto（默认 auto，规则同 baremetal）
  --http-proxy <url>        G-5：经代理出网（curl/npm/git 等，导出 http_proxy）
  --https-proxy <url>       G-5：同上（HTTPS 流量，导出 https_proxy）
  --nat                     G-5：NAT/端口映射模式（必须显式 --public-address；
                            强制 use_external_ip=false 并打印端口映射清单）
  --system-proxy            G-5：把代理注入系统包管理器（apt/dnf，默认关，不改软件源）
  --deploy-dir <path>       部署目录（默认 /opt/ridgericetalk）
  --port-api <port>         API 端口（默认 8080）
  --port-admin <port>       Admin 端口（默认 9090）
  --port-lk-ws <port>       LiveKit WebSocket 端口（默认 7880）
  --port-lk-tcp <port>      LiveKit TCP 端口（默认 7881）
  --port-lk-udp <port>      LiveKit UDP 端口（默认 7882）
  --enable-turn             启用 LiveKit TURN over UDP（默认关，N28；3478/udp 需防火墙放行；
                            仅对首次渲染的 livekit.yaml 生效，已有 livekit.yaml 需先删除）
  --skip-frontend           跳过前端构建
  --skip-build              跳过后端构建（直接复制已有二进制）
  --force                   强制覆盖 .env.production
  --rotate-livekit-keys     轮换 LiveKit API Key/Secret（task-96）：检测到默认值
                            devkey/devsecret 时默认只告警+打印轮换命令；本开关才
                            真正生成新值写回 .env.production（备份 .bak.<UTC>，
                            需重启服务端生效；不改运行中实例）
  --allow-embedded-deps-download
                            离线安装下仍允许服务端启动期联网下载依赖（默认禁止）。
                            仅在确认目标机可出网时使用；否则无网机器会卡在下载。
EOF
}

# ============================================================
# 参数解析
# ============================================================
# DES-20261205-01 S6（审计 E-6）：保存原始参数。下方的提权自动重启（exec sudo）
# 发生在参数解析**之后**，那时 "$@" 已被 shift 消费完 —— 必须在此之前留一份，
# 否则提权重跑会丢掉用户的 --public-address 等全部参数。
_ORIG_ARGS=("$@")
while [[ $# -gt 0 ]]; do
    case "$1" in
        --help) show_help; exit 0 ;;
        --public-address) PUBLIC_ADDRESS="$2"; PUBLIC_ADDRESS_EXPLICIT=true; shift 2 ;;
        --public-admin-address) PUBLIC_ADMIN_ADDRESS_ARG="$2"; shift 2 ;;
        --public-lk-url) PUBLIC_LK_URL_ARG="$2"; shift 2 ;;
        --mirror-preset) MIRROR_PRESET_ARG="$2"; shift 2 ;;
        --http-proxy) HTTP_PROXY_ARG="$2"; shift 2 ;;
        --https-proxy) HTTPS_PROXY_ARG="$2"; shift 2 ;;
        --nat) NAT_MODE=true; shift ;;
        --system-proxy) SYSTEM_PROXY=true; shift ;;
        --deploy-dir) DEPLOY_DIR="$2"; shift 2 ;;
        --port-api) PORT_API="$2"; shift 2 ;;
        --port-admin) PORT_ADMIN="$2"; shift 2 ;;
        --port-lk-ws) PORT_LK_WS="$2"; shift 2 ;;
        --port-lk-tcp) PORT_LK_TCP="$2"; shift 2 ;;
        --port-lk-udp) PORT_LK_UDP="$2"; shift 2 ;;
        --enable-turn) ENABLE_TURN=true; shift ;;
        --skip-frontend) SKIP_FRONTEND=true; shift ;;
        --skip-build) SKIP_BUILD=true; shift ;;
        --force) FORCE=true; shift ;;
        # task-96：显式轮换 LiveKit API 密钥（默认只告警，不自动改已有部署）。
        --rotate-livekit-keys) ROTATE_LIVEKIT_KEYS=true; shift ;;
        # task-49：离线安装默认关闭运行期依赖下载；显式允许下载需本人签字式开关。
        --allow-embedded-deps-download) ALLOW_EMBEDDED_DEPS_DOWNLOAD=true; shift ;;
        *) fail "未知参数: $1"; show_help; exit 1 ;;
    esac
done

# --deploy-dir 生效修正（实测教训）：SERVER_DIR/STORAGE_DIR/ENV_FILE 原本在常量区
# 按默认值先行赋值，参数解析改了 DEPLOY_DIR 也不会传导 —— 表现为「--deploy-dir 只
# 影响复制目标，构建/启动仍落在默认 /opt/ridgericetalk」，会在现网部署树里编译并
# 试图覆盖运行中的二进制。必须在参数解析后重算全部派生路径。
# 复审 SH-8（部署侧，与 uninstall-embedded.sh 同一口径）：先规范化 DEPLOY_DIR 再重算派生路径。
# `--deploy-dir /opt/rrt/`（tab 补全的常见形态）、`/opt//rrt`、相对路径会让下游所有**字符串
# 判断**失真 —— 文件系统对重复/尾斜杠等价，字符串却不等。诊断实测（探针 probe-deploydir.sh
# 的先红基线）：Stage 2 安全闸的拒绝名单是逐字匹配，`/root/`、`/home/`、`//` 全部漏过
# （放行后直接 mkdir + 把项目复制进家目录根）；`--deploy-dir <源码目录>/` 与 PROJECT_DIR
# 字符串不等，「原地部署」被误判成「复制」分支；提权豁免与多实例预警同理。统一成
# 「绝对路径 + 无重复斜杠 + 无尾斜杠」。目录尚不存在时 readlink -f 输出为空，退化为手工拼接；
# 空串不规范化（保持为空，Stage 2 安全闸会拒绝）—— 若把空串拼成 $PWD，`--deploy-dir ""`
# 就会部署到用户执行命令时的当前目录，比拒绝危险得多。
if _norm="$(readlink -f "$DEPLOY_DIR" 2>/dev/null)" && [[ -n "$_norm" ]]; then
    DEPLOY_DIR="$_norm"
elif [[ -n "$DEPLOY_DIR" ]]; then
    [[ "$DEPLOY_DIR" == /* ]] || DEPLOY_DIR="$PWD/${DEPLOY_DIR#./}"
    while [[ "$DEPLOY_DIR" == *//* ]]; do DEPLOY_DIR="${DEPLOY_DIR//\/\//\/}"; done
fi
while [[ "$DEPLOY_DIR" == */ && "$DEPLOY_DIR" != "/" ]]; do DEPLOY_DIR="${DEPLOY_DIR%/}"; done
SERVER_DIR="$DEPLOY_DIR/server"
WEB_DIR="$DEPLOY_DIR/web"
STORAGE_DIR="$SERVER_DIR/storage"
ENV_FILE="$SERVER_DIR/.env.production"

# LiveKit 媒体端口语义澄清：rtc 的 udp/tcp 端口由服务端渲染 livekit.yaml 时固定为
# 7882/7881（internal/config DefaultLiveKitPorts，无环境变量配置面），只有 WS 端口
# （RRT_LIVEKIT_PORT）可错开 —— --port-lk-tcp/udp 仅作为防火墙放行清单参考。
if [[ "$PORT_LK_TCP" != "7881" ]] || [[ "$PORT_LK_UDP" != "7882" ]]; then
    warn "LiveKit 媒体端口由服务端固定为 7881(tcp)/7882(udp)，--port-lk-tcp/--port-lk-udp 仅影响 WS（$PORT_LK_WS 可配）与放行清单提示"
fi

# ============================================================
# task-49（rc3 真机实测缺陷）：RRT_EMBEDDED_DEPS 落盘值解析
# 离线安装（install-offline.sh 导出 RRT_OFFLINE=true）默认 false：离线包自带/
# 系统预置依赖，若仍让服务端在启动期下载 FFmpeg/LiveKit/netease，无外网机器会
# 卡在下载（进程活着但不监听 API）→ 健康检查 60s 超时 → 安装 RC=1。
# 在线安装与开发者路径默认保持 true（行为不变）。
# 优先级：显式 RRT_EMBEDDED_DEPS（true|false）> 离线默认 false > 在线默认 true。
# ============================================================
resolve_embedded_deps_value() {
    local v="${RRT_EMBEDDED_DEPS:-}"
    if [[ -n "$v" ]]; then
        case "$v" in
            true|false) printf '%s' "$v"; return 0 ;;
            *) return 1 ;;
        esac
    fi
    if [[ "${RRT_OFFLINE:-false}" == "true" || "${RRT_OFFLINE:-false}" == "1" ]]; then
        printf 'false'
    else
        printf 'true'
    fi
}

# 离线安装 + 运行期依赖下载 = 矛盾组合：离线包不含 third_party/models/services
# 依赖时，无网机器会静默卡在下载。此组合下 fail-fast 并给出补齐路径。
assert_offline_embedded_deps_safe() {
    local value="$1"
    [[ "$value" == "true" ]] || return 0
    if [[ "${RRT_OFFLINE:-false}" != "true" && "${RRT_OFFLINE:-false}" != "1" ]]; then
        return 0
    fi
    if [[ "$ALLOW_EMBEDDED_DEPS_DOWNLOAD" == "true" ]]; then
        info "离线安装但显式允许运行期依赖下载（--allow-embedded-deps-download）：请确认目标机可出网，否则服务端启动会卡在下载"
        return 0
    fi
    local missing=()
    [[ -d "$SERVER_DIR/third_party" ]] || missing+=("$SERVER_DIR/third_party（FFmpeg 等第三方依赖）")
    [[ -d "$SERVER_DIR/models" ]] || missing+=("$SERVER_DIR/models（TTS 等模型）")
    [[ -d "$DEPLOY_DIR/services/netease-api" ]] || missing+=("$DEPLOY_DIR/services/netease-api（网易云 API 服务）")
    (( ${#missing[@]} == 0 )) && return 0
    fail "离线安装下 RRT_EMBEDDED_DEPS=true 且缺少本地依赖：服务端会尝试联网下载，无网机器将卡死"
    local m
    for m in "${missing[@]}"; do
        fail "  缺失: $m"
    done
    fail "修复（三选一）："
    fail "  ① 推荐：不要显式设置 RRT_EMBEDDED_DEPS，离线安装默认即 false（不下载）"
    fail "  ② 把上述依赖放到对应目录（离线包可用 build-offline-bundle.sh 重新构建携带）"
    fail "  ③ 确认目标机可出网时，加 --allow-embedded-deps-download 重新执行"
    return 1
}

# --public-address 可省略（DES-2026-0912-03 §5.3 短板③）：
# 未显式提供时探测公网/本机 IP 作为默认值，交互终端下询问确认，
# 非交互场景（CI、SSH 管道）直接采用默认值 —— 绝不读 /dev/tty，
# 否则非交互 SSH 下 read /dev/tty 会直接崩脚本（N1 实测教训）。
# A1（FIX-20261003-01）：lib/net.sh 提前无条件加载 —— 私网判定（rrt_is_private_host）
# 在显式地址场景也需要，不能再只在「未显式给地址」分支里加载。
if [[ -f "$SCRIPT_DIR/lib/net.sh" ]]; then
    # shellcheck source=/dev/null
    source "$SCRIPT_DIR/lib/net.sh"
fi
# G-5 网络适配（2026-10-07 阿里云 RHEL 真机实证）：国内 VPS 上 go 默认走
# proxy.golang.org（被墙）会无限期卡死在模块下载。默认补 GOPROXY=goproxy.cn；
# 海外/已有代理环境设 RRT_GOPROXY=off 跳过，或 RRT_GOPROXY=<url> 覆盖。
if [[ -z "${GOPROXY:-}" && "${RRT_GOPROXY:-}" != "off" ]]; then
    export GOPROXY="${RRT_GOPROXY:-https://goproxy.cn,direct}"
fi
# G-5：镜像预设（cn|global|auto）——与 baremetal 同口径，数据表在 lib/mirrors.sh；
# 本脚本的下载点（Go/Node/LiveKit/GitHub/npm）统一读 rrt_mirror_preset。
# DES-20261205-01 §8 Q1/Q2：Q1/Q2 新增的 GitHub 下载走 rrt_mirror_urls（数据表在
# lib/mirrors.sh）——此前本脚本从未加载 mirrors.sh（baremetal 有 lib 加载循环，
# embedded 没有），调用点会静默退化为纯直连，「--mirror-preset cn」形同虚设
# （对抗审查确认的 blocker）。这里与 net.sh 同模式补加载；mirrors.sh 只定义函数、
# 依赖 net.sh 的 rrt_mirror_preset，顺序安全。
if [[ -f "$SCRIPT_DIR/lib/mirrors.sh" ]]; then
    # shellcheck source=/dev/null
    source "$SCRIPT_DIR/lib/mirrors.sh"
fi
if [[ -n "${MIRROR_PRESET_ARG}" ]]; then
    if declare -F rrt_mirror_preset_valid &>/dev/null && ! rrt_mirror_preset_valid "$MIRROR_PRESET_ARG"; then
        fail "--mirror-preset 仅支持 cn|global|auto（当前: $MIRROR_PRESET_ARG）"
        exit 2
    fi
    RRT_MIRROR_PRESET="$MIRROR_PRESET_ARG"
    info "镜像预设: $RRT_MIRROR_PRESET"
fi
# G-5：代理参数 → 标准环境变量（与 baremetal 同口径：小写优先，兼顾大写变体）
if [[ -n "${HTTP_PROXY_ARG}" ]]; then
    export http_proxy="$HTTP_PROXY_ARG" HTTP_PROXY="$HTTP_PROXY_ARG"
    info "已设置代理: http_proxy=$HTTP_PROXY_ARG"
fi
if [[ -n "${HTTPS_PROXY_ARG}" ]]; then
    export https_proxy="$HTTPS_PROXY_ARG" HTTPS_PROXY="$HTTPS_PROXY_ARG"
    info "已设置代理: https_proxy=$HTTPS_PROXY_ARG"
fi
# G-5：--system-proxy → 注入 apt/dnf 代理（默认关；失败只告警，不中止部署）
if [[ "$SYSTEM_PROXY" == "true" ]]; then
    if declare -F rrt_apply_system_proxy &>/dev/null; then
        RRT_DRY_RUN="${DRY_RUN:-false}" rrt_apply_system_proxy "${HTTP_PROXY_ARG}" "${HTTPS_PROXY_ARG}" \
            || warn "系统包管理器代理注入失败（已忽略，继续部署；可手动配置 apt/dnf 代理）"
    else
        warn "能力层缺少 rrt_apply_system_proxy，跳过系统代理注入"
    fi
fi
if [[ -z "$PUBLIC_ADDRESS" ]]; then
    DETECTED_IP=""
    _DETECT_SOURCE=""
    if declare -F rrt_public_ip &>/dev/null; then
        # 复用能力层公网 IP 探测（境外服务 → 云元数据兜底），只复用不改
        DETECTED_IP="$(rrt_public_ip 2>/dev/null || true)"
        [[ -n "$DETECTED_IP" ]] && _DETECT_SOURCE="public"
    fi
    if [[ -z "$DETECTED_IP" ]]; then
        # 回退：本机首个 IPv4（无外网/探测服务不可达时仍可局域网使用）
        DETECTED_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
        [[ -n "$DETECTED_IP" ]] && _DETECT_SOURCE="local"
    fi
    if [[ -z "$DETECTED_IP" ]]; then
        fail "--public-address 是必填参数（本次自动探测也未得到可用 IP）"
        info "示例：--public-address http://<服务器公网IP>:$PORT_API"
        exit 1
    fi

    DEFAULT_PUBLIC="http://$DETECTED_IP:$PORT_API"
    warn "未指定 --public-address，探测到默认地址: $DEFAULT_PUBLIC"
    # DES-20261205-01 S6（审计 F-04）：探测回退成私网/回环地址时醒目提示。
    # 背景：公网探测失败（国内访问 api.ipify 等常超时）会回退 `hostname -I` 首个地址，
    # 而它常常是 docker0 / veth / Tailscale / 云主机内网 NIC 的地址 —— 写进 CORS 白名单后
    # 外网客户端全部 403（与 N27 同症状），且「非交互模式直接采用」让这条提示此前被埋没。
    # 本判定复用能力层 rrt_is_private_host（私网 A/B/C 段 + 回环；CGNAT 不算私网，见 net.sh）。
    _DETECTED_IS_PRIVATE=false
    if declare -F rrt_is_private_host &>/dev/null && rrt_is_private_host "$DETECTED_IP"; then
        _DETECTED_IS_PRIVATE=true
    fi
    if [[ "$_DETECTED_IS_PRIVATE" == "true" ]]; then
        warn ""
        warn "⚠️  注意：探测到的 $DETECTED_IP 是内网/回环地址，不是公网 IP"
        warn "   （来源：$([[ "$_DETECT_SOURCE" == "local" ]] && echo '公网探测失败后回退本机网卡' || echo '探测服务返回了内网地址')）"
        warn "   若本机装有 docker / Tailscale / 云主机有内网网卡，几乎必然得到这种结果。"
        warn "   用它部署后：外网客户端的实时消息（WS）会被 CORS 拒绝（403）。"
        warn "   公网服务器请用 --public-address http://<公网IP或域名>:$PORT_API 重新运行；"
        warn "   仅局域网/内网使用则可直接继续。"
        warn ""
        _DETECTED_PRIVATE_NOTICE="$DETECTED_IP"
    else
        _DETECTED_PRIVATE_NOTICE=""
    fi
    if [[ -t 0 ]]; then
        # 仅交互终端询问；默认回车 = 确认
        ANSWER=""
        read -r -p "使用该地址？[Y/n] " ANSWER || ANSWER=""
        case "$ANSWER" in
            n*|N*)
                fail "已取消部署。请用 --public-address 指定地址后重试"
                exit 1
                ;;
            *)
                PUBLIC_ADDRESS="$DEFAULT_PUBLIC"
                ;;
        esac
    else
        warn "非交互模式：已采用探测地址，可用 --public-address 覆盖"
        PUBLIC_ADDRESS="$DEFAULT_PUBLIC"
    fi
else
    _DETECTED_PRIVATE_NOTICE=""
fi

# task-100：RRT_PUBLIC_ADDRESS 必须带实际对外端口，否则服务端拼出的附件/文件 URL
# 缺端口、外网打不开（t46 实测 502：http://t46.sjcmc.cn/... 应带 :21103）。
# 规则与桌面部署脚本一致：
#   1) 显式写了非默认端口 → 原样保留；
#   2) http 且未写端口 → 补 API 端口（直连/预构建包，对外端口就是 PORT_API）；
#   3) https 且未写端口 → 视为反代（443 对外），不补端口。
if declare -F rrt_port_of_address &>/dev/null; then
    _pub_addr="${PUBLIC_ADDRESS%/}"
    _pub_scheme="${_pub_addr%%://*}"
    _pub_port="$(rrt_port_of_address "$_pub_addr" 2>/dev/null || true)"
    if [[ -z "$_pub_port" && "$_pub_scheme" == "http" ]]; then
        PUBLIC_ADDRESS="${_pub_addr}:${PORT_API}"
        info "对外地址未写端口，已按 API 端口补全：$PUBLIC_ADDRESS"
    fi
fi

# A1（FIX-20261003-01 NJ-11 Critical）：LiveKit rtc.use_external_ip 按对外地址推导。
# 此前服务端默认渲染 use_external_ip: true，LAN/无公网环境 STUN 检测失败会产出
# 不可达公网候选 → ICE 全超时、语音全断（8080 实例手工改 false 后恢复，实证）。
# 规则：
#   显式 --public-address 为私网/本机（RFC1918/localhost）→ false
#   显式 --public-address 为公网/域名                     → true（与旧行为逐字节一致）
#   未显式给地址（探测地址，可能是 NAT 内网 IP）          → 保守 false
# 落点：向 .env.production 写 RRT_LIVEKIT_USE_EXTERNAL_IP（服务端渲染 livekit.yaml
# 时读取该变量）；为 true 时不写任何行 —— 服务端默认即 true，生成物不变。
LK_USE_EXTERNAL_IP=""
if declare -F rrt_derive_use_external_ip &>/dev/null; then
    LK_USE_EXTERNAL_IP="$(rrt_derive_use_external_ip "$PUBLIC_ADDRESS")"
    if [[ "$LK_USE_EXTERNAL_IP" == "false" ]]; then
        info "对外地址 $(rrt_host_of_address "$PUBLIC_ADDRESS") 为私网/本机 → use_external_ip=false（避免 STUN 产出不可达候选，NJ-11）"
    fi
fi
if [[ "$PUBLIC_ADDRESS_EXPLICIT" != "true" ]]; then
    # 未显式指定：探测到的「IP」可能是内网网卡地址（公网探测失败时回退 hostname -I），
    # 无法确认真有公网出口 → 保守关闭
    LK_USE_EXTERNAL_IP="false"
fi

# G-5：--nat 模式收口。NAT 后本机网卡上没有公网地址，自动探测不可靠 →
# 必须显式 --public-address；use_external_ip 一律 false；并打印端口映射清单。
if [[ -n "$PUBLIC_LK_URL_ARG" && "$PUBLIC_LK_URL_ARG" != ws://* && "$PUBLIC_LK_URL_ARG" != wss://* ]]; then
    fail "--public-lk-url 必须以 ws:// 或 wss:// 开头：$PUBLIC_LK_URL_ARG"
    exit 2
fi
if [[ "$NAT_MODE" == "true" ]]; then
    if [[ "$PUBLIC_ADDRESS_EXPLICIT" != "true" ]]; then
        fail "--nat 需要显式 --public-address <对外URL>（NAT 下自动探测不可靠）"
        exit 2
    fi
    LK_USE_EXTERNAL_IP="false"
    info "--nat 模式：use_external_ip=false。需在路由器/云安全组逐条映射并放通："
    printf '    API         %s/tcp\n' "$PORT_API"
    printf '    Admin       %s/tcp\n' "$PORT_ADMIN"
    printf '    LiveKit WS  %s/tcp\n' "$PORT_LK_WS"
    printf '    LiveKit TCP %s/tcp（服务端固定，必须 1:1）\n' "$PORT_LK_TCP"
    printf '    LiveKit UDP %s/udp（服务端固定，必须 1:1）\n' "$PORT_LK_UDP"
fi

TOTAL_STAGES=7
[[ "$SKIP_FRONTEND" == "true" ]] && TOTAL_STAGES=$((TOTAL_STAGES - 1))
[[ "$SKIP_BUILD" == "true" ]] && TOTAL_STAGES=$((TOTAL_STAGES - 1))

# ============================================================
# Stage 1/7: 检查依赖与端口
# ============================================================
stage 1 "$TOTAL_STAGES" "Checking dependencies and ports"

HAS_FATAL=false

# DES-20261205-01 S6（审计 E-6）：提权能力前置预检。
# 背景：本脚本要写 /opt/ridgericetalk（默认 DEPLOY_DIR）、/etc/logrotate.d，并可能
# 安装系统依赖。此前没有任何非 root 检查 —— 普通用户照 README 的 `curl … | bash`
# 运行时，会在 Stage 2 的 mkdir 处以裸 `Permission denied` 崩掉（set -e），无从排查。
# 约定（与下方工具链自动安装同一口径）：
#   root                      → 直接继续；
#   非 root + 免密 sudo 可用   → 自动提权重启自己（exec sudo -E），保持参数与环境；
#   非 root + 无免密 sudo      → **不**在管道里卡看不见的密码提示，直接给一条可复制的
#                                sudo 命令后退出。 novice 只需复制粘贴重跑。
# 豁免：DEPLOY_DIR 不在系统目录（用户家目录等）且已存在/可建时不强制 root ——
# 高级用户可自选无 root 部署，脚本内各写系统目录的动作本就有各自的降级分支。
if [[ "$(id -u)" != "0" ]]; then
    _NEED_PRIV=false
    case "$DEPLOY_DIR" in
        "$HOME"|"$HOME"/*) ;;   # 家目录下：不强制
        *) _NEED_PRIV=true ;;
    esac
    if [[ "$_NEED_PRIV" == "true" ]]; then
        # 只有「脚本是磁盘上的真实文件」才能 exec 重跑自己：`curl … | bash` 方式运行时
        # BASH_SOURCE 为空，SCRIPT_DIR 只是当前目录，重跑会执行到别的东西（或什么都不执行）。
        _SELF_SCRIPT="$SCRIPT_DIR/$(basename "${BASH_SOURCE[0]}")"
        if sudo -n true 2>/dev/null && [[ -n "${BASH_SOURCE[0]}" && -f "$_SELF_SCRIPT" ]]; then
            # 免密 sudo 可用：以 root 重新执行自己（保留参数与已导出的环境变量）。
            # 用 exec 避免留下两层进程；原 stdin 对本脚本已无意义（参数全在 argv/env）。
            info "检测到非 root 运行，且免密 sudo 可用 —— 自动以 root 权限重新执行"
            # "$_ORIG_ARGS[@]"：参数解析前的原始 argv（见文件上方定义处说明）
            exec sudo -E bash "$_SELF_SCRIPT" "${_ORIG_ARGS[@]}"
        fi
        if sudo -n true 2>/dev/null; then
            # 免密 sudo 可用但脚本不是磁盘文件（curl|bash 直灌本脚本）：无法安全地自动重跑。
            # 引导走官方入口 install.sh（它会 clone 后以文件形式调用本脚本，届时可自动提权）。
            fail "当前以非 root 运行（$DEPLOY_DIR 需要 root），且脚本是从管道读入的，无法自动提权重跑"
            info "请改用引导脚本部署（会自动处理提权）："
            info "  curl -fsSL ${RRT_INSTALL_SH_URL:-https://raw.githubusercontent.com/WuChangDM/RiceTalk-Server/main/install.sh} | bash"
            exit 1
        fi
        fail "当前用户无权写入 $DEPLOY_DIR（需要 root），且免密 sudo 不可用"
        info "请用 root 或 sudo 重跑（复制下面这条命令，把参数换成你刚才用的）："
        if [[ ${#_ORIG_ARGS[@]} -gt 0 ]]; then
            # 复审 SH-11：逐个加引号拼接，含空格的参数值（如 --deploy-dir "/opt/my app"）
            # 复制出去才不会被拆成多个参数。纯 bash 参数展开（单引号包裹，内部单引号换成 '\''
            # 这个 POSIX 标准写法），不依赖 sed 与 bash ≥ 4.4 的 ${arr[@]@Q}，兼容 bash 3.2。
            # 往返验证见 probe-quote.sh（空格 / 单引号 / 双引号+$ / 换行 / 反斜杠）。
            _ORIG_QUOTED=""
            for _a in "${_ORIG_ARGS[@]}"; do _ORIG_QUOTED+=" '${_a//\'/\'\\\'\'}'"; done
            info "  sudo -E bash $_SELF_SCRIPT$_ORIG_QUOTED"
        else
            info "  sudo -E bash $_SELF_SCRIPT"
        fi
        exit 1
    fi
fi

# ------------------------------------------------------------
# DES-20261205-01 S6（复审 DOC-1）：不支持的发行版**前置闸门**。
# 此前：SUSE 等系统能被 rrt_os_family 识别，但 lib/pkg.sh 没有 zypper 后端 —— 脚本会
# 一路跑到 Stage 1 的依赖自动安装，在 pkg.sh 的 unknown 分支才 exit 1。复审补强的完整
# 链条：全新 openSUSE/SLES 上 Stage 1 会**先**把 Go 工具链解压到 /usr/local/go（含
# `rm -rf /usr/local/go`），之后才因依赖装不上而失败 —— 在一个不被支持的系统上动了系统
# 目录。文档承诺「明确报错退出、不做任何安装动作」，只有把闸门放在**任何安装动作之前**
# 这句话才成立。
# 加载方式（复审 DOC-1 补强项）：主脚本此前从未在顶层 source lib/os.sh —— rrt_os_family /
# rrt_pkg_manager 只存在于 rrt_install_sysdeps 的子 shell 里，在主脚本中调用它们恒为空
# （`2>/dev/null || true` 把 command not found 也吞掉了）。若直接在主脚本调用，闸门会
# **恒触发**，把每一台正常的机器都拦下。所以这里在子 shell 内 source os.sh 取值，
# 与 rrt_install_sysdeps 加载 pkg.sh 同一模式，不污染主脚本的命名空间；
# 且该子 shell 里没有 apt-get()/dnf() 等同名包装函数，探测天然干净（复审 SH-1）。
# 例外：显式 --skip-build 的离线安装（install-offline.sh）不编译、不装系统依赖，不在此拦截。
# ------------------------------------------------------------
if [[ "$SKIP_BUILD" != "true" ]]; then
    _GATE_PM="" _GATE_FAM="" _GATE_PRETTY=""
    if [[ -f "$SCRIPT_DIR/lib/os.sh" ]]; then
        # shellcheck source=lib/os.sh disable=SC2034
        _GATE="$( (
            source "$SCRIPT_DIR/lib/os.sh"
            # PRETTY_NAME 也经 os.sh 取（而不是另写 `. /etc/os-release`）：同一个可注入的
            # os-release 路径，测试与真实环境读的是同一份文件。
            printf '%s|%s|%s' "$(rrt_pkg_manager 2>/dev/null || true)" "$(rrt_os_family 2>/dev/null || true)" "$(rrt_os_pretty_name 2>/dev/null || true)"
        ) 2>/dev/null )" || _GATE=""
        _GATE_PM="${_GATE%%|*}"; _GATE_REST="${_GATE#*|}"; _GATE_FAM="${_GATE_REST%%|*}"; _GATE_PRETTY="${_GATE_REST#*|}"
    fi
    if [[ -z "$_GATE_PM" || "$_GATE_PM" == "unknown" ]]; then
        fail "无法识别本系统的包管理器（支持 apt-get / dnf / yum / apk），已中止，未做任何改动"
        info "  发行版族: ${_GATE_FAM:-未知}    系统: ${_GATE_PRETTY:-未知}"
        case "$_GATE_FAM" in
            suse) info "  SUSE/openSUSE 暂不支持：脚本尚未实现 zypper 安装分支。请改用 Debian 系或 RHEL 系系统。" ;;
        esac
        info "  本脚本未对系统做任何改动。"
        exit 1
    fi
fi

# DES-20261205-01 S4（审计 F-01/F-05）：提权助手。Stage 1 的依赖自动安装要写系统目录
# （apt/dnf/apk），非 root 下裸调用会以发行版各自的 lock file 报错裸露给新手
# （E: Could not open lock file / User cannot write to repo ...），可读性极差。
# 约定：root → 直接执行；非 root 且 sudo -n 可用 → 经 sudo 执行；
#       非 root 且 无免密 sudo → 返回 2（调用方据此给「请用 sudo 重跑」的可读提示，
#       不在管道/非交互环境里卡在看不见的密码提示上）。
# （V6 死代码清理 2026-12-06：rrt_priv 无任何调用点 —— 提权判定最终收敛在
#   rrt_install_sysdeps 自己的 `id -u` / `sudo -n` 检查里，本函数整体移除。）

# DES-20261205-01 S4：依赖自动安装的统一出口（root 检查 + 索引刷新 + 安装）。
# 返回 0=已安装/已就位；1=包管理器安装失败；2=无提权能力（未做任何安装）。
# 说明：lib/pkg.sh 的 rrt_pkg_update/rrt_pkg_install 在无法识别包管理器时是 exit 1
# 而非 return —— 这里放在子 shell 里调用，把「直接退出整个脚本」收敛成一个返回码，
# 让 Stage 1 的 HAS_FATAL 汇总闸统一决定去留。
# 用法: rrt_install_sysdeps <逻辑依赖名...>
rrt_install_sysdeps() {
    [[ -f "$SCRIPT_DIR/lib/pkg.sh" ]] || { warn "能力层 lib/pkg.sh 不可用，无法自动安装: $*"; return 1; }
    if [[ "$(id -u)" != "0" ]] && ! sudo -n true 2>/dev/null; then
        return 2
    fi
    # 复审 SH-9：日志文件按次生成，不再固定写 /tmp/rrt-sysdeps.log。
    # 固定路径的两个问题：① 同机并发/连续的两次部署共用一个文件，后一次 `>` 截断覆盖前一次，
    # 第一次失败时 tail 出的可能不是自己的日志；② /tmp 是全机可写的，别的用户预先建了同名路径
    # （或它恰好是个目录）时重定向失败，包管理器**根本没运行**，这里却报「系统依赖自动安装失败」
    # —— 依赖其实装得上（假失败）。mktemp 建的文件属主是本次运行的用户、权限 0600，两者都不存在。
    # 没有 mktemp 的极简系统退回「带 PID 的路径」（每次运行仍是独立文件）。
    local _sysdeps_log=""
    if command -v mktemp >/dev/null 2>&1; then
        _sysdeps_log="$(mktemp "${TMPDIR:-/tmp}/rrt-sysdeps.XXXXXX" 2>/dev/null || true)"
    fi
    if [[ -z "$_sysdeps_log" ]]; then
        _sysdeps_log="${TMPDIR:-/tmp}/rrt-sysdeps.$$"
        : > "$_sysdeps_log" 2>/dev/null || _sysdeps_log=""
    fi
    (
        # shellcheck source=lib/pkg.sh
        source "$SCRIPT_DIR/lib/pkg.sh"
        # apt/dnf 后端内部是裸 apt-get / dnf 调用，非 root 时经 sudo 包装。
        # 做法：在同一子 shell 内定义同名 shell 函数接管命令解析（pkg.sh 就是在本
        # 子 shell 里 source 并执行的，函数对其内部调用生效——2026-12-05 实测验证）。
        # ⚠️ apt-get 的 DEBIAN_FRONTEND 必须经 `sudo env VAR=…` 传入：sudo 不会解析
        #    命令名前的 VAR=value 前缀，写成 `sudo VAR=x apt-get` 会把 "VAR=x" 当成
        #    命令名（实测 rc=127 not found）——Debian/Ubuntu 新手自动装依赖必挂。
        if [[ "$(id -u)" != "0" ]]; then
            apt-get()  { sudo env DEBIAN_FRONTEND=noninteractive apt-get "$@"; }
            dnf()      { sudo dnf "$@"; }
            yum()      { sudo yum "$@"; }
            apk()      { sudo apk "$@"; }
        fi
        rrt_pkg_update && rrt_pkg_install "$@"
    ) >"${_sysdeps_log:-/dev/null}" 2>&1
    local rc=$?
    case "$rc" in
        0) ;;
        2) ;;
        *)
            warn "系统依赖自动安装失败: $*（日志末尾见下）"
            [[ -n "$_sysdeps_log" ]] && tail -n 5 "$_sysdeps_log" 2>/dev/null | sed 's/^/      /'
            ;;
    esac
    # 用完即删（成功、失败、无提权三种结局都走这里）
    [[ -n "$_sysdeps_log" ]] && rm -f "$_sysdeps_log"
    return "$rc"
}

# DES-20261205-01 S4：按发行版族给「可直接复制」的手动安装命令（自动安装失败时的出口）。
# 与 lib/pkg.sh 的映射表同源；pkg.sh 不可用时退化为按家族硬编码，保证一定有输出。
rrt_manual_install_hint() {
    local family
    family="$(rrt_os_family 2>/dev/null || true)"
    if [[ -z "$family" ]]; then
        # type -P：只认可执行文件 —— 本函数恰在「自动安装失败」时被调用，而失败现场
        # （非 root 子 shell）里存在 apt-get()/dnf()/yum()/apk() 同名包装函数，
        # 用 command -v 会恒判为 debian，给 RHEL 用户一条 apt 命令（复审 SH-1）。
        if type -P apt-get >/dev/null 2>&1; then family=debian
        elif type -P dnf >/dev/null 2>&1 || type -P yum >/dev/null 2>&1; then family=rhel
        elif type -P apk >/dev/null 2>&1; then family=alpine
        else family=unknown; fi
    fi
    case "$family" in
        debian) printf 'sudo apt-get install -y %s' "$*" ;;
        rhel)   printf 'sudo dnf install -y %s' "$*" ;;
        alpine) printf 'sudo apk add --no-cache %s' "$*" ;;
        *)      printf '# 未识别的发行版：请安装 %s' "$*" ;;
    esac
}

# DES-20261205-01 S4：Go 版本校验（审计仲裁剔除项，与 F-01 同一 Stage 4 失败点）。
# go.mod 要求 go 1.25；PATH 上的旧版 go（如发行版源自带的 1.19）此前只打印不校验，
# 到 Stage 4 才以晦涩的编译错误失败。不达标 → 返回 1，调用方走既有的自动安装分支。
# 用法: rrt_go_meets_minimum <最低版本，如 1.25>
rrt_go_meets_minimum() {
    local min="${1:-1.25}" ver
    ver="$(go version 2>/dev/null | awk '{print $3}')"   # 形如 go1.25.10
    [[ -n "$ver" ]] || return 1
    ver="${ver#go}"
    # 取前三段比较（sort -V 对 1.25 与 1.25.10 这类不等长版本号是正确的）
    local highest
    highest="$(printf '%s\n%s\n' "$min" "$ver" | sort -V | tail -n 1)"
    [[ "$highest" == "$ver" ]]
}

# A2（FIX-20261003-01 NJS-1）：先尝试并入标准位置的 Go 再判定，杜绝
# 「Go 已装但 sudo PATH 无」被误判为未安装而中止（报错文案在无外网 VM 是死路）
# DES-20261205-01 S4（审计仲裁剔除项）：版本不达标（< 1.25，如发行版源自带的
# golang-go 1.19）视同未安装，落入下方 N30 自动安装分支——此前只打印不校验，
# 到 Stage 4 才以晦涩的编译错误失败。
if rrt_ensure_go_on_path && rrt_go_meets_minimum 1.25; then
    GV=$(go version)
    ok "Go runtime: $GV"
else
    if rrt_ensure_go_on_path; then
        warn "Go 版本过低（$(go version 2>/dev/null || echo '未知')），源码构建需要 Go 1.25+ —— 将自动安装新版本到 /usr/local/go"
    fi
    # N30：裸机自动安装 Go（国内优先 golang.google.cn 官方镜像，失败回退 go.dev）。
    # root 直接装；非 root 时借助 sudo（交互终端会提示密码，无人值守可用 sudo -n 预配置）。
    _GO_VER=1.25.10  # 对齐 go.mod toolchain，避免构建期再拉工具链
    case "$(uname -m)" in aarch64|arm64) _go_arch=arm64 ;; *) _go_arch=amd64 ;; esac
    _tar_as_root() {
        if [[ "$(id -u)" == "0" ]]; then
            rm -rf /usr/local/go && tar -C /usr/local -xzf "$1"
        elif sudo -n true 2>/dev/null; then
            sudo rm -rf /usr/local/go && sudo tar -C /usr/local -xzf "$1"
        else
            sudo rm -rf /usr/local/go && sudo tar -C /usr/local -xzf "$1"
        fi
    }
    _go_ok=false
    # 复查 R-0：下载器 curl 优先、wget 回退；两者都没有时不盲目进循环（否则每轮都是
    # `curl: command not found` 被短路吞掉，用户只看到「自动安装失败原因通常是外网不可达」——
    # 指错了方向）。Alpine 最小镜像默认只有 wget；引导脚本 install.sh 已不再把 curl 当硬依赖，
    # 所以「只有 wget」是会真实走到这里的路径。
    _dl=""
    if command -v curl >/dev/null 2>&1; then _dl=curl
    elif command -v wget >/dev/null 2>&1; then _dl=wget
    fi
    # _rrt_fetch <url> <outfile>：用探测到的下载器取一个文件到指定路径
    _rrt_fetch() {
        if [[ "$_dl" == curl ]]; then
            curl -fsSL --connect-timeout 10 -o "$2" "$1"
        elif [[ "$_dl" == wget ]]; then
            wget -q --timeout=30 --tries=1 -O "$2" "$1"
        else
            return 127
        fi
    }
    if [[ -z "$_dl" ]]; then
        fail "无法自动安装 Go：本机既没有 curl 也没有 wget（下载 Go 发行包需要二者之一）"
        info "  请任装其一后重跑：  Debian/Ubuntu: apt-get install -y curl    RHEL 系: dnf install -y curl    Alpine: apk add --no-cache curl"
    fi
    # SH-9 同类收口：下载的 tarball 不用固定路径 /tmp/rrt-go.tar.gz —— 同机并发的两次
    # 部署会互相覆盖（第二次读到第一次写了一半的文件，解压失败，报「外网不可达」误导排查）。
    # mktemp 按次生成；没有 mktemp 时退回带 PID 的路径（每次运行仍独立）。
    _RRT_GO_TGZ=""
    if command -v mktemp >/dev/null 2>&1; then
        _RRT_GO_TGZ="$(mktemp "${TMPDIR:-/tmp}/rrt-go.XXXXXX" 2>/dev/null || true)"
    fi
    [[ -z "$_RRT_GO_TGZ" ]] && _RRT_GO_TGZ="${TMPDIR:-/tmp}/rrt-go.$$.tar.gz"
    for _base in "https://golang.google.cn/dl" "https://go.dev/dl"; do
        info "Go 未安装，尝试自动安装 $_GO_VER（$_base → /usr/local/go）…"
        if [[ -n "$_dl" ]] \
            && _rrt_fetch "$_base/go$_GO_VER.linux-$_go_arch.tar.gz" "$_RRT_GO_TGZ" \
            && _tar_as_root "$_RRT_GO_TGZ" \
            && /usr/local/go/bin/go version >/dev/null 2>&1; then
            export PATH="/usr/local/go/bin:$PATH"
            ok "Go runtime（自动安装）: $(go version)"
            _go_ok=true
            break
        fi
    done
    rm -f "$_RRT_GO_TGZ"
    if [[ "$_go_ok" != "true" ]]; then
        [[ -x /usr/local/go/bin/go ]] && export PATH="/usr/local/go/bin:$PATH" \
            && ok "Go runtime（已装于 /usr/local/go）: $(go version)" && _go_ok=true
    fi
    if [[ "$_go_ok" != "true" ]]; then
        fail "Go runtime not found. Please install Go 1.25+ from https://go.dev/dl/"
        info "若已安装：标准位置（/usr/local/go/bin、/usr/lib/go*/bin、~/go/bin）均未找到，请确认安装路径或 export PATH=<go/bin>:\$PATH"
        info "自动安装失败原因通常是外网不可达：可手动下载 go$_GO_VER.linux-$_go_arch.tar.gz 后解压到 /usr/local"
        HAS_FATAL=true
    fi
fi

if command -v node &>/dev/null; then
    NV=$(node -v)
    ok "Node.js: $NV"
else
    # DES-20261205-01 §6 P2：无 npm 的机器音乐机器人静默不可用（此前只有一行 WARN，
    # 用户进客户端点音乐没反应、无任何指引）。升级为三句话：影响面 + 装法 + 幂等补装。
    info "  未检测到系统 Node.js —— 部署时自动下载内置运行时（third_party/node，需要外网）"
    info "  下载失败则音乐机器人（网易云）不可用，其余功能不受影响；也可自行安装 Node ≥18 后重跑"
fi

if command -v npm &>/dev/null; then
    NV=$(npm -v)
    ok "npm: $NV"
else
    warn "npm not found. Netease API npm install will fail."
fi

if command -v git &>/dev/null; then
    ok "git: $(git --version)"
else
    warn "git not found. Cannot verify repository state."
fi

# ------------------------------------------------------------
# DES-20261205-01 S4（审计 F-01 / F-05）：C 工具链 + opus 开发库检查前移到 Stage 1
# 并自动安装。此前这些检查在 Stage 4：缺失时直接 exit 1 且只给 Debian 包名
# （Alibaba Cloud Linux 3 等默认镜像无 gcc，新手在装完 Go、建完前端之后才卡死，
# 照抄 `dnf install build-essential` 得到 No match for argument，无法自行恢复）。
# 仅源码构建路径需要（--skip-build 用现成二进制，不触发）。
# ------------------------------------------------------------
if [[ "$SKIP_BUILD" != "true" ]]; then
    # 提权能力预检：自动安装要写系统目录。非 root 且无免密 sudo 时不在管道里
    # 卡看不见的密码提示，直接给「请用 sudo 重跑」的可读提示并判 fatal。
    _CAN_INSTALL_SYSPATHS=true
    if [[ "$(id -u)" != "0" ]] && ! sudo -n true 2>/dev/null; then
        _CAN_INSTALL_SYSPATHS=false
    fi

    # (1) C 编译器
    if command -v gcc >/dev/null 2>&1 || command -v cc >/dev/null 2>&1; then
        ok "C compiler: $(command -v gcc >/dev/null 2>&1 && gcc --version | head -n1 || cc --version | head -n1)"
    else
        info "未找到 C 编译器（音乐机器人 opus 编码硬依赖 CGO），尝试自动安装…"
        if [[ "$_CAN_INSTALL_SYSPATHS" != "true" ]]; then
            fail "缺少 C 编译器，且当前非 root、无免密 sudo，无法自动安装"
            info "请用 root 或 sudo 重跑本命令：sudo bash deploy-embedded.sh …"
            HAS_FATAL=true
        elif rrt_install_sysdeps build-essential pkg-config; then
            ok "C compiler（自动安装）: $(gcc --version | head -n1)"
        else
            fail "C 编译器自动安装失败。请手动安装后重跑："
            info "  $(rrt_manual_install_hint gcc make)"
            HAS_FATAL=true
        fi
    fi

    # (2) pkg-config（go cgo 用它定位 opus/opusfile；缺失时 cgo 报 executable file not found）
    if command -v pkg-config >/dev/null 2>&1; then
        ok "pkg-config: $(pkg-config --version)"
    else
        info "未找到 pkg-config（cgo 定位 opus 开发库所需），尝试自动安装…"
        if [[ "$_CAN_INSTALL_SYSPATHS" != "true" ]]; then
            fail "缺少 pkg-config，且当前非 root、无免密 sudo，无法自动安装"
            info "请用 root 或 sudo 重跑本命令：sudo bash deploy-embedded.sh …"
            HAS_FATAL=true
        elif rrt_install_sysdeps pkg-config; then
            ok "pkg-config（自动安装）: $(pkg-config --version)"
        else
            fail "pkg-config 自动安装失败。请手动安装后重跑："
            info "  $(rrt_manual_install_hint pkg-config)"
            HAS_FATAL=true
        fi
    fi

    # (3) opus / opusfile 开发库
    #     RHEL 系：opusfile-devel 在 EPEL 仓库——先装 epel-release（与 baremetal L1807 同口径；
    #     此前 embedded 缺这一步，dnf 因 opusfile-devel 不在基础源返回非 0，只 WARN 后
    #     go build 以裸 `Package opusfile not found` 退出）。epel-release 在 apt/apk 列为 `-`，
    #     rrt_pkg_names 会跳过，故三族可统一调用。
    if command -v pkg-config >/dev/null 2>&1 && pkg-config --exists opus 2>/dev/null && pkg-config --exists opusfile 2>/dev/null; then
        ok "opus dev libs: opus $(pkg-config --modversion opus), opusfile $(pkg-config --modversion opusfile)"
    else
        info "opus/opusfile 开发库缺失（音乐机器人 CGO 依赖），尝试自动安装…"
        _family="$(rrt_os_family 2>/dev/null || true)"
        if [[ "$_family" == "rhel" ]]; then
            rrt_install_sysdeps epel-release || warn "EPEL 仓库启用失败——若下方 opus 安装失败，请手动启用 EPEL"
        fi
        if [[ "$_CAN_INSTALL_SYSPATHS" != "true" ]]; then
            fail "缺少 opus/opusfile 开发库，且当前非 root、无免密 sudo，无法自动安装"
            info "请用 root 或 sudo 重跑本命令：sudo bash deploy-embedded.sh …"
            HAS_FATAL=true
        elif rrt_install_sysdeps libopus-dev libopusfile-dev; then
            ok "opus dev libs（自动安装）: opus $(pkg-config --modversion opus 2>/dev/null), opusfile $(pkg-config --modversion opusfile 2>/dev/null)"
        else
            # F-05：安装失败不再只 WARN 后让 go build 裸错退出，而是明确 FAIL 中止
            fail "opus/opusfile 开发库自动安装失败——音乐机器人（CGO）无法构建"
            if [[ "$_family" == "rhel" ]]; then
                info "  RHEL 系需先启用 EPEL（opusfile-devel 在 EPEL 仓库）："
                info "  $(rrt_manual_install_hint epel-release) && $(rrt_manual_install_hint opus-devel opusfile-devel)"
            else
                info "  请手动安装后重跑：$(rrt_manual_install_hint libopus-dev libopusfile-dev)"
            fi
            info "  若不需要音乐机器人，可改用离线包部署（见 README 离线安装一节）"
            HAS_FATAL=true
        fi
    fi
fi

check_port() {
    local port="$1"
    local name="$2"
    if command -v ss &>/dev/null; then
        if ss -tln 2>/dev/null | awk '{print $4}' | grep -qE ":${port}$"; then
            fail "Port $port ($name) is already in use"
            HAS_FATAL=true
            return
        fi
    elif command -v netstat &>/dev/null; then
        if netstat -tln 2>/dev/null | awk '{print $4}' | grep -qE ":${port}$"; then
            fail "Port $port ($name) is already in use"
            HAS_FATAL=true
            return
        fi
    fi
    ok "Port $port ($name) is available"
}

# A5（FIX-20261003-01 NJS-2/N35）：UDP 端口占用检查 —— ss -tln / netstat -tln
# 只列 TCP 监听，此前 7882/udp 完全不在检查范围内（多实例共存时必然漏报）
check_port_udp() {
    local port="$1"
    local name="$2"
    if command -v ss &>/dev/null; then
        if ss -uln 2>/dev/null | awk '{print $4}' | grep -qE ":${port}$"; then
            fail "Port $port/udp ($name) is already in use"
            HAS_FATAL=true
            return
        fi
    elif command -v netstat &>/dev/null; then
        if netstat -uln 2>/dev/null | awk '{print $4}' | grep -qE ":${port}$"; then
            fail "Port $port/udp ($name) is already in use"
            HAS_FATAL=true
            return
        fi
    fi
    ok "Port $port/udp ($name) is available"
}

check_port "$PORT_API" "API"
check_port "$PORT_ADMIN" "Admin"
check_port "$PORT_LK_WS" "LiveKit WebSocket"
check_port "$PORT_LK_TCP" "LiveKit TCP"
check_port_udp "$PORT_LK_UDP" "LiveKit UDP"

# A5（FIX-20261003-01 NJS-2/N35）：多实例共存预警 —— LiveKit 媒体端口（7881/tcp、
# 7882/udp）由服务端固定渲染、无环境变量配置面，两套实例无法同时提供语音；
# 检测到既有 ridgericetalk 实例（systemd 活动单元或默认部署目录）时提前明示，
# 避免新手部署到一半才发现要与现网实例打架（实测 N35 旅程被迫 systemctl stop 现网）。
_COEXIST_REASON=""
if command -v systemctl &>/dev/null && systemctl is-active ridgericetalk &>/dev/null; then
    _COEXIST_REASON="systemd 服务 ridgericetalk 正在运行（既有部署）"
elif [[ -d "/opt/ridgericetalk" && "$DEPLOY_DIR" != "/opt/ridgericetalk" ]]; then
    _COEXIST_REASON="默认部署目录 /opt/ridgericetalk 已存在（疑似另一套部署）"
fi
if [[ -n "$_COEXIST_REASON" ]]; then
    warn "多实例共存警告：$_COEXIST_REASON"
    warn "  LiveKit 媒体端口固定为 7881(tcp)/7882(udp)（服务端写死，--port-lk-tcp/udp 改不了），两套实例不能同时跑语音 —— 后启动者 LiveKit 起不来或媒体中断"
    info "  处置：先停既有实例再继续（systemctl stop ridgericetalk；或 kill \$(cat /opt/ridgericetalk/server/storage/server.pid)），并确认本次部署的端口规划与其余端口（API/Admin/LK-WS）不冲突"
fi

# 幂等重跑（与 Stage 7 的「已在运行跳过启动」配套）：pid 文件里的进程是
# 本部署自己的服务，它占用自己的端口是预期而非冲突，不判 fatal —— 否则
# 服务一旦跑起来，重跑脚本必然死在 Stage 1，永远走不到 Stage 7 的幂等路径。
ALREADY_RUNNING=false
if [[ -f "$STORAGE_DIR/server.pid" ]]; then
    _running_pid="$(cat "$STORAGE_DIR/server.pid" 2>/dev/null || true)"
    if [[ -n "$_running_pid" ]] && kill -0 "$_running_pid" 2>/dev/null; then
        ALREADY_RUNNING=true
        info "检测到本部署已在运行 (pid $_running_pid)"
    fi
fi

if [[ "$HAS_FATAL" == "true" ]] && [[ "$ALREADY_RUNNING" != "true" ]]; then
    echo -e "\n${C_RED}[ABORTED]${C_RESET} Please install missing dependencies or free occupied ports and rerun."
    exit 1
fi
if [[ "$HAS_FATAL" == "true" ]] && [[ "$ALREADY_RUNNING" == "true" ]]; then
    warn "端口被占用，但本部署服务已在运行 —— 按幂等重跑继续（如为其他程序占用请先排查）"
fi
# ------------------------------------------------------------
# Node 运行时 + 网易云 API（音乐机器人，2026-12-09）
# 网易云服务需要 Node ≥18；系统没有时下载固定版本到 third_party/node（离线包可预置）。
# 服务源码在 $DEPLOY_DIR/services/netease-api（node_modules 被 rsync 排除，需 npm ci）。
# 全部失败只降级音乐模块，不阻断主服务。
# ------------------------------------------------------------
NODE_VERSION="${RRT_NODE_VERSION:-22.14.0}"
NODE_BIN=""
NPM_BIN=""
NETEASE_DIR="$DEPLOY_DIR/services/netease-api"
NETEASE_PORT=3300

rrt_fetch_url() { # <url> <dst>
    if command -v curl >/dev/null 2>&1; then
        curl -fSL --connect-timeout 20 --retry 2 -o "$2" "$1"
    elif command -v wget >/dev/null 2>&1; then
        wget -q -T 30 -t 2 -O "$2" "$1"
    else
        return 1
    fi
}

rrt_http_ok() { # <url>
    if command -v curl >/dev/null 2>&1; then
        curl -s -o /dev/null -m 2 "$1"
    elif command -v wget >/dev/null 2>&1; then
        wget -q -O /dev/null -T 2 "$1"
    else
        return 1
    fi
}

ensure_node_runtime() {
    local maj=""
    if command -v node >/dev/null 2>&1; then
        maj="$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/')"
        if [[ -n "$maj" && "$maj" -ge 18 ]]; then
            NODE_BIN="$(command -v node)"
            NPM_BIN="$(command -v npm || true)"
            ok "Node.js: $(node -v)"
            return 0
        fi
        info "系统 Node 版本过低（$(node -v)），改用内置运行时"
    fi
    local dir="$DEPLOY_DIR/third_party/node"
    if [[ -x "$dir/bin/node" ]]; then
        NODE_BIN="$dir/bin/node"
        NPM_BIN="$dir/bin/npm"
        export PATH="$dir/bin:$PATH"
        ok "Node.js(内置): $("$NODE_BIN" -v)"
        return 0
    fi
    # 离线包：third_party/ 预置 node-v*-linux-*.tar.gz，就地解压（避免包内 >100MB 单文件）
    local tb
    for tb in "$DEPLOY_DIR"/third_party/node-v*-linux-*.tar.gz; do
        [[ -f "$tb" ]] || continue
        info "从离线包解压 Node 运行时: $(basename "$tb")"
        mkdir -p "$dir"
        if tar -xzf "$tb" -C "$dir" --strip-components=1; then
            NODE_BIN="$dir/bin/node"
            NPM_BIN="$dir/bin/npm"
            export PATH="$dir/bin:$PATH"
            ok "Node.js(离线) 就绪: $("$NODE_BIN" -v)"
            return 0
        fi
    done
    if [[ "${RRT_OFFLINE:-false}" == "true" || "${RRT_OFFLINE:-}" == "1" ]]; then
        warn "离线模式且离线包未含 Node（third_party/node 或 node-*.tar.gz）：网易云不可用"
        return 1
    fi
    local arch file dl u sums want got ok_dl=false
    case "$(uname -m)" in
        x86_64|amd64) arch=x64 ;;
        aarch64|arm64) arch=arm64 ;;
        *) warn "不支持的架构 $(uname -m)，跳过 Node 安装（网易云不可用）"; return 1 ;;
    esac
    file="node-v${NODE_VERSION}-linux-${arch}.tar.gz"
    dl="$DEPLOY_DIR/third_party/.${file}.$$"
    mkdir -p "$DEPLOY_DIR/third_party"
    for u in "https://npmmirror.com/mirrors/node/v${NODE_VERSION}/${file}" \
             "https://nodejs.org/dist/v${NODE_VERSION}/${file}"; do
        info "下载 Node.js ${NODE_VERSION} (${arch}) ..."
        if rrt_fetch_url "$u" "$dl"; then ok_dl=true; break; fi
    done
    if [[ "$ok_dl" != "true" ]]; then
        rm -f "$dl"
        warn "Node 下载失败（网易云音乐不可用；可装系统 Node ≥18 后重跑）"
        return 1
    fi
    sums="$dl.sums"
    for u in "https://npmmirror.com/mirrors/node/v${NODE_VERSION}/SHASUMS256.txt" \
             "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"; do
        rrt_fetch_url "$u" "$sums" && break
    done
    if [[ -s "$sums" ]]; then
        want="$(grep " ${file}\$" "$sums" | awk '{print $1}' | head -1)"
        got="$(sha256sum "$dl" 2>/dev/null | awk '{print $1}')"
        if [[ -z "$want" || "$want" != "$got" ]]; then
            rm -f "$dl" "$sums"
            warn "Node 校验失败（sha256 不符），已丢弃"
            return 1
        fi
        rm -f "$sums"
    else
        warn "无法获取 Node 校验文件，跳过 sha256 校验"
    fi
    mkdir -p "$dir"
    if ! tar -xzf "$dl" -C "$dir" --strip-components=1; then
        rm -f "$dl"
        warn "Node 解压失败"
        return 1
    fi
    rm -f "$dl"
    NODE_BIN="$dir/bin/node"
    NPM_BIN="$dir/bin/npm"
    export PATH="$dir/bin:$PATH"
    ok "Node.js(内置) 就绪: $("$NODE_BIN" -v)"
}

ensure_netease_deps() {
    [[ -f "$NETEASE_DIR/app.js" ]] || { info "未找到 services/netease-api，跳过网易云服务"; return 0; }
    [[ -n "$NODE_BIN" ]] || return 1
    if [[ -d "$NETEASE_DIR/node_modules/express" ]]; then
        ok "netease-api 依赖已就位"
        return 0
    fi
    # 离线包：services/netease-api/node_modules.tar.gz 预置依赖，就地解压
    if [[ -f "$NETEASE_DIR/node_modules.tar.gz" ]]; then
        info "从离线包解压 netease-api 依赖..."
        if tar -xzf "$NETEASE_DIR/node_modules.tar.gz" -C "$NETEASE_DIR"; then
            ok "netease-api 依赖已解压"
            return 0
        fi
        warn "netease-api 依赖解压失败"
        return 1
    fi
    if [[ "${RRT_OFFLINE:-false}" == "true" || "${RRT_OFFLINE:-}" == "1" ]]; then
        warn "离线模式且离线包未含 netease-api 依赖：网易云不可用"
        return 1
    fi
    info "安装 netease-api 依赖（npm ci，镜像 npmmirror）..."
    local -a npm_cmd
    if [[ -n "$NPM_BIN" ]]; then
        npm_cmd=("$NPM_BIN")
    else
        npm_cmd=("$NODE_BIN" "$(dirname "$NODE_BIN")/../lib/node_modules/npm/bin/npm-cli.js")
    fi
    if ( cd "$NETEASE_DIR" && "${npm_cmd[@]}" ci --omit=dev --ignore-scripts --no-audit --no-fund \
            --registry=https://registry.npmmirror.com ); then
        ok "netease-api 依赖安装完成"
    else
        warn "netease-api 依赖安装失败（网易云不可用；可重跑本脚本）"
        return 1
    fi
}

start_netease_api() {
    [[ -f "$NETEASE_DIR/app.js" ]] || return 0
    [[ -n "$NODE_BIN" ]] || { warn "无 Node，网易云服务未启动"; return 1; }
    local pidf="$STORAGE_DIR/netease.pid" logf="$SERVER_DIR/logs/netease.log" old
    if [[ -f "$pidf" ]]; then
        old="$(cat "$pidf" 2>/dev/null || true)"
        if [[ -n "$old" ]] && kill -0 "$old" 2>/dev/null; then
            kill "$old" 2>/dev/null || true
            sleep 1
        fi
        rm -f "$pidf"
    fi
    if rrt_http_ok "http://127.0.0.1:${NETEASE_PORT}/"; then
        info "netease-api 已在运行（端口 ${NETEASE_PORT}）"
        return 0
    fi
    ( cd "$NETEASE_DIR" && PORT="$NETEASE_PORT" nohup "$NODE_BIN" app.js > "$logf" 2>&1 & echo $! > "$pidf" )
    local i
    for i in $(seq 1 30); do
        if rrt_http_ok "http://127.0.0.1:${NETEASE_PORT}/"; then
            ok "netease-api 已启动（端口 ${NETEASE_PORT}，pid $(cat "$pidf" 2>/dev/null)）"
            return 0
        fi
        sleep 1
    done
    warn "netease-api 启动后未响应（见 $logf）"
    return 1
}


# ============================================================
# Stage 2/7: 准备部署目录
# ============================================================
stage 2 "$TOTAL_STAGES" "Preparing deployment directory"

# Safety: refuse to delete well-known system paths or paths outside /opt
if [[ -z "$DEPLOY_DIR" ]] || [[ "$DEPLOY_DIR" == "/" ]] || [[ "$DEPLOY_DIR" == "/root" ]] || [[ "$DEPLOY_DIR" == "/home" ]]; then
    fail "Refusing to deploy to unsafe directory: $DEPLOY_DIR"
    exit 1
fi

if [[ "$DEPLOY_DIR" != "$PROJECT_DIR" ]]; then
    info "Copying project to $DEPLOY_DIR ..."
    mkdir -p "$DEPLOY_DIR"
    # 排除项必须锚定 /server/ 前缀：这些是**运行时**目录（third_party/models/
    # storage/logs 都在 server/ 下），只该在 server/ 顶层匹配 —— 曾经用裸名字
    # exclude，把源码包 server/internal/storage 一并排除，导致部署树缺包、
    # go build 报「is not in std」的诡异失败（实测教训）。.git/node_modules/
    # .env* 任意层都该排，保留裸名。
    _rsync_args=(--exclude='.git' --exclude='node_modules' --exclude='/server/storage' --exclude='/server/logs' --exclude='.env*')
    _tar_args=(--exclude='./.git' --exclude='node_modules' --exclude='./server/storage' --exclude='./server/logs' --exclude='.env*')
    # 离线包的 server/models（TTS 模型）与 server/third_party（EasyTier）是有意入包的资产：
    # 仅在线部署排除这两个重型运行时目录（它们由部署脚本自行下载/构建）。
    if [[ "${RRT_OFFLINE:-}" != "true" && "${RRT_OFFLINE:-}" != "1" ]]; then
        _rsync_args+=(--exclude='/server/third_party' --exclude='/server/models')
        _tar_args+=(--exclude='./server/third_party' --exclude='./server/models')
    fi
    if command -v rsync &>/dev/null; then
        rsync -a "${_rsync_args[@]}" "$PROJECT_DIR/" "$DEPLOY_DIR/"
    else
        # cp -r would copy .git etc, so use tar for a clean copy
        mkdir -p "$DEPLOY_DIR"
        (cd "$PROJECT_DIR" && tar -cf - "${_tar_args[@]}" . | tar -xf - -C "$DEPLOY_DIR")
    fi
    ok "Project copied to $DEPLOY_DIR"
else
    info "Deploy directory is the project directory; skipping copy"
fi

mkdir -p "$STORAGE_DIR" "$SERVER_DIR/logs" "$SERVER_DIR/webhost/dist"
ok "Directories ready"

# 音乐模块依赖：Node 运行时（系统优先，否则内置下载）+ 网易云 API 依赖
ensure_node_runtime || true
ensure_netease_deps || true

# 离线包：third_party/ffmpeg.tar.gz + ffprobe.tar.gz（静态二进制过大，拆包入离线包）
_ffbin="$SERVER_DIR/third_party/ffmpeg/bin"
if [[ ! -x "$_ffbin/ffmpeg" || ! -x "$_ffbin/ffprobe" ]]; then
    if [[ -f "$DEPLOY_DIR/third_party/ffmpeg.tar.gz" || -f "$DEPLOY_DIR/third_party/ffprobe.tar.gz" ]]; then
        mkdir -p "$_ffbin"
        [[ -f "$DEPLOY_DIR/third_party/ffmpeg.tar.gz" ]] && tar -xzf "$DEPLOY_DIR/third_party/ffmpeg.tar.gz" -C "$_ffbin"
        [[ -f "$DEPLOY_DIR/third_party/ffprobe.tar.gz" ]] && tar -xzf "$DEPLOY_DIR/third_party/ffprobe.tar.gz" -C "$_ffbin"
        chmod 755 "$_ffbin/ffmpeg" "$_ffbin/ffprobe" 2>/dev/null || true
        [[ -x "$_ffbin/ffmpeg" && -x "$_ffbin/ffprobe" ]] && ok "ffmpeg/ffprobe 已从离线包解压"
    fi
fi

# ============================================================
# Stage 3/7: 构建前端
# ============================================================
# 将仓库自带的预构建产物放到服务端真正读取的路径。
# 源：$PROJECT_DIR/webhost/dist/<name>（仓库根级，rsync 也会复制到 $DEPLOY_DIR/webhost/dist，
# 但服务端从不读那个路径——见 internal/server/paths.go webhostDir）。
# 注意：定义在 if/else 之外——下方 --skip-frontend 分支也要用它。
copy_prebuilt_frontend() {
    local name="$1"
    local src="$PROJECT_DIR/webhost/dist/$name"
    local dst="$SERVER_DIR/webhost/dist/$name"
    [[ -f "$src/index.html" ]] || return 1
    mkdir -p "$dst"
    cp -r "$src/." "$dst/"
    return 0
}

if [[ "$SKIP_FRONTEND" != "true" ]]; then
    stage 3 "$TOTAL_STAGES" "Building frontend"

    # ------------------------------------------------------------
    # DES-20261205-01 S2（审计 F-02，blocker）：前端产物三级降级链。
    # 此前：npm 缺失 → 一句 warn 跳过整个 Stage 3 → 部署照常打印 Ready，
    # 但 /admin 是 404（服务端读 $SERVER_DIR/webhost/dist/<name>，此时是空目录），
    # 新手无法完成 Owner 初始化且完全不知道缺了什么。
    # 现在：① npm 源码构建 → ② 回退拷贝仓库自带预构建产物（webhost/dist，git 跟踪）
    #        → ③ 都没有才 fail-fast，绝不静默假成功。
    # admin 是完成初始设置的必经入口（缺失=致命）；voice 网页端已归档（缺失=降级提示）。
    # ------------------------------------------------------------

    # 单个前端的产物落位（三级降级）。参数：name / 是否致命（true=缺失即中止）
    place_frontend() {
        local name="$1" fatal="$2"
        local built=false
        local src="$WEB_DIR/$name"

        # ① 源码构建
        if command -v npm &>/dev/null && [[ -d "$src" ]]; then
            info "Building $name frontend..."
            if (cd "$src" && npm ci) && (cd "$src" && npm run build); then
                mkdir -p "$SERVER_DIR/webhost/dist/$name"
                cp -r "$src/dist/"* "$SERVER_DIR/webhost/dist/$name/"
                ok "$name frontend built and copied"
                built=true
            else
                warn "$name 前端源码构建失败（npm ci / npm run build）—— 回退到仓库预构建产物"
                info "常见原因：package-lock.json 不同步、网络问题、缺少原生构建工具"
            fi
        elif command -v npm &>/dev/null; then
            info "$name 前端源码目录不存在（$src）—— 使用仓库预构建产物"
        fi

        # ② 预构建产物兜底
        if [[ "$built" != "true" ]]; then
            if copy_prebuilt_frontend "$name"; then
                ok "$name frontend: 使用仓库预构建产物（未重新构建）"
                built=true
            fi
        fi

        # ③ 全部失败
        if [[ "$built" != "true" ]]; then
            if [[ "$fatal" == "true" ]]; then
                fail "$name 前端产物不可用：既无法源码构建（npm 缺失或构建失败），仓库也无预构建产物"
                info "没有 admin 前端则无法打开管理页面完成初始设置（/admin 将 404）—— 不做假成功部署"
                info "处置：安装 Node.js 18+ 后重跑，或检查仓库完整性（webhost/dist/$name）"
                exit 1
            else
                warn "$name 前端产物不可用（非致命，功能降级）"
            fi
        fi
    }

    place_frontend "voice" false
    place_frontend "admin" true

    # 一致性自检：admin 是初始设置的必经入口，index.html 必须已落位到服务端读取的路径
    if [[ ! -f "$SERVER_DIR/webhost/dist/admin/index.html" ]]; then
        fail "admin 前端产物未落位：$SERVER_DIR/webhost/dist/admin/index.html 不存在（/admin 将 404）"
        exit 1
fi
else
    info "Skipping frontend build as requested"
    # --skip-frontend：优先用部署目录外的源码构建产物，其次用仓库预构建产物
    [[ -d "$PROJECT_DIR/web/voice/dist" ]] && cp -r "$PROJECT_DIR/web/voice/dist/"* "$SERVER_DIR/webhost/dist/voice/" 2>/dev/null
    [[ -d "$PROJECT_DIR/web/admin/dist" ]] && cp -r "$PROJECT_DIR/web/admin/dist/"* "$SERVER_DIR/webhost/dist/admin/" 2>/dev/null
    if [[ ! -f "$SERVER_DIR/webhost/dist/admin/index.html" ]]; then
        copy_prebuilt_frontend "admin" || true
    fi
    if [[ ! -d "$SERVER_DIR/webhost/dist/voice" ]] || ! ls "$SERVER_DIR/webhost/dist/voice" >/dev/null 2>&1; then
        copy_prebuilt_frontend "voice" || true
    fi
fi

# ============================================================
# Stage 4/7: 构建后端
# ============================================================
BUILD_STAGE=4
[[ "$SKIP_FRONTEND" == "true" ]] && BUILD_STAGE=3

if [[ "$SKIP_BUILD" != "true" ]]; then
    stage "$BUILD_STAGE" "$TOTAL_STAGES" "Building backend"
    cd "$SERVER_DIR"
    # -buildvcs=false：tar 分发/非 git 目录部署时 go build 默认的 VCS stamping 会
    # 因读不到 .git 直接失败（实测 exit status 128）；版本信息改由下方 ldflags 注入
    # （源目录是 git 仓库时），否则保持 version.go 默认值 —— 与 M7 已知的
    # 「embedded 未注入」口径一致，但 git 分发场景现在也能注入了。
    BUILD_LDFLAGS=""
    if command -v git &>/dev/null && [[ -d "$PROJECT_DIR/.git" ]]; then
        _build_commit="$(git -C "$PROJECT_DIR" rev-parse --short HEAD 2>/dev/null || true)"
        if [[ -n "$_build_commit" ]]; then
            BUILD_LDFLAGS="-X ridgericetalk/core/version.Commit=$_build_commit -X ridgericetalk/core/version.BuildTime=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
            ok "版本注入: commit=$_build_commit"
        fi
    fi
    # 音乐机器人的 opus 编码硬依赖 CGO：交叉编译（如在 Windows/macOS 上 GOOS=linux）
    # 时 go 会自动 CGO_ENABLED=0，产物能启动但播放必挂（实测 2026-10-04 新手实例
    # nocgo 二进制，playnow 报 "music bot requires CGO"）。显式设闸防静默回归。
    # CGO_ENABLED=0 闸 + C 编译器/opus 开发库断言保留为**防御性兜底**：
    # DES-20261205-01 S4 起这些依赖的检查与自动安装已前移到 Stage 1（失败早暴露、
    # 报错按发行版族给可复制的命令）。走到这里仍缺失，说明 Stage 1 的自动安装
    # 「返回成功但未真正装上」——不再在此处重复安装逻辑，只断言并指向 Stage 1。
    if [[ "${CGO_ENABLED:-}" == "0" ]]; then
        fail "检测到 CGO_ENABLED=0：主程序音乐机器人需要 CGO(opus)，请原生构建或配置 C 交叉工具链"
        exit 1
    fi
    if ! command -v gcc >/dev/null 2>&1 && ! command -v cc >/dev/null 2>&1; then
        fail "未找到 C 编译器(gcc/cc)：音乐机器人 opus 编码硬依赖 CGO（Stage 1 的自动安装未生效）"
        info "请手动安装后重跑：$(rrt_manual_install_hint gcc make)"
        exit 1
    fi
    if ! pkg-config --exists opus 2>/dev/null || ! pkg-config --exists opusfile 2>/dev/null; then
        fail "opus/opusfile 开发库不可用（pkg-config --exists opus/opusfile 失败；Stage 1 的自动安装未生效）"
        if [[ "$(rrt_os_family 2>/dev/null || true)" == "rhel" ]]; then
            info "请手动安装后重跑：$(rrt_manual_install_hint epel-release) && $(rrt_manual_install_hint opus-devel opusfile-devel)"
        else
            info "请手动安装后重跑：$(rrt_manual_install_hint libopus-dev libopusfile-dev)"
        fi
        exit 1
    fi

    # ------------------------------------------------------------
    # DES-20261205-01 S3（实跑 A3）：低内存机器的编译内存约束 + OOM 识别。
    # 2026-12-04 阿里云 2C2G 实测：无 swap 时单个 compile 进程涨到 1061MB 被 OOM killer
    # 杀（可用仅 1227MB），脚本报裸 `signal: killed` 退出，新手无从判断。
    # 内存 < 3.5GB 时用 `-p 1`（包级串行编译）压低并发峰值；≥3.5GB 维持 go 默认并行
    # （编译命令与此前逐字节等价，产物无差）。
    # ⚠️ 已知边界（未实测）：-p 1 限制的是并行编译的**包数**，不限制单个 compile 进程
    #    自身的内存。2G 无 swap 机器能否仅靠 -p 1 编过，取决于最大单包的峰值——
    #    V4 真机验证；编不过时由下方 OOM 识别给出 swap 指引。
    # ------------------------------------------------------------
    _mem_total_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
    _swap_total_kb="$(awk '/^SwapTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
    GO_BUILD_PARALLELISM=""
    if [[ "$_mem_total_kb" -gt 0 && "$_mem_total_kb" -lt 3500000 ]]; then
        GO_BUILD_PARALLELISM="-p 1"
        info "检测到内存 < 3.5GB（$(awk "BEGIN{printf \"%.1f\", $_mem_total_kb/1024/1024}")GB）—— go build 使用 -p 1 串行编译以压低内存峰值（耗时会长一些）"
        if [[ "$_swap_total_kb" -eq 0 ]]; then
            warn "本机无 swap：若编译仍因内存不足被杀，按收尾提示加 2G swap 后重跑"
        fi
    fi

    # OOM 特征识别：go build 被 OOM killer 杀时表现为 `signal: killed`（exit 2）
    # 或子进程 137；这里包一层捕获退出码并探测内核日志，给出可执行的恢复指引。
    # 用法: rrt_go_build_memguard <go build 参数...>
    rrt_go_build_memguard() {
        local rc=0 out
        # 复审 SH-5：dmesg 的 OOM 判定只看「本次构建期间新增」的内核日志行。
        # 此前是 `dmesg | tail -n 50 | grep 'killed process'` —— 不看时间：只要本次开机以来
        # 发生过 OOM，且该记录还留在最后 50 行里（小内存 VPS 的内核日志稀疏，能留很久），
        # 之后**任何**一次非 OOM 的编译失败（磁盘满、cgo 链接错误、模块拉取失败）都会被判成
        # 「内存不足 —— 不是代码问题」，把人引向「加 swap 重跑」的死路。
        # 做法：构建前记下 dmesg 的行数作游标，失败后只检查游标**之后**的行。不解析时间戳
        # （dmesg -T 的格式随 locale/版本变化），只比较行数 —— 内核环形缓冲区被写满绕回时
        # 行数可能回落，那种情况游标失效，保守地视为「没有新增 OOM 证据」而不采信旧记录。
        local dmesg_before=""
        if command -v dmesg >/dev/null 2>&1; then
            # tr：BSD/macOS 的 wc 从 stdin 读时会用空格左填充；非 root 读不到内核日志时得到 0
            dmesg_before="$(dmesg 2>/dev/null | wc -l | tr -d '[:space:]')"
        fi
        out="$("$@" 2>&1)" || rc=$?
        printf '%s\n' "$out"
        if [[ "$rc" -eq 0 ]]; then
            return 0
        fi
        # 判定 OOM：① 编译输出自带 OOM 签名（最直接）；② 本次构建期间内核日志新增了 OOM 记录
        local oom_hit=false
        if printf '%s\n' "$out" | grep -qiE 'signal: killed|exit status 137|cannot allocate memory|out of memory'; then
            oom_hit=true
        elif [[ -n "$dmesg_before" ]] && command -v dmesg >/dev/null 2>&1; then
            local dmesg_after
            dmesg_after="$(dmesg 2>/dev/null | wc -l | tr -d '[:space:]')"
            if [[ "$dmesg_after" -ge "$dmesg_before" ]]; then
                if dmesg 2>/dev/null | tail -n +"$((dmesg_before + 1))" | grep -qiE 'killed process|out of memory: killed'; then
                    oom_hit=true
                fi
            fi
        fi
        if [[ "$oom_hit" == "true" ]]; then
            echo -e "\n${C_RED}[FAIL]${C_RESET} 后端编译因内存不足被系统终止（OOM）—— 不是代码问题，是机器内存不够。"
            info "二选一（推荐 ①，2 核 2G 机器实测加 2G swap 后可编过）："
            info "  ① 加 2G swap 后重跑本命令："
            info "       fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile"
            info "  ② 换 ≥ 4G 内存的机器"
            [[ "$rc" -eq 137 ]] && return 137
            return "$rc"
        fi
        return "$rc"
    }

    # BUILD_LDFLAGS 含空格，必须整体作为 -ldflags 的单个参数传递
    # （教训：unquoted 展开会让 -X 直达 go 顶层参数，报 "flag provided but not defined: -X"）
    #
    # N2（ETXTBSY）：已部署机器服务在跑时，go build/cp 直接写运行中的二进制
    # 必报 "text file busy" 而中断——先构建到 .new 临时名再 mv 原子换装
    # （mv 只换目录项，运行中进程继续持有旧 inode），重跑不再依赖先停服务。
    # rrt_go_build_memguard 捕获输出以识别 OOM；非 OOM 失败原样透传输出与退出码。
    # shellcheck disable=SC2086  # GO_BUILD_PARALLELISM 为空或单个 "-p 1"，需分词
    if [[ -n "$BUILD_LDFLAGS" ]]; then
        rrt_go_build_memguard go build $GO_BUILD_PARALLELISM -ldflags "$BUILD_LDFLAGS" -buildvcs=false -o ridgericetalk.new ./cmd/server
    else
        # shellcheck disable=SC2086
        rrt_go_build_memguard go build $GO_BUILD_PARALLELISM -buildvcs=false -o ridgericetalk.new ./cmd/server
    fi
    mv -f ridgericetalk.new ridgericetalk
    SERVER_BIN="$SERVER_DIR/ridgericetalk"
    ok "Backend built: $SERVER_BIN（已原子换装；重启服务后生效）"

    # 迁移工具随主二进制一起构建（对齐 deploy-baremetal.sh 编译先例）；
    # 刚编译的产物必为本机格式，无需 baremetal 的 ELF magic 校验
    info "Building migration tool: go build -o ridgericetalk-migrate ./cmd/migrate/"
    if [[ -n "$BUILD_LDFLAGS" ]]; then
        rrt_go_build_memguard go build $GO_BUILD_PARALLELISM -ldflags "$BUILD_LDFLAGS" -buildvcs=false -o ridgericetalk-migrate.new ./cmd/migrate/
    else
        # shellcheck disable=SC2086
        rrt_go_build_memguard go build $GO_BUILD_PARALLELISM -buildvcs=false -o ridgericetalk-migrate.new ./cmd/migrate/
    fi
    mv -f ridgericetalk-migrate.new ridgericetalk-migrate
    ok "Migration tool built: $SERVER_DIR/ridgericetalk-migrate"

    # ------------------------------------------------------------
    # DES-20261205-01 §8 Q2 ②（NJ-39）：编译 TTS worker + 归位 sherpa 共享库。
    # 主进程按「主二进制同目录存在 tts-worker」自动发现 worker（ttsworker.FindWorkerBin）；
    # embedded 此前只编 server 与 migrate，worker 从未产出 → TTS 恒不可用。
    #
    # 与 baremetal Stage 7（deploy-baremetal.sh）同口径：同环境（CGO_ENABLED=1）、同
    # ldflags、先写 .new 再 mv（ETXTBSY）、失败不阻断（主服务不受影响，仅 TTS 降级）。
    # 差异：sherpa 共享库不放 /usr/local/lib + ldconfig（改系统目录、卸载留残留），
    # 而是归位到 $SERVER_DIR/lib/，由 .env.production 的 LD_LIBRARY_PATH 指向 ——
    # 删部署目录即干净，契合 embedded「不污染系统」的定位。
    #
    # 为什么必须归位：worker 的 cgo 链接带 -Wl,-rpath,<Go 模块缓存>/…/lib/<arch>
    # （sherpa-onnx-go-linux 的 build_linux_*.go）。构建机上能跑，但模块缓存会被
    # `go clean -modcache` 清掉、路径带版本号 —— 二进制对构建环境有隐性依赖。
    # ------------------------------------------------------------
    if [[ -d cmd/tts-worker ]]; then
        info "编译 TTS worker（CGO_ENABLED=${CGO_ENABLED:-1}）: go build -o tts-worker ./cmd/tts-worker/"
        _tts_build_ok=false
        if [[ -n "$BUILD_LDFLAGS" ]]; then
            # shellcheck disable=SC2086
            if rrt_go_build_memguard go build $GO_BUILD_PARALLELISM -ldflags "$BUILD_LDFLAGS" -buildvcs=false -o tts-worker.new ./cmd/tts-worker/; then
                _tts_build_ok=true
            fi
        else
            # shellcheck disable=SC2086
            if rrt_go_build_memguard go build $GO_BUILD_PARALLELISM -buildvcs=false -o tts-worker.new ./cmd/tts-worker/; then
                _tts_build_ok=true
            fi
        fi
        if [[ "$_tts_build_ok" == "true" ]] && mv -f tts-worker.new tts-worker; then
            ok "TTS worker 编译完成: $SERVER_DIR/tts-worker"
            # 归位 sherpa 共享库（worker 运行时依赖，见上）。
            # 模块目录用 go list 取（不写死 @v1.13.3 —— go.mod 升级后写死的路径会失效）；
            # go list 失败时回退到通配符匹配。架构目录名与 sherpa-onnx-go-linux 的布局一致。
            _sherpa_mod_dir=""
            if command -v go &>/dev/null; then
                _sherpa_mod_dir="$(go list -m -f '{{.Dir}}' github.com/k2-fsa/sherpa-onnx-go-linux 2>/dev/null || true)"
            fi
            if [[ -z "$_sherpa_mod_dir" || ! -d "$_sherpa_mod_dir/lib" ]]; then
                _sherpa_mod_dir="$(ls -d "$(go env GOPATH 2>/dev/null)/pkg/mod/github.com/k2-fsa/sherpa-onnx-go-linux@"* 2>/dev/null | sort -V | tail -1 || true)"
            fi
            case "$(uname -m)" in
                x86_64|amd64) _sherpa_lib_arch="x86_64-unknown-linux-gnu" ;;
                aarch64|arm64) _sherpa_lib_arch="aarch64-unknown-linux-gnu" ;;
                *)            _sherpa_lib_arch="" ;;
            esac
            if [[ -n "$_sherpa_lib_arch" && -d "$_sherpa_mod_dir/lib/$_sherpa_lib_arch" ]]; then
                mkdir -p "$SERVER_DIR/lib"
                # 先写 .new 再 mv：运行中的旧 worker 仍持有旧 inode（与二进制换装同理）
                _sherpa_lib_ok=true
                for _so in "$_sherpa_mod_dir/lib/$_sherpa_lib_arch"/*.so; do
                    [[ -f "$_so" ]] || continue
                    cp "$_so" "$SERVER_DIR/lib/$(basename "$_so").new" || _sherpa_lib_ok=false
                done
                if [[ "$_sherpa_lib_ok" == "true" ]]; then
                    for _so in "$SERVER_DIR/lib"/*.so.new; do
                        [[ -f "$_so" ]] || continue
                        chmod 755 "$_so"
                        mv -f "$_so" "${_so%.new}"
                    done
                    ok "sherpa-onnx 共享库已归位: $SERVER_DIR/lib"
                else
                    warn "sherpa-onnx 共享库复制失败 —— TTS 不可用（主服务不受影响）"
                    rm -f "$SERVER_DIR/lib"/*.so.new 2>/dev/null || true
                fi
            else
                warn "未找到 sherpa-onnx 共享库（架构: ${_sherpa_lib_arch:-未知}），TTS 不可用（主服务不受影响）"
            fi
        else
            rm -f tts-worker.new 2>/dev/null || true
            warn "TTS worker 编译失败（主服务不受影响，TTS 将不可用）"
            info "排查: cd $SERVER_DIR && CGO_ENABLED=1 go build -o tts-worker ./cmd/tts-worker/"
        fi
    else
        warn "未找到 cmd/tts-worker 源码目录，跳过 TTS worker 编译（TTS 将不可用）"
    fi
else
    stage "$BUILD_STAGE" "$TOTAL_STAGES" "Skipping backend build"
    # H-1：离线包内是 ridgericetalk-server，在线产物是 ridgericetalk。
    # 离线升级时部署目录可能残留旧的 ridgericetalk（在线构建产物），它不能盖过包内
    # 的正式版二进制 —— 离线模式优先 ridgericetalk-server。
    _cands=("$SERVER_DIR/ridgericetalk" "$SERVER_DIR/ridgericetalk-server")
    if [[ "${RRT_OFFLINE:-false}" == "true" || "${RRT_OFFLINE:-}" == "1" ]]; then
        _cands=("$SERVER_DIR/ridgericetalk-server" "$SERVER_DIR/ridgericetalk")
    fi
    for _cand in "${_cands[@]}"; do
        if [[ -f "$_cand" ]]; then
            SERVER_BIN="$_cand"
            break
        fi
    done
    # 在 Windows 上打包（git-bash/NTFS）时 chmod 不落盘，tar 内可能记录 0644 →
    # Linux 解包后不可执行。这里补一次 +x，避免「文件在但起不来」的隐蔽失败。
    if [[ -n "$SERVER_BIN" && ! -x "$SERVER_BIN" ]]; then
        chmod +x "$SERVER_BIN" 2>/dev/null || true
        # P1-2（reviewer 20261029）：chmod 后必须校验 -x，不能只靠 `|| true` 就当成功
        # （NTFS 实测：chmod 返回 0 但 mode 仍 0644，随后启动静默失败）。
        if [[ ! -x "$SERVER_BIN" ]]; then
            fail "无法为 $SERVER_BIN 设置可执行位（目标文件系统可能 noexec 挂载或权限不足）"
        fi
    fi
    if [[ -z "$SERVER_BIN" ]]; then
        fail "No existing binary at $SERVER_DIR/ridgericetalk or $SERVER_DIR/ridgericetalk-server and --skip-build requested"
        exit 1
    fi
    ok "Using existing binary: $SERVER_BIN"
fi

# ============================================================
# Stage 5/7: 生成环境配置
# ============================================================
ENV_STAGE=5
[[ "$SKIP_FRONTEND" == "true" ]] && ENV_STAGE=$((ENV_STAGE - 1))
[[ "$SKIP_BUILD" == "true" ]] && ENV_STAGE=$((ENV_STAGE - 1))

stage "$ENV_STAGE" "$TOTAL_STAGES" "Generating environment configuration"

if [[ -f "$ENV_FILE" ]] && [[ "$FORCE" != "true" ]]; then
    warn "$ENV_FILE already exists. Use --force to overwrite."
else
    # Generate a random JWT secret
    # 回退分支禁止「cat | tr | head」管道形态：set -o pipefail 下 head 提前关闭
    # 管道会让命令替换整体返回 141（SIGPIPE），set -e 直接杀死脚本——精简系统
    # （无 openssl 的容器/最小化镜像）必现，实测于 Debian 12 容器矩阵。
    # 改用重定向读 urandom + 整体 || true 兜底。
    JWT_SECRET="$(openssl rand -hex 32 2>/dev/null || tr -dc 'a-z0-9' < /dev/urandom 2>/dev/null | head -c 64 || true)"
    CSRF_SECRET="$(openssl rand -hex 32 2>/dev/null || tr -dc 'a-z0-9' < /dev/urandom 2>/dev/null | head -c 64 || true)" 
    # LiveKit API 密钥对：服务端渲染 livekit.yaml 与签发语音 token 共用（D18 一致性）。
    # 不生成的话回落 devkey + 默认短 secret，LiveKit 启动自校验直接退出
    # （"secret is too short, should be at least 32 characters" 实测）。
    LK_API_KEY="rrt$(openssl rand -hex 6 2>/dev/null || tr -dc 'a-z0-9' < /dev/urandom 2>/dev/null | head -c 12 || true)"
    LK_API_SECRET="$(openssl rand -hex 24 2>/dev/null || tr -dc 'a-z0-9' < /dev/urandom 2>/dev/null | head -c 48 || true)"

    # N27：CORS 白名单协议由实际对外地址推导（useHttps + 实际端口），禁止硬编码
    # 协议。PUBLIC_ADDRESS 默认 http://... → 推导结果与旧硬编码逐字节一致。
    CORS_LOCAL_SCHEME="http"
    case "$PUBLIC_ADDRESS" in
        https://*|wss://*) CORS_LOCAL_SCHEME="https" ;;
    esac
    # G-5：CORS 白名单。默认与改动前逐字节一致（PUBLIC_ADDRESS + localhost 双端口）；
    # 仅显式 --public-admin-address 时追加 Admin 对外地址（NAT 外部端口不同场景）。
    if [[ -n "${PUBLIC_ADMIN_ADDRESS_ARG}" ]]; then
        CORS_PUBLIC_VALUE="$PUBLIC_ADDRESS,$PUBLIC_ADMIN_ADDRESS_ARG,${CORS_LOCAL_SCHEME}://localhost:$PORT_API,${CORS_LOCAL_SCHEME}://localhost:$PORT_ADMIN"
    else
        CORS_PUBLIC_VALUE="$PUBLIC_ADDRESS,${CORS_LOCAL_SCHEME}://localhost:$PORT_API,${CORS_LOCAL_SCHEME}://localhost:$PORT_ADMIN"
    fi
    # G-5：LiveKit 对外 WS URL。默认按对外地址推导（NAT/EIP 部署客户端直连 7880）；
    # --public-lk-url 显式给出时覆盖。历史默认 ws://127.0.0.1:<ws> 依赖客户端重写，
    # 且旧客户端把端口改成 50101（FIX-20261208-03 修正）。
    if [[ -n "${PUBLIC_LK_URL_ARG}" ]]; then
        LK_PUBLIC_URL_VALUE="$PUBLIC_LK_URL_ARG"
    else
        case "$PUBLIC_ADDRESS" in
            https://*) LK_PUBLIC_URL_SCHEME=wss ;;
            *)         LK_PUBLIC_URL_SCHEME=ws ;;
        esac
        LK_PUBLIC_URL_VALUE="${LK_PUBLIC_URL_SCHEME}://$(rrt_host_of_address "$PUBLIC_ADDRESS"):$PORT_LK_WS"
    fi

    # task-49：离线安装默认 false（不联网下载依赖），在线/开发者默认 true。
    EMBEDDED_DEPS_VALUE="$(resolve_embedded_deps_value)" || {
        fail "RRT_EMBEDDED_DEPS 取值非法（只接受 true/false）：${RRT_EMBEDDED_DEPS:-}"
        exit 1
    }
    assert_offline_embedded_deps_safe "$EMBEDDED_DEPS_VALUE" || exit 1

    cat > "$ENV_FILE" <<EOF
# RidgeRiceTalk 生产环境配置（由 deploy-embedded.sh 自动生成）
# 生成时间: $(date -u +"%Y-%m-%dT%H:%M:%SZ")

RRT_ENV=production
RRT_LOG_LEVEL=info
RRT_DEPLOY_MODE=embedded
RRT_PUBLIC_ADDRESS=$PUBLIC_ADDRESS

RRT_PORT=$PORT_API
RRT_ADMIN_PORT=$PORT_ADMIN

RRT_CORS_ORIGINS=$CORS_PUBLIC_VALUE

RRT_DATABASE_URL=$STORAGE_DIR/ridgericetalk.db
RRT_DB_DRIVER=sqlite

RRT_JWT_SECRET=$JWT_SECRET
RRT_CSRF_TOKEN_SECRET=$CSRF_SECRET
RRT_ENCRYPTION_KEY=

# task-49：离线安装默认关闭服务端启动期依赖下载（离线包/系统已预置 deps）；
# 在线安装默认 true。无外网机器请勿改回 true —— 服务端会卡在下载且不监听 API。
RRT_EMBEDDED_DEPS=$EMBEDDED_DEPS_VALUE
RRT_THIRD_PARTY_DIR=$SERVER_DIR/third_party
RRT_MODELS_DIR=$SERVER_DIR/models

RRT_LIVEKIT_AUTOSTART=true
RRT_LIVEKIT_PORT=$PORT_LK_WS
RRT_LIVEKIT_URL=ws://127.0.0.1:$PORT_LK_WS
RRT_LIVEKIT_PUBLIC_URL=$LK_PUBLIC_URL_VALUE
RRT_LIVEKIT_API_KEY=$LK_API_KEY
RRT_LIVEKIT_API_SECRET=$LK_API_SECRET
RRT_NETEASE_API_ENDPOINT=http://127.0.0.1:3300
# 网易云登录 cookie（可选，默认留空）：匿名搜索可能触发上游风控（-462 人机验证），
# 配置有效登录 cookie 后即消除。取值为 MUSIC_U=xxx 或完整 cookie 串。
# 获取方式：浏览器登录 music.163.com → 开发者工具 → 应用/存储 → Cookie → 复制 MUSIC_U 的值。
# 与客户端内「扫码登录」共用同一效果，二者配其一即可（建议只留一处）。
#RRT_NETEASE_COOKIE=

RRT_STORAGE_TYPE=local
RRT_LOCAL_DATA_PATH=$STORAGE_DIR

RRT_ALLOW_REGISTER=true
RRT_MAX_USERS=1000
EOF
    ok "Created $ENV_FILE"
    # DES-20261205-01 §6 P4：.env.production 含 JWT/CSRF 密钥，必须是 600。
    # root 的默认 umask(022) 会把它落成 644（真机实证）—— 同机其他用户可读 → 可伪造任意
    # 用户 token。cat > 的权限继承 umask，必须显式 chmod（与下方 EasyTier secret 同口径）。
    # chmod 失败不静默：非 root 且无写权时失败会让整个部署以明示错误退出，而不是带病上线。
    chmod 600 "$ENV_FILE" || { fail "无法收紧 $ENV_FILE 权限为 600（当前用户无权）"; exit 1; }
    info "Remember to back up JWT/CSRF secrets from $ENV_FILE"
    # N28：--enable-turn 时追加 TURN 端口放行说明（默认关 → 不追加，.env 与
    # 改动前逐字节一致）。
    if [[ "$ENABLE_TURN" == "true" ]]; then
        cat >> "$ENV_FILE" <<EOF

# ============================================================
# TURN 中继（N28：--enable-turn 开启，livekit.yaml 模板已追加 turn 块）
# 需在防火墙/安全组放行：${TURN_UDP_PORT}/udp（TURN over UDP）
# ============================================================
RRT_LIVEKIT_TURN_ENABLED=true
EOF
    fi
fi

# A1（FIX-20261003-01 NJ-11）：按推导结果确保 use_external_ip 覆盖行存在。
# - false → 追加 RRT_LIVEKIT_USE_EXTERNAL_IP=false（服务端渲染 livekit.yaml 时读取；
#   置于生成块之外：已有 .env 未加 --force 的重跑场景也要能补上该行，幂等）。
# - true  → 不写任何行：服务端默认即 true，.env 与渲染产物和改动前逐字节一致（硬验收）。
# P4 补漏：--force 未触发（env 已存在）的幂等重跑路径也要收紧权限 —— 老部署可能是 644。
# 放在 Stage 5 的所有写入（生成分支 + A1 追加）之后统一执行，两条路径全覆盖。
if [[ -f "$ENV_FILE" ]]; then
    chmod 600 "$ENV_FILE" 2>/dev/null || warn "无法收紧 $ENV_FILE 权限为 600（当前用户无权，请手动 chmod 600）"
fi

# A1（FIX-20261003-01 NJ-11）：按推导结果确保 use_external_ip 覆盖行存在。
# - false → 追加 RRT_LIVEKIT_USE_EXTERNAL_IP=false（服务端渲染 livekit.yaml 时读取；
#   置于生成块之外：已有 .env 未加 --force 的重跑场景也要能补上该行，幂等）。
# - true  → 不写任何行：服务端默认即 true，.env 与渲染产物和改动前逐字节一致（硬验收）。
if [[ "$LK_USE_EXTERNAL_IP" == "false" ]] \
   && ! grep -q '^RRT_LIVEKIT_USE_EXTERNAL_IP=' "$ENV_FILE" 2>/dev/null; then
    cat >> "$ENV_FILE" <<EOF

# FIX-20261003-01 A1（NJ-11）：对外地址 $(rrt_host_of_address "$PUBLIC_ADDRESS") 为私网/本机
# （或未显式指定）。LiveKit use_external_ip 必须关闭 —— STUN 公网检测在无公网
# 环境会产出不可达候选，语音 ICE 全挂。
RRT_LIVEKIT_USE_EXTERNAL_IP=false
EOF
    ok "已写入 RRT_LIVEKIT_USE_EXTERNAL_IP=false（按对外地址推导，NJ-11）"
fi

# DES-20261205-01 §8 Q2 ④（NJ-39）：让 tts-worker 找得到 sherpa 共享库。
# worker 的 cgo rpath 指向 Go 模块缓存（见 Stage 4 的归位说明），运行目录里必须
# 用 LD_LIBRARY_PATH 指到 $SERVER_DIR/lib。服务启动方式是
# `set -a; . server/.env.production; set +a; nohup server/ridgericetalk`，
# env 文件里的变量进入主进程环境，worker 由主进程 exec 时原样继承（manager.go
# 未设置 cmd.Env）—— 所以只需在 env 文件落一行，不改 Go 代码、不改系统目录。
# 置于生成块之外：老部署不带 --force 重跑也能补上（幂等，与 A1 同一模式）。
# 追加而非覆盖：保留用户既有的 LD_LIBRARY_PATH（若已自行设置则不动，视为用户接管）。
# 说明：主二进制在 embedded 是 CGO_ENABLED=0 的纯 Go 程序、FFmpeg/LiveKit 为静态
# 构建，均不受这一行影响；它只对真正加载 libsherpa-onnx-*.so 的 tts-worker 生效。
if [[ -f "$ENV_FILE" ]] && ! grep -q '^LD_LIBRARY_PATH=' "$ENV_FILE" 2>/dev/null; then
    cat >> "$ENV_FILE" <<EOF

# DES-20261205-01 §8 Q2：TTS worker 运行时需要 sherpa-onnx 共享库（随部署目录，
# 不装系统目录）。请勿删除这一行，否则 TTS 不可用。
LD_LIBRARY_PATH=$SERVER_DIR/lib\${LD_LIBRARY_PATH:+:\$LD_LIBRARY_PATH}
EOF
    ok "已写入 LD_LIBRARY_PATH（TTS worker 运行时库路径）"
fi

# A1 + FIX-20261208-01：livekit.yaml 有两条渲染路径 ——
#   config.RenderLiveKitConfig 仅在文件不存在时渲染；livekitmgr.generateConfig
#   在服务端每次启动时重写（watchdog 只重启 LiveKit 子进程、不重写）。
# 因此配置修正后**重启服务端**即可生效；仅当服务端未重启时旧值才会残留。
if [[ -f "$STORAGE_DIR/livekit.yaml" ]]; then
    _lk_use_ext="$(grep -E '^[[:space:]]*use_external_ip:' "$STORAGE_DIR/livekit.yaml" 2>/dev/null | awk '{print $2}' | head -1)"
    _lk_node="$(grep -E '^[[:space:]]*node_ip:' "$STORAGE_DIR/livekit.yaml" 2>/dev/null | awk '{print $2}' | head -1)"
    _pub_host="$(rrt_host_of_address "$PUBLIC_ADDRESS" 2>/dev/null || true)"
    if [[ "$LK_USE_EXTERNAL_IP" == "false" && "$_lk_use_ext" == "true" ]]; then
        warn "检测到已渲染的 $STORAGE_DIR/livekit.yaml 仍为 use_external_ip: true（本次推导应为 false）"
        info "  重启服务端即按 .env 重渲染；若仍不生效：停止服务 → 删除该文件 → 重跑本脚本"
    fi
    # FIX-20261208-01：node_ip 是内网地址而对外地址是公网 → 外网 ICE 必然超时。
    # 这是「服务器开了 7882/UDP 仍提示媒体连接超时」的直接病灶（真机实证）。
    if [[ -n "$_lk_node" && -n "$_pub_host" ]] \
       && declare -F rrt_is_private_host &>/dev/null \
       && rrt_is_private_host "$_lk_node" && ! rrt_is_private_host "$_pub_host"; then
        warn "检测到 livekit.yaml 的 node_ip=$_lk_node 是内网地址，而对外地址是 $_pub_host —— 外网语音会 ICE 超时"
        info "  重启服务端即按 RRT_PUBLIC_ADDRESS 重渲染 node_ip；不要手工修改该文件"
    fi
fi

# ============================================================
# task-96：LiveKit 默认密钥守卫
# 背景：config 有 devkey/devsecret 默认回退（server/internal/config/config.go）。
#  - 新建 .env：上面已生成随机 RRT_LIVEKIT_API_KEY/SECRET，本段只做终检；
#  - 已存在 .env（升级/重跑）：不自动改运行中的实例，只在检测到默认值时醒目
#    WARN 并打印复制即用的轮换命令；显式 --rotate-livekit-keys 才写回新值。
#  - livekit.yaml 由服务端启动时按 env 重写（livekitmgr.generateConfig），
#    因此密钥一致性由「env 单一真源 + 重启」保证；外部 LiveKit 需人工同步 keys。
# ============================================================
if declare -F lk_ensure_env_credentials >/dev/null 2>&1 && [[ -f "$ENV_FILE" ]]; then
    LK_ROTATE_ARG=""
    [[ "${ROTATE_LIVEKIT_KEYS:-false}" == "true" ]] && LK_ROTATE_ARG="--rotate"
    lk_ensure_env_credentials "$ENV_FILE" $LK_ROTATE_ARG "$PORT_API" || LK_GUARD_RC=$?
    if [[ "${LK_GUARD_RC:-0}" == "2" ]]; then
        warn "部署可以继续，但生产环境请尽快按上面的命令轮换（本次未改动运行中实例）"
    elif [[ "${LK_GUARD_RC:-0}" == "1" ]]; then
        warn "LiveKit 密钥守卫未能完成检查（可能缺少 openssl//dev/urandom 或 .env 不可写），请人工确认"
    fi
    if [[ -f "$STORAGE_DIR/livekit.yaml" ]] && declare -F lk_assert_no_default_in_yaml >/dev/null 2>&1; then
        if ! lk_assert_no_default_in_yaml "$STORAGE_DIR/livekit.yaml"; then
            warn "已渲染的 $STORAGE_DIR/livekit.yaml 仍含默认密钥；重启服务端后会按 .env 中的新密钥重写（外部 LiveKit 部署需手工同步 keys 段）"
        fi
    fi
fi

# ============================================================
# Stage 6/7: 初始化数据目录
# ============================================================
INIT_STAGE=6
[[ "$SKIP_FRONTEND" == "true" ]] && INIT_STAGE=$((INIT_STAGE - 1))
[[ "$SKIP_BUILD" == "true" ]] && INIT_STAGE=$((INIT_STAGE - 1))

stage "$INIT_STAGE" "$TOTAL_STAGES" "Initializing storage"

mkdir -p "$STORAGE_DIR" "$SERVER_DIR/third_party" "$SERVER_DIR/models"
touch "$STORAGE_DIR/.write_test" && rm "$STORAGE_DIR/.write_test"
ok "Storage directory writable: $STORAGE_DIR"

# ============================================================
# DES-20261205-01 §8 Q1（NJ-41）：FFmpeg 快源预置。
#
# 问题：服务端 ResolveFFmpeg → PATH 无 ffmpeg/ffprobe → EnsureFFmpeg 从
# johnvansickle.com 下载（embedded_versions.toml 的 linux_amd64 条目）。国内真机
# 实测该线路 39.9MiB 要 27 分 52 秒；服务端启动期**同步下载**后才监听 API，
# 部署健康轮询与新手等待都卡在这一步。
#
# 做法：服务端 EnsureFFmpeg 的约定是「<RRT_THIRD_PARTY_DIR>/ffmpeg/bin/ 下
# ffmpeg 与 ffprobe 都在 → 直接返回、不下载」。这里先把两者放到位，慢源退居
# 兜底（本段任何失败都不阻断部署，服务端照旧走原下载逻辑）。
#
# 为什么不用包管理器（原设计草案）：RHEL 系（含 Alibaba Cloud Linux 3，EPEL
# 已启用）没有 ffmpeg 包 —— 2026-12-06 真机 dnf 实证「No match for argument」。
# Debian 系保留 apt/dnf 作为首选（发行版官方包、自动跟进安全更新），失败才下载。
#
# 下载源：FFmpeg-Builds 的 **autobuild-<日期>** 不可变发布（不是滚动的 latest
# 标签 —— 那个同名资产每天被覆盖，钉不住哈希）。按 sha256 严格校验；哈希与
# GitHub API 公布的该资产 digest 一致（2026-12-06 实测，三源互证）。
# 选 lgpl 而非 gpl：服务端只用 libopus / libmp3lame / ogg / concat / volume，
# lgpl 包全有（真机逐项转码实证），不带 x264/x265，随分发许可更宽松。
# 兼容：最低 GLIBC 2.28（RHEL 8 / Debian 11 / Ubuntu 20.04 及以上），只依赖
# glibc 基础库。arm64 与 musl(Alpine) 不在本段覆盖范围 —— 明确跳过并说明。
# ============================================================
RRT_FFMPEG_ARCH=""
case "$(uname -m)" in
    x86_64|amd64) RRT_FFMPEG_ARCH="amd64" ;;
    *)            RRT_FFMPEG_ARCH="" ;;
esac
# 钉版资产（改版本必须同步改 RRT_FFMPEG_SHA256，并按上面的方式重新三源核对）
RRT_FFMPEG_TAG="autobuild-2026-12-05-12-43"
RRT_FFMPEG_ASSET="ffmpeg-n8.1.4-3-gdda796fddf-linux64-lgpl-8.1"
RRT_FFMPEG_SHA256="1346208452baf9c2c8892438b693ad290551dfdd59536835eb9aeca8862268f2"
RRT_FFMPEG_URL="${RRT_FFMPEG_URL:-https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/$RRT_FFMPEG_TAG/$RRT_FFMPEG_ASSET.tar.xz}"
RRT_FFMPEG_BIN_DIR="$SERVER_DIR/third_party/ffmpeg/bin"
# 离线标记：与脚本其余位置同一写法（${:-} 兜底）—— set -u 下裸引用未定义变量会让
# 在线部署在 Stage 6 直接崩掉（本次实现第一版就踩了，自审发现）。
_RRT_OFFLINE="${RRT_OFFLINE:-false}"
if [[ "$_RRT_OFFLINE" == "1" ]]; then _RRT_OFFLINE="true"; fi

# rrt_sha256 <file> → 输出哈希；无 sha256sum 时用 openssl 兜底；都没有则返回 1
rrt_sha256() {
    if command -v sha256sum &>/dev/null; then
        sha256sum "$1" | cut -d' ' -f1
    elif command -v openssl &>/dev/null; then
        openssl dgst -sha256 "$1" | awk '{print $NF}'
    elif command -v shasum &>/dev/null; then
        shasum -a 256 "$1" | awk '{print $1}'
    fi
}

# rrt_ffmpeg_pair_ok <bin_dir>：ffmpeg 与 ffprobe 都存在且可执行
rrt_ffmpeg_pair_ok() {
    [[ -x "$1/ffmpeg" && -x "$1/ffprobe" ]]
}

# rrt_github_download <目标文件> <github 原始 URL> <err 文件>
# 按 rrt_mirror_urls github_clone 的前缀列表（随 --mirror-preset 变化）依次尝试。
# 前缀为空 = 直连。任何一个前缀成功即返回 0；全部失败返回 1（最后一个前缀的 curl 错误
# 落在 <err 文件>）。走第三方代理不降低安全性：调用方对下载物都有完整性校验。
rrt_github_download() {
    local dst="$1" url="$2" errf="$3" prefix=""
    local tried=0
    while IFS= read -r prefix; do
        tried=$((tried + 1))
        if curl -fSL --connect-timeout 15 --retry 2 -o "$dst" "${prefix}${url}" 2>"$errf"; then
            [[ -z "$prefix" ]] || info "  （经镜像 ${prefix}）"
            return 0
        fi
    done < <(rrt_mirror_urls github_clone 2>/dev/null || printf '%s\n' "")
    # 循环体从未执行（列表为空的极端情况）也补一次直连，绝不「静默未尝试」
    if [[ "$tried" -eq 0 ]]; then
        curl -fSL --connect-timeout 15 --retry 2 -o "$dst" "$url" 2>"$errf"
        return $?
    fi
    return 1
}

# rrt_ffmpeg_place <解压目录> <bin_dir>：只取 ffmpeg / ffprobe / LICENSE.txt 三个文件
rrt_ffmpeg_place() {
    local src="$1" dst="$2" f b
    f="$(find "$src" -type f -name ffmpeg | head -1)"
    b="$(find "$src" -type f -name ffprobe | head -1)"
    [[ -n "$f" && -n "$b" ]] || return 1
    mkdir -p "$dst"
    cp "$f" "$dst/ffmpeg.new" && cp "$b" "$dst/ffprobe.new" || return 1
    chmod 755 "$dst/ffmpeg.new" "$dst/ffprobe.new"
    mv -f "$dst/ffmpeg.new" "$dst/ffmpeg"
    mv -f "$dst/ffprobe.new" "$dst/ffprobe"
    # 许可随二进制走（LGPL v3 要求随分发提供许可文本）
    local lic
    lic="$(find "$src" -type f -name 'LICENSE*' | head -1)"
    if [[ -n "$lic" ]]; then cp "$lic" "$dst/LICENSE.txt"; fi
    rrt_ffmpeg_pair_ok "$dst"
}

if rrt_ffmpeg_pair_ok "$RRT_FFMPEG_BIN_DIR"; then
    ok "FFmpeg 已就位: $RRT_FFMPEG_BIN_DIR"
elif [[ "$_RRT_OFFLINE" == "true" ]]; then
    # 离线安装没有外网：不下载，留给 build-offline-bundle.sh 把 ffmpeg 放进离线包。
    # 契约对齐（对抗审查确认的 major）：deps=false（离线默认）时 Go 的 ResolveFFmpeg
    # 只找 PATH，**从不读** third_party/ffmpeg/bin ——提示不能把用户指向一个无效目录。
    # EMBEDDED_DEPS_VALUE 在 Stage 5 的 env 生成分支内才有值（幂等路径不走那段），
    # 这里自算一次（resolve_embedded_deps_value 纯函数、无副作用）。
    _Q1_DEPS_VALUE="$(resolve_embedded_deps_value)" || _Q1_DEPS_VALUE=""
    if [[ "$_Q1_DEPS_VALUE" == "false" ]]; then
        info "离线模式：不联网预置 FFmpeg。当前 RRT_EMBEDDED_DEPS=false，服务端只从 PATH 找 ffmpeg/ffprobe"
        info "  处置：在目标机安装发行版 ffmpeg 包（apk add ffmpeg / apt install ffmpeg），或重新部署时加 --allow-embedded-deps-download"
    else
        info "离线模式：不联网预置 FFmpeg（离线包应自带 $RRT_FFMPEG_BIN_DIR；缺失时服务端按 RRT_EMBEDDED_DEPS=true 处理）"
    fi
elif [[ -z "$RRT_FFMPEG_ARCH" ]]; then
    # 对抗审查第二轮确认的 major：embedded_versions.toml 的 ffmpeg 条目只有
    # linux_amd64/windows_amd64（无 linux_arm64），且启动期解压 tar.xz 依赖系统 xz ——
    # 「内置下载处理」在 arm64 上是死路指引（EnsureFFmpeg 必报 no binary for platform）。
    # arm64 出路只有 PATH：发行版包或手动放置；失败为优雅降级（app.go 只 Warn）。
    info "非 x86_64 架构（$(uname -m)）：不预置 FFmpeg。服务端只按 PATH 查找 ffmpeg/ffprobe"
    info "  处置：安装发行版 ffmpeg 包（dnf install ffmpeg / apt install ffmpeg，EPEL 需先启用）；"
    info "  注意：服务端内置下载清单当前不含 linux_arm64 条目，arm64 上不存在内置下载兜底"
else
    _ff_done=false
    # ① 发行版官方包优先（Debian 系有 ffmpeg 包；RHEL 系通常没有，见上）。
    #    不静音：rrt_install_sysdeps 在「无提权能力」时返回 2 且未做任何安装，
    #    它自己的 warn 是用户知道为什么没装的唯一线索。
    #    装完要清 bash 的命令路径缓存，否则同一进程里 command -v 仍看不到新装的 ffmpeg。
    if command -v ffmpeg &>/dev/null && command -v ffprobe &>/dev/null; then
        ok "FFmpeg 已在 PATH（系统已安装），跳过预置"
        _ff_done=true
    elif rrt_install_sysdeps ffmpeg; then
        hash -r 2>/dev/null || true
        if command -v ffmpeg &>/dev/null && command -v ffprobe &>/dev/null; then
            ok "FFmpeg 已通过系统包管理器安装"
            _ff_done=true
        fi
    fi
    # ② 快源下载 + sha256 严格校验
    if [[ "$_ff_done" == "false" ]]; then
        if ! command -v curl &>/dev/null; then
            warn "未找到 curl，无法预置 FFmpeg —— 服务端将尝试自行下载（国内线路可能很慢）"
            info "处置：安装 curl 后重跑，或手动把 ffmpeg/ffprobe 放到 $RRT_FFMPEG_BIN_DIR"
        elif ! command -v xz &>/dev/null && ! tar --help 2>&1 | grep -q -- '-J'; then
            warn "系统缺少 xz（且 tar 不支持 -J），无法解压 FFmpeg 包 —— 服务端将尝试自行下载（国内线路可能很慢）"
            info "处置：安装 xz 后重跑，或手动把 ffmpeg/ffprobe 放到 $RRT_FFMPEG_BIN_DIR"
        else
            _ff_tmp="$(mktemp -d "${TMPDIR:-/tmp}/rrt-ffmpeg.XXXXXX" 2>/dev/null || echo "/tmp/rrt-ffmpeg.$$")"
            mkdir -p "$_ff_tmp"
            info "预置 FFmpeg（约 54 MiB；GitHub，sha256 校验）..."
            if rrt_github_download "$_ff_tmp/ffmpeg.tar.xz" "$RRT_FFMPEG_URL" "$_ff_tmp/curl.err"; then
                _ff_got="$(rrt_sha256 "$_ff_tmp/ffmpeg.tar.xz")"
                if [[ "$_ff_got" != "$RRT_FFMPEG_SHA256" ]]; then
                    warn "FFmpeg 包校验失败（sha256 不符）—— 已丢弃，不安装不可信内容"
                    info "  期望 $RRT_FFMPEG_SHA256"
                    info "  实际 ${_ff_got:-<无法计算>}"
                    info "  处置：手动下载 $RRT_FFMPEG_URL 核对哈希后，把 ffmpeg/ffprobe 放到 $RRT_FFMPEG_BIN_DIR"
                else
                    mkdir -p "$_ff_tmp/x"
                    if tar -xJf "$_ff_tmp/ffmpeg.tar.xz" -C "$_ff_tmp/x" 2>"$_ff_tmp/tar.err" \
                       && rrt_ffmpeg_place "$_ff_tmp/x" "$RRT_FFMPEG_BIN_DIR"; then
                        ok "FFmpeg 已预置: $RRT_FFMPEG_BIN_DIR（n8.1.4 LGPL，服务端启动不再下载）"
                    else
                        warn "FFmpeg 解压/落位失败 —— 服务端将尝试自行下载（国内线路可能很慢）"
                        info "  $(head -c 200 "$_ff_tmp/tar.err" 2>/dev/null | tr '\n' ' ')"
                    fi
                fi
            else
                warn "FFmpeg 快源下载失败 —— 服务端将尝试自行下载（国内线路可能很慢）"
                info "  $(head -c 200 "$_ff_tmp/curl.err" 2>/dev/null | tr '\n' ' ')"
                info "  处置：手动下载 $RRT_FFMPEG_URL 放到 $RRT_FFMPEG_BIN_DIR（RRT_EMBEDDED_DEPS=false 时改为安装发行版 ffmpeg 包，Go 只找 PATH）；国内网络可加 --mirror-preset cn 重跑"
            fi
            rm -rf "$_ff_tmp"
        fi
    fi
fi

# ============================================================
# DES-20261205-01 §8 Q2（NJ-39）：TTS 运行目录就绪。
#
# embedded 路径上 TTS 有四道互不相干的死门，任何一道没开 TTS 都不可用，而此前
# 部署收尾只会打印一句「未检测到 git-lfs」—— 把四道门都说成了一件事：
#   ① 模型不在运行目录   复制部署树时排除了 /server/models；Go 实际读的是
#                        <dirname(RRT_LOCAL_DATA_PATH)>/models/tts/vits-melo-tts-zh_en
#                        （internal/bots/service.go、internal/admin/handler.go），即
#                        $SERVER_DIR/models/tts/vits-melo-tts-zh_en。注意 env 里的
#                        RRT_MODELS_DIR 是无人读取的死配置（cfg.ModelsDir 零引用），
#                        只是碰巧等于同一目录。
#   ② tts-worker 从未构建 embedded 只编 ./cmd/server 与 ./cmd/migrate。
#   ③ sherpa 共享库未归位 tts-worker 的 cgo 把 rpath 指向 Go 模块缓存
#                        （$GOPATH/pkg/mod/github.com/k2-fsa/sherpa-onnx-go-linux@vX/lib/…），
#                        构建机上能跑、离开构建环境/清理模块缓存后即失效。baremetal
#                        装进 /usr/local/lib + ldconfig；embedded 不改系统目录。
#   ④ worker 找不到库   没有 LD_LIBRARY_PATH。
# 落点：①③ 在本段（Stage 6）；② 在 Stage 4 源码构建分支；④ 在 Stage 5 env 生成之后。
# ============================================================
TTS_MODEL_NAME="vits-melo-tts-zh_en"
TTS_MODEL_DIR="$SERVER_DIR/models/tts/$TTS_MODEL_NAME"
TTS_MODEL_FILE="$TTS_MODEL_DIR/model.onnx"
# 上游模型包（MeloTTS 中文女声，MIT 许可）。可用 TTS_MODEL_URL 覆盖（镜像/内网）。
TTS_MODEL_URL="${TTS_MODEL_URL:-https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/$TTS_MODEL_NAME.tar.bz2}"
# rrt_tts_model_valid <model.onnx 路径>：与 Go 侧 ValidateTTSModel 同口径
# （internal/ttsworker/modelcheck.go）：存在、≥1MiB、内容不以 LFS 指针文本开头。
# ⚠️ 入参必须是 model.onnx **文件**。baremetal 的 tts_model_valid() 定义要求传文件，
# 但四处调用传的都是目录 → 恒返回 1（既有缺陷，NJ-47 登记；本函数不照搬）。
rrt_tts_model_valid() {
    local f="$1" size=""
    [[ -f "$f" ]] || return 1
    size="$(stat -c%s "$f" 2>/dev/null || stat -f%z "$f" 2>/dev/null || echo 0)"
    (( size >= 1048576 )) || return 1
    # LFS 指针是文本，首行即 "version https://git-lfs/..."；真模型是 ONNX protobuf
    if head -c 64 "$f" 2>/dev/null | grep -aq 'version https://git-lfs'; then
        return 1
    fi
    return 0
}

if [[ "$_RRT_OFFLINE" == "true" ]]; then
    # 离线安装：不下载。模型应由离线包自带（build-offline-bundle.sh 已列入清单）。
    if rrt_tts_model_valid "$TTS_MODEL_FILE"; then
        ok "TTS 模型已就位（离线包自带）: $TTS_MODEL_FILE"
    else
        # 对抗审查第二轮确认的 major：原文案两条出路都是死路——
        # ① build-offline-bundle.sh 的 SERVER_HEAVY_DIRS 恒排除 server/models（--with-tts-model
        #   也只把模型放进 offline-assets/，且 install-offline.sh 从不落位 offline-assets），
        #   「重新构建离线包并包含 models/tts/」没有任何受支持构建路径能满足；
        # ② 只放 model.onnx 会让校验门绿灯、但 worker 加载缺 tokens.txt 初始化即死。
        info "离线模式：未找到 TTS 模型，TTS 不可用（其余功能不受影响）"
        info "  处置：在构建机下载模型包（$TTS_MODEL_URL 或 --with-tts-model 打包到 offline-assets/），"
        info "  传到目标机后解压整个目录到 $TTS_MODEL_DIR（须含 model.onnx + tokens.txt + lexicon.txt + dict/ 等，只放 model.onnx 会导致 worker 加载失败）"
    fi
elif rrt_tts_model_valid "$TTS_MODEL_FILE"; then
    ok "TTS 模型已就位: $TTS_MODEL_FILE"
else
    # 运行目录没有效模型 → 三路准备：① 隔离坏文件 ② 仓库预置复制 ③ 快源下载
    _tts_done=false
    # ① 运行目录有残留（LFS 指针/截断/旧文件）但无效：挪走而不是覆盖，留现场
    if [[ -e "$TTS_MODEL_FILE" ]]; then
        _tts_bad="${TTS_MODEL_FILE}.invalid-$(date +%Y%m%d%H%M%S)"
        if mv -f "$TTS_MODEL_FILE" "$_tts_bad"; then
            warn "TTS 模型文件无效（过小或是 Git LFS 指针），已隔离为 $(basename "$_tts_bad")"
        else
            warn "TTS 模型文件无效且无法隔离（$TTS_MODEL_FILE）—— 请手动删除后重跑"
        fi
    fi
    # ② 仓库预置（源码树自带已拉取的 LFS 实体时）
    # ⚠️ 必须整目录复制：worker 加载需要 model.onnx 之外的 tokens.txt/lexicon.txt/
    # dict/ 等（engine_cgo.go buildVITSTTSConfig 无条件读取，缺 tokens.txt 时 worker
    # 初始化即死、TTS 恒不可用而四门绿灯）——对抗审查确认的 major，第一版只 cp
    # model.onnx 是错的。
    _tts_src="$PROJECT_DIR/models/tts/$TTS_MODEL_NAME"
    if rrt_tts_model_valid "$_tts_src/model.onnx"; then
        mkdir -p "$TTS_MODEL_DIR"
        _tts_txt_ok=false
        if cp "$_tts_src"/*.txt "$TTS_MODEL_DIR/" 2>/dev/null; then
            _tts_txt_ok=true
        fi
        if [[ -d "$_tts_src/dict" ]]; then
            mkdir -p "$TTS_MODEL_DIR/dict"
            cp "$_tts_src/dict/"* "$TTS_MODEL_DIR/dict/" 2>/dev/null || true
        fi
        if cp "$_tts_src/model.onnx" "$TTS_MODEL_FILE" && rrt_tts_model_valid "$TTS_MODEL_FILE"; then
            if [[ "$_tts_txt_ok" == "true" && -s "$TTS_MODEL_DIR/tokens.txt" ]]; then
                ok "TTS 模型已从仓库预置复制: $TTS_MODEL_DIR"
                _tts_done=true
            else
                warn "TTS 模型从仓库预置复制不完整（缺 tokens.txt，worker 无法加载）—— 改为联网下载"
                rm -f "$TTS_MODEL_FILE"
            fi
        else
            warn "TTS 模型从仓库预置复制失败 —— 改为联网下载"
        fi
    fi
    # ③ 快源下载（GitHub release，国内实测 167MB / 75 秒）
    if [[ "$_tts_done" == "false" ]]; then
        if ! command -v curl &>/dev/null; then
            warn "未找到 curl，无法下载 TTS 模型 —— TTS 不可用（其余功能不受影响）"
        elif ! command -v bzip2 &>/dev/null && ! tar --help 2>&1 | grep -q -- '-j'; then
            warn "系统缺少 bzip2（且 tar 不支持 -j），无法解压 TTS 模型包 —— TTS 不可用（其余功能不受影响）"
            info "  处置：安装 bzip2 后重跑，或手动解压模型到 $TTS_MODEL_DIR"
        else
            _tts_tmp="$(mktemp -d "${TMPDIR:-/tmp}/rrt-tts.XXXXXX" 2>/dev/null || echo "/tmp/rrt-tts.$$")"
            mkdir -p "$_tts_tmp"
            info "下载 TTS 模型（约 160 MiB；GitHub）..."
            if rrt_github_download "$_tts_tmp/model.tar.bz2" "$TTS_MODEL_URL" "$_tts_tmp/curl.err"; then
                mkdir -p "$_tts_tmp/x"
                # --no-same-owner：归档内属主是上游的 1001:docker，按本机用户落盘
                if tar -xjf "$_tts_tmp/model.tar.bz2" --no-same-owner -C "$_tts_tmp/x" 2>"$_tts_tmp/tar.err" \
                   && rrt_tts_model_valid "$_tts_tmp/x/$TTS_MODEL_NAME/model.onnx"; then
                    mkdir -p "$SERVER_DIR/models/tts"
                    # ⚠️ 目标目录可能已存在（上面只隔离了坏的 model.onnx，目录与其余文件还在）。
                    # 此时 `mv X.new DIR` 是把 X.new 挪进 DIR **里面**，不是替换 —— 所以先把旧目录
                    # 挪到 .old（rename 原子），新目录到位后再删 .old。
                    # 进到这里的旧目录只可能含**无效** model.onnx（有效的在上方就 return 了），
                    # 所以重跑时清掉上次中断残留的 .old/.new 不会丢掉可用模型。
                    rm -rf "$TTS_MODEL_DIR.old" "$TTS_MODEL_DIR.new" 2>/dev/null || true
                    if [[ -e "$TTS_MODEL_DIR" ]] && ! mv -f "$TTS_MODEL_DIR" "$TTS_MODEL_DIR.old" 2>/dev/null; then
                        warn "TTS 模型旧目录无法挪走（$TTS_MODEL_DIR）—— TTS 不可用（其余功能不受影响）"
                    elif cp -a "$_tts_tmp/x/$TTS_MODEL_NAME" "$TTS_MODEL_DIR.new" \
                         && rrt_tts_model_valid "$TTS_MODEL_DIR.new/model.onnx" \
                         && mv -f "$TTS_MODEL_DIR.new" "$TTS_MODEL_DIR"; then
                        rm -rf "$TTS_MODEL_DIR.old" 2>/dev/null || true
                        ok "TTS 模型已下载并就位: $TTS_MODEL_FILE"
                        _tts_done=true
                    else
                        warn "TTS 模型落位失败 —— TTS 不可用（其余功能不受影响）"
                        rm -rf "$TTS_MODEL_DIR.new" 2>/dev/null || true
                        # 落位失败时把旧目录放回去，别让运行目录里连目录都没有
                        if [[ -e "$TTS_MODEL_DIR.old" && ! -e "$TTS_MODEL_DIR" ]]; then
                            mv -f "$TTS_MODEL_DIR.old" "$TTS_MODEL_DIR" 2>/dev/null || true
                        fi
                    fi
                else
                    warn "TTS 模型包解压失败或内容无效 —— 已丢弃，TTS 不可用（其余功能不受影响）"
                    info "  $(head -c 200 "$_tts_tmp/tar.err" 2>/dev/null | tr '\n' ' ')"
                fi
            else
                warn "TTS 模型下载失败 —— TTS 不可用（其余功能不受影响）"
                info "  $(head -c 200 "$_tts_tmp/curl.err" 2>/dev/null | tr '\n' ' ')"
                info "  处置：手动下载 $TTS_MODEL_URL 解压到 $SERVER_DIR/models/tts/；国内网络可加 --mirror-preset cn 重跑"
            fi
            rm -rf "$_tts_tmp"
        fi
    fi
fi

# ============================================================
# NJ-33：EasyTier 虚拟局域网支持（embedded）。baremetal 由 Stage 7.7 处理
# （密钥生成/复用 + systemd 节点），embedded 历史上完全缺失 → 虚拟网模块
# 恒为禁用（/api/virtualnet/status 报 enabled:false / hasSecret:false，
# 实测 2026-10-04 新手实例）。紧凑对齐：①生成/复用密钥并写入 .env.production；
# ②二进制在则拉起服务端 hub 节点（udp/5007），缺失则给出修复指引，不阻断部署。
# ============================================================
if ! grep -q '^RRT_EASYTIER_SECRET=' "$ENV_FILE" 2>/dev/null; then
    ET_SECRET_FILE="$STORAGE_DIR/easytier/secret"
    mkdir -p "$(dirname "$ET_SECRET_FILE")"
    if [[ -f "$ET_SECRET_FILE" ]]; then
        ET_SECRET=$(tr -d '[:space:]' < "$ET_SECRET_FILE")
        ok "复用已存在的 EasyTier 网络密钥: $ET_SECRET_FILE"
    else
        ET_SECRET=$(openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
        printf '%s' "$ET_SECRET" > "$ET_SECRET_FILE"
        chmod 600 "$ET_SECRET_FILE"
        ok "已生成 EasyTier 网络密钥: $ET_SECRET_FILE"
    fi
    {
        echo ""
        echo "# NJ-33：EasyTier 虚拟局域网（网络密钥，客户端经 /api/virtualnet/connect 获取）"
        echo "RRT_EASYTIER_SECRET=$ET_SECRET"
    } >> "$ENV_FILE"
    ok "已写入 RRT_EASYTIER_SECRET"
fi
_ET_BIN="$(command -v easytier-core || true)"
[[ -z "$_ET_BIN" && -x /usr/local/bin/easytier-core ]] && _ET_BIN=/usr/local/bin/easytier-core
# 离线包：server/third_party/easytier/easytier-core（构建脚本解压自 easytier zip）
[[ -z "$_ET_BIN" && -x "$SERVER_DIR/third_party/easytier/easytier-core" ]] && _ET_BIN="$SERVER_DIR/third_party/easytier/easytier-core"

# NJ-48（FIX-20261210-01）：在线部署自动预置 EasyTier。
# 历史上在线路径只认 PATH//usr/local/bin/离线包三处，干净机器一键部署后
# /api/virtualnet/status 恒 enabled:false（虚拟局域网不可用）。这里补第四路：
# 从 GitHub release 下载钉版资产到 server/third_party/easytier/，校验可执行后
# 复用下方既有 hub 启动逻辑。离线模式不做网络下载（保持原行为），失败不阻断部署。
if [[ -z "$_ET_BIN" && "${_RRT_OFFLINE:-false}" != "true" ]]; then
    case "$(uname -m)" in
        x86_64|amd64)  _et_arch="x86_64"  ;;
        aarch64|arm64) _et_arch="aarch64" ;;
        *)             _et_arch=""        ;;
    esac
    _et_ver="${RRT_EASYTIER_VERSION:-2.6.0}"
    if [[ -z "$_et_arch" ]]; then
        warn "当前架构 $(uname -m) 无钉版 EasyTier 资产，跳过自动预置（虚拟局域网将不可用）"
    else
        _et_dir="$SERVER_DIR/third_party/easytier"
        _et_tmp="$(mktemp -d)"
        _et_zip="$_et_tmp/easytier.zip"
        _et_url="https://github.com/EasyTier/EasyTier/releases/download/v${_et_ver}/easytier-linux-${_et_arch}-v${_et_ver}.zip"
        info "未找到 easytier-core，下载 EasyTier v${_et_ver}（约 30MiB，GitHub）..."
        if rrt_github_download "$_et_zip" "$_et_url" "$_et_tmp/curl.err" && [[ -s "$_et_zip" ]]; then
            mkdir -p "$_et_dir"
            if command -v unzip >/dev/null 2>&1; then
                unzip -j -o "$_et_zip" '*easytier-core*' -d "$_et_dir" >/dev/null 2>&1 || true
            elif command -v python3 >/dev/null 2>&1; then
                python3 - "$_et_zip" "$_et_dir/easytier-core" <<'PY' || true
import sys, zipfile, os
z = zipfile.ZipFile(sys.argv[1])
names = [n for n in z.namelist() if os.path.basename(n) == "easytier-core"]
if names:
    with z.open(names[0]) as f, open(sys.argv[2], "wb") as o:
        o.write(f.read())
PY
            fi
            if [[ -s "$_et_dir/easytier-core" ]]; then
                chmod +x "$_et_dir/easytier-core"
                if "$_et_dir/easytier-core" --version >/dev/null 2>&1; then
                    _ET_BIN="$_et_dir/easytier-core"
                    ok "EasyTier 已预置: $_ET_BIN"
                else
                    rm -f "$_et_dir/easytier-core"
                    warn "EasyTier 下载物无法执行（架构不符或文件损坏），已丢弃"
                fi
            else
                warn "EasyTier 压缩包内未找到 easytier-core"
            fi
        else
            warn "EasyTier 下载失败：虚拟局域网客户端将无可加入的 hub（可稍后重跑部署重试）"
        fi
        rm -rf "$_et_tmp"
    fi
fi
if [[ -n "$_ET_BIN" ]]; then
    if ! pgrep -x easytier-core >/dev/null 2>&1; then
        _ET_SECRET_LINE="$(grep '^RRT_EASYTIER_SECRET=' "$ENV_FILE" | head -1 | cut -d= -f2)"
        mkdir -p "$SERVER_DIR/logs"
        nohup "$_ET_BIN" --network-name ridgericetalk --network-secret "$_ET_SECRET_LINE" \
            --hostname rrt-server --mtu 1380 -l "udp://0.0.0.0:5007" --rpc-portal 127.0.0.1:11210 \
            >> "$SERVER_DIR/logs/easytier.log" 2>&1 &
        ok "已拉起 easytier-core hub 节点（udp/5007，网络 ridgericetalk）"
    else
        ok "easytier-core 已在运行，跳过拉起"
    fi
else
    warn "未找到 easytier-core：虚拟局域网客户端将无可加入的 hub。修复：安装 EasyTier 后手动执行"
    info "  easytier-core --network-name ridgericetalk --network-secret <密钥> --hostname rrt-server -l udp://0.0.0.0:5007 --rpc-portal 127.0.0.1:11210"
fi

# 仓库内置 LiveKit 离线物归位（DES §2.1 离线物清单：livekit/bin/linux-<arch>）。
# 服务端 EnsureLiveKit 只认 <RRT_THIRD_PARTY_DIR>/livekit/livekit-server，找不到就会
# 转向 GitHub 下载（国内网络常不可达）。仓库里有就离线归位，没有再由服务端下载。
case "$(uname -m)" in
    aarch64|arm64) _lk_arch="arm64" ;;
    *)             _lk_arch="amd64" ;;
esac
_BUILTIN_LK="$PROJECT_DIR/livekit/bin/linux-$_lk_arch/livekit-server"
_TK_LK_DIR="$SERVER_DIR/third_party/livekit"
if [[ -f "$_BUILTIN_LK" ]] && [[ ! -f "$_TK_LK_DIR/livekit-server" ]]; then
    mkdir -p "$_TK_LK_DIR"
    cp "$_BUILTIN_LK" "$_TK_LK_DIR/livekit-server"
    chmod +x "$_TK_LK_DIR/livekit-server"
    ok "LiveKit 离线物已归位: $_TK_LK_DIR/livekit-server ($_lk_arch)"
elif [[ -f "$_TK_LK_DIR/livekit-server" ]]; then
    ok "LiveKit 已就位: $_TK_LK_DIR/livekit-server"
fi
# 离线模式 RRT_EMBEDDED_DEPS=false：discoverBinary 只认 cwd 相对路径，必须显式给二进制路径
if [[ -x "$_TK_LK_DIR/livekit-server" ]] && ! grep -q '^RRT_LIVEKIT_BINARY_PATH=' "$ENV_FILE" 2>/dev/null; then
    {
        echo ""
        echo "# 内置 LiveKit 二进制路径（离线 discoverBinary 不读 third_party，必须显式）"
        echo "RRT_LIVEKIT_BINARY_PATH=$_TK_LK_DIR/livekit-server"
    } >> "$ENV_FILE"
    ok "已写入 RRT_LIVEKIT_BINARY_PATH"
fi
if [[ -f "$_TK_LK_DIR/livekit-server" ]]; then
    :
else
    # 离线安装（install-offline.sh 会导出 RRT_OFFLINE=true）没有外网可下载，
    # 缺内置 LiveKit 必须直接失败，而不是「先装好再等运行时静默降级」（M-1）。
    if [[ "${RRT_OFFLINE:-false}" == "true" || "${RRT_OFFLINE:-false}" == "1" ]]; then
        fail "离线模式要求包内自带 LiveKit，但 $PROJECT_DIR/livekit/bin/linux-$_lk_arch/livekit-server 不存在"
        exit 1
    fi
    warn "仓库无内置 LiveKit 离线物（$_BUILTIN_LK 不存在），服务端将尝试联网下载"
fi

# N28：--enable-turn → 在**部署树内**的 livekit.yaml 模板追加 turn 块。
# 服务端首次启动按该模板渲染 livekit.yaml（文件已存在则跳过渲染），追加的
# 字面值会原样带出。默认（不开开关）零动作 —— 模板与改动前逐字节一致。
# 注意：仅对「首次渲染」生效；已有 livekit.yaml 的现场需删除后重跑。
_LK_TEMPLATE="$DEPLOY_DIR/livekit/livekit.yaml.template"
if [[ "$ENABLE_TURN" == "true" ]]; then
    if [[ ! -f "$_LK_TEMPLATE" ]]; then
        warn "未找到 livekit.yaml 模板（$_LK_TEMPLATE），TURN 未启用"
    elif grep -q '^turn:' "$_LK_TEMPLATE"; then
        ok "livekit.yaml 模板已含 turn 块，跳过追加（幂等重跑）"
    else
        cat >> "$_LK_TEMPLATE" <<EOF

turn:
  enabled: true
  udp_port: $TURN_UDP_PORT
EOF
        ok "livekit.yaml 模板已追加 turn 块（udp_port=$TURN_UDP_PORT；首启渲染生效）"
        info "  TURN over UDP 需放行 ${TURN_UDP_PORT}/udp；tls_port（5349）需证书，embedded 轻量档未内置，必要时改用 baremetal 部署 --tls + --enable-turn"
        if [[ -f "$STORAGE_DIR/livekit.yaml" ]]; then
            warn "检测到已渲染的 $STORAGE_DIR/livekit.yaml —— 渲染只发生一次，TURN 不会自动带上"
            info "  如需对既有部署启用 TURN：停止服务 → 删除该文件 → 重跑本脚本 --enable-turn"
        fi
    fi
fi

# 数据库迁移（DES-2026-0912-03 §5.3 短板①）：部署必须落库，不能只复制二进制。
# 迁移幂等（已应用的版本自动跳过，可重复执行）；失败则中止部署。
# SQLite 走 GORM AutoMigrate 兜底（cmd/migrate 仅支持 up，无 down）。
# 连接经环境变量传入（见 cmd/migrate/main.go 头部 Environment 说明）。
MIGRATE_BIN="$SERVER_DIR/ridgericetalk-migrate"
# H-2：服务端按相对路径 ../migrations 找版本化 SQL（migrate_versioned.go MatsDir）。
# 离线包现在自带 migrations/，但老包/手工同步可能缺 —— 缺了必须显式提示，
# 否则只看到一句「迁移失败」无从排查。
if [[ ! -d "$DEPLOY_DIR/migrations" ]]; then
    warn "未找到迁移目录: $DEPLOY_DIR/migrations（离线包应含 migrations/；可用 RRT_MIGRATIONS_PATH 指向包内目录）"
fi
if [[ -f "$MIGRATE_BIN" && ! -x "$MIGRATE_BIN" ]]; then
    chmod +x "$MIGRATE_BIN" 2>/dev/null || true
fi
if [[ ! -x "$MIGRATE_BIN" ]]; then
    # H-4：离线包应自带迁移器；--skip-build（install-offline.sh 恒用）下目标机没有
    # Go 工具链，就地补编译必以「go: command not found」惨败 —— 直接给可读错误。
    if [[ "$SKIP_BUILD" == "true" ]]; then
        fail "迁移器不可用: $MIGRATE_BIN（离线包应包含 ridgericetalk-migrate；请用新版 build-offline-bundle.sh 重新打包）"
        exit 1
    fi
    # 在线模式下就地补编译（baremetal ensure_migrate_binary 的轻量版；刚编译产物
    # 必为本机格式，故不做 ELF magic 校验）
    warn "迁移工具不存在: $MIGRATE_BIN，尝试补编译..."
    (cd "$SERVER_DIR" && go build -buildvcs=false -o ridgericetalk-migrate ./cmd/migrate/) || {
        fail "迁移工具编译失败，无法执行数据库迁移"
        exit 1
    }
fi

info "Applying database migrations (idempotent)..."
if ! (cd "$SERVER_DIR" && \
      RRT_DATABASE_URL="$STORAGE_DIR/ridgericetalk.db" RRT_DB_DRIVER=sqlite \
      ./ridgericetalk-migrate up); then
    fail "数据库迁移失败，部署中止"
    info "排查：确认 $STORAGE_DIR 可写、二进制完整，重跑本脚本即可续迁"
    exit 1
fi

# 迁移完成后读取版本号，输出可辨识的完成信息（失败不阻断——仅影响展示）
MIG_VERSION="$(RRT_DATABASE_URL="$STORAGE_DIR/ridgericetalk.db" RRT_DB_DRIVER=sqlite \
    "$MIGRATE_BIN" version 2>/dev/null | grep -oE 'version: [0-9]+' | awk '{print $2}' || true)"
ok "数据库迁移完成 (v${MIG_VERSION:-0})"

# ============================================================
# Stage 7/7: 完成
# ============================================================
FINAL_STAGE=7
[[ "$SKIP_FRONTEND" == "true" ]] && FINAL_STAGE=$((FINAL_STAGE - 1))
[[ "$SKIP_BUILD" == "true" ]] && FINAL_STAGE=$((FINAL_STAGE - 1))

stage "$FINAL_STAGE" "$TOTAL_STAGES" "Deployment complete"

# ------------------------------------------------------------
# 启动服务并做健康轮询（DES-2026-0912-03 §5.3 短板②）：
# 此前部署完只打印提示就 exit 0，服务并未真正跑起来 —— 一键部署必须
# 「部署完即可访问」。PID 记录在 $STORAGE_DIR/server.pid，供停止/重启使用。
# ------------------------------------------------------------
PID_FILE="$STORAGE_DIR/server.pid"
LOG_FILE="$SERVER_DIR/logs/server.log"
HEALTH_URL="http://127.0.0.1:$PORT_API/api/health"

# 已在运行则不重复启动（幂等重跑）：打印 pid 与停止方法后继续走健康检查
if [[ -f "$PID_FILE" ]]; then
    RUNNING_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$RUNNING_PID" ]] && kill -0 "$RUNNING_PID" 2>/dev/null; then
        info "服务已在运行 (pid $RUNNING_PID)，跳过启动"
        info "停止方法: kill \$(cat $PID_FILE)"
    else
        # 残留 pid（上次异常退出）：清理后正常启动
        rm -f "$PID_FILE"
    fi
fi

if [[ ! -f "$PID_FILE" ]]; then
    if [[ ! -f "$ENV_FILE" ]]; then
        fail "环境配置缺失: $ENV_FILE，无法启动服务"
        exit 1
    fi
    info "Starting RidgeRiceTalk server..."
    # cwd 必须是部署根（对齐 baremetal systemd WorkingDirectory 先例）：
    # 服务端按相对路径读 livekit/livekit.yaml.template 等部署根资产，
    # 以 server/ 为 cwd 会找不到模板（实测 WARN「渲染 livekit.yaml 失败」）
    cd "$DEPLOY_DIR"
    # 音乐模块：ffprobe（上传时长）与 Node（网易云）需在服务进程 PATH 内
    export PATH="$DEPLOY_DIR/third_party/node/bin:$SERVER_DIR/third_party/ffmpeg/bin:$PATH"
    # 以环境变量方式注入配置（.env.production 为 KEY=VALUE 行，set -a 导出后子进程可见）
    set -a
    # shellcheck source=/dev/null
    source "$ENV_FILE"
    set +a
    nohup "$SERVER_BIN" > "$LOG_FILE" 2>&1 &
    SERVER_PID=$!
    echo "$SERVER_PID" > "$PID_FILE"
    ok "Server started (pid $SERVER_PID, pid file: $PID_FILE)"
    # 保留 SERVER_PID 供下方健康轮询做进程存活检查（崩溃时提前失败，不必等满超时）
else
    SERVER_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
fi

# 网易云 API（音乐机器人）：尽力启动，失败只降级音乐模块，不影响主服务
start_netease_api || true

# 健康轮询：每 2s 一次。基础窗口 90 次（180s，低配 VM 实测就绪需 ~56s）；
# DES-20261205-01 §6 P1：服务端在 RRT_EMBEDDED_DEPS=true 且 third_party 缺 FFmpeg 时，
# 启动后**先同步下载**（~40MB，实测 2C2G 低带宽机器 20+ 分钟）再监听 API —— 固定窗口
# 必超时 → 部署报 FAIL，但服务本身没坏，下载完自己就起来了（真机复测实证）。
# 处置：轮询失败且服务日志显示正在下载（[thirdparty] downloading/downloaded 前缀）且进程
# 仍存活时，窗口放宽到 RRT_HEALTH_TIMEOUT（默认 1800s），期间每 30s 打印一次进度提示；
# 进程退出仍立即失败（不变量保留）。RRT_HEALTH_TIMEOUT 可显式调小/调大。
# curl 连接失败返回非 0 是常态（服务未就绪），必须走 if 分支而非裸命令，
# 否则 set -e 会提前中止脚本。
# 精简系统（Alpine 最小镜像等）可能没有 curl：回退 busybox wget。
info "Waiting for health check: $HEALTH_URL"
health_probe() {
    if command -v curl &>/dev/null; then
        curl -sf --max-time 3 "$HEALTH_URL" > /dev/null 2>&1
    else
        wget -q -O /dev/null -T 3 "$HEALTH_URL" 2>/dev/null
    fi
}
# 服务日志是否显示「启动期依赖下载进行中」（服务端 thirdparty 包的实际日志前缀，
# internal/server/app.go 经 ResolveFFmpeg 同步下载后才继续监听 —— 锚点取自源码）
deps_downloading() {
    [[ -f "$LOG_FILE" ]] || return 1
    grep -qE '\[thirdparty\] (FFmpeg|LiveKit) not found, downloading|downloaded [0-9]+\.[0-9]/' "$LOG_FILE" 2>/dev/null
}
_HEALTH_BASE_MAX=90        # 基础窗口：90×2s=180s（不变量：无下载时的既有行为）
_HEALTH_EXTENDED_MAX=$(( ${RRT_HEALTH_TIMEOUT:-1800} / 2 ))   # 放宽窗口：RRT_HEALTH_TIMEOUT 秒 / 2s 步长
_HEALTH_HINT_EVERY=15      # 每 15 轮（30s）打印一次进度提示
READY=false
_DOWNLOADED_HINT=false
i=1
while :; do
    if health_probe; then
        READY=true
        break
    fi
    # 进程已退出则无需继续等（立即失败并给出日志）
    if [[ -n "${SERVER_PID:-}" ]] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
        break
    fi
    if (( i >= _HEALTH_BASE_MAX )); then
        # 基础窗口已满：仅当「日志显示正在下载 + 进程仍活」才进入放宽窗口
        if deps_downloading; then
            if [[ "$_DOWNLOADED_HINT" == false ]]; then
                info "服务正在首次启动下载运行时依赖（FFmpeg/LiveKit，约 40-80MB）—— 低带宽机器可能需要 10-30 分钟，继续等待（RRT_HEALTH_TIMEOUT=${RRT_HEALTH_TIMEOUT:-1800}s）"
                _DOWNLOADED_HINT=true
            elif (( i % _HEALTH_HINT_EVERY == 0 )); then
                info "  仍在下载运行时依赖… 已等待 $(( i * 2 ))s（最新进度见: tail -f $LOG_FILE）"
            fi
            (( i >= _HEALTH_EXTENDED_MAX )) && break
        else
            break
        fi
    fi
    sleep 2
    i=$((i + 1))
done

if [[ "$READY" != "true" ]]; then
    if deps_downloading && [[ -n "${SERVER_PID:-}" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
        fail "健康检查未通过：服务仍在下载运行时依赖（等待窗口 RRT_HEALTH_TIMEOUT=${RRT_HEALTH_TIMEOUT:-1800}s 已用完）"
        info "  服务进程还活着，下载完成前不监听 API。可继续等（tail -f $LOG_FILE 看进度）；"
        info "  下载完成后服务会自动就绪，届时重跑本脚本会走幂等路径直接通过健康检查；"
        info "  低带宽机器建议：把依赖手动放到 third_party/ 后重启，或调大 RRT_HEALTH_TIMEOUT 重跑"
    else
        fail "健康检查未通过（超时或服务进程已退出）: $HEALTH_URL"
    fi
    if [[ -f "$LOG_FILE" ]]; then
        info "最近 30 行日志 ($LOG_FILE):"
        tail -30 "$LOG_FILE" || true
    else
        warn "日志文件不存在: $LOG_FILE"
    fi
    exit 1
fi

# 从 /api/health 提取版本信息打印（无 jq 依赖，字段缺失时兜底 unknown）
if command -v curl &>/dev/null; then
    HEALTH_JSON="$(curl -sf --max-time 5 "$HEALTH_URL" 2>/dev/null || true)"
else
    HEALTH_JSON="$(wget -q -O- -T 5 "$HEALTH_URL" 2>/dev/null || true)"
fi
HEALTH_VERSION="$(printf '%s' "$HEALTH_JSON" | grep -o '"version":"[^"]*"' | head -1 | cut -d'"' -f4 || true)"
HEALTH_COMMIT="$(printf '%s' "$HEALTH_JSON" | grep -o '"commit":"[^"]*"' | head -1 | cut -d'"' -f4 || true)"
ok "服务健康检查通过 (version=${HEALTH_VERSION:-unknown}, commit=${HEALTH_COMMIT:-unknown})"

# ------------------------------------------------------------
# DES-20261205-01 S6（审计 E-14）：LiveKit 可用性探测（降 WARN，不阻断）。
# /api/health 只证明主服务在听，不覆盖 LiveKit 子进程 —— 此前 LiveKit 没起来也照报
# Ready，新手进语音频道才发现全员连不上。口径与服务端自身一致：TCP 连
# 127.0.0.1:$PORT_LK_WS（internal/livekitmgr defaultHealthCheck）。服务端有 30s 启动
# 宽限窗（startupGraceWindow：LiveKit 在 STUN 检查后数秒才 bind），故这里**轮询到
# 宽限窗结束**再下结论，避免把正常启动误报成故障。
# ------------------------------------------------------------
info "探测 LiveKit 语音服务（最多等待 35s，与其启动宽限窗对齐）..."
_LK_OK=false
for ((i = 1; i <= 35; i++)); do
    if command -v curl &>/dev/null; then
        # 对纯 WS 端口发 HTTP：连接成功时 LiveKit 返回非升级响应（rc≠0），连接被拒是 rc=7，
        # 超时是 rc=28 —— 只凭 rc 区分「没在听」与「在听但不是 HTTP」。
        # ⚠️ 必须写 `_rc=0; curl … || _rc=$?`：curl 在此必返回非 0，裸调用会触发 set -e。
        _rc=0
        curl -s -o /dev/null --max-time 1 "http://127.0.0.1:$PORT_LK_WS/" 2>/dev/null || _rc=$?
        if [[ "$_rc" -ne 7 && "$_rc" -ne 28 ]]; then _LK_OK=true; break; fi
    else
        # 无 curl（精简镜像）：退回 /dev/tcp（bash 内建，无额外依赖）；子 shell 内打开即关闭
        if (exec 3<>"/dev/tcp/127.0.0.1/$PORT_LK_WS") 2>/dev/null; then _LK_OK=true; break; fi
    fi
    sleep 1
done
if [[ "$_LK_OK" == "true" ]]; then
    ok "LiveKit 已监听 127.0.0.1:$PORT_LK_WS（语音服务可用）"
else
    warn "LiveKit 未在预期时间内监听 127.0.0.1:$PORT_LK_WS —— 语音频道将无法使用（文字/文件等功能不受影响）"
    # 从服务日志里找服务端自己写出的具体原因，给针对性提示（而不是让新手自己翻日志）
    _LK_REASON=""
    if [[ -f "$LOG_FILE" ]]; then
        grep -q '\[livekit\] binary not found' "$LOG_FILE" 2>/dev/null && _LK_REASON="服务端没找到 LiveKit 二进制（仓库未内置且联网下载失败/被墙）。处置：手动下载 livekit-server 放到 $SERVER_DIR/third_party/livekit/ 后重启；国内网络可加 --mirror-preset cn 重跑"
        [[ -z "$_LK_REASON" ]] && grep -q '\[livekit\] failed to download' "$LOG_FILE" 2>/dev/null && _LK_REASON="LiveKit 联网下载失败（网络不可达 GitHub）。处置：手动下载 livekit-server 放到 $SERVER_DIR/third_party/livekit/ 后重启"
        [[ -z "$_LK_REASON" ]] && grep -q '\[livekit\] max restart attempts reached' "$LOG_FILE" 2>/dev/null && _LK_REASON="LiveKit 启动后反复崩溃。处置：查看 $LOG_FILE 中 [livekit] 前缀的输出与 $STORAGE_DIR/livekit.yaml"
        [[ -z "$_LK_REASON" ]] && grep -q '\[livekit\] auto-start disabled' "$LOG_FILE" 2>/dev/null && _LK_REASON="已设置 RRT_LIVEKIT_AUTOSTART=false（按配置不自动启动 LiveKit）——若你使用外部 LiveKit 可忽略本提示"
    fi
    if [[ -n "$_LK_REASON" ]]; then
        info "  原因：$_LK_REASON"
    else
        info "  排查：grep '\[livekit\]' $LOG_FILE"
    fi
    warn "（不阻断部署：可在修好 LiveKit 后按上方「重启」命令重启服务）"
fi

# ============================================================
# 部署收尾自检（N27）：CORS 一致性 + WS 握手探测
# ============================================================
# 以「客户端实际使用的对外 origin」（RRT_PUBLIC_ADDRESS）核对 CORS 白名单并
# 探测 /ws，任一失败 → 判定部署失败（N27 此前会静默带病上线）。
# RRT_WS_PROBE_TOKEN=<accessToken> 时升级为 101 全量自检。
if [[ -f "$SCRIPT_DIR/lib/wscheck.sh" ]]; then
    # shellcheck source=/dev/null
    source "$SCRIPT_DIR/lib/wscheck.sh"
    info "部署收尾自检（CORS 一致性 + WS 握手，N27）..."
    if ! rrt_ws_deploy_selfcheck "$ENV_FILE" "$(printf '%s' "$PUBLIC_ADDRESS" | sed -E 's#^[a-z]+://##; s#:[0-9]+/?$##')" "$PORT_API"; then
        fail "部署自检未通过 —— 本次部署按 FAIL 处理（实时消息链路不可用的故障此前会静默上线）"
        exit 1
    fi
else
    warn "缺少 scripts/lib/wscheck.sh，跳过 WS 部署自检（无法覆盖 N27 类回归）"
fi

banner "RidgeRiceTalk Embedded Deployment Ready"

echo -e "  ${C_WHITE}Deploy directory:${C_RESET}  $DEPLOY_DIR"
echo -e "  ${C_WHITE}Server binary:${C_RESET}     ${SERVER_BIN:-$SERVER_DIR/ridgericetalk}"
echo -e "  ${C_WHITE}Public address:${C_RESET}    $PUBLIC_ADDRESS"
echo -e "  ${C_WHITE}API port:${C_RESET}          $PORT_API"
echo -e "  ${C_WHITE}Admin port:${C_RESET}        $PORT_ADMIN"
echo -e "  ${C_WHITE}Database:${C_RESET}          SQLite ($STORAGE_DIR/ridgericetalk.db)"
echo -e "  ${C_WHITE}Server log:${C_RESET}        $LOG_FILE   (tail -f 查看实时日志)"
echo -e "  ${C_WHITE}PID file:${C_RESET}          $PID_FILE"
echo ""
echo -e "  ${C_BLUE}Service control:${C_RESET}"
echo -e "    停止:   ${C_GREEN}kill \$(cat $PID_FILE)${C_RESET}"
# DES-20261205-01 S6（审计 E-10）：此前「重启」命令直接 nohup 拉起 —— 旧进程还在监听端口，
# 新进程 bind 失败退出，pid 文件被覆盖成已死进程，新手以为重启成功实则服务未更新。
# 改为先停旧进程、等它真正退出（最多 10s，超时 SIGKILL）再启动；写成多行可整体复制。
# kill -0 用 [[ -n ]] 守卫：pid 文件为空/被删时不能让 kill -0 无参数执行。
echo -e "    重启（整段复制执行）:"
echo -e "${C_GREEN}      kill \$(cat $PID_FILE) 2>/dev/null"
echo -e "      for i in 1 2 3 4 5 6 7 8 9 10; do p=\$(cat $PID_FILE 2>/dev/null); [ -n \"\$p\" ] && kill -0 \"\$p\" 2>/dev/null || break; sleep 1; done"
echo -e "      p=\$(cat $PID_FILE 2>/dev/null); [ -n \"\$p\" ] && kill -9 \"\$p\" 2>/dev/null"
echo -e "      cd $DEPLOY_DIR && (set -a; . server/.env.production; set +a; nohup server/ridgericetalk > $LOG_FILE 2>&1 & echo \$! > $PID_FILE)${C_RESET}"
echo -e "    （前台调试可用 $SERVER_DIR/scripts/start-server.sh，Ctrl+C 停止；它不更新上面的 pid 文件）"
# DES-20261205-01 S6（审计 E-4）：此前没有任何卸载路径的指引。卸载脚本已随部署树一并复制。
echo -e "    卸载:   ${C_GREEN}bash $SERVER_DIR/scripts/uninstall-embedded.sh${C_RESET}（默认保留数据库，删除需确认）"
echo ""
# DES-20261205-01 S6（审计 E-7）：nohup 方式不自启 —— 此前只字未提，新手重启机器后
# 发现服务没了，无从下手。明确告知并给出两条出路（附可复制命令）。
echo -e "  ${C_YELLOW}注意：服务以 nohup 方式运行，机器重启后不会自动启动。${C_RESET}"
echo -e "    开机自启（二选一）："
echo -e "      ① 改用 systemd 部署（推荐）: ${C_GREEN}sudo bash $PROJECT_DIR/server/scripts/deploy-baremetal.sh${C_RESET}"
echo -e "      ② 保持现状，加一条 crontab：${C_GREEN}(crontab -l 2>/dev/null; echo '@reboot sleep 15 && cd $DEPLOY_DIR && set -a && . server/.env.production && set +a && nohup server/ridgericetalk >> server/logs/server.log 2>&1 &') | crontab -${C_RESET}"
echo ""
# DES-20261205-01 S6（审计 E-17）：默认允许任何人自助注册 —— 公网部署下这是安全相关的
# 默认值，此前没有任何提示。醒目告知与关闭方法。
if grep -qE '^RRT_ALLOW_REGISTER=true' "$ENV_FILE" 2>/dev/null; then
    echo -e "  ${C_YELLOW}提示：当前允许任何人自助注册账号（RRT_ALLOW_REGISTER=true）。${C_RESET}"
    echo -e "    公网部署建议关闭：编辑 $ENV_FILE 把 RRT_ALLOW_REGISTER 改为 false，然后按上面的「重启」命令重启服务"
    echo ""
fi
# DES-20261205-01 §8 Q2 ⑤：TTS 状态收尾提示 —— 按四道门的**真实状态**逐项打印。
# 此前：只看「有没有 git-lfs」就断言 TTS 未启用，并给出 `cd $SERVER_DIR && git lfs pull`
# —— 那是一条死路（运行目录不是 git 仓库），且把四个互不相干的成因说成了一件事。
# TTS 是可选功能：任何一项缺失都只是降级，不阻断部署；但必须如实告知缺哪一项、怎么补。
_tts_gates_missing=()
if [[ "$SKIP_BUILD" == "true" ]]; then
    [[ -x "$SERVER_DIR/tts-worker" ]] || _tts_gates_missing+=("tts-worker（本次跳过了构建，运行目录里也没有既有产物）")
elif [[ ! -x "$SERVER_DIR/tts-worker" ]]; then
    _tts_gates_missing+=("tts-worker（编译失败或源码树缺 cmd/tts-worker）")
fi
rrt_tts_model_valid "$TTS_MODEL_FILE" || _tts_gates_missing+=("模型文件 $TTS_MODEL_FILE（不存在、过小或是 Git LFS 指针）")
if [[ -x "$SERVER_DIR/tts-worker" ]]; then
    # 只有存在 worker 才有意义检查库与库路径
    if ! ls "$SERVER_DIR/lib"/libsherpa-onnx-c-api.so* >/dev/null 2>&1; then
        _tts_gates_missing+=("sherpa-onnx 共享库（$SERVER_DIR/lib 下没有 libsherpa-onnx-c-api.so）")
    fi
    if ! grep -q '^LD_LIBRARY_PATH=' "$ENV_FILE" 2>/dev/null; then
        _tts_gates_missing+=("env 文件缺 LD_LIBRARY_PATH 行（$ENV_FILE）")
    fi
fi
# musl/Alpine 判定（对抗审查确认的 major）：sherpa 预编译 .so 是 glibc ABI，musl 加载器
# 在 worker 进程启动即中止（原生 Alpine 无 libc.so.6/libstdc++.so.6，脚本不装 gcompat）
# ——四门「文件都在」但运行时必死，不许打绿色已就绪。baremetal 有 G-4 同款先例。
_TTS_MUSL_NOTE=""
if command -v ldd &>/dev/null && ldd 2>&1 | grep -q 'musl'; then
    _TTS_MUSL_NOTE="musl libc 系统（Alpine 等）：sherpa-onnx 预编译库仅支持 glibc，worker 无法运行"
fi
# 第五道门（对抗审查确认的 minor）：TTS 管线是 worker 合成 WAV → ffmpeg 后处理 → 推流，
# ffmpeg 缺失时报 BOT_TTS_FFMPEG_FAILED —— 已就绪横幅必须把 ffmpeg 算进前提。
# ⚠️ 只认 PATH：RRT_EMBEDDED_DEPS=false（离线默认）时 Go 的 ResolveFFmpeg 只查 PATH、
# 从不读 third_party/ffmpeg/bin ——若把 bin 目录里的 ffmpeg 也算数，会造出「横幅已就绪、
# 运行时 100% BOT_TTS_FFMPEG_FAILED」的假绿（对抗审查第二轮确认的 major）。
# deps=true 时 third_party 里的 ffmpeg 会被 Go 主动采用，此时才把 bin 目录算数。
_Q1_DEPS_VALUE="$(resolve_embedded_deps_value)" || _Q1_DEPS_VALUE=""
if ! command -v ffmpeg &>/dev/null \
   && ! { [[ "$_Q1_DEPS_VALUE" == "true" && -x "$RRT_FFMPEG_BIN_DIR/ffmpeg" ]]; }; then
    _tts_gates_missing+=("ffmpeg（TTS 音频后处理需要；PATH 上没有$( [[ "$_Q1_DEPS_VALUE" == "true" ]] || printf '，且 RRT_EMBEDDED_DEPS=false 时部署目录内的 ffmpeg 服务端不会读取')）")
fi
if (( ${#_tts_gates_missing[@]} == 0 )) && [[ -n "$_TTS_MUSL_NOTE" ]]; then
    echo -e "  ${C_YELLOW}提示：TTS 语音合成不可用（其余功能不受影响）。${C_RESET}"
    echo -e "    - $_TTS_MUSL_NOTE"
    echo -e "    处置：musl 系统暂不支持自托管 TTS（sherpa-onnx 预编译库仅 glibc）；其余功能不受影响"
    echo ""
elif (( ${#_tts_gates_missing[@]} == 0 )); then
    echo -e "  ${C_GREEN}TTS 语音合成：已就绪（模型 + worker + 运行库齐备）。首次合成会加载模型，稍慢属正常。${C_RESET}"
    echo ""
else
    echo -e "  ${C_YELLOW}提示：TTS 语音合成不可用（其余功能不受影响）。缺失项：${C_RESET}"
    # 注意：这是脚本顶层，不能用 local（只能在函数内）—— 用 _ 前缀变量，与脚本其余顶层变量同一约定
    for _tts_gate in "${_tts_gates_missing[@]}"; do
        echo -e "    - $_tts_gate"
    done
    if [[ "$SKIP_BUILD" == "true" ]]; then
        # 对抗审查第二轮确认的 minor：离线安装（install-offline.sh）恒传 --skip-build 且
        # 离线包无源码无工具链——「去掉 --skip-build 重跑」对离线机是确定失败指引，
        # 按离线/在线分流文案。
        if [[ "$_RRT_OFFLINE" == "true" ]]; then
            echo -e "    处置：在构建机制作携带 TTS 的离线包（build-offline-bundle.sh --with-tts-model，并预编译放入 tts-worker），"
            echo -e "      或在有外网、有源码的机器上不带 --skip-build 重新部署后迁移；或手动放置上述文件后重启服务"
        else
            echo -e "    处置：去掉 --skip-build 重新部署可构建 tts-worker 并准备模型；或手动放置上述文件后重启服务"
        fi
    else
        echo -e "    处置：重跑本脚本（会自动补齐缺失项）；仍失败时看上方对应的 WARN 行，或手动放置上述文件后重启服务"
    fi
    echo -e "    验证：重启服务后执行 ${C_GREEN}tail -n 200 $LOG_FILE | grep -E '\\[tts\\]'${C_RESET}，不再出现 TTS disabled 即恢复"
    echo ""
fi

# DES-20261205-01 S6（审计 F-04）：探测到内网地址时在收尾再提醒一次（探测处的 WARN
# 可能已被几屏编译输出冲走）。
if [[ -n "${_DETECTED_PRIVATE_NOTICE:-}" ]]; then
    echo -e "  ${C_YELLOW}⚠️  本次使用的对外地址 $PUBLIC_ADDRESS 是内网/回环地址。${C_RESET}"
    echo -e "    仅内网使用没有问题；若要从公网访问，请用 --public-address http://<公网IP或域名>:$PORT_API 重新运行本脚本。"
    echo ""
fi

# H-4（P2-3）：管理页在独立 Admin 端口 —— RRT_ENV=production 时 AdminPortShared 被
# 服务端强制忽略，主 API 端口**不服务** /admin 静态页，按 API 端口拼出的
# $PUBLIC_ADDRESS/admin 会 404。故从 PUBLIC_ADDRESS 剥掉端口后拼 Admin 端口。
# PUBLIC_ADDRESS 不带端口（如 https://example.com）时剥不出主机部分（会剥成 "http"），
# 此时回退为打印「IP:Admin端口」形态的占位说明。
ADMIN_BASE="${PUBLIC_ADDRESS%:*}"
case "$ADMIN_BASE" in
    http|https|ws|wss) ADMIN_BASE="" ;;   # 无端口可剥：不拼 URL，走下方占位提示
esac
# DES-20261205-01 S6（审计 F-06/F-07）：首次运行提示与实例真实状态对齐。
#   - 此前无论实例是否已初始化，都打印「First run: … and use the bootstrap token to
#     create the owner account」—— 重跑部署的新手会被引导去做一件已完成的设置；
#   - token 有效期 24 小时（auth.CreateBootstrapToken），此前只字未提，新手次日再来
#     输入 token 报「invalid」无从排查；
#   - 「删除文件并重启」此前是一条死路（DB 仍有有效 token → 不吊销也不发新的）；现已修复
#     （auth.RotateBootstrapTokenIfFileMissing：文件不在 → 吊销现存 token → 发新 token），
#     这句指引现在成立，并把「重启怎么做」写具体；
#   - 「文件读不到」与「文件不存在」分开说：文件 0600 属 root，非 root 重跑本脚本时
#     cat 会失败，但 token 好好在那儿 —— 不能说成「尚未生成」。
# 状态判定用服务端自己的接口（GET /api/v1/admin/bootstrap/status；该路径在
# middleware.isBootstrapWhitelist 白名单内，未初始化时也放行；CSRF 中间件对 GET 放行）。
# 探测失败（服务未起/被限流/无 curl）一律退回中性文案，不猜。
_RRT_TOKEN_FILE="$STORAGE_DIR/.bootstrap_token"
_RRT_TOKEN_HINT_EXPIRED="${C_YELLOW}有效期 24 小时${C_RESET}：过期后重启服务会自动签发新 token（见上方「重启」命令）。"
BOOTSTRAP_TOKEN=""
if [[ -r "$_RRT_TOKEN_FILE" ]]; then
    BOOTSTRAP_TOKEN="$(cat "$_RRT_TOKEN_FILE" 2>/dev/null || true)"
fi
_RRT_BS_JSON=""
if command -v curl &>/dev/null; then
    _RRT_BS_JSON="$(curl -sf --max-time 3 "http://127.0.0.1:$PORT_API/api/v1/admin/bootstrap/status" 2>/dev/null || true)"
fi
case "$_RRT_BS_JSON" in
    *'"initialized":true'*|*'"initialized": true'*)       _RRT_BS_STATE="initialized" ;;
    *'"needsBootstrap":true'*|*'"needsBootstrap": true'*) _RRT_BS_STATE="has_token" ;;
    *'"needsBootstrap":false'*|*'"needsBootstrap": false'*) _RRT_BS_STATE="no_token" ;;
    *)                                                     _RRT_BS_STATE="unknown" ;;
esac
if [[ -n "$BOOTSTRAP_TOKEN" ]]; then
    _RRT_BS_STATE="readable"
elif [[ "$_RRT_BS_STATE" != "initialized" && -e "$_RRT_TOKEN_FILE" && ! -r "$_RRT_TOKEN_FILE" ]]; then
    _RRT_BS_STATE="unreadable"
fi
echo -e "  ${C_BLUE}管理后台（Admin）:${C_RESET}"
if [[ -n "$ADMIN_BASE" ]]; then
    echo -e "    Visit ${C_GREEN}$ADMIN_BASE:$PORT_ADMIN/admin${C_RESET}（注意是独立 Admin 端口，不是 API 端口）"
else
    echo -e "    Visit ${C_GREEN}http://<服务器IP>:$PORT_ADMIN/admin${C_RESET}（独立 Admin 端口，不是 API 端口 $PORT_API）"
fi
case "$_RRT_BS_STATE" in
    readable)
        # 首次运行：token 可读，打印即用
        echo -e "    ${C_YELLOW}首次运行${C_RESET}：用下面的 token 创建 Owner 账户。"
        echo -e "    Token 位置: ${C_GREEN}$_RRT_TOKEN_FILE${C_RESET}（0600 权限，仅服务端未初始化期间存在）"
        echo -e "    Bootstrap Token: ${C_GREEN}$BOOTSTRAP_TOKEN${C_RESET}"
        echo -e "    ${C_YELLOW}有效期 24 小时${C_RESET}：请在到期前打开上面的 Admin 地址完成 Owner 创建。"
        echo -e "    ${C_YELLOW}过期了？${C_RESET}重启服务即自动签发新 token，重启后重新执行本部署脚本即可看到。"
        echo -e "    ${C_YELLOW}泄漏了？${C_RESET}立即删除该文件并重启服务 —— 旧 token 会被吊销并签发新的："
        echo -e "${C_GREEN}      rm -f $_RRT_TOKEN_FILE${C_RESET}  然后按上方「重启」命令重启"
        ;;
    unreadable)
        # 文件在、但当前用户读不了（0600 属 root）—— 最常见于非 root 重跑本脚本
        echo -e "    ${C_YELLOW}首次运行${C_RESET}：用 token 创建 Owner 账户。"
        echo -e "    Token 位置: ${C_GREEN}$_RRT_TOKEN_FILE${C_RESET}（0600，仅 root 可读）"
        echo -e "    ${C_YELLOW}token 已生成但当前用户无权读取${C_RESET}。查看：${C_GREEN}sudo cat $_RRT_TOKEN_FILE${C_RESET}"
        echo -e "    $_RRT_TOKEN_HINT_EXPIRED"
        ;;
    initialized)
        echo -e "    ${C_GREEN}实例已初始化（Owner 已创建），直接用管理员账号登录即可 —— 无需 bootstrap token${C_RESET}。"
        ;;
    has_token)
        # 服务端有一枚未使用的 token，但磁盘上没有文件（被删/丢失）。删文件后尚未重启的
        # 泄漏处置中途也是这个状态 —— 重启会吊销旧的并签发新的。
        echo -e "    ${C_YELLOW}实例尚未初始化，且磁盘上没有 token 文件${C_RESET}（文件被删除或丢失）。"
        echo -e "    重启服务会自动吊销旧 token 并签发新的：按上方「重启」命令操作，然后重新执行本部署脚本查看。"
        ;;
    no_token)
        # 未初始化且 DB 里也没有有效 token（通常是 token 已过期、尚未重启）
        echo -e "    ${C_YELLOW}实例尚未初始化，当前没有可用 token${C_RESET}（此前的 token 已过期或从未生成）。"
        echo -e "    重启服务会自动签发新 token：按上方「重启」命令操作，然后重新执行本部署脚本查看。"
        ;;
    *)
        echo -e "    Token 当前不可读或尚未生成。查看: ${C_GREEN}sudo cat $_RRT_TOKEN_FILE${C_RESET}"
        echo -e "    $_RRT_TOKEN_HINT_EXPIRED"
        ;;
esac
echo ""

# M2 观测性：nohup 方式下 server.log 无界增长 —— 尽力安装 logrotate 轮转
# （systemd/journald 部署不受影响；非 root 时给出手工配置指引）。
if [[ ! -d /etc/systemd/system/ridgericetalk.service.d ]] && ! systemctl cat ridgericetalk >/dev/null 2>&1; then
    if [[ -d /etc/logrotate.d ]] && [[ "$(id -u)" == "0" ]]; then
        cat > /etc/logrotate.d/ridgericetalk <<EOF
$SERVER_DIR/logs/*.log {
    daily
    rotate 7
    maxsize 100M
    compress
    missingok
    notifempty
    copytruncate
}
EOF
        ok "已配置日志轮转（/etc/logrotate.d/ridgericetalk：daily + 100M 上限，保留 7 份）"
    else
        info "日志轮转：服务日志位于 $SERVER_DIR/logs/（nohup 方式无自动轮转）。建议配置 logrotate："
        info "  $SERVER_DIR/logs/*.log { daily; rotate 7; maxsize 100M; compress; copytruncate }"
    fi
fi

# Optionally print reminder about firewall
if command -v ufw &>/dev/null || command -v firewall-cmd &>/dev/null || command -v iptables &>/dev/null; then
    TURN_FW_NOTE=""
    [[ "$ENABLE_TURN" == "true" ]] && TURN_FW_NOTE=", $TURN_UDP_PORT/udp(TURN)"
    info "Reminder: ensure ports $PORT_API, $PORT_ADMIN, $PORT_LK_WS, $PORT_LK_TCP, $PORT_LK_UDP${TURN_FW_NOTE} are open in your firewall."
fi

# DES-2026-0912-03 D4：embedded 定位轻量，不内置 TLS 三档，但必须提示网页端语音
# 的 HTTPS 前提（浏览器仅在安全上下文允许 getUserMedia 采集麦克风）。
info "提示: 网页端语音（麦克风采集）需要 HTTPS，可执行 server/scripts/setup-lan-https.sh 配置自签名 HTTPS 反代。"

exit 0
