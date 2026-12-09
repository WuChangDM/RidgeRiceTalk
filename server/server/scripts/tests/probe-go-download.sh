#!/usr/bin/env bash
# 回归探针（自查 R-0，后半）：deploy-embedded.sh 的「Go 自动下载」在 没有 curl / 只有 wget 时必须能工作。
#
# 为什么和 install.sh 的放宽绑定：install.sh 不再把 curl 列为硬依赖之后，wget 进入的用户会走到
# 这一步。若这里仍是裸 `curl`（无回退），失败点就从「第一秒、明确说缺 curl」变成「克隆完、下载 Go
# 时报 curl: command not found」—— 更晚、更难懂。所以两处必须一起改，缺一不可。
#
# 被测对象：deploy-embedded.sh 里 `for _base in … done` 的 Go 下载循环原文（按锚点抽取，不改被测文件）。
# 对抽取出的原文只做一处改写：`/usr/local/go/bin/go version` → `GOBIN version`（被测代码用绝对路径
# 调用，无法用 PATH 桩；改写条数必须恰为 1，否则中止，防止被测代码改了调用方式而探针不知）。
#
# 场景：
#   D1 有 curl                       → 用 curl，成功
#   D2 没有 curl、有 wget            → 用 wget，成功（旧实现：curl: command not found → 失败）
#   D3 两个都没有                    → 失败，提示点明需要 curl 或 wget，不得出现 127/command not found
#   D4 下载失败（网络不通）          → 失败
# 用法：bash probe-go-download.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

