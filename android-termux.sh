#!/usr/bin/env bash
# sillytavern-agy-acp 安卓 Termux / PRoot Linux 纯本地一键部署与中文控制台脚本 (v1.1.14)
# 适用场景：手机端 Tavo / OMate / ChatterUI / Termux SillyTavern 纯本地连接官方 AGY ACP (127.0.0.1:8770/v1)
# 安全承诺：不修改官方二进制、不提取 .gemini OAuth 凭据、死绑本机 127.0.0.1 回环

set -euo pipefail

REPO_URL="${AGY_ACP_REPO_URL:-https://github.com/isomerpoi/sillytavern-agy-acp.git}"
APP_DIR="${AGY_ACP_DIR:-$HOME/sillytavern-agy-acp}"
PORT="${AGY_ACP_PORT:-8770}"
PID_FILE="$APP_DIR/standalone.pid"
OUT_LOG="$APP_DIR/standalone-nohup.log"
CONFIG_JSON="$APP_DIR/runtime-config.json"

export PATH="$HOME/.local/bin:${PREFIX:+$PREFIX/bin:}$PATH"

is_termux_native() {
  [ -n "${TERMUX_VERSION:-}" ] || [ "$(uname -o 2>/dev/null || true)" = "Android" ]
}

info() { printf '\033[1;34m[AGY桥接]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[完成]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[提示]\033[0m %s\n' "$*"; }
err()  { printf '\033[1;31m[错误]\033[0m %s\n' "$*" >&2; }

ensure_path_in_rc() {
  local line='export PATH="$HOME/.local/bin:$PATH"'
  for rc in "$HOME/.bashrc" "$HOME/.zshrc" "$HOME/.profile"; do
    if [ -f "$rc" ]; then
      if ! grep -Fq '.local/bin' "$rc" 2>/dev/null; then
        printf '\n%s\n' "$line" >> "$rc"
      fi
    fi
  done
  if [ ! -f "$HOME/.bashrc" ]; then
    printf '%s\n' "$line" > "$HOME/.bashrc"
  fi
}

install_dependencies() {
  local need_install=0
  for cmd in node git curl tar gzip sha512sum; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      need_install=1
      break
    fi
  done

  if [ "$need_install" -eq 0 ]; then
    return 0
  fi

  info "正在检查并安装基础运行依赖 (Node.js / Git / Curl)..."
  if is_termux_native && command -v pkg >/dev/null 2>&1; then
    pkg update -y
    pkg install -y nodejs-lts git curl tar gzip coreutils procps || pkg install -y nodejs git curl tar gzip coreutils procps
  elif command -v apt-get >/dev/null 2>&1; then
    if [ "$(id -u)" -eq 0 ]; then
      apt-get update -y
      apt-get install -y curl git tar gzip coreutils procps ca-certificates nodejs
    elif command -v sudo >/dev/null 2>&1; then
      sudo apt-get update -y
      sudo apt-get install -y curl git tar gzip coreutils procps ca-certificates nodejs
    else
      err "当前缺少依赖且非 root 用户，请手动安装 nodejs (>=20)、git、curl 后重试。"
      exit 1
    fi
  else
    err "未识别包管理器，请先手动安装 Node.js (>=20)、git 和 curl。"
    exit 1
  fi
}

ensure_agy_cli() {
  ensure_path_in_rc
  if command -v agy >/dev/null 2>&1; then
    ok "已检测到官方 AGY CLI：$(command -v agy)"
    return 0
  fi

  info "正在通过 Google 官方脚本安装原版 AGY CLI（原生支持 Android ARM64 / Linux，约 71MB）..."
  warn "注意：下载需确保手机当前代理 / VPN 连接可正常访问 Google 服务。"
  if ! curl -fsSL https://antigravity.google/cli/install.sh | bash; then
    err "官方 AGY CLI 下载失败！请检查手机 VPN / 代理是否开启全局或绕行模式后重新运行。"
    exit 1
  fi

  if ! command -v agy >/dev/null 2>&1; then
    err "安装后仍未找到 agy，请确认 $HOME/.local/bin/agy 是否存在。"
    exit 1
  fi
  ok "官方 AGY CLI 安装成功：$(agy --version 2>/dev/null || echo '已就绪')"
}

