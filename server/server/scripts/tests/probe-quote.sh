#!/usr/bin/env bash
# 测 deploy-embedded.sh 里「sudo 命令参数加引号」的逐字符等价实现（复审 SH-11）。
# 做法与脚本文件相同：单引号包裹 + 把内部单引号替换为 '\'' 。
set -u
quote_args() {   # 打印：每个参数用单引号包裹、以空格连接
    local out="" a q
    for a in "$@"; do
        q="'${a//\'/\'\\\'\'}'"      # 纯 bash 参数展开，不依赖 sed，bash 3.2 起可用
        out+=" $q"
    done
    printf '%s\n' "${out# }"
}
roundtrip() {      # $@=原始参数；逐个比对解析回来的值
    local rendered; rendered="$(quote_args "$@")"
    local back=(); eval "back=($rendered)"
    local i same=1
    [[ ${#back[@]} -eq $# ]] || { echo "  COUNT MISMATCH: rendered=${#back[@]} orig=$#"; same=0; }
    for i in "$@"; do :; done
    local idx=0
    for i in "$@"; do
        if [[ "${back[$idx]:-<unset>}" != "$i" ]]; then echo "  MISMATCH [$idx]: got <${back[$idx]:-<unset>}> want <$i> (rendered: $rendered)"; same=0; fi
        idx=$((idx+1))
    done
    [[ $same -eq 1 ]] && echo "  OK   ($# args) rendered: $rendered"
}
echo "T1 space in value";            roundtrip --deploy-dir "/opt/my app"
echo "T2 single quote";              roundtrip --note "it's"
echo "T3 space + single quote";      roundtrip --note "it's a test"
echo "T4 double quote + dollar";     roundtrip --x 'a"b $HOME `c`'
echo "T5 empty value";               roundtrip --x ""
echo "T6 newline in value";          roundtrip --x "$(printf 'a\nb')"
echo "T7 backslash";                 roundtrip --x 'a\b'
echo "T8 typical deploy invocation"; roundtrip --deploy-dir /opt/ridgericetalk --public-address http://203.0.113.10:8080 --port-api 8080
