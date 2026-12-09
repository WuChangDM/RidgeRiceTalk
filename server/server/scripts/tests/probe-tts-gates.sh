#!/usr/bin/env bash
# 回归探针（DES-20261205-01 §8 Q2 / NJ-39）：deploy-embedded.sh 的 TTS 四道门。
#
# 缺陷（本探针对改动前版本必须失败，先红后绿）：embedded 路径上 TTS 有四道互不
# 相干的死门，任何一道没开 TTS 都不可用，而部署脚本此前对四道门全部零处理
# （HEAD 版 grep 'tts-worker|sherpa|LD_LIBRARY_PATH' 0 命中），收尾却给出一条
# 死路提示「cd $SERVER_DIR && git lfs pull」（运行目录不是 git 仓库）。
#   ① 模型不在运行目录（复制时排除了 /server/models）
#   ② tts-worker 从未构建
#   ③ sherpa 共享库未归位（cgo rpath 指向 Go 模块缓存）
#   ④ worker 找不到库（没有 LD_LIBRARY_PATH）
# 修复后：②③ 在 Stage 4、④ 在 Stage 5 之后、① 在 Stage 6、收尾提示按真实状态打印。
#
# 被测对象：deploy-embedded.sh 里四段原文（按锚点抽取，不手抄）。
# A 段（模型准备）与 D 段（收尾提示）全桩驱动；B 段（worker+sherpa 归位）用桩 go；
# C 段（env 行）用真实 heredoc 落盘后 source 验证展开。
# 用法：bash probe-tts-gates.sh <path-to-server/scripts/deploy-embedded.sh>
set -u
_TROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${1:-$_TROOT/deploy-embedded.sh}"
[[ -f "$SRC" ]] || { echo "not found: $SRC"; exit 2; }
PASS=0; FAIL=0
ok_() { PASS=$((PASS+1)); }
bad() { FAIL=$((FAIL+1)); echo "  ❌ $*"; }

# ---------- 抽取四段原文 ----------
A_S="$(grep -n '^# DES-20261205-01 §8 Q2（NJ-39）：TTS 运行目录就绪' "$SRC" | cut -d: -f1)"
A_E="$(grep -n '^# NJ-33：EasyTier 虚拟局域网支持' "$SRC" | cut -d: -f1)"
B_S="$(grep -n '§8 Q2 ②（NJ-39）：编译 TTS worker + 归位 sherpa 共享库' "$SRC" | cut -d: -f1)"
C_S="$(grep -n '^# DES-20261205-01 §8 Q2 ④（NJ-39）：让 tts-worker 找得到 sherpa 共享库' "$SRC" | cut -d: -f1)"
D_S="$(grep -n '^# DES-20261205-01 §8 Q2 ⑤：TTS 状态收尾提示' "$SRC" | cut -d: -f1)"
if [[ -z "$A_S" || -z "$A_E" || -z "$B_S" || -z "$C_S" || -z "$D_S" ]]; then
    echo "FAIL 先红：改动前的版本没有 Q2 段（A=$A_S/$A_E B=$B_S C=$C_S D=$D_S）"
    exit 1
fi
# A 段：标题的上一行是「# ====」，其上还有一个空行；从空行之后到 NJ-33 标题上方两行
A_BLOCK="$(sed -n "$((A_S-1)),$((A_E-3))p" "$SRC")"
printf '%s\n' "$A_BLOCK" | grep -q '^rrt_tts_model_valid()' || { echo "extract A: missing validator"; exit 2; }
printf '%s\n' "$A_BLOCK" | grep -q 'version https://git-lfs' || { echo "extract A: missing LFS pointer check"; exit 2; }
echo "抽出 A 段（模型准备）L$((A_S-1))-L$((A_E-3))（$(printf '%s\n' "$A_BLOCK" | wc -l) 行）"

# B 段：从标题上一行的分隔注释到「未找到 cmd/tts-worker」warn 所在 fi 的下一行（else）
B_E="$(awk -v s="$B_S" 'NR>s && /未找到 cmd\/tts-worker 源码目录/ {f=1} f && /^    fi$/ {print NR; exit}' "$SRC")"
B_BLOCK="$(sed -n "$((B_S-1)),${B_E}p" "$SRC")"
printf '%s\n' "$B_BLOCK" | grep -q 'cmd/tts-worker/' || { echo "extract B: missing worker build"; exit 2; }
printf '%s\n' "$B_BLOCK" | grep -q 'sherpa-onnx-go-linux' || { echo "extract B: missing sherpa locate"; exit 2; }
echo "抽出 B 段（worker 构建+sherpa 归位）L$((B_S-1))-L${B_E}（$(printf '%s\n' "$B_BLOCK" | wc -l) 行）"

# C 段：从标题到「已写入 LD_LIBRARY_PATH」后的 fi
C_E="$(awk -v s="$C_S" 'NR>s && /^fi$/ {print NR; exit}' "$SRC")"
C_BLOCK="$(sed -n "${C_S},${C_E}p" "$SRC")"
printf '%s\n' "$C_BLOCK" | grep -q 'LD_LIBRARY_PATH=' || { echo "extract C: missing env line"; exit 2; }
echo "抽出 C 段（env 行）L${C_S}-L${C_E}（$(printf '%s\n' "$C_BLOCK" | wc -l) 行）"

