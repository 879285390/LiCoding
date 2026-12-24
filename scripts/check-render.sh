#!/usr/bin/env bash
# 渲染回归测试：在不同终端高度下运行 LiCoding（mock 服务），检查流式输出是否在滚动历史里留下重复。
#
#   scripts/check-render.sh            # 默认终端高度 4 6 10 24
#   ROWS_LIST="6" scripts/check-render.sh
#   PYTHON=/path/to/python3 scripts/check-render.sh   # 需要装有 pyte 的 python
#
# 依赖：expect（macOS 自带）、python3 + pyte、已执行 npm run build
set -u
cd "$(dirname "$0")/.."

PY=${PYTHON:-python3}
ROWS_LIST=${ROWS_LIST:-"4 6 10 24"}
TMP=$(mktemp -d)
FAILED=0

"$PY" -c "import pyte" 2>/dev/null || { echo "缺少 pyte：$PY -m pip install pyte"; exit 2; }
[ -f dist/cli.js ] || { echo "请先 npm run build"; exit 2; }

# mode|port|额外环境变量|标记...
CASES=(
  "real|8901||思路|核心就两点|总复杂度"
  "long|8902||第01行|第30行|第60行"
  "longpara|8903|LONGPARA_LANG=zh|【开头标记】|【结尾标记】"
  "longpara|8904|LONGPARA_LANG=en|[BEGIN-MARK]|[END-MARK]"
  "tools|8905||⚙ ReadFile(README.md)|这是最终回答"
  "markdown|8906||【MD开头】|function isPal|【MD结尾】"
)

PIDS=()
for c in "${CASES[@]}"; do
  IFS='|' read -r mode port extra _ <<<"$c"
  env $extra PORT=$port MOCK_MODE=$mode node scripts/mock-deepseek.mjs 2>/dev/null &
  PIDS+=($!); disown $!
done
trap 'kill "${PIDS[@]}" 2>/dev/null; rm -rf "$TMP"' EXIT
sleep 0.8

run_case() { # rows mode port label markers... [resize]
  local rows=$1 port=$2 label=$3 resize=$4; shift 4
  local cfg="$TMP/cfg-$port.json" raw="$TMP/raw-$rows-$port-$resize.txt" exp="$TMP/run.exp"
  echo "{\"provider\":\"deepseek\",\"providers\":{\"deepseek\":{\"apiKey\":\"x\",\"baseURL\":\"http://127.0.0.1:$port\"}}}" >"$cfg"
  local resize_cmds=""
  if [ "$resize" != "-" ]; then
    resize_cmds="expect \"第10行\"; puts \"@@RESIZE@@\"; exec stty rows $resize < \$spawn_out(slave,name); exec kill -WINCH [exp_pid]"
  fi
  cat >"$exp" <<EOF
set timeout 60
spawn sh -c "stty rows $rows cols 80; exec node dist/cli.js"
expect "LiCoding"; sleep 1
send "测试"; sleep 0.3; send "\r"
set t0 [clock milliseconds]
$resize_cmds
expect "✓ 完成"
puts "#DUR=[expr [clock milliseconds]-\$t0]"
sleep 0.5; send "/exit"; sleep 0.3; send "\r"; expect eof
EOF
  LICODING_CONFIG="$cfg" expect "$exp" >"$raw" 2>&1
  local dur; dur=$(grep -ao '#DUR=[0-9]*' "$raw" | cut -d= -f2)
  local args=("$raw" 80 "$rows"); [ "$resize" != "-" ] && args+=(--resize-to "$resize")
  local result; result=$("$PY" scripts/check-terminal.py "${args[@]}" "$@")
  [[ $result == PASS* ]] || FAILED=$((FAILED + 1))
  printf "%-6s %-14s %6sms  %s\n" "$rows" "$label" "${dur:-?}" "$result"
}

printf "%-6s %-14s %8s  %s\n" "行数" "模式" "耗时" "结果"
for rows in $ROWS_LIST; do
  for c in "${CASES[@]}"; do
    IFS='|' read -r mode port extra m1 m2 m3 <<<"$c"
    label=$mode; [ -n "$extra" ] && label="$mode(${extra#LONGPARA_LANG=})"
    markers=("$m1" "$m2"); [ -n "${m3:-}" ] && markers+=("$m3")
    markers+=("conv_") # 右下角会话 ID 只在动态区，滚动历史里不应有副本（spec 004 R4）
    run_case "$rows" "$port" "$label" - "${markers[@]}"
  done
done
# 生成过程中把窗口从 24 行缩到 6 行
run_case 24 8902 "long 24→6行" 6 "第01行" "第30行" "第60行" "conv_"

echo
[ $FAILED -eq 0 ] && echo "全部通过" || echo "失败 $FAILED 项"
exit $FAILED