LOOP="$(awk '/^    _go_ok=false$/ {p=1} p {print} p && /^    for _base in "https:\/\/golang\.google\.cn\/dl"/ {seen=1} p && seen && /^    done$/ {exit}' "$SRC")"
if [[ -z "$LOOP" || "$(printf '%s\n' "$LOOP" | tail -1)" != "    done" ]]; then echo "未能抽出 Go 下载块（从 _go_ok=false 到 for 循环的 done；结构变了？）"; exit 2; fi
# 抽取范围必须覆盖下载器的探测与 _rrt_fetch 的**定义**。本探针第一版只抽 for 循环本身：修复把
# 探测放在了循环之前，探针抽不到 → 被测块里 _dl 恒空、_rrt_fetch 未定义 → 所有用例「下载调用=[]」全红。
# 靠锚点定位的抽取看不见锚点之前的代码，所以这里显式断言定义在块内。
if ! printf '%s\n' "$LOOP" | grep -q '^    _rrt_fetch() {'; then echo "抽出的块里没有 _rrt_fetch 的定义（抽取范围不对）"; exit 2; fi
echo "抽出 Go 下载块：$(printf '%s\n' "$LOOP" | wc -l) 行（含下载器探测与 _rrt_fetch 定义）"
NGO="$(printf '%s\n' "$LOOP" | grep -c '/usr/local/go/bin/go version')"
if [[ "$NGO" -ne 1 ]]; then echo "被测循环里 /usr/local/go/bin/go version 出现 $NGO 次（期望 1）"; exit 2; fi
LOOP="${LOOP/\/usr\/local\/go\/bin\/go version/\"\$GOBIN\" version}"   # 注意：必须展开成 "$GOBIN"，写成裸 GOBIN 会去执行一个叫 GOBIN 的命令

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-godl-$$)"; mkdir -p "$W/goroot/bin"
# 循环体里还有两处依赖真实 Go 目录：`export PATH="/usr/local/go/bin:$PATH"` 让随后的裸 `$(go version)`
# 可用。本机建不了 /usr/local/go，所以把它们改写到探针的 goroot。两处的条数都必须恰为 1 ——
# 被测代码若改了写法，探针中止，而不是静默通过。
NEXP="$(printf '%s\n' "$LOOP" | grep -c 'export PATH="/usr/local/go/bin:\$PATH"')"
NGOBARE="$(printf '%s\n' "$LOOP" | grep -c '\$(go version)')"
if [[ "$NEXP" -ne 1 || "$NGOBARE" -ne 1 ]]; then echo "被测循环结构变了（export PATH=$NEXP 处、裸 go version=$NGOBARE 处，期望各 1）"; exit 2; fi
LOOP="${LOOP/export PATH=\"\/usr\/local\/go\/bin:\$PATH\"/export PATH=\"$W\/goroot\/bin:\$PATH\"}"
BASH_ABS="$(type -P bash)"   # 桩的 shebang 用 bash 的绝对路径：精简 PATH 里没有 env/bash
printf '#!%s\necho "go version go1.25.10 linux/amd64"\n' "$BASH_ABS" > "$W/goroot/bin/go"; chmod +x "$W/goroot/bin/go"
# 下载器实现（curl / wget 共用）：记录调用；目标文件 = -o/-O 的下一个参数，没有则最后一个参数
cat > "$W/dl.sh" <<'EOF'
downloader() {
    local self="$1"; shift
    echo "$self $*" >> "$DL_LOG"
    local out="" prev="" a last=""
    for a in "$@"; do [[ "$prev" == "-o" || "$prev" == "-O" ]] && out="$a"; prev="$a"; last="$a"; done
    [[ -n "$out" ]] || out="$last"
    if [[ -z "${DL_OK:-}" ]]; then echo "$self: (6) Could not resolve host" >&2; return 22; fi
    printf 'TARBALL' > "$out"
}
EOF
BASH_ABS="$(type -P bash)"   # 桩的 shebang 用 bash 的绝对路径：精简 PATH 里没有 env/bash
mk_dl() { # mk_dl <name>   （在外层 shell 调用；路径用 $W 直接推导，不依赖只在子 shell 里导出的变量）
    mkdir -p "$W/bin"
    { echo "#!$BASH_ABS"; echo ". '$W/dl.sh'"; echo "downloader $1 \"\$@\""; } > "$W/bin/$1"
    chmod +x "$W/bin/$1"
}
TARBALL=/tmp/rrt-go.tar.gz   # 真源里写死的路径；只在本机临时创建、用完即删
# ---- 隔离：被测循环只能看到「本场景声明有的下载器」+ 少数几个真实工具 ----
# 教训（本探针第一版）：PATH="$W/bin:$PATH" 保留了系统 PATH。「只有 wget」的场景里被测代码调 curl，
# $W/bin 没有 → shell 沿 PATH 往后找 → 命中 Git Bash 自带的**真 curl** → 真的从 golang.google.cn
# 下载了 57MB 的 Go 1.25.10 写进 /tmp/rrt-go.tar.gz。一个「测试」对外产生了真实网络行为。
# 现在 PATH 只含 $W/bin（按场景装）与 $W/core（rm 等少数真实工具），场景里没有的命令就是找不到。
mkdir -p "$W/core"
for t in rm; do p="$(type -P "$t" 2>/dev/null || true)"; [[ -n "$p" ]] && ln -sf "$p" "$W/core/$t" 2>/dev/null || cp "$p" "$W/core/$t"; done

