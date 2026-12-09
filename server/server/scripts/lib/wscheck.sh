# shellcheck shell=bash
# ============================================================
# WS 握手部署自检（N27 收口检查 · 能力层）
# ============================================================
# 背景：N27 事故——部署批次把 .env.production 的 RRT_CORS_ORIGINS 写成
# https-only，HTTP 部署下桌面端 origin-rewrite 的 http://<ip>:<port> 被
# hub CheckOrigin 拒绝 → WS 全 403，实时链路全断。此故障在部署当时完全
# 静默。本库提供部署收尾的最小握手探测，让这类回归在部署当时暴露。
#
# 用法（由 deploy-baremetal.sh / deploy-embedded.sh 在收尾阶段 source 后调用）：
#   rrt_verify_ws_handshake <scheme> <host> <api_port> [jwt]
#
# 依赖宿主脚本已定义日志函数：ok / warn / fail / info。
# 返回：0=通过（含无凭据时的「受限通过」） 1=失败（部署应判 FAIL）。
#
# 裁决规则（与服务端 /ws 鉴权-升级顺序对齐：token 校验在 origin 检查之前）：
#   - 携带 JWT（第 4 参或环境变量 RRT_WS_PROBE_TOKEN，期望 Owner 登录拿到的
#     accessToken）：
#       101            → PASS：origin 白名单 + 鉴权 + 升级链路全通（全量自检）
#       401            → FAIL：token 被拒（无效/过期）
#       403            → FAIL：origin 被 CORS 白名单拒绝（正是 N27 故障签名）
#       其他/连接失败  → FAIL
#   - 无 JWT（全新部署尚无 Owner；.bootstrap_token 不是 JWT，不能过 /ws 鉴权）：
#       401            → 受限 PASS：鉴权层按预期拒绝匿名探测，可证明路由与
#                        中间件链路存活；但 origin 白名单在无凭据时不可证伪，
#                        打印提示引导设置 RRT_WS_PROBE_TOKEN 复检。
#       403            → FAIL（不应出现，出现即异常）
#       503 且 body 含 SERVER_NOT_INITIALIZED → 跳过（PASS）：实例未初始化的
#                        预期状态，待初始化后自检（FIX-20261003-01 A3，NJS-3/N32）
#       其他/连接失败  → FAIL
#
# curl 缺失时告警并跳过（返回 0）：自检不应比部署主流程更硬性。
#
# 对外地址连接层失败时的本机回退（DES-20261205-01 S6，审计 F-03）：
#   curl rc=7（拒绝）/ rc=28（超时）/ 无状态行 —— 云主机上「实例内连不上自身公网
#   地址」是常态（EIP 不在网卡上、安全组未放行、探测回退成内网地址），并非服务故障。
#   此时改连 http://127.0.0.1:<api_port>/ws 复探，Origin 头仍发**对外 origin**：
#       101 / 401（无 JWT）/ 503+SERVER_NOT_INITIALIZED → 降级通过（WARN，提示从外网验证）
#       403 / 401（带 JWT）/ 非预期状态码              → FAIL（应用层规则不因回退放宽）
#   回探也连不上 → FAIL（对外与回环均不通 = 服务确实没在听）。
#   服务端 CheckOrigin 只读 Origin 头、与连接目标 IP 无关（internal/realtime/hub.go），
#   故回退探测中 CORS 白名单校验照常发生，N27 类 403 不会被漏判。