ensure_repo_and_shortcuts() {
  if [ -d "$APP_DIR/.git" ]; then
    info "检测到本地桥接目录 $APP_DIR，保留现有配置。"
  else
    info "正在拉取 sillytavern-agy-acp 到 $APP_DIR ..."
    git clone --depth 1 "$REPO_URL" "$APP_DIR"
  fi

  local bin_target="$HOME/.local/bin/agy-bridge"
  if is_termux_native && [ -n "${PREFIX:-}" ] && [ -d "$PREFIX/bin" ]; then
    bin_target="$PREFIX/bin/agy-bridge"
  fi
  mkdir -p "$(dirname "$bin_target")"
  cp "$APP_DIR/android-termux.sh" "$bin_target"
  chmod +x "$bin_target" "$APP_DIR/android-termux.sh" "$APP_DIR/standalone.js" 2>/dev/null || true

  # 创建 Termux:Widget 桌面一键启动/停止快捷方式
  if is_termux_native; then
    mkdir -p "$HOME/.shortcuts"
    cat > "$HOME/.shortcuts/启动AGY桥接" <<EOF
#!/data/data/com.termux/files/usr/bin/bash
"$bin_target" start
"$bin_target" open
EOF
    cat > "$HOME/.shortcuts/停止AGY桥接" <<EOF
#!/data/data/com.termux/files/usr/bin/bash
"$bin_target" stop
EOF
    chmod +x "$HOME/.shortcuts/启动AGY桥接" "$HOME/.shortcuts/停止AGY桥接" 2>/dev/null || true
  fi
}

is_bridge_running() {
  if [ -f "$PID_FILE" ]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    return 0
  fi
  return 1
}

open_dashboard_url() {
  local url="http://127.0.0.1:${PORT}/"
  if command -v termux-open-url >/dev/null 2>&1; then
    termux-open-url "$url" >/dev/null 2>&1 || true
    ok "已在手机浏览器唤起可视化控制台：$url"
  elif command -v am >/dev/null 2>&1; then
    am start -a android.intent.action.VIEW -d "$url" >/dev/null 2>&1 || true
    ok "已在手机浏览器唤起可视化控制台：$url"
  else
    info "请在手机浏览器打开可视化控制台：$url"
  fi
}

start_bridge() {
  if is_bridge_running; then
    ok "本地桥接已经在运行中！"
    printf '  - 手机可视化控制台：http://127.0.0.1:%s/\n' "$PORT"
    printf '  - OpenAI 兼容地址：http://127.0.0.1:%s/v1\n' "$PORT"
    return 0
  fi

  if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock || true
    info "已自动开启 Termux 唤醒锁 (termux-wake-lock)，防止锁屏被安卓系统杀后台。"
  fi

  info "正在后台启动 AGY ACP 本地桥接 (127.0.0.1:${PORT})..."
  (
    cd "$APP_DIR"
    nohup node standalone.js >> "$OUT_LOG" 2>&1 &
    echo $! > "$PID_FILE"
  )

  local i=0
  while [ "$i" -lt 12 ]; do
    sleep 1
    if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
      ok "本地桥接启动成功！"
      printf '  - 手机可视化控制台：http://127.0.0.1:%s/  （可添加到手机主屏幕当 App 用）\n' "$PORT"
      printf '  - 填入 Tavo / OMate / 酒馆的接口地址：http://127.0.0.1:%s/v1\n' "$PORT"
      printf '  - API 密钥随便填：agy-local\n'
      return 0
    fi
    i=$((i + 1))
  done

  err "启动超时，最近日志如下："
  tail -n 25 "$OUT_LOG" 2>/dev/null || true
  return 1
}

stop_bridge() {
  local stopped=0
  if [ -f "$PID_FILE" ]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      sleep 1
      kill -9 "$pid" 2>/dev/null || true
      stopped=1
    fi
    rm -f "$PID_FILE"
  fi

  if command -v pkill >/dev/null 2>&1; then
    if pkill -f "node.*standalone\.js" 2>/dev/null; then
      stopped=1
    fi
  fi

  if command -v termux-wake-unlock >/dev/null 2>&1; then
    termux-wake-unlock 2>/dev/null || true
  fi

  if [ "$stopped" -eq 1 ]; then
    ok "已停止后台桥接并释放唤醒锁。"
  else
    warn "当前没有正在运行的独立桥接进程。"
  fi
}