# D 段：从标题到「验证：重启服务后执行」所在 echo 之后的两个 echo/fi
D_E="$(awk -v s="$D_S" 'NR>s && /验证：重启服务后执行/ {print NR+2; exit}' "$SRC")"
D_BLOCK="$(sed -n "${D_S},${D_E}p" "$SRC")"
printf '%s\n' "$D_BLOCK" | tail -1 | grep -q '^fi$' || { echo "extract D: block does not end at fi"; exit 2; }
printf '%s\n' "$D_BLOCK" | grep -q '_tts_gates_missing' || { echo "extract D: missing gates"; exit 2; }
echo "抽出 D 段（收尾提示）L${D_S}-L${D_E}（$(printf '%s\n' "$D_BLOCK" | wc -l) 行）"

W="$(mktemp -d 2>/dev/null || echo /tmp/rrt-ttsg-$$)"
trap 'rm -rf "$W"' EXIT
mkdir -p "$W/bin" "$W/server"
info() { echo "[INFO] $*"; }
warn() { echo "[WARN] $*"; }
ok()   { echo "[OK] $*"; }
fail() { echo "[FAIL] $*"; }
has_in()   { printf '%s' "$1" | grep -qF -- "$2" && ok_ || bad "$3: 应包含: $2"; }
lacks_in() { printf '%s' "$1" | grep -qF -- "$2" && bad "$3: 不应包含: $2" || ok_; }
survived_in() { printf '%s' "$1" | grep -q 'SURVIVED-SET-E' && ok_ || bad "$3: 段内不应中止（set -e）"; }

# 造一个「有效」的假模型文件：≥1MiB 且不是 LFS 指针（内容用随机字节）
make_model() { # make_model <model.onnx 路径>
    mkdir -p "$(dirname "$1")"
    head -c 1200000 /dev/urandom > "$1"
}
# 造一个 LFS 指针形态的假文件
make_lfs_ptr() { mkdir -p "$(dirname "$1")"; printf 'version https://git-lfs.github.com/spec/v1\noid sha256:%s\nsize 170429550\n' "$(printf '%064d' 0)" > "$1"; }
# 造截断文件（<1MiB）
make_small() { mkdir -p "$(dirname "$1")"; head -c 100 /dev/urandom > "$1"; }

# ================= A 段：模型准备 =================
echo "--- A 段：模型三路准备 ---"
# A 段依赖 Q1 段定义的 _RRT_OFFLINE 与 rrt_github_download —— 一并抽取 Q1 的这两个函数
Q1_S="$(grep -n '^rrt_github_download()' "$SRC" | cut -d: -f1)"
Q1_E="$(awk -v s="$Q1_S" 'NR>s && /^}$/ {print NR; exit}' "$SRC")"
GITHUB_DL_FN="$(sed -n "${Q1_S},${Q1_E}p" "$SRC")"
[[ -n "$GITHUB_DL_FN" ]] || { echo "extract: rrt_github_download 未找到"; exit 2; }

# 假模型包：真 tar.bz2，内含 vits-melo-tts-zh_en/ 目录（model.onnx + tokens.txt）
make_pack() { # make_pack <输出>
    local out="$1" d; d="$(mktemp -d)"
    make_model "$d/vits-melo-tts-zh_en/model.onnx"
    echo 'tokens' > "$d/vits-melo-tts-zh_en/tokens.txt"
    mkdir -p "$d/vits-melo-tts-zh_en/dict"; echo 'd' > "$d/vits-melo-tts-zh_en/dict/a.txt"
    tar -cjf "$out" -C "$d" vits-melo-tts-zh_en
    rm -rf "$d"
}
PACK="$W/pack.tar.bz2"; make_pack "$PACK"
cat > "$W/bin/curl" <<'STUB'
#!/usr/bin/env bash
dst=""
while [[ $# -gt 0 ]]; do
    case "$1" in -o) dst="$2"; shift 2 ;; -*) shift ;; *) shift ;; esac
done
if [[ "$CURL_PLAN" == "fail" ]]; then echo "stub: network failure" >&2; exit 22; fi
if [[ "$CURL_PLAN" == "trash" ]]; then echo "not a tarball" > "$dst"; exit 0; fi
cp "$CURL_PLAN" "$dst"
STUB
chmod +x "$W/bin/curl"

MODEL_DIR="$W/server/models/tts/vits-melo-tts-zh_en"
MODEL="$MODEL_DIR/model.onnx"
SRC_MODEL="$W/proj/models/tts/vits-melo-tts-zh_en/model.onnx"

# runA <label>；控制变量：CURL_PLAN / OFFLINE / rrt_github_download 桩是否使用
runA() {
    local label="$1" out rc=0
    out="$( (
        set -euo pipefail
        export PATH="$W/bin:$PATH" CURL_PLAN="$CURL_PLAN" RRT_OFFLINE="$OFFLINE"
        SERVER_DIR="$W/server"; PROJECT_DIR="$W/proj"; _RRT_OFFLINE="$OFFLINE"
        eval "$GITHUB_DL_FN"
        eval "$A_BLOCK"
        echo "SURVIVED-SET-E"
    ) 2>&1 )" || rc=$?
    LAST_OUT="$out"; LAST_RC="$rc"
    printf '=== %-50s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|INFO)\]' | cut -c1-150 | sed 's/^/    /' | head -5
}
resetA() { rm -rf "$W/server/models" "$W/proj"; CURL_PLAN=""; OFFLINE="false"; }

