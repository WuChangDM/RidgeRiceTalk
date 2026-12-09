#!/usr/bin/env bash
# 回归探针（SH-3 同类缺口的收口）：uninstall-embedded.sh 的 easytier 段。
#
# 缺陷（本探针必须能复现）：easytier-core 的归属判定拿 `command -v` 的返回值与
# /proc/<pid>/exe 的 readlink 结果做**字符串比较**，两处失真：
#   E1 command -v 可能返回相对路径（PATH 含相对项时，如 `bin/easytier-core`）或经
#      符号链接的路径 —— 与 exe 的规范化绝对路径恒不等 → hub 节点漏杀（占着网络）。
#   E2 exe 链接的 " (deleted)" 后缀未剥：easytier 原地升级（原子换装）后，运行中的
#      hub 进程 exe 带 " (deleted)" → 漏杀。与 SH-3 主二进制同一根因。
# 修复后：_ET_BIN 经 readlink -f 规范化；比较前剥 " (deleted)"。
#
# 被测对象：uninstall-embedded.sh 里 easytier 段的**原文**（按锚点抽取，不手抄）。
# /proc/ 引用受控改写为假 proc；readlink 桩与 probe-kill-server 同法（cat 文件内容，原样保留后缀）。
# 用法：bash probe-uninstall-easytier.sh <path-to-server/scripts/uninstall-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/uninstall-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# 抽取 easytier 段：从 `_ET_BIN="$(command -v` 起到它的 fi（含），止于 `if [[ -f "$PID_FILE" ]]` 之前
ET="$(awk '
    /^_ET_BIN="\$\(command -v easytier-core/ { p=1 }
    p { print }
    p && /^fi$/ && seen_if { exit }
    p && /^if \[\[ -n "\$_ET_BIN" && -d \/proc \]\]; then$/ { seen_if=1 }
' "$SRC")"
[[ -n "$ET" ]] || { echo "未能抽出 easytier 段（结构变了？）"; exit 2; }
echo "抽出 easytier 段：$(printf '%s\n' "$ET" | wc -l) 行"
[[ -n "$(printf '%s\n' "$ET" | grep -v '^\s*#' | grep 'command -v easytier-core')" ]] || { echo "段内无 command -v（抽取错位）"; exit 2; }

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-et-$$)"; mkdir -p "$W/fakeproc" "$W/bin"
trap 'rm -rf "$W"' EXIT
RRT_FAKEPROC="$W/fakeproc"
KILL_LOG="$W/kill.log"   # kill 桩往这里追加；外层不设的话，set -u 子 shell 里 unbound，
                         # 而 `kill … 2>/dev/null || true` 会把报错吞掉 → 「谁都没被记录」且静默
BASH_ABS="$(type -P bash)"

# 受控改写：/proc/ → 假 proc；readlink -f <exe> 的真身替换为桩函数（在 eval 前定义）
N_PROC="$(printf '%s\n' "$ET" | grep -c '/proc/')"
ET_RW="$(printf '%s\n' "$ET" | sed 's|/proc/|$RRT_FAKEPROC/|g')"
echo "受控改写：/proc/ 引用 $N_PROC 处（应 ≥1）"
[[ "$N_PROC" -ge 1 ]] || { echo "改写没落在被测代码上"; exit 2; }

