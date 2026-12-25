#!/bin/bash
# dev-firewall.sh — 收敛 plan-02 的暴露面，并把规则**可验证地**持久化到 cm-fw-ensure.sh。
# 以 root 运行（jump-run --sudo）。
#
# 角色由主机名自动判定，也可用 ROLE=gateway|frontend 显式指定：
#   gateway  （34.192 / devtest34192）：放行 198.51.100.20 → 18100/18101。
#             compose 发布的端口经 Docker DNAT 走 FORWARD、不经过 INPUT，所以真正的限制在
#             DOCKER-USER 链。conntrack 的 --ctorigdstport 在请求与响应两个方向都等于“原始目的端口”，
#             若 DROP 不限定 --ctstate NEW，容器发回的 SYN-ACK 也会命中 DROP（源地址不是 36.241），
#             表现为 SYN 放行、连接仍超时；因此只对 NEW 建连做判定。
#   frontend（36.241 / vm-kylin-v10-241）：INPUT 放行 18084（该机 INPUT 链末尾有 REJECT）。
#
# 持久化必须 fail closed：cm-fw-ensure.sh 的结构（按 hostname 分支、锚点行）是外部文件，
# 不能假设它一定长这样。因此：
#   1) 先在**内存里的副本**上校验锚点并生成新文件，锚点/标记缺失或旧段删不掉就非零退出——
#      此时还没有改任何 live 规则；
#   2) 再应用 live iptables；
#   3) 安装持久化文件后**重新 grep 安装后的文件**，START/END 标记与关键规则都齐全才打印
#      FIREWALL_OK；否则非零退出（live 规则生效但持久化失败，重启即丢，必须让调用方看见）。
#
# 可覆盖：FW=/path/to/cm-fw-ensure.sh（测试/负向验证用）、ROLE。
set -euo pipefail

SRC=198.51.100.20
FW="${FW:-/usr/local/sbin/cm-fw-ensure.sh}"

die() { echo "FAIL: $*" >&2; exit 1; }

ROLE="${ROLE:-auto}"
if [ "$ROLE" = "auto" ]; then
  case "$(hostname)" in
    devtest34192|198.51.100.10) ROLE=gateway ;;
    vm-kylin-v10-241|198.51.100.20) ROLE=frontend ;;
    *) die "未知主机 $(hostname)；请显式设置 ROLE=gateway|frontend" ;;
  esac
fi

case "$ROLE" in
  gateway)
    PORTS="18100 18101"
    ANCHOR='--dport 3081 -j ACCEPT'
    MARK='    # plan-02 tenant-runtime published ports (18100/18101)'
    MARK_END='    # plan-02 tenant-runtime end'
    KEY_LINE='add -s 198.51.100.20/32 -p tcp --dport 18100 -j ACCEPT'
    ;;
  frontend)
    PORTS="18084"
    ANCHOR='--dport 18082 -j ACCEPT'
    MARK='    # plan-02 frontend entry 18084'
    MARK_END='    # plan-02 frontend end'
    KEY_LINE='add -p tcp --dport 18084 -j ACCEPT'
    ;;
  *) die "ROLE 只能是 gateway|frontend，收到 $ROLE" ;;
esac

[ -f "$FW" ] || die "持久化文件 $FW 不存在（无法持久化，拒绝报告成功）"
grep -qF -- "$ANCHOR" "$FW" \
  || die "持久化文件 $FW 缺少锚点 '$ANCHOR'；拒绝在未知结构上写入（先人工核对/修复 cm-fw-ensure.sh）"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

# ---- 1) 生成新文件（不碰 live 规则） -------------------------------------------
BAK="$FW.bak-$(date +%Y%m%d)-plan02"
[ -f "$BAK" ] || cp -p "$FW" "$BAK"
echo "已备份 $BAK（同日重复执行保留首份）"

{
  printf '%s\n' "$MARK"
  if [ "$ROLE" = "gateway" ]; then
    for p in $PORTS; do printf '    add -s %s/32 -p tcp --dport %s -j ACCEPT\n' "$SRC" "$p"; done
    printf '    for p in 18100 18101; do\n'
    printf '      iptables -C DOCKER-USER -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j DROP 2>/dev/null || iptables -I DOCKER-USER 1 -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j DROP\n'
    printf '      iptables -C DOCKER-USER -s 198.51.100.20/32 -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j RETURN 2>/dev/null || iptables -I DOCKER-USER 1 -s 198.51.100.20/32 -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j RETURN\n'
    printf '    done\n'
  else
    printf '    add -p tcp --dport 18084 -j ACCEPT\n'
  fi
  printf '%s\n' "$MARK_END"
} > "$WORK/block"

# 删除旧注入段。新块有 END 标记；历史版本没有 END、以分支结尾的 “done” 行收尾。
# 注意：新块内部也有 “done”（DOCKER-USER 循环），因此只有文件里**完全没有** END 标记时
# 才退化为用 “done” 收尾——否则会把块尾的 END 留在文件里，下次再注入就出现重复 END。
# 删完仍残留 MARK/END 说明结构不可识别 → 失败，绝不能继续写入造成重复段。
LEGACY_DONE=0
grep -qF "$MARK_END" "$FW" || LEGACY_DONE=1
awk -v mark="$MARK" -v end="$MARK_END" -v legacy="$LEGACY_DONE" '
  index($0, mark) { skip=1; seen_end=0; next }
  skip {
    # 连续多个 END（历史重复注入留下的）一并吃掉。
    if (index($0, end) > 0) { seen_end=1; next }
    if (seen_end == 1) { skip=0 }  # 块后的第一行恢复正常输出
    else if (legacy == 1 && $0 ~ /^[[:space:]]*done[[:space:]]*$/) { skip=0; next }
    else next
  }
  { print }
  END { if (skip) exit 2 }