rrt_verify_ws_handshake() {
    local scheme="$1" host="$2" api_port="$3"
    local jwt="${4:-${RRT_WS_PROBE_TOKEN:-}}"

    if ! command -v curl &>/dev/null; then
        warn "curl 不可用，跳过 WS 握手自检（无法覆盖 N27 类回归，请部署后手工验证实时消息）"
        return 0
    fi
    if [[ -z "$scheme" || -z "$host" || -z "$api_port" ]]; then
        warn "WS 握手自检参数不全（scheme/host/port），跳过"
        return 0
    fi

    local origin="${scheme}://${host}:${api_port}"
    local url="${origin}/ws"
    [[ -n "$jwt" ]] && url="${origin}/ws?token=${jwt}"

    # 状态行抓取（审核 R-2）：curl 把 101 Switching Protocols 视为 interim 响应，
    # 会继续等待升级后的数据流直至 --max-time 超时（rc=28）——此前用 -w '%{http_code}'
    # 此时输出 000，导致 101 全量自检分支必然误判为「无法连接」。改为抓响应状态行
    # 本身判定：-i 把状态行写进 stdout，-N 禁缓冲保证超时前已收到的状态行可被
    # 命令替换收集；101 判定先于 curl 退出码判定（rc=28 但状态行 101 亦成功）。
    local out status curl_rc=0
    out="$(curl -s -i -N --max-time "${RRT_WS_PROBE_TIMEOUT:-5}" \
        -H 'Connection: Upgrade' \
        -H 'Upgrade: websocket' \
        -H 'Sec-WebSocket-Version: 13' \
        -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
        -H "Origin: ${origin}" \
        "$url" 2>/dev/null)" || curl_rc=$?
    status="$(printf '%s\n' "$out" | head -1 | tr -d '\r' | awk '{print $2}')"

    if [[ "$status" == "101" ]]; then
        ok "WS 握手自检通过（101 Switching Protocols，origin=${origin}）"
        return 0
    fi

    if [[ $curl_rc -ne 0 || -z "$status" || "$status" == "000" ]]; then
        # DES-20261205-01 S6（审计 F-03）：对外地址**连接层**失败时的本机回退探测。
        # 背景：此前这里直接 FAIL → 部署按 FAIL 处理。但「从服务器自己连不上自己的
        # 公网地址」是云主机的常态而非故障——阿里云 EIP 不在网卡上（实例内访问自身
        # 公网 IP 不通 / 无回环）、安全组未放行该端口、或 --public-address 探测回退成
        # 内网地址。服务其实已健康监听，新手却看到「健康检查通过」后紧跟 [FAIL]，
        # 重跑永远在同一处失败。
        # 处置：连接层失败（curl rc=7 拒绝 / rc=28 超时 / 无状态行）时改连 127.0.0.1
        # 复探，**Origin 头仍发对外 origin**。服务端 CheckOrigin 只读 Origin 头、与
        # 连接目标 IP 无关（internal/realtime/hub.go），故 CORS 白名单校验在回退探测中
        # 照常发生——N27 类 403 不会被漏判，防线不削弱。
        # 只有「连接层」失败才回退；应用层响应（403/401+JWT/非预期码）一律不降级。
        # 复审 SH-2：回退探测必须与主探测**同一 URL 构造**（带 token）。此前这里硬编码
        # 不带 ?token= 的地址 —— 用户按脚本自己的提示设了 RRT_WS_PROBE_TOKEN 重跑、又恰好
        # 落进本回退（公网地址本机不可达，正是 F-03 要救的场景）时，不带 token 的请求
        # 必然 401，被下方判成「探测 token 被拒」FAIL：F-03 改动前这里是诚实的「无法连接」，
        # 改动后反而变成误导性的假失败，且精准打击脚本自己引导出来的用法。
        local l_url="http://127.0.0.1:${api_port}/ws"
        [[ -n "$jwt" ]] && l_url="${l_url}?token=${jwt}"
        local l_status l_rc=0 l_out
        l_out="$(curl -s -i -N --max-time "${RRT_WS_PROBE_TIMEOUT:-5}" \
            -H 'Connection: Upgrade' \
            -H 'Upgrade: websocket' \
            -H 'Sec-WebSocket-Version: 13' \
            -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
            -H "Origin: ${origin}" \
            "$l_url" 2>/dev/null)" || l_rc=$?
        l_status="$(printf '%s\n' "$l_out" | head -1 | tr -d '\r' | awk '{print $2}')"
        # 判定顺序与主探测一致：101 先于退出码（curl 收到 101 后会继续等数据流直至
        # --max-time 超时 rc=28，状态行 101 即成功）。此前本块以 l_rc -eq 0 为门禁，
        # 带上 token 后的正常握手会因 rc=28 被排除在「拿到应用层响应」之外。
        if [[ "$l_status" == "101" ]]; then
            warn "WS 握手自检（降级通过）：对外地址 ${origin} 从本机不可达，但服务在 127.0.0.1:${api_port} 握手成功（101 Switching Protocols）"
            warn "  本机链路健康；对外可达性请从外网验证，并确认云厂商安全组/防火墙已放行 ${api_port}/tcp"
            return 0
        fi
        if [[ "$l_rc" -eq 0 || ( -n "$l_status" && "$l_status" != "000" ) ]]; then
            # 本机拿到了应用层响应 → 按应用层规则裁决（与主探测同一套规则，不因回退而放宽）
            if [[ "$l_status" == "403" ]]; then
                fail "WS 握手自检失败：HTTP 403 —— origin ${origin} 被 CORS 白名单拒绝（N27 故障签名）"
                info "  排查：检查 .env.production 的 RRT_CORS_ORIGINS 是否包含 ${origin}"
                return 1
            fi
            if [[ -n "$jwt" && "$l_status" == "401" ]]; then
                fail "WS 握手自检失败：HTTP 401 —— 探测 token 被拒（无效或已过期），请换有效 accessToken 重跑"
                return 1
            fi
            if [[ "$l_status" == "401" && -z "$jwt" ]]; then
                # 无 JWT 的 401 = 鉴权层按预期拒绝匿名探测，属受限通过
                :
            elif [[ "$l_status" == "503" ]] && printf '%s\n' "$l_out" | grep -q "SERVER_NOT_INITIALIZED"; then
                # 实例未初始化（全新部署预期状态）
                :
            elif [[ "$l_status" != "101" ]]; then
                fail "WS 握手自检失败：非预期状态码 ${l_status}（origin=${origin}，预期 101）"
                return 1
            fi
            warn "WS 握手自检（降级通过）：对外地址 ${origin} 从本机不可达，但服务在 127.0.0.1:${api_port} 正常响应（HTTP ${l_status}）"
            warn "  本机链路健康；对外可达性请从外网验证，并确认云厂商安全组/防火墙已放行 ${api_port}/tcp"
            return 0
        fi
        fail "WS 握手自检失败：无法连接 ${origin}/ws（curl rc=${curl_rc}），且 127.0.0.1:${api_port} 复探也未通过（rc=${l_rc}，HTTP ${l_status:-000}）"
        info "  对外地址与本地回环均不通 —— 后端未监听 ${api_port}，或被本机防火墙（iptables/firewalld）拦截"
        info "  排查：ss -tlnp | grep ${api_port} 确认监听；查看服务日志 tail -n 50"
        return 1
    fi

    if [[ "$status" == "403" ]]; then
        fail "WS 握手自检失败：HTTP 403 —— origin ${origin} 被 CORS 白名单拒绝（N27 故障签名）"
        info "  排查：检查 .env.production 的 RRT_CORS_ORIGINS 是否包含 ${origin}"
        info "  修复：CORS 白名单应由实际部署协议+端口生成（禁止硬编码 https），改后 systemctl restart ridgericetalk"
        return 1
    fi

    # A3（FIX-20261003-01 NJS-3/N32）：实例尚未初始化（Owner 未创建）时，
    # init_check 中间件对 /ws 返回 503 + AUTH_SERVER_NOT_INITIALIZED —— 这是
    # 全新部署的**预期状态**而非链路故障，跳过不判 FAIL（此前新手部署被终局
    # 「按 FAIL 处理」吓退，实际服务完全健康）。其余 503（真实故障）仍走下方 FAIL。
    if [[ "$status" == "503" ]] && printf '%s\n' "$out" | grep -q "SERVER_NOT_INITIALIZED"; then
        warn "WS 握手自检跳过：实例尚未初始化（503 SERVER_NOT_INITIALIZED，Owner 未创建，属全新部署预期状态）"
        info "  初始化 Owner 后可设 RRT_WS_PROBE_TOKEN=<accessToken> 重跑部署，升级为 101 全量自检"
        return 0
    fi

    if [[ -n "$jwt" && "$status" == "401" ]]; then
        fail "WS 握手自检失败：HTTP 401 —— 探测 token 被拒（无效或已过期），请换有效 accessToken 重跑"
        return 1
    fi

    if [[ -z "$jwt" && "$status" == "401" ]]; then
        warn "WS 握手自检（受限）通过：401=鉴权层按预期拒绝匿名探测（origin=${origin}）"
        warn "  无 JWT 无法验证 CORS 白名单；设置 RRT_WS_PROBE_TOKEN=<accessToken> 重跑部署可得 101 全量自检"
        return 0
    fi

    fail "WS 握手自检失败：非预期状态码 ${status}（origin=${origin}，预期 101）"
    return 1
}