# run <label> <command-v返回值> <期望停止的pid列表>  剩余参数=进程行 "<pid> <exe> -- <cmdline...>"
# 假 proc 每个进程两个文件：<pid>/exe（可执行路径，" (deleted)" 原样保留）、
# <pid>/cmdline（NUL 分隔的参数，tr 空格后供被测代码 grep —— 真源的归属判定第二半）
run() {
    # 注意：这里必须用大写 CV —— 子 shell 里 export 的是 $CV；此前写成 local cv（小写），
    # set -u 下 $CV unbound，子 shell 第一行即死、错误被 2>/dev/null 吞掉，全部场景静默空转。
    local label="$1" CV="$2" want="$3"; shift 3
    rm -rf "$W/fakeproc" "$W/kill.log"; mkdir -p "$W/fakeproc"; : > "$W/kill.log"
    local row pid exe cmd
    for row in "$@"; do
        pid="${row%% *}"
        row="${row#* }"
        if [[ "$row" == *' -- '* ]]; then exe="${row%% -- *}"; cmd="${row#* -- }"; else exe="$row"; cmd="easytier-core"; fi
        mkdir -p "$W/fakeproc/$pid"
        printf '%s\n' "$exe" > "$W/fakeproc/$pid/exe"
        printf '%s\0' $cmd > "$W/fakeproc/$pid/cmdline"   # 与真内核一致的 NUL 分隔
    done
    local out rc=0
    out="$( (
        set -u
        # 只有 E2 设了 RRT_ET_CWD；未设时不能引用它（set -u 下 unbound 会让子 shell 第一行就死）
        [[ -n "${RRT_ET_CWD:-}" ]] && cd "$RRT_ET_CWD"
        readlink() {
            if [[ "${2:-}" == "$RRT_FAKEPROC"/* && -f "$2" ]]; then cat "$2"
            # 模拟真机核心语义：readlink -f 对**存在**的相对路径按 CWD 规范化为绝对路径。
            # （E2 场景：真机上 /usr/local/bin/easytier-core 真实存在（-x 已验），所以规范化成功；
            #  探针里该文件不存在，真 readlink 输出空 —— 那测的是「文件不存在」而非「相对路径」。）
            elif [[ "${1:-}" == -f && -n "${2:-}" && ! "$2" == /* && -e "$2" ]]; then
                printf '%s\n' "$(builtin cd "$(dirname "$2" 2>/dev/null)" 2>/dev/null && builtin pwd)/$(basename "$2")"
            else command readlink "$@"; fi
        }
        command() { # command -v easytier-core → 返回 CV 值（模拟相对路径形态）；其余透传
            if [[ "${1:-}" == -v && "${2:-}" == easytier-core ]]; then
                [[ -n "$CV" ]] && { printf '%s\n' "$CV"; return 0; } || return 1
            fi
            builtin command "$@"
        }
        kill() { local p; for p in "$@"; do [[ "$p" == -TERM ]] && continue; echo "$p" >> "$KILL_LOG"; done; return 0; }
        export RRT_FAKEPROC="$RRT_FAKEPROC" CV="$CV" KILL_LOG="$KILL_LOG" RRT_ET_CWD="${RRT_ET_CWD:-}"
        ok() { :; }
        eval "$ET_RW"
    ) 2>&1 )" || rc=$?
    # 子 shell 崩了（unbound 等）时必须可见，不能只看 kill.log 的空结果
    if [[ "$rc" -ne 0 ]]; then
        echo "    [子shell 异常 rc=$rc] $(printf '%s' "$out" | head -3 | tr '\n' '|')"
    fi
    local got; got="$(tr '\n' ' ' < "$W/kill.log" 2>/dev/null | sed 's/ $//')"
    printf '=== %-52s → 停止=[%s] ===\n' "$label" "$got"
    LAST_STOPPED="$got"
    # want 非空时严格比对（防「谁都没被杀」的假安全）
    if [[ -n "$want" && "$got" != "$want" ]]; then bad "$label: 期望停止 [$want]，实际 [$got]"; fi
}
stopped() { [[ "$LAST_STOPPED" == *"$1"* ]] && ok_ || bad "$2: pid $1 应被停止（实际 [$LAST_STOPPED]）"; }
clean()   { [[ -z "$LAST_STOPPED" ]] && ok_ || bad "$1: 不应停任何进程（实际 [$LAST_STOPPED]）"; }

ET_REAL="/usr/local/bin/easytier-core"
ET_CMD_LINE="--network-name ridgericetalk --network-secret s3cret"

echo "E1 标准场景：command -v 返回绝对路径，带本部署网络名的进程在跑 → 应被停"
run "E1 常规" "$ET_REAL" "500" "500 $ET_REAL -- $ET_CMD_LINE"
stopped 500 "E1"
run "E1b 同一二进制但不带本部署网络名 → 不停" "$ET_REAL" "" "501 $ET_REAL -- easytier-core --network-name other-net"
clean "E1b"

echo "E2 command -v 返回相对路径（PATH 含相对项）→ 修复前漏杀，修复后应停"
RRT_ET_CWD="$W/cwd"   # E2 用例的子 shell CWD（真机上 command -v 返回相对路径的前提）
# 真机语义：PATH 含相对项 bin 且 CWD=/usr/local 时，command -v 返回 bin/easytier-core，
# 该文件**真实存在**（-x 已验）→ readlink -f 按 CWD 规范化出 /usr/local/bin/easytier-core。
# 探针里造一个真实存在的对应物：cwd 下的 bin/easytier-core（内容无关），桩的 readlink
# 把它规范化为 $CWD_BIN_REAL，exe 比较用的是同一路径 → 等价复现真机的解析链。
mkdir -p "$W/cwd/bin"; : > "$W/cwd/bin/easytier-core"; chmod +x "$W/cwd/bin/easytier-core"
CWD_BIN_REAL="$W/cwd/bin/easytier-core"
run "E2 相对路径 bin/easytier-core" "bin/easytier-core" "502" "502 $CWD_BIN_REAL -- $ET_CMD_LINE"
stopped 502 "E2"
unset RRT_ET_CWD

echo "E3 exe 带 \" (deleted)\"（easytier 原地升级后）→ 修复前漏杀，修复后应停"
run "E3 (deleted)" "$ET_REAL" "503" "503 $ET_REAL (deleted) -- $ET_CMD_LINE"
stopped 503 "E3"

echo "E4 command -v 找不到（cv 空）但 /usr/local/bin 有 → 兜底路径仍有效"
# 兜底分支查的是字面路径 /usr/local/bin/easytier-core；只有该路径真实可造（Linux，且可写）才能验。
# Windows/MSYS 的 /usr/local/bin 属于 Git 安装目录，不动它 —— SKIP 并注明在 Linux 真机补测。
# 两次 E4 场景：
#   E4a 首次运行：真机刚装好 easytier（/usr/local/bin/easytier-core 存在）且尚未跑过卸载 ——
#       兜底分支拿到该路径 → 504 应被停。
#   E4b 卸载已完成（兜底文件已不存在，上一段部署遗留的运行中 hub 进程 505 仍在跑）→
#       兜底不触发、归属判不出 → 必须什么都不停（不许误杀无主进程）。
# 跳过（SKIP）前必须把夹具状态恢复原样（不留 easytier 残骸）；否则这台机器再跑任何
# 探针/部署/卸载，看到的系统状态都与真实用户不同 —— E4 真机复测时就这么红过一轮：
# `run` 因夹具早退、文件留下，而当时无人察觉。夹具可清理性本身用 trap 兜底。
ET_FK="/usr/local/bin/easytier-core"
ET_HAD_OWN="false"
[[ -e "$ET_FK" ]] && { ET_HAD_OWN="true"; echo "    [夹具] 系统本来就有 $ET_FK，测后恢复原样"; }
ET_JUST_MADE="false"
cleanup_et_fixture() {
    if [[ "$ET_JUST_MADE" == true && "$ET_HAD_OWN" == false && -e "$ET_FK" ]]; then
        rm -f "$ET_FK"
        echo "    [夹具清理] 已移除探针创建的 $ET_FK"
    fi
}
trap cleanup_et_fixture EXIT
if [[ -d /usr/local/bin && -w /usr/local/bin ]]; then
    if [[ ! -e "$ET_FK" ]]; then
        # 夹具必须可执行：被测兜底分支的前提是 `-x /usr/local/bin/easytier-core`
        #（真实场景 = 已安装的 easytier 二进制）。首版夹具用裸 touch（644），-x 判假、
        # 兜底根本不触发 —— 真机上表现为「E4 停止=[]」的夹具假红，与被测代码无关。
        ( touch "$ET_FK" && chmod 755 "$ET_FK" ) 2>/dev/null && ET_JUST_MADE="true" || ET_JUST_MADE="failed"
    fi
    if [[ -e "$ET_FK" ]]; then
        run "E4a 兜底 /usr/local/bin（文件在）" "" "504" "504 $ET_REAL -- $ET_CMD_LINE"
        stopped 504 "E4a"
        # 卸载语义：兜底判定不删二进制本身 —— 文件必须仍在，才能进入 E4b 场景
        if [[ -e "$ET_FK" ]]; then ok_; else bad "E4a: 兜底判定不应删除 $ET_FK（会影响 E4b 场景）"; fi
        rm -f "$ET_FK"   # 进入 E4b：模拟「卸载已完成、文件已不在」
        run "E4b 兜底文件已不在 + 残留 hub 进程" "" "" "505 $ET_REAL -- $ET_CMD_LINE"
        clean "E4b"
    else
        echo "    SKIP：/usr/local/bin 不可写（touch 失败）"
    fi
else
    echo "    SKIP：本机无法模拟 /usr/local/bin/easytier-core（Linux 真机步骤 10 补测）"
fi

echo "E5 别的目录的同名二进制 → 不停（精确匹配）"
run "E5 别的目录" "$ET_REAL" "" "505 /opt/other/easytier-core -- $ET_CMD_LINE"
clean "E5"

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ easytier 段归属判定 PASS"
exit "$FAIL"