' "$FW" > "$WORK/stripped" || die "删除 $FW 中的旧 plan-02 段落失败（段落没有结束标记）"
if grep -qF "$MARK" "$WORK/stripped" || grep -qF "$MARK_END" "$WORK/stripped"; then
  die "无法删除 $FW 中的旧 plan-02 段落（标记结构不可识别）"
fi

# frontend 的 18084 曾由旧 nginx 脚本以无标记行写入；一并清掉，统一由本脚本维护。
if [ "$ROLE" = "frontend" ]; then
  grep -vE '^[[:space:]]*add -p tcp --dport 18084 -j ACCEPT[[:space:]]*$' "$WORK/stripped" > "$WORK/stripped2"
  mv "$WORK/stripped2" "$WORK/stripped"
fi

awk -v anchor="$ANCHOR" -v block="$WORK/block" '
  !inserted && index($0, anchor) {
    print
    while ((getline line < block) > 0) print line
    close(block)
    inserted=1
    next
  }
  { print }
  END { if (!inserted) exit 1 }
' "$WORK/stripped" > "$WORK/new" || die "在 $FW 中找不到锚点 '$ANCHOR'（与预检不一致）"

grep -qF "$MARK" "$WORK/new" || die "生成的持久化文件缺少 START 标记"
[ "$(grep -cF "$MARK" "$WORK/new")" = "1" ] || die "生成的持久化文件 START 标记重复"
grep -qF "$MARK_END" "$WORK/new" || die "生成的持久化文件缺少 END 标记"
[ "$(grep -cF "$MARK_END" "$WORK/new")" = "1" ] || die "生成的持久化文件 END 标记重复"
grep -qF -- "$KEY_LINE" "$WORK/new" || die "生成的持久化文件缺少关键规则：$KEY_LINE"

# ---- 2) 应用 live 规则 ---------------------------------------------------------
echo "== 主机角色：$ROLE；端口：$PORTS；来源：$SRC =="
if [ "$ROLE" = "gateway" ]; then
  echo "== INPUT（与现有 3080/3081 规则风格一致） =="
  for p in $PORTS; do
    iptables -C INPUT -s "$SRC"/32 -p tcp --dport "$p" -j ACCEPT 2>/dev/null \
      || iptables -I INPUT 1 -s "$SRC"/32 -p tcp --dport "$p" -j ACCEPT
  done

  echo "== DOCKER-USER（对发布端口真正生效，仅 NEW 建连） =="
  # 清掉旧版本（无 --ctstate NEW）与本版本的同类规则，再统一重建，保证可重复执行。
  del_all() { while iptables -C DOCKER-USER "$@" 2>/dev/null; do iptables -D DOCKER-USER "$@" ; done; }
  for p in $PORTS; do
    del_all -p tcp -m conntrack --ctorigdstport "$p" -j DROP
    del_all -s "$SRC"/32 -p tcp -m conntrack --ctorigdstport "$p" -j RETURN
    del_all -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j DROP
    del_all -s "$SRC"/32 -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j RETURN
  done
  for p in $PORTS; do
    # 先落 DROP，再把 36.241 的 RETURN 插到它上面，保证放行优先。
    iptables -I DOCKER-USER 1 -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j DROP
    iptables -I DOCKER-USER 1 -s "$SRC"/32 -p tcp -m conntrack --ctstate NEW --ctorigdstport "$p" -j RETURN
  done
else
  echo "== INPUT 放行 18084 =="
  iptables -C INPUT -p tcp --dport 18084 -j ACCEPT 2>/dev/null \
    || iptables -I INPUT 1 -p tcp --dport 18084 -j ACCEPT
fi

# ---- 3) 安装并复核持久化文件 ---------------------------------------------------
install -m 755 -o root -g root "$WORK/new" "$FW"
grep -qF "$MARK" "$FW" || die "已安装 $FW，但复核未找到 START 标记（持久化失败）"
[ "$(grep -cF "$MARK" "$FW")" = "1" ] || die "已安装 $FW，但 START 标记出现多次（重复注入）"
grep -qF "$MARK_END" "$FW" || die "已安装 $FW，但复核未找到 END 标记（持久化失败）"
[ "$(grep -cF "$MARK_END" "$FW")" = "1" ] || die "已安装 $FW，但 END 标记出现多次（重复注入）"
grep -qF -- "$KEY_LINE" "$FW" || die "已安装 $FW，但复核未找到关键规则（持久化失败）"
echo "已持久化到 ${FW}（复核通过）"

echo "== 当前规则 =="
if [ "$ROLE" = "gateway" ]; then
  iptables -vnL DOCKER-USER --line-numbers | grep -E 'ctorigdstport|Chain|num' || true
else
  iptables -S INPUT | grep -E -- '--dport 18084' || true
fi
echo "FIREWALL_OK"