show_status() {
  echo "----------------------------------------"
  if curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    ok "桥接状态：在线 (http://127.0.0.1:${PORT}/v1)"
    node -e '
      fetch("http://127.0.0.1:'"$PORT"'/health").then(r=>r.json()).then(d=>{
        console.log("  订阅档位：", d.tier?.name || "待首次对话或查额度识别");
        console.log("  活跃会话：", d.activeSessions);
        if (d.lastTurnMetrics) {
          console.log("  最近一轮缓存命中率：", d.lastTurnMetrics.cacheHitPercent + "%");
        }
        console.log("  累计缓存省下 Token：", Number(d.totals?.cachedReadTokens || 0).toLocaleString());
        console.log("  累计输入 / 输出 Token：", Number(d.totals?.inputTokens || 0).toLocaleString(), "/", Number(d.totals?.outputTokens || 0).toLocaleString());
        if (Array.isArray(d.recentErrors) && d.recentErrors.length > 0) {
          console.log("  最近底层报错：", d.recentErrors[0].error);
        }
      }).catch(()=>{});
    ' 2>/dev/null || true
  else
    warn "桥接状态：未运行"
  fi
  echo "----------------------------------------"
}

login_agy() {
  info "即将启动官方 OAuth 登录 (agy acp --login)..."
  warn "若终端未自动跳浏览器，请长按复制终端打印的 https://... 登录链接到手机浏览器完成授权。"
  agy acp --login
  ok "登录流程结束！"
}