echo "A1 运行目录已有有效模型 → 就位，不下载"
resetA; make_model "$MODEL"
runA "A1"
survived_in "$LAST_OUT" A1; has_in "$LAST_OUT" 'TTS 模型已就位' A1

echo "A2 运行目录是 LFS 指针（134 字节文本）→ 识别为无效并隔离"
resetA; make_lfs_ptr "$MODEL"
runA "A2"   # CURL_PLAN 为空 → curl 桩复制空路径会失败 → 走下载失败分支（不影响 A2 断言）
survived_in "$LAST_OUT" A2; has_in "$LAST_OUT" '已隔离' A2; has_in "$LAST_OUT" 'TTS 模型下载失败' A2
[[ ! -e "$MODEL" ]] && ok_ || bad "A2: 坏文件应已被挪走"
ls "$MODEL_DIR"/model.onnx.invalid-* >/dev/null 2>&1 && ok_ || bad "A2: 应留有 .invalid-* 现场文件"

echo "A3 运行目录是截断文件（<1MiB）→ 无效并隔离"
resetA; make_small "$MODEL"
runA "A3"
survived_in "$LAST_OUT" A3; has_in "$LAST_OUT" '已隔离' A3

echo "A4 仓库预置有效（含 tokens.txt/dict）→ 整目录复制，不下载"
resetA; make_model "$SRC_MODEL"
echo 'tokens' > "$W/proj/models/tts/vits-melo-tts-zh_en/tokens.txt"
echo 'lex' > "$W/proj/models/tts/vits-melo-tts-zh_en/lexicon.txt"
mkdir -p "$W/proj/models/tts/vits-melo-tts-zh_en/dict"; echo 'd' > "$W/proj/models/tts/vits-melo-tts-zh_en/dict/a.txt"
runA "A4"
survived_in "$LAST_OUT" A4; has_in "$LAST_OUT" '已从仓库预置复制' A4; lacks_in "$LAST_OUT" '下载 TTS 模型' A4
[[ -s "$MODEL" ]] && ok_ || bad "A4: 运行目录应有模型"
[[ -s "$MODEL_DIR/tokens.txt" && -s "$MODEL_DIR/lexicon.txt" && -s "$MODEL_DIR/dict/a.txt" ]] && ok_ || bad "A4: worker 所需的 tokens.txt/lexicon.txt/dict 必须随 model.onnx 一起复制"

echo "A4b 仓库预置缺 tokens.txt（只有 model.onnx）→ 不采用（worker 会加载失败），改下载"
resetA; make_model "$SRC_MODEL"
CURL_PLAN="$PACK"
runA "A4b"
survived_in "$LAST_OUT" A4b; lacks_in "$LAST_OUT" '已从仓库预置复制' A4b; has_in "$LAST_OUT" '已下载并就位' A4b

echo "A5 仓库预置是 LFS 指针 → 不采用，改下载并落位"
resetA; make_lfs_ptr "$SRC_MODEL"; CURL_PLAN="$PACK"
runA "A5"
survived_in "$LAST_OUT" A5; lacks_in "$LAST_OUT" '已从仓库预置复制' A5; has_in "$LAST_OUT" '已下载并就位' A5
[[ -s "$MODEL" && -f "$MODEL_DIR/tokens.txt" && -f "$MODEL_DIR/dict/a.txt" ]] && ok_ || bad "A5: 应落位完整模型目录"

echo "A6 无预置、下载成功 → 落位（GitHub release 地址）"
resetA; CURL_PLAN="$PACK"
runA "A6"
survived_in "$LAST_OUT" A6; has_in "$LAST_OUT" '已下载并就位' A6
[[ -f "$MODEL_DIR/tokens.txt" ]] && ok_ || bad "A6: 模型目录应含 tokens.txt"

echo "A7 下载物损坏（非 tar.bz2）→ 丢弃，不阻断"
resetA; CURL_PLAN="trash"
runA "A7"
survived_in "$LAST_OUT" A7; has_in "$LAST_OUT" '解压失败或内容无效' A7; [[ ! -e "$MODEL" ]] && ok_ || bad "A7: 不应落位"

echo "A8 下载失败 → WARN，不阻断"
resetA; CURL_PLAN="fail"
runA "A8"
survived_in "$LAST_OUT" A8; has_in "$LAST_OUT" '下载失败' A8; [[ ! -e "$MODEL" ]] && ok_ || bad "A8: 不应落位"

echo "A9 离线模式且无模型 → 提示，不下载"
resetA; OFFLINE="true"; CURL_PLAN="$PACK"
runA "A9"
survived_in "$LAST_OUT" A9; has_in "$LAST_OUT" '离线模式：未找到 TTS 模型' A9; [[ ! -e "$MODEL" ]] && ok_ || bad "A9: 不应落位"