# ------------------------------------------------------------
# rrt_ws_deploy_selfcheck <env_file> <fallback_host> <fallback_port> [jwt]
# 部署收尾自检（N27 收口，deploy-baremetal.sh / deploy-embedded.sh 共用）：
#   1) 从 env_file 读 RRT_PUBLIC_ADDRESS（缺失回退 http://<fallback_host>:<fallback_port>），
#      解析出「客户端实际使用的对外 origin」（scheme/host/port）；
#   2) CORS 一致性：RRT_CORS_ORIGINS 必须包含该 origin —— 这是 N27 根因
#      （白名单写成 https-only、实际部署是 HTTP）的确定性检测，无凭据也能判；
#   3) WS 握手探测（rrt_verify_ws_handshake）：有 JWT 时要求 101 全量通过，
#      无 JWT 时受限通过（401）。
# 任一步失败返回 1（部署应判 FAIL），由调用方决定退出。
# ------------------------------------------------------------
rrt_ws_deploy_selfcheck() {
    local env_file="$1" fb_host="$2" fb_port="$3"
    local jwt="${4:-${RRT_WS_PROBE_TOKEN:-}}"

    if [[ ! -f "$env_file" ]]; then
        warn "未找到 $env_file，跳过 CORS 一致性检查，仅做 WS 握手探测"
        rrt_verify_ws_handshake "http" "$fb_host" "$fb_port" "$jwt"
        return $?
    fi

    local addr
    addr="$( (grep -E '^RRT_PUBLIC_ADDRESS=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '[:space:]') || true)"
    [[ -z "$addr" ]] && addr="http://${fb_host}:${fb_port}"

    # 解析 scheme/host/port（支持 https://host:port 与 https://host 两种形态）
    local scheme="http" rest host port
    case "$addr" in
        https://*|wss://*) scheme="https" ;;
    esac
    rest="${addr#*://}"
    rest="${rest%%/*}"
    host="${rest%%:*}"
    port="${rest#*:}"
    [[ "$port" == "$rest" ]] && port=""
    if [[ -z "$port" ]]; then
        if [[ "$scheme" == "https" ]]; then port="443"; else port="80"; fi
    fi

    local origin="${scheme}://${host}:${port}"

    # 2) CORS 一致性（N27 根因的确定性检测）
    local cors
    cors="$( (grep -E '^RRT_CORS_ORIGINS=' "$env_file" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '[:space:]') || true)"
    if [[ -z "$cors" ]]; then
        fail "部署自检失败：$env_file 缺少 RRT_CORS_ORIGINS，WS 必被 403（N27 故障签名）"
        return 1
    fi
    if [[ ",${cors}," != *",${origin},"* ]]; then
        fail "部署自检失败：RRT_CORS_ORIGINS 未包含对外 origin ${origin}（白名单协议/端口与实际部署不一致，N27 根因签名）"
        info "  当前白名单: ${cors}"
        info "  修复：白名单应由 useHttps + 实际端口推导（禁止硬编码协议），补入 ${origin} 后 systemctl restart ridgericetalk，再重跑本脚本"
        return 1
    fi
    ok "CORS 一致性检查通过（RRT_CORS_ORIGINS 含 ${origin}）"

    # 3) WS 握手探测
    rrt_verify_ws_handshake "$scheme" "$host" "$port" "$jwt"
}