configure_proxy() {
  printf '请输入本地代理地址（例如 127.0.0.1:7890 或 socks5://127.0.0.1:10808，直接回车代表清空代理走全局 VPN/TUN）：'
  local proxy_in=""
  read -r proxy_in </dev/tty || true
  APP_DIR_ENV="$APP_DIR" PROXY_IN_ENV="$proxy_in" node -e '
    const fs = require("fs");
    const path = require("path");
    const f = path.join(process.env.APP_DIR_ENV, "runtime-config.json");
    let cfg = {};
    try { cfg = JSON.parse(fs.readFileSync(f, "utf8")); } catch {}
    let raw = String(process.env.PROXY_IN_ENV || "").trim();
    if (raw && !/^(https?|socks5h?|socks4a?):\/\//i.test(raw)) raw = "http://" + raw;
    cfg.proxyUrl = raw;
    fs.writeFileSync(f, JSON.stringify(cfg, null, 2) + "\n");
    console.log("已写入代理配置：", raw || "（空，直连/跟随系统 VPN）");
  '
  if is_bridge_running; then
    info "正在自动重启后台桥接以应用新代理..."
    stop_bridge
    start_bridge
  fi
}

install_into_sillytavern() {
  local st_dir=""
  for cand in "$HOME/SillyTavern" "$HOME/sillytavern"; do
    if [ -f "$cand/server.js" ]; then
      st_dir="$cand"
      break
    fi
  done

  if [ -z "$st_dir" ]; then
    printf '未在默认目录找到 SillyTavern，请输入你的 SillyTavern 根目录路径（回车取消）：'
    read -r st_dir </dev/tty || true
  fi

  if [ -z "$st_dir" ] || [ ! -f "$st_dir/server.js" ]; then
    warn "未找到有效的 SillyTavern 目录（缺少 server.js），已取消。"
    return 0
  fi

  info "检测到 SillyTavern：$st_dir"
  local plugin_dst="$st_dir/plugins/agy-acp"
  local ui_dst="$st_dir/data/default-user/extensions/agy-acp-ui"
  mkdir -p "$plugin_dst" "$ui_dst/ui"

  for f in package.json acp.js sessions.js bridge.js dashboard.js index.js standalone.js updater.js README.md LICENSE; do
    if [ -f "$APP_DIR/$f" ]; then
      cp "$APP_DIR/$f" "$plugin_dst/$f"
    fi
  done
  cp "$APP_DIR/manifest.json" "$ui_dst/manifest.json"
  cp "$APP_DIR/ui/index.js" "$ui_dst/ui/index.js"
  cp "$APP_DIR/ui/style.css" "$ui_dst/ui/style.css"

  if [ -f "$st_dir/config.yaml" ] && grep -Eq '^[[:space:]]*enableServerPlugins:[[:space:]]*false' "$st_dir/config.yaml"; then
    cp "$st_dir/config.yaml" "$st_dir/config.yaml.agy.bak"
    sed -i 's/^\([[:space:]]*enableServerPlugins:[[:space:]]*\)false/\1true/' "$st_dir/config.yaml"
    ok "已自动在 config.yaml 开启 enableServerPlugins: true（原文件已备份为 config.yaml.agy.bak）"
  fi

  if is_bridge_running; then
    warn "注意：安装为酒馆服务端插件后，启动酒馆时会自动接管 8770 端口，现为你自动关闭独立后台桥接以免端口冲突。"
    stop_bridge
  fi

  ok "已成功安装服务端插件与前端 UI 额度面板到 $st_dir ！重启酒馆即可直接使用。"
}

update_all() {
  info "正在更新 sillytavern-agy-acp 仓库..."
  git -C "$APP_DIR" pull --ff-only
  ensure_repo_and_shortcuts
  info "正在检查官方 AGY CLI 更新..."
  agy update || true
  if is_bridge_running; then
    info "正在重启后台桥接加载新版本..."
    stop_bridge
    start_bridge
  fi
  ok "全部更新完成！"
}

run_menu() {
  while true; do
    echo ""
    echo "================================================"
    echo "   AGY ACP 手机本地桥接管家 (127.0.0.1:${PORT})"
    echo "   下次在终端直接输入 agy-bridge 即可打开本菜单"
    echo "================================================"
    if is_bridge_running; then
      printf " 当前状态：\033[1;32m● 运行中\033[0m  接口: http://127.0.0.1:%s/v1\n" "$PORT"
    else
      printf " 当前状态：\033[1;33m○ 未启动\033[0m\n"
    fi
    echo "------------------------------------------------"
    echo " 1) 登录 / 切换 Google 账号 (agy acp --login)"
    echo " 2) 启动后台本地桥接（自动挂防杀后台唤醒锁）"
    echo " 3) 手机浏览器打开可视化控制台（可添加到主屏幕当 App）"
    echo " 4) 停止后台本地桥接"
    echo " 5) 查看实时缓存命中率与统计"
    echo " 6) 终端查询官方 5h / 每周剩余额度"
    echo " 7) 一键安装插件+额度面板到本机 Termux SillyTavern"
    echo " 8) 设置子进程本地代理端口 (Clash / Sing-box / v2rayNG)"
    echo " 9) 一键更新桥接脚本与官方 agy CLI"
    echo " 0) 退出菜单（后台桥接会继续保持运行）"
    echo "------------------------------------------------"
    printf "请输入数字选项 [0-9]: "
    local choice=""
    if ! read -r choice </dev/tty; then
      echo ""
      break
    fi
    case "${choice:-}" in
      1) login_agy ;;
      2) start_bridge ;;
      3)
        if ! is_bridge_running; then
          start_bridge
        fi
        open_dashboard_url
        ;;
      4) stop_bridge ;;
      5) show_status ;;
      6) agy usage || agy --print /usage ;;
      7) install_into_sillytavern ;;
      8) configure_proxy ;;
      9) update_all ;;
      0|q|Q) break ;;
      *) warn "无效选项，请输入 0 到 9。" ;;
    esac
  done
}

bootstrap_if_needed() {
  install_dependencies
  ensure_agy_cli
  ensure_repo_and_shortcuts
}

ACTION="${1:-menu}"
case "$ACTION" in
  start)
    bootstrap_if_needed
    start_bridge
    ;;
  stop)
    stop_bridge
    ;;
  restart)
    bootstrap_if_needed
    stop_bridge
    start_bridge
    ;;
  status)
    show_status
    ;;
  login)
    bootstrap_if_needed
    login_agy
    ;;
  quota)
    agy usage || agy --print /usage
    ;;
  open)
    open_dashboard_url
    ;;
  install-st)
    bootstrap_if_needed
    install_into_sillytavern
    ;;
  update)
    bootstrap_if_needed
    update_all
    ;;
  menu|*)
    bootstrap_if_needed
    if [ -e /dev/tty ]; then
      run_menu
    else
      ok "部署完成！请在终端输入 agy-bridge 打开中文控制台。"
    fi
    ;;
esac