echo "A10 离线模式且离线包自带有效模型 → 就位"
resetA; OFFLINE="true"; make_model "$MODEL"
runA "A10"
survived_in "$LAST_OUT" A10; has_in "$LAST_OUT" '离线包自带' A10

echo "A11 旧目录已存在（含旧 tokens.txt）→ 新模型完整替换，不嵌套、不残留"
resetA; mkdir -p "$MODEL_DIR"; echo 'stale' > "$MODEL_DIR/tokens.txt"; make_small "$MODEL"; CURL_PLAN="$PACK"
runA "A11"
survived_in "$LAST_OUT" A11; has_in "$LAST_OUT" '已下载并就位' A11
[[ "$(cat "$MODEL_DIR/tokens.txt" 2>/dev/null)" == "tokens" ]] && ok_ || bad "A11: 旧目录内容应被替换"
[[ ! -e "$MODEL_DIR/vits-melo-tts-zh_en" ]] && ok_ || bad "A11: 不应把新目录嵌套进旧目录里"
[[ ! -e "$MODEL_DIR.old" && ! -e "$MODEL_DIR.new" ]] && ok_ || bad "A11: 不应残留 .old/.new"

echo "A12 幂等：已有有效模型重跑 → 就位，不动文件"
resetA; make_model "$MODEL"; B4="$(head -c 16 "$MODEL" | od -An -tx1 | tr -d ' \n')"
runA "A12"
survived_in "$LAST_OUT" A12; has_in "$LAST_OUT" 'TTS 模型已就位' A12
[[ "$(head -c 16 "$MODEL" | od -An -tx1 | tr -d ' \n')" == "$B4" ]] && ok_ || bad "A12: 重跑不应改动有效模型"
# ================= B 段：worker 构建 + sherpa 归位 =================
echo "--- B 段：worker 构建 + sherpa 共享库归位 ---"
# 造一个假的 sherpa 模块目录（与真实布局一致）：lib/<三元组>/ 下三个 .so
FAKE_MOD="$W/fakemod"
for trip in x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu; do
    mkdir -p "$FAKE_MOD/lib/$trip"
    for so in libsherpa-onnx-c-api.so libsherpa-onnx-cxx-api.so libonnxruntime.so; do
        printf 'ELF-stub %s %s\n' "$trip" "$so" > "$FAKE_MOD/lib/$trip/$so"
    done
done
# 桩 go：build（成功写可执行产物 / 失败）、list -m（给出模块目录）、env GOPATH
cat > "$W/bin/go" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$GO_LOG"
case "$1" in
    build)
        out=""; prev=""
        for a in "$@"; do
            if [[ "$prev" == "-o" ]]; then out="$a"; fi
            prev="$a"
        done
        if [[ "$GO_BUILD_FAIL" == "1" ]]; then echo "fake compile error" >&2; exit 1; fi
        printf '#!/bin/sh\necho fake tts-worker\n' > "$out"
        chmod +x "$out"
        exit 0 ;;
    list) echo "$GO_LIST_DIR"; exit 0 ;;
    env)  echo "$FAKE_GOPATH"; exit 0 ;;
    *)    exit 0 ;;
esac
STUB
cat > "$W/bin/uname" <<'STUB'
#!/usr/bin/env bash
if [[ "${1:-}" == "-m" ]]; then echo "$STUB_ARCH"; exit 0; fi
uname "$@"
STUB
chmod +x "$W/bin/go" "$W/bin/uname"

# 权限位能否真实落盘：本机 /tmp 可能是 ntfs(noacl,posix=0)，chmod +x 不保留 → -x 断言无意义。
# 探测一次：对无 shebang 的普通文件 chmod 755 后看 -x。不能则 -x 断言一律跳过并计数（明示未验证）。
PERM_REAL=yes
_pm="$(mktemp)"; printf 'plain\n' > "$_pm"; chmod 755 "$_pm"
[[ -x "$_pm" ]] || PERM_REAL=no
rm -f "$_pm"
SKIP_X=0
xok() { # xok <文件> <用例名>：真实权限位环境下断言 -x，否则跳过并计数
    if [[ "$PERM_REAL" == "yes" ]]; then
        [[ -x "$1" ]] && ok_ || bad "$2: $3 应可执行"
    else
        SKIP_X=$((SKIP_X+1))
    fi
}

# B 段在源码里处于 if 内层（多 4 空格缩进）；eval 前去掉这一层
B_EVAL="$(printf '%s\n' "$B_BLOCK" | sed 's/^    //')"

