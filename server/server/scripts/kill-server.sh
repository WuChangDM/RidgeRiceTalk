#!/usr/bin/env bash
# 终止 RidgeRiceTalk 服务端进程（跨平台）
#
# 支持：macOS、Linux、Windows Git Bash / MSYS2 / Cygwin
#
# 清理纪律（CLEAN-GUARD / task-196）：
#   只允许按「明确 PID」或「可执行文件绝对路径精确匹配」停进程。
#   禁止 taskkill 的 /IM（镜像名）与 Get-Process 的 -Name（按镜像名） —— Windows 对镜像名大小写不敏感，
#   客户端 RidgeRiceTalk.exe 与服务端 ridgericetalk.exe 会被混在一起
#   （2026-11-04 t46 即因此误杀服务端，Last Result=1）。
#
# 用法：
#   bash kill-server.sh                                  # 停掉 server/ 目录内的 ridgericetalk*.exe 实例
#   bash kill-server.sh --exe /path/to/ridgericetalk.exe # 停指定可执行文件（可重复）
#   bash kill-server.sh --pid 1234 5678                  # 只停明确 PID
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_SERVER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

PIDS=()
EXES=()

while [[ $# -gt 0 ]]; do
    case "$1" in
        --exe)
            [ -n "${2:-}" ] || { echo "[cleanup] --exe needs a path" >&2; exit 2; }
            EXES+=("$2"); shift 2 ;;
        --pid)
            shift
            while [[ $# -gt 0 && "$1" != --* ]]; do PIDS+=("$1"); shift; done ;;
        -h|--help)
            sed -n '2,22p' "${BASH_SOURCE[0]}"; exit 0 ;;
        *)
            echo "[cleanup] unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [[ ${#EXES[@]} -eq 0 && ${#PIDS[@]} -eq 0 ]]; then
    shopt -s nullglob
    for f in "$DEFAULT_SERVER_DIR"/ridgericetalk*.exe; do EXES+=("$f"); done
    shopt -u nullglob
    # DES-20261205-01 S6（审计 E-11）：Linux/macOS 部署的二进制没有 .exe 后缀，此前上面的
    # glob 一个都匹配不到 → EXES/PIDS 全空 → stop_posix 什么都不杀，却打印「stopped」
    # （假成功）。补两个同样符合 CLEAN-GUARD 纪律的默认目标：
    #   ① 部署脚本写入的 pid 文件里的 PID（明确 PID）；
    #   ② 本目录下无后缀的 ridgericetalk 二进制（可执行文件绝对路径精确匹配）。
    # 仍然不按进程名/镜像名匹配。
    if [[ ${#EXES[@]} -eq 0 ]]; then
        if [[ -f "$DEFAULT_SERVER_DIR/storage/server.pid" ]]; then
            _PIDFromFile="$(tr -d '[:space:]' < "$DEFAULT_SERVER_DIR/storage/server.pid" 2>/dev/null || true)"
            if [[ -n "$_PIDFromFile" && "$_PIDFromFile" =~ ^[0-9]+$ ]]; then
                # CLEAN-GUARD：pid 文件内容不可信（可能残留/被改写）。只有当该 PID 的
                # 可执行文件确实是本目录的 ridgericetalk 二进制时才停 —— 绝不按数字盲杀
                # （例如文件被写成 1 时会打到 init）。
                _ExeOfPid=""
                if command -v readlink &>/dev/null && [[ -e "/proc/$_PIDFromFile/exe" ]]; then
                    _ExeOfPid="$(readlink -f "/proc/$_PIDFromFile/exe" 2>/dev/null || true)"
                fi
                # " (deleted)" 剥离（与 _pids_by_exe 同一口径）：部署升级是原子换装
                # （mv -f ridgericetalk.new ridgericetalk），运行中进程的 exe 链接带该后缀 ——
                # 不剥的话 pid 文件分支恰好漏掉最需要被停的那个进程（升级后重启前）。
                if [[ "${_ExeOfPid% (deleted)}" == "$DEFAULT_SERVER_DIR/ridgericetalk" ]]; then
                    PIDS+=("$_PIDFromFile")
                else
                    echo "[cleanup] pid file points to pid $_PIDFromFile but its executable is not $DEFAULT_SERVER_DIR/ridgericetalk (got: ${_ExeOfPid:-unknown}) — skipped"
                    echo "[cleanup]   (stale pid file ignored; the exact-path match below still covers a running server)"
                fi
            fi
        fi
        for f in "$DEFAULT_SERVER_DIR"/ridgericetalk; do EXES+=("$f"); done
    fi
fi

echo "[cleanup] exe targets: ${EXES[*]:-<none>}"
echo "[cleanup] explicit pids: ${PIDS[*]:-<none>}"

stop_windows() {
    local ps_exes="" ps_pids=""
    local e
    for e in "${EXES[@]}"; do
        # 转为 Windows 绝对路径，便于与 ExecutablePath 做全路径比较
        local w
        w="$(cygpath -w "$e" 2>/dev/null || echo "$e")"
            # 裸路径直接拼进环境变量；不要加引号（PS 侧按逗号 split，引号会成为路径的一部分）
        ps_exes+="$w,"
    done
    for e in "${PIDS[@]}"; do ps_pids+="${e},"; done
    ps_exes="${ps_exes%,}"
    ps_pids="${ps_pids%,}"

    RRT_STOP_EXES="$ps_exes" RRT_STOP_PIDS="$ps_pids" powershell -NoProfile -Command '
$ErrorActionPreference = "Continue"
$targets = @()
if ($env:RRT_STOP_EXES) { $targets = $env:RRT_STOP_EXES.Split(",") | Where-Object { $_ } }
$pids = @()
if ($env:RRT_STOP_PIDS) { $pids = $env:RRT_STOP_PIDS.Split(",") | ForEach-Object { [int]$_ } }
$procs = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath }
$hit = @()
foreach ($p in $procs) {
    $isTarget = $false
    foreach ($t in $targets) { if ([string]::Equals($p.ExecutablePath, $t, [System.StringComparison]::OrdinalIgnoreCase)) { $isTarget = $true } }
    if ($pids -contains [int]$p.ProcessId) { $isTarget = $true }
    if ($isTarget) { $hit += $p }
}
$left = 0
foreach ($p in $hit) {
    Write-Host ("[cleanup] stop pid={0} path={1}" -f $p.ProcessId, $p.ExecutablePath)
    try { Stop-Process -Id ([int]$p.ProcessId) -Force -ErrorAction Stop } catch { $left++ }
}
Start-Sleep -Milliseconds 800
$remain = @()
foreach ($p in (Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath })) {
    foreach ($t in $targets) { if ([string]::Equals($p.ExecutablePath, $t, [System.StringComparison]::OrdinalIgnoreCase)) { $remain += $p } }
}
Write-Host ("[cleanup] targets_matched={0} remaining={1}" -f $hit.Count, $remain.Count)
foreach ($p in $remain) { Write-Host ("[cleanup] REMAINING pid={0} path={1}" -f $p.ProcessId, $p.ExecutablePath) }
if ($remain.Count -gt 0) { exit 1 }
exit 0
'
}

# _pids_by_exe <可执行文件绝对路径> → 每行一个 pid
# 复审 SH-7：按可执行文件**路径精确比较**收集进程，替代此前的 `pgrep -f -- "$e"`。
# pgrep -f 匹配的是整条命令行，且模式是正则：`vim <部署目录>/ridgericetalk.conf`、
# `tail -f <部署目录>/ridgericetalk/…` 这类命令行里含该路径的无关进程都会被 TERM 再 KILL
# （用户正在编辑的配置文件连同未保存的修改一起没了）；路径里的 `.` 还会当通配符。
# Linux：读 /proc/<pid>/exe 与目标路径逐字比较（原子换装后的进程带 " (deleted)" 后缀，剥掉再比 ——
#        比的是路径，(deleted) 只说明该路径上的文件已被替换）。
# macOS（无 /proc）：可执行路径就是 argv[0]，用 pgrep -f 但把模式转义成**字面量**并锚定到命令行
#        开头（^<exe> 后接空格或行尾）—— 只匹配「以该路径启动」的进程，不再是任意位置的子串。
_pids_by_exe() {
    local exe="$1" d p x
    if [[ -d /proc ]]; then
        for d in /proc/[0-9]*; do
            p="${d#/proc/}"
            [[ -e "$d/exe" ]] || continue
            x="$(readlink -f "$d/exe" 2>/dev/null || true)"
            [[ "${x% (deleted)}" == "$exe" ]] && printf '%s\n' "$p"
        done
    elif command -v pgrep &>/dev/null; then
        # 把路径里的正则元字符（ERE 元字符集）逐个转义成字面量，再用 ^ 与 ( |$) 锚定。
        # 逐字符处理而不是连写 ${var//a/b}：替换串里同时出现 \ 与 } 时 bash 的解析有歧义
        # （第一版就因此在路径末尾多出一个 "}"，且 bash 3.2 与 5.x 解析可能不同 —— 探针 K6 抓到）。
        local esc="" i ch
        for ((i = 0; i < ${#exe}; i++)); do
            ch="${exe:$i:1}"
            case "$ch" in
                # 注意反斜杠那一支：case 模式在单引号里，'\\' 是**两个**反斜杠字符，匹配不到单个反斜杠；
                # 不加引号的 \\ 才表示一个字面反斜杠。（第一版写成 '\\'，含反斜杠的路径不被转义，
                # 模式以 "\x(" 结尾成了非法正则，pgrep 报错后静默返回空。探针 diag-escape3 抓到。）
                \\|'.'|'*'|'['|']'|'^'|'$'|'|'|'('|')'|'{'|'}'|'?'|'+') esc+="\\$ch" ;;
                *) esc+="$ch" ;;
            esac
        done
        pgrep -f -- "^${esc}( |\$)" 2>/dev/null || true
    fi
}

stop_posix() {
    # DES-20261205-01 S6（审计 E-11）：改用「先收集 PID、剔除自身、再逐个精确 kill」。
    # 此前直接 `pkill -f -- "$e"`：-f 匹配整条命令行，会连带命中本脚本自己（argv 里带
    # 目标路径）以及任何命令行含该路径的无关进程（tail/vim 该文件等）；且收尾的
    # `pgrep -f -- "$e"` 必然匹配到自己 → remaining 永远 ≥1 → 脚本恒以非 0 退出。
    local e pids=() p myself="$$"
    for e in "${PIDS[@]}"; do
        [[ "$e" =~ ^[0-9]+$ ]] || continue
        [[ "$e" == "$myself" ]] && continue
        pids+=("$e")
    done
    for e in "${EXES[@]}"; do
        while IFS= read -r p; do
            [[ -n "$p" ]] || continue
            [[ "$p" == "$myself" ]] && continue          # 剔除本脚本自身
            pids+=("$p")
        done < <(_pids_by_exe "$e")
    done
    # 去重
    if [[ ${#pids[@]} -gt 0 ]]; then
        mapfile -t pids < <(printf '%s\n' "${pids[@]}" | sort -u)
    fi
    echo "[cleanup] targets matched: ${#pids[@]}${pids[*]:+ (pids: ${pids[*]})}"
    for p in "${pids[@]}"; do kill -TERM "$p" 2>/dev/null || true; done
    sleep 2
    for p in "${pids[@]}"; do kill -KILL "$p" 2>/dev/null || true; done
    sleep 1
    local remaining=0
    for p in "${pids[@]}"; do
        if kill -0 "$p" 2>/dev/null; then
            remaining=$((remaining + 1))
            echo "[cleanup] REMAINING pid=$p"
        fi
    done
    echo "[cleanup] remaining target processes: $remaining"
    [[ "$remaining" -eq 0 ]]
}

OS="$(uname -s)"
case "$OS" in
    MINGW*|MSYS*|CYGWIN*|Windows_NT)
        stop_windows ;;
    *)
        # 进程发现能力的门槛（复审 SH-7 调整）：_pids_by_exe 在 Linux 上走 /proc，不需要 procps；
        # 非 Linux（无 /proc）才需要 pgrep。两者都没有时**不能继续** —— 那样 stop_posix 会一个进程
        # 都找不到，却打印「stopped」(假成功)。此前这里一律要求 pkill，把没装 procps 的精简
        # Linux 容器也拦在门外；现在按实际用到的能力判断。
        if [[ ! -d /proc ]] && ! command -v pgrep &>/dev/null; then
            echo "[cleanup] ERROR: 本机既没有 /proc 也没有 pgrep，无法按可执行文件路径定位进程" >&2
            echo "[cleanup]         请安装 procps（提供 pgrep），或用 --pid <PID> 明确指定要停止的进程" >&2
            exit 2
        fi
        stop_posix ;;
esac

echo "[cleanup] Done. RidgeRiceTalk server process(es) stopped by PID / exact path."