run() { # run <label> <have curl:0/1> <have wget:0/1> <download ok:0/1>
    local label="$1" hc="$2" hw="$3" dok="$4" rc=0 out=""
    rm -rf "$W/bin"; : > "$W/dl.log"; rm -f "$TARBALL"
    [[ "$hc" == 1 ]] && mk_dl curl
    [[ "$hw" == 1 ]] && mk_dl wget
    out="$( (
        exec 2>&1
        export PATH="$W/bin:$W/core" DL_LOG="$W/dl.log" DL_IMPL="$W/dl.sh" GOBIN="$W/goroot/bin/go"
        [[ "$dok" == 1 ]] && export DL_OK=1
        info() { echo "[INFO] $*"; }; ok() { echo "[OK] $*"; }; warn() { echo "[WARN] $*"; }; fail() { echo "[FAIL] $*"; }
        _GO_VER=1.25.10; _go_arch=amd64
        fail() { echo "[FAIL] $*"; return 0; }   # 仅打印：本探针只观察下载块，HAS_FATAL 的置位在块外
        # 解压桩：被测代码传入压缩包路径；压缩包必须存在且非空（防止「下载失败却留下空文件」被当成成功）
        _tar_as_root() { [[ -n "$1" && -s "$1" ]] || { echo "TAR_BAD [$1]" >&2; return 1; }; echo "TAR_OK" >&2; }
        _go_ok=false
        eval "$LOOP"
        echo "GO_OK=$_go_ok"
        # 诊断：失败时哪一步断了（下载 / 解压 / go version），只供排错，不参与断言
        # 只用内建命令：诊断行自己不能制造「command not found」（那会被 clean 断言当成被测代码的缺陷）
        [[ "$_go_ok" == true ]] || echo "DIAG tarball_exists=$([[ -e "$TARBALL" ]] && echo y || echo n)"
    ) )"; rc=$?
    LAST_RC="$rc"; LAST_OUT="$out"
    # 哨兵：桩只写 7 字节（TARBALL）。压缩包若「存在且不是 7 字节」，只可能是真实下载器干的 —— 隔离失效。
    # 循环正常结束会删掉它；只有被测代码在 rm 之前就跳出的用例才可能留下文件。
    if [[ -e "$TARBALL" && "$(stat -c %s "$TARBALL" 2>/dev/null || echo 0)" != 7 ]]; then
        bad "隔离失效：$label 之后 $TARBALL 为 $(stat -c %s "$TARBALL" 2>/dev/null) 字节 —— 有真实下载器被调用"; rm -f "$TARBALL"
    fi
    printf '=== %-34s → %s   下载调用=[%s]\n' "$label" "$(printf '%s\n' "$out" | grep -o 'GO_OK=[a-z]*')" "$(tr '\n' ';' < "$W/dl.log" | sed 's/ https.*//' | cut -c1-40)"
    printf '%s\n' "$out" | grep -E '^\[(FAIL|WARN)\]|TAR_BAD|command not found|No such file|DIAG' | sed 's/^/    /' | head -4
}
succeeded() { if printf '%s' "$LAST_OUT" | grep -q 'GO_OK=true'; then ok_; else bad "$1: 应当成功"; fi; }
failed()    { if printf '%s' "$LAST_OUT" | grep -q 'GO_OK=false'; then ok_; else bad "$1: 应当失败"; fi; }
used()      { if grep -qE "^$2 " "$W/dl.log"; then ok_; else bad "$1: 应使用 $2"; fi; }
not_used()  { if grep -qE "^$2 " "$W/dl.log"; then bad "$1: 不应使用 $2"; else ok_; fi; }
has()       { if printf '%s' "$LAST_OUT" | grep -qF -- "$2"; then ok_; else bad "$1: 应包含 [$2]"; fi; }
lacks()     { if printf '%s' "$LAST_OUT" | grep -qF -- "$2"; then bad "$1: 不应包含 [$2]"; else ok_; fi; }
clean()     { if printf '%s' "$LAST_OUT" | grep -qE 'command not found|No such file or directory|: 127'; then bad "$1: 出现了本可避免的 shell 报错"; else ok_; fi; }

echo "D1 有 curl → 用 curl，成功"
run "D1 curl + wget，成功"        1 1 1; succeeded "D1"; used "D1" curl; clean "D1"
run "D1b 只有 curl，成功"          1 0 1; succeeded "D1b"; used "D1b" curl; clean "D1b"

echo "D2 没有 curl、有 wget → 必须用 wget 成功（旧实现在此失败）"
run "D2 只有 wget，成功"           0 1 1; succeeded "D2"; used "D2" wget; clean "D2"

echo "D3 curl、wget 都没有 → 明确失败，说清需要什么"
run "D3 都没有"                   0 0 0; failed "D3"; has "D3" "curl"; has "D3" "wget"; clean "D3"

echo "D4 下载失败（网络不通）→ 失败"
run "D4 curl + wget，都不通"       1 1 0; failed "D4"; clean "D4"
run "D4b 只有 wget，不通"          0 1 0; failed "D4b"; used "D4b" wget; clean "D4b"

# 被测循环自行清理压缩包
[[ -e "$TARBALL" ]] && bad "循环结束后应清理 $TARBALL" || ok_

rm -rf "$W"
echo
echo "RESULT: PASS=$PASS FAIL=$FAIL"
[[ "$FAIL" -eq 0 ]] && echo "✅ Go 下载 PASS"
exit "$FAIL"