# runB <label>；控制变量（调用前设置）：GO_BUILD_FAIL / GO_LIST_DIR / STUB_ARCH
# 真实部署里 Stage 4 开头已 cd "$SERVER_DIR"，go build -o tts-worker.new 是相对路径、
# 落在 cwd=SERVER_DIR。探针必须还原这层关系（第一版把 cwd 与 SERVER_DIR 设成不同
# 目录，产物自然不在 SERVER_DIR —— 那是探针的错，不是被测代码的）。
runB() {
    local label="$1" out rc=0
    rm -f "$W/go.log"
    out="$( (
        set -euo pipefail
        export PATH="$W/bin:$PATH" GO_LOG="$W/go.log" GO_BUILD_FAIL="$GO_BUILD_FAIL"
        export GO_LIST_DIR="$GO_LIST_DIR" FAKE_GOPATH="$W/fakegopath" STUB_ARCH="$STUB_ARCH"
        SERVER_DIR="$W/server"
        cd "$SERVER_DIR" || exit 3
        BUILD_LDFLAGS=""; GO_BUILD_PARALLELISM=""
        rrt_go_build_memguard() { "$@"; }
        eval "$B_EVAL"
        echo "SURVIVED-SET-E"
    ) 2>&1 )" || rc=$?
    LAST_OUT="$out"; LAST_RC="$rc"
    printf '=== %-54s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '^\[(OK|WARN|INFO)\]' | cut -c1-140 | sed 's/^/    /' | head -4
}
resetB() {
    rm -rf "$W/server" "$W/fakegopath"; mkdir -p "$W/server/cmd/tts-worker"
    GO_BUILD_FAIL="0"; GO_LIST_DIR="$FAKE_MOD"; STUB_ARCH="x86_64"
}

echo "B1 正常：构建 worker + 归位 3 个 .so（经 go list 定位模块）"
resetB; runB "B1"
survived_in "$LAST_OUT" B1; has_in "$LAST_OUT" 'TTS worker 编译完成' B1; has_in "$LAST_OUT" 'sherpa-onnx 共享库已归位' B1
[[ -f "$W/server/tts-worker" ]] && ok_ || bad "B1: 应在 SERVER_DIR 产出 tts-worker"
[[ -f "$W/server/lib/libsherpa-onnx-c-api.so" && -f "$W/server/lib/libonnxruntime.so" && -f "$W/server/lib/libsherpa-onnx-cxx-api.so" ]] && ok_ || bad "B1: lib 下应有 3 个 .so"
grep -q 'x86_64-unknown-linux-gnu' "$W/server/lib/libsherpa-onnx-c-api.so" 2>/dev/null && ok_ || bad "B1: 应取 x86_64 的库"
[[ ! -e "$W/server/tts-worker.new" ]] && ok_ || bad "B1: 不应残留 tts-worker.new"
xok "$W/server/tts-worker" B1 "tts-worker"
xok "$W/server/lib/libsherpa-onnx-c-api.so" B1 "共享库"
grep -q -- '-o tts-worker.new ./cmd/tts-worker/' "$W/go.log" && ok_ || bad "B1: 构建命令形态应为先写 .new"
grep -q -- '-buildvcs=false' "$W/go.log" && ok_ || bad "B1: 应与主二进制同口径带 -buildvcs=false"

echo "B2 worker 构建失败 → 不阻断；不留 .new；不碰 lib"
resetB; GO_BUILD_FAIL="1"; runB "B2"
survived_in "$LAST_OUT" B2; has_in "$LAST_OUT" 'TTS worker 编译失败' B2
[[ ! -e "$W/server/tts-worker" ]] && ok_ || bad "B2: 不应留下 worker"
[[ ! -e "$W/server/tts-worker.new" ]] && ok_ || bad "B2: 不应留下 .new"
[[ ! -d "$W/server/lib" ]] && ok_ || bad "B2: 构建失败时不应归位库"

echo "B3 源码树无 cmd/tts-worker → 跳过并 WARN；不调用 go build"
resetB; rmdir "$W/server/cmd/tts-worker"; runB "B3"
survived_in "$LAST_OUT" B3; has_in "$LAST_OUT" '未找到 cmd/tts-worker 源码目录' B3
[[ ! -e "$W/go.log" || ! -s "$W/go.log" ]] && ok_ || bad "B3: 不应调用 go（实际：$(tr '\n' '|' < "$W/go.log" | cut -c1-80)）"

echo "B4 arm64：取 aarch64 架构目录的库"
resetB; STUB_ARCH="aarch64"; runB "B4"
survived_in "$LAST_OUT" B4; has_in "$LAST_OUT" 'sherpa-onnx 共享库已归位' B4
grep -q 'aarch64-unknown-linux-gnu' "$W/server/lib/libsherpa-onnx-c-api.so" 2>/dev/null && ok_ || bad "B4: 应取 aarch64 的库"

echo "B5 go list 取不到（空）→ 回退到 GOPATH 通配符匹配"
resetB; GO_LIST_DIR=""
mkdir -p "$W/fakegopath/pkg/mod/github.com/k2-fsa/sherpa-onnx-go-linux@v9.9.9/lib/x86_64-unknown-linux-gnu"
for so in libsherpa-onnx-c-api.so libsherpa-onnx-cxx-api.so libonnxruntime.so; do printf 'fallback %s\n' "$so" > "$W/fakegopath/pkg/mod/github.com/k2-fsa/sherpa-onnx-go-linux@v9.9.9/lib/x86_64-unknown-linux-gnu/$so"; done
runB "B5"
survived_in "$LAST_OUT" B5; has_in "$LAST_OUT" 'sherpa-onnx 共享库已归位' B5
grep -q '^fallback' "$W/server/lib/libsherpa-onnx-c-api.so" 2>/dev/null && ok_ || bad "B5: 应回退到 GOPATH 通配符匹配并归位"

echo "B6 模块里没有本架构的库（armv7l）→ WARN，不阻断，不建 lib"
resetB; STUB_ARCH="armv7l"; runB "B6"
survived_in "$LAST_OUT" B6; has_in "$LAST_OUT" '未找到 sherpa-onnx 共享库' B6
[[ ! -d "$W/server/lib" ]] && ok_ || bad "B6: 不应创建 lib 目录"

echo "B7 重跑（已有旧 worker/旧库）→ 原子换装，不残留 .new"
runB "B7b"
survived_in "$LAST_OUT" B7b; has_in "$LAST_OUT" 'TTS worker 编译完成' B7b
[[ -f "$W/server/tts-worker" && ! -e "$W/server/tts-worker.new" ]] && ok_ || bad "B7b: 换装后不应残留 .new"
ls "$W/server/lib"/*.new >/dev/null 2>&1 && bad "B7b: lib 下不应残留 .so.new" || ok_

# ================= C 段：env 行 =================
echo "--- C 段：env 文件追加 LD_LIBRARY_PATH ---"
ENVF="$W/env/.env.production"
runC() { ( export SERVER_DIR="/opt/ridgericetalk/server" ENV_FILE="$ENVF"; eval "$C_BLOCK" ) 2>&1; }
mkdir -p "$W/env"

echo "C1 追加一行：部署目录在前、保留既有值"
echo "RRT_DEPLOY_MODE=embedded" > "$ENVF"
c_out="$(runC)"
has_in "$c_out" '已写入 LD_LIBRARY_PATH' C1
grep -q '^LD_LIBRARY_PATH=/opt/ridgericetalk/server/lib' "$ENVF" && ok_ || bad "C1: env 应含 LD_LIBRARY_PATH 行（部署目录在前）"
grep -qF '${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}' "$ENVF" && ok_ || bad "C1: 应追加而非覆盖既有 LD_LIBRARY_PATH"
[[ "$(grep -c '^LD_LIBRARY_PATH=' "$ENVF")" -eq 1 ]] && ok_ || bad "C1: 应恰好 1 行"
grep -q '^RRT_DEPLOY_MODE=embedded' "$ENVF" && ok_ || bad "C1: 不应破坏 env 既有内容"

echo "C2 幂等：重跑不重复追加"
c_out="$(runC)"
[[ "$(grep -c '^LD_LIBRARY_PATH=' "$ENVF")" -eq 1 ]] && ok_ || bad "C2: 重跑不应重复追加"
lacks_in "$c_out" '已写入 LD_LIBRARY_PATH' C2

echo "C3 用户已自行设置 LD_LIBRARY_PATH → 不动（用户接管）"
printf 'LD_LIBRARY_PATH=/custom/lib\n' > "$ENVF"; runC >/dev/null
[[ "$(grep '^LD_LIBRARY_PATH=' "$ENVF")" == "LD_LIBRARY_PATH=/custom/lib" ]] && ok_ || bad "C3: 不应覆盖用户已有设置"

echo "C4 env 文件不存在 → 不报错、不创建"
rm -f "$ENVF"; runC >/dev/null 2>&1 && ok_ || bad "C4: env 不存在时不应出错"
[[ ! -e "$ENVF" ]] && ok_ || bad "C4: 不应创建 env 文件"

echo "C5 真实 source 展开：服务启动命令形态 (set -a; . env; set +a)"
echo "RRT_DEPLOY_MODE=embedded" > "$ENVF"; runC >/dev/null
v="$(env -u LD_LIBRARY_PATH bash -c 'set -a; . "$1"; set +a; printf "%s" "$LD_LIBRARY_PATH"' _ "$ENVF")"
[[ "$v" == "/opt/ridgericetalk/server/lib" ]] && ok_ || bad "C5: 无既有值应为部署 lib 目录，实际 [$v]"
v="$(LD_LIBRARY_PATH=/usr/local/lib bash -c 'set -a; . "$1"; set +a; printf "%s" "$LD_LIBRARY_PATH"' _ "$ENVF")"
[[ "$v" == "/opt/ridgericetalk/server/lib:/usr/local/lib" ]] && ok_ || bad "C5: 有既有值应追加在后，实际 [$v]"
v="$(LD_LIBRARY_PATH=/usr/local/lib sh -c 'set -a; . "$1"; set +a; printf "%s" "$LD_LIBRARY_PATH"' _ "$ENVF")"
[[ "$v" == "/opt/ridgericetalk/server/lib:/usr/local/lib" ]] && ok_ || bad "C5(sh): sh 下应同样追加在后，实际 [$v]"

# ================= D 段：收尾提示 =================
echo "--- D 段：收尾提示按真实状态打印 ---"
# D 段用到 rrt_tts_model_valid 与 TTS_MODEL_FILE —— 定义在 A 段，从 A 段原文抽取（不手抄）
VALIDATOR="$(printf '%s\n' "$A_BLOCK" | sed -n '/^rrt_tts_model_valid() {$/,/^}$/p')"
TTS_DEFS="$(printf '%s\n' "$A_BLOCK" | grep -E '^(TTS_MODEL_NAME|TTS_MODEL_DIR|TTS_MODEL_FILE)=')"
[[ "$(printf '%s\n' "$VALIDATOR" | wc -l)" -ge 5 ]] || { echo "extract: validator 抽取失败"; exit 2; }

# runD <label>；控制变量：D_SKIP_BUILD / D_WORKER / D_MODEL / D_LIB / D_ENVLDP / D_DEPS / D_OFFLINE
# D_DEPS：第五门用的 resolve_embedded_deps_value 返回值（默认 true；"false" 验证假绿防线）
# D_OFFLINE：收尾 SKIP_BUILD 分流的 _RRT_OFFLINE 值（默认空=在线）
# D_NO_PATH_FFMPEG=true：把 PATH 里真 ffmpeg 藏掉（本机 WinGet 装了；第五门 PATH 检查需可控）
runD() {
    local label="$1" out rc=0
    local _deps="${D_DEPS:-true}" _offl="${D_OFFLINE:-}"
    rm -rf "$W/server"; mkdir -p "$W/server/lib"
    # D_PRESET_BIN_FF=true：在部署目录预置 third_party/ffmpeg/bin/ffmpeg（须在 rm 之后造）
    if [[ "${D_PRESET_BIN_FF:-}" == "true" ]]; then
        mkdir -p "$W/server/third_party/ffmpeg/bin"; printf '#!/bin/sh\n' > "$W/server/third_party/ffmpeg/bin/ffmpeg"; chmod 755 "$W/server/third_party/ffmpeg/bin/ffmpeg"
    fi
    if [[ "$D_WORKER" == "1" ]]; then printf '#!/bin/sh\n' > "$W/server/tts-worker"; chmod +x "$W/server/tts-worker"; fi
    if [[ "$D_MODEL" == "1" ]]; then make_model "$W/server/models/tts/vits-melo-tts-zh_en/model.onnx"; fi
    if [[ "$D_LIB" == "1" ]]; then printf 'so\n' > "$W/server/lib/libsherpa-onnx-c-api.so"; fi
    : > "$W/envf"
    if [[ "$D_ENVLDP" == "1" ]]; then echo 'LD_LIBRARY_PATH=/x/lib' >> "$W/envf"; fi
    out="$( (
        set -euo pipefail
        SERVER_DIR="$W/server"; ENV_FILE="$W/envf"; LOG_FILE="$W/server/logs/server.log"; SKIP_BUILD="$D_SKIP_BUILD"
        RRT_FFMPEG_BIN_DIR="$W/server/third_party/ffmpeg/bin"; _RRT_OFFLINE="$_offl"
        resolve_embedded_deps_value() { printf '%s' "$_deps"; }
        if [[ "${D_NO_PATH_FFMPEG:-}" == "true" ]]; then
            # 藏掉真 ffmpeg：mkdir 一个假 bin 放 PATH 最前（无 ffmpeg/ffprobe），保留 bash 等基础命令
            mkdir -p "$W/emptybin"
            for _c in bash sh grep sed printf cat ls chmod mkdir rm; do
                _p="$(command -v "$_c" 2>/dev/null)" && { ln -sf "$_p" "$W/emptybin/$_c" 2>/dev/null || cp "$_p" "$W/emptybin/$_c" 2>/dev/null; }
            done
            PATH="$W/emptybin"
        fi
        export C_GREEN='' C_YELLOW='' C_RESET=''
        eval "$TTS_DEFS"; eval "$VALIDATOR"
        eval "$D_BLOCK"
        echo "SURVIVED-SET-E"
    ) 2>&1 )" || rc=$?
    LAST_OUT="$out"; LAST_RC="$rc"
    printf '=== %-54s → rc=%s ===\n' "$label" "$rc"
    printf '%s\n' "$out" | grep -E '已就绪|不可用|^\s+- |处置' | cut -c1-130 | sed 's/^/    /' | head -5
}

echo "D1 四道门齐备 → 已就绪"
D_SKIP_BUILD=false; D_WORKER=1; D_MODEL=1; D_LIB=1; D_ENVLDP=1; D_PRESET_BIN_FF=true; runD "D1"
survived_in "$LAST_OUT" D1; has_in "$LAST_OUT" 'TTS 语音合成：已就绪' D1; lacks_in "$LAST_OUT" '缺失项' D1
D_PRESET_BIN_FF=""

echo "D2 全缺 → 逐项列出，且不再出现死路提示"
D_SKIP_BUILD=false; D_WORKER=0; D_MODEL=0; D_LIB=0; D_ENVLDP=0; runD "D2"
survived_in "$LAST_OUT" D2; has_in "$LAST_OUT" 'TTS 语音合成不可用' D2; has_in "$LAST_OUT" '缺失项' D2
has_in "$LAST_OUT" 'tts-worker（编译失败' D2; has_in "$LAST_OUT" '模型文件' D2
lacks_in "$LAST_OUT" 'git lfs pull' D2; lacks_in "$LAST_OUT" '未检测到 git-lfs' D2
# worker 不在时不应再去报库/env（那两项以 worker 存在为前提，否则是噪音）
printf '%s' "$LAST_OUT" | grep -q 'sherpa-onnx 共享库（' && bad "D2: 无 worker 时不应再报共享库缺失" || ok_

echo "D3 仅缺模型 → 只列模型，不误报其它门"
D_SKIP_BUILD=false; D_WORKER=1; D_MODEL=0; D_LIB=1; D_ENVLDP=1; D_PRESET_BIN_FF=true; runD "D3"
survived_in "$LAST_OUT" D3; has_in "$LAST_OUT" '模型文件' D3
printf '%s' "$LAST_OUT" | grep -q 'tts-worker（' && bad "D3: 不应误报 worker 缺失" || ok_
printf '%s' "$LAST_OUT" | grep -c '^\s*- ' | grep -qx '1' && ok_ || bad "D3: 应只列 1 项缺失"
D_PRESET_BIN_FF=""

echo "D4 worker 在、库在、env 缺 LD_LIBRARY_PATH → 列出 env 行"
D_SKIP_BUILD=false; D_WORKER=1; D_MODEL=1; D_LIB=1; D_ENVLDP=0; runD "D4"
survived_in "$LAST_OUT" D4; has_in "$LAST_OUT" 'env 文件缺 LD_LIBRARY_PATH 行' D4

echo "D5 worker 在、库缺失 → 列出共享库"
D_SKIP_BUILD=false; D_WORKER=1; D_MODEL=1; D_LIB=0; D_ENVLDP=1; runD "D5"
survived_in "$LAST_OUT" D5; has_in "$LAST_OUT" 'sherpa-onnx 共享库' D5

echo "D6 --skip-build 且无既有 worker → 提示指向 --skip-build"
D_SKIP_BUILD=true; D_WORKER=0; D_MODEL=0; D_LIB=0; D_ENVLDP=0; runD "D6"
survived_in "$LAST_OUT" D6; has_in "$LAST_OUT" '本次跳过了构建' D6; has_in "$LAST_OUT" '去掉 --skip-build' D6

echo "D7 --skip-build 但运行目录已有 worker 与模型（离线包形态）→ 不误报"
D_SKIP_BUILD=true; D_WORKER=1; D_MODEL=1; D_LIB=1; D_ENVLDP=1; D_PRESET_BIN_FF=true; runD "D7"
survived_in "$LAST_OUT" D7; has_in "$LAST_OUT" 'TTS 语音合成：已就绪' D7
D_PRESET_BIN_FF=""

echo "D8 deps=false 且 ffmpeg 只在部署目录、PATH 没有 → 不许绿灯（假绿防线）"
D_SKIP_BUILD=false; D_WORKER=1; D_MODEL=1; D_LIB=1; D_ENVLDP=1; D_DEPS=false; D_NO_PATH_FFMPEG=true; runD "D8"
survived_in "$LAST_OUT" D8; has_in "$LAST_OUT" 'ffmpeg（TTS 音频后处理需要' D8
D_DEPS=true; D_NO_PATH_FFMPEG=""

echo "D8b deps=false 且部署目录有 ffmpeg（PATH 没有）→ 不许算数（deps 契约防线）"
D_SKIP_BUILD=false; D_WORKER=1; D_MODEL=1; D_LIB=1; D_ENVLDP=1; D_DEPS=false; D_NO_PATH_FFMPEG=true; D_PRESET_BIN_FF=true
runD "D8b"
survived_in "$LAST_OUT" D8b; has_in "$LAST_OUT" 'ffmpeg（TTS 音频后处理需要' D8b
D_DEPS=true; D_NO_PATH_FFMPEG=""; D_PRESET_BIN_FF=""

echo "D9 deps=true 且部署目录有 ffmpeg（PATH 没有）→ 算数，不误报"
D_SKIP_BUILD=false; D_WORKER=1; D_MODEL=1; D_LIB=1; D_ENVLDP=1; D_DEPS=true; D_PRESET_BIN_FF=true
runD "D9"
survived_in "$LAST_OUT" D9; has_in "$LAST_OUT" 'TTS 语音合成：已就绪' D9
D_PRESET_BIN_FF=""

echo "D10 离线机 --skip-build 缺 worker → 处置不指向「去掉 --skip-build」（死路指引防线）"
D_SKIP_BUILD=true; D_WORKER=0; D_MODEL=0; D_LIB=0; D_ENVLDP=0; D_OFFLINE=true; runD "D10"
survived_in "$LAST_OUT" D10; lacks_in "$LAST_OUT" '去掉 --skip-build' D10; has_in "$LAST_OUT" 'build-offline-bundle.sh' D10
D_OFFLINE=""

# 收尾：死路提示必须已从整份脚本的活代码中移除（真源断言；注释里的缺陷说明不算）
SRC_CODE="$(grep -v '^[[:space:]]*#' "$SRC")"
printf '%s' "$SRC_CODE" | grep -q 'git lfs pull' && bad "真源: 活代码仍残留死路提示 git lfs pull" || ok_
printf '%s' "$SRC_CODE" | grep -q '未检测到 git-lfs' && bad "真源: 活代码仍残留「未检测到 git-lfs」误导性提示" || ok_

echo
echo "RESULT: PASS=$PASS FAIL=$FAIL（跳过的 -x 权限断言：$SKIP_X，本环境权限位可落盘=$PERM_REAL）"
[[ "$FAIL" -eq 0 ]] && echo "✅ TTS 四道门 PASS"
exit "$FAIL"
