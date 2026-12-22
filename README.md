# sillytavern-agy-acp (`v1.1.14`)

一个**零第三方依赖**的 SillyTavern（酒馆）双栖扩展仓库（**服务端插件 + 配套前端额度与控制台扩展**）：通过 Google Antigravity CLI（`agy`）官方内置的 **ACP（Agent Client Protocol）** stdio JSON-RPC 协议，将本机已登录的 `agy` 暴露为仅限回环地址（`127.0.0.1:8770`）访问的 OpenAI 兼容端点，并在酒馆前端直接显示官方 5 小时 / 每周剩余额度进度条与重置倒计时。

> [!WARNING]
> **免责与合规提示（使用前必读）**
> 1. 本项目仅包含纯 Node.js / 浏览器前端脚本，**不提取或读取 `.gemini` 凭据，不修改或分发 `agy` 官方程序，不直连任何未公开云端接口**。
> 2. Google Antigravity 个人订阅（`oauth-personal`）面向单人交互式开发，将其通过本地桥接接入第三方非编辑器应用仍处于服务条款（Section 6）边缘地带，存在触发风控限制 AGY 权限的风险。**请仅使用独立测试小号、切勿使用重要主力号，风险自担。**
> 3. 本插件内置安全边界：**强制绑定 `127.0.0.1`**、**单用户守卫**（检测到 `enableUserAccounts: true` 自动拒绝启动）、**单账号全局串行队列**，禁止用于公网反代、多人共享或多账号号池。

---

## 核心特性（v1.1.14）

- **内置零依赖在线检查与一键原子更新**：在酒馆扩展面板与手机独立控制台（`http://127.0.0.1:8770/`）均可一键「检查更新」与「立即在线更新」；同时支持 `git clone` 与压缩包解压两种安装方式，自动穿透已配置的代理并兼容 GitHub API 限流降级，更新前在临时目录完成全量 CRC32 + `node --check` 语法预检（失败自动回滚）、保留 `runtime-config.json` 与日志，并自动同步配套酒馆前端扩展目录（更新完重启酒馆即可生效）。
- **免更新自动发现谷歌最新模型（动态模型注册中心）**：只要谷歌给官方 `agy` 推送了新模型（如 `gemini-helium-low/medium/high/xhigh` 或未来任意新模型），**无需更新本插件也无需重启酒馆**——每次在酒馆/Tavo/OMate 点击「连接」拉取 `/v1/models` 时（若缓存超 60 秒或尚在兜底列表）自动实时调用 `agy models` 刷新，且每次 ACP 建会话自动零成本被动同步服务端最新模型列表，失败时保留上次实时表绝不回退覆盖。

- **官方 ACP 真流式单会话直连架构**：单会话独立拉起原版 `agy acp` 进程（省去冗余二级 `--worker` 嵌套，单会话内存占用直降 ~40%，完美兼容原生安卓 Termux 与受限 Windows），走标准换行分隔 JSON-RPC 2.0，支持实时真流式 SSE 与 **10 秒空包心跳保活**（穿透反代 / Cloudflare Tunnel 防 100 秒断连）。
- **酒馆前端实时额度面板（零 Token 消耗）**：通过官方 `agy --print /usage --output-format json` 与 ACP `tier` 元数据，在酒馆聊天栏上方与「扩展」面板实时显示 **Gemini Models / Claude & GPT** 的 5 小时与每周剩余百分比进度条、重置倒计时、订阅档位、活跃会话与缓存命中率，支持一键填入本地端点、运行期调参与重置会话。
- **有状态会话复用 + `hide` 滑窗会话继承 + 数据库表格按行增量 + 改楼层自愈重建**：
  - 正常对话（含开启 `hide` 自动隐藏旧楼层 / 总结滑窗隐藏首楼开场白）全程继承同一 ACP `sessionId`，稳定吃满 85%～91% 云端缓存（`cachedReadTokens`）；
  - 新触发的绿灯世界书自动以增量片段注入；记忆表格 / 数据库插件（如 `st-memory-enhancement`）的 Markdown 表格自动按「表头 + 新增/变更行」精确增量同步，既省每轮数千输入 Token 又突破超长单表体积上限；
  - 检测到用户在酒馆中修改历史楼层、删楼或切换分支时，自动平滑关闭旧会话并重建同步；支持按模型底座分轨保主缓存（兼容副模型救场）与可选纯重 Roll 保缓存省额度模式。
- **单字符串输出封装 `tool_calls` 实时兼容 + 楼层内报错展示**：自动识别酒馆预设中的单字符串输出封装工具（如 `submit_story_output`、`izumi_content`），真流式封装为标准 OpenAI `tool_calls` 返回；工具权限被拒或发生异常时在楼层气泡内给出清晰提示，告别静默空回。
- **单轮默认 300 秒超时 + 全工具权限拦截**：适配万字长文大卡，协议层拒绝全部内置工具权限，零第三方依赖，支持 Windows 与 Linux VPS。

---

## 目录结构

```text
sillytavern-agy-acp/
├─ package.json    服务端插件清单（零依赖 ESM）
├─ manifest.json   酒馆前端扩展清单（支持「安装扩展」一键安装）
├─ acp.js          ACP JSON-RPC 2.0 客户端、进程树清理与官方 /usage 额度查询
├─ sessions.js     会话池、动态世界书增量注入、改楼层检测重建、串行队列与统计
├─ bridge.js         127.0.0.1:8770 HTTP 层（SSE 心跳、tool_calls 自动打包、楼层报错）
├─ dashboard.js      本地同源手机/桌面可视化控制台（http://127.0.0.1:8770/，支持添加到主屏幕）
├─ standalone.js     独立运行桥接入口（供安卓 Termux 本地桥接 Tavo/OMate/酒馆 与 Docker 宿主机使用）
├─ updater.js        零依赖在线版本检查、ZIP 内置解压、语法预检与原子回滚更新器
├─ android-termux.sh 安卓 Termux / PRoot 一键部署与中文终端管家脚本（注册 agy-bridge 命令）
├─ index.js          SillyTavern 服务端入口（/status、/quota、/reset、/config）
├─ ui/
│  ├─ index.js     酒馆前端额度徽章与扩展控制面板脚本
│  └─ style.css    自适应深色/自定义主题样式
├─ LICENSE         MIT
└─ README.md       本文档
```

---

## 安装教程（两步装完服务端 + 前端面板）

### 前置条件

- Node.js `>= 20`
- SillyTavern（`config.yaml` 中开启 `enableServerPlugins: true` 且保持 `enableUserAccounts: false`）
- 本机已安装并登录官方 `agy` CLI：
  - **Windows (PowerShell)**：`irm https://antigravity.google/cli/install.ps1 | iex`
  - **Linux / macOS**：`curl -fsSL https://antigravity.google/cli/install.sh | bash`

### 第 1 步：安装服务端插件（必须）

进入 SillyTavern 的 `plugins/` 目录克隆（或下载 Release ZIP 解压到 `SillyTavern/plugins/agy-acp/`）：

```bash
cd SillyTavern/plugins
git clone https://github.com/isomerpoi/sillytavern-agy-acp.git agy-acp
```

重启 SillyTavern，看到控制台打印如下日志即成功：

```text
[agy-acp] v1.1.0 Bridge listening on http://127.0.0.1:8770/v1/chat/completions
```

### 第 2 步：安装酒馆前端「额度与控制台」扩展（推荐，一键安装！）

打开 SillyTavern 网页，点击顶部右数第 2 个 **「扩展」（三个积木图标） → 「安装扩展」**，直接粘贴本仓库链接：

```text
https://github.com/isomerpoi/sillytavern-agy-acp
```

点击安装后刷新页面，即可在：
- **聊天输入框上方**看到轻量实时额度条（`AGY [档位] | Gemini 5h XX% · 周 XX% | Claude 5h XX%`）；
- **「扩展」面板中**展开 **`AGY ACP 额度与控制台`** 查看详细进度条、重置倒计时、缓存命中率，或直接点 **「一键填入本地桥端点并连接」**。

**自定义 Agent** 可在酒馆扩展或本地控制台的「Antigravity Agent」下拉框中选择。酒馆扩展自动保存，本地控制台需点击「保存并应用设置」。切换后，所有聊天从下一轮起使用所选 Agent。选择「默认」即可恢复默认设置。新增 Agent 后，点击「刷新状态」或控制台的「刷新」更新列表。

---

## 手动配置 SillyTavern 连接

1. 点击顶部左数第 2 个 **「插头图标」（API 连接）** → **API** 选 **`聊天补全`** → **聊天补全来源** 选 **`自定义（兼容 OpenAI）`**。
2. **自定义端点（基础 URL）** 填入：`http://127.0.0.1:8770/v1/chat/completions`（API 密钥留空）。
3. 点击 **连接**，选择完整模型 ID（如 `gemini-4-neon-medium`、`gemini-4-neon-low`、`claude-sonnet-5-5-medium`）即可开始对话。

> 提示：若预设不是单字符串输出封装型工具，请在顶部第 1 个滑块图标（AI 响应配置）里关闭「函数调用（Function Calling）」；并保持预设第 1 条前 512 字符不含 `{{time}}` 等每轮变动的动态宏，以获得最佳缓存命中率。

---

## 安卓手机纯本地部署（无需电脑 / 无需云服务器 / 无需 PRoot 虚拟机）

Google 官方 `install.sh` 已原生提供 **Android Bionic ARM64** 版 `agy` CLI（仅约 71MB，无需安装 800MB 的 PRoot Debian，也兼容 PRoot 环境）。配合本项目的 `android-termux.sh` 与内置手机可视化控制台（`http://127.0.0.1:8770/`），手机本机的 **Termux 酒馆、Tavo、OMate、ChatterUI** 均可纯本地直连吃满缓存：

1. 在安卓手机安装 **Termux**（确保手机 VPN / 代理可正常访问 Google），打开 Termux 粘贴一行命令：
   ```bash
   curl -fsSL https://raw.githubusercontent.com/isomerpoi/sillytavern-agy-acp/main/android-termux.sh | bash
   ```
2. 脚本会自动安装依赖、调用 Google 官方源下载原版 ARM64 `agy`、注册 **`agy-bridge`** 全局快捷命令并打开中文菜单：
   - 选 **`1`** 完成官方 OAuth 登录（`agy acp --login`，复制链接到手机浏览器授权）；
   - 选 **`2`** 后台启动本地桥接（自动开启 `termux-wake-lock` 唤醒锁防安卓杀后台，建议在手机设置中将 Termux 电池优化设为「无限制」）；
   - 选 **`3`** 在手机浏览器打开 **`http://127.0.0.1:8770/`** 可视化控制台（可在浏览器菜单点击 **「添加到主屏幕」** 当作独立手机 App 打开：实时看 5h/周剩余额度、看缓存命中率、一键点选复制模型名避免手机软键盘手敲、热改配置与代理）；
   - 若你在 Termux 里装了本地 SillyTavern，也可选 **`7`** 一键把服务端插件 + 前端 UI 面板直接装进 Termux 酒馆。
3. 在手机上的 **Tavo / OMate / ChatterUI / 酒馆** 中填入：
   - **OpenAI 兼容接口地址**：`http://127.0.0.1:8770/v1`
   - **API 密钥**：随便填（如 `agy-local`）

> 以后每次开机想管理桥接，只需在 Termux 输入 `agy-bridge`（或配合 `Termux:Widget` 在手机桌面添加 `启动AGY桥接` / `停止AGY桥接` 一键小组件）。

---

## 手机远程访问电脑 / VPS 酒馆（个人独享场景）

若 `agy` 运行在你的电脑或自购的 Linux 轻量服务器（1 核 2G Ubuntu）上，手机远程访问时**切勿暴露 `8770` 端口**，而是通过手机浏览器访问你的酒馆 `:8000` 网页：

1. 在 `SillyTavern/config.yaml` 开启 `listen: true` 与 `basicAuthMode: true` 并设置强密码。
2. **局域网**：放行本机 TCP `8000`（仅限专用网络），手机连同 Wi-Fi 访问 `http://<电脑IP>:8000`。
3. **外出远程**：电脑/VPS 与手机安装 **Tailscale** 登录同一账号，手机访问 `http://<100.x.y.z>:8000`（酒馆内的自定义端点仍填 `http://127.0.0.1:8770/v1`）。

---

## Docker 版酒馆连接方法（宿主机独立运行模式）

酒馆官方 Docker 镜像默认是精简 Alpine 环境。`v1.1.7+` 内置了宿主机独立桥脚本 `standalone.js`（同样死绑本机 `127.0.0.1:8770`，并自带 `http://127.0.0.1:8770/` 可视化额度与控制面板）：

1. 在你安装了官方 `agy` 并已登录的**宿主机**上，解压或克隆本仓库后直接运行：
   ```bash
   node standalone.js
   ```
   （宿主机浏览器打开 `http://127.0.0.1:8770/` 即可查看官方剩余额度进度条、缓存命中率并热改代理与配置。）
2. 在 Docker 版酒馆的「自定义（兼容 OpenAI）」端点中填入：
   - **Windows / macOS Docker Desktop**：`http://host.docker.internal:8770/v1`
   - **Linux Docker（启动容器时加 `--network host` 或 `network_mode: host`）**：`http://127.0.0.1:8770/v1`

---

## 环境变量（可选）

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `AGY_ACP_PORT` | `8770` | 本地回环监听端口（强制仅绑 `127.0.0.1`） |
| `AGY_ACP_BIN` | 自动探测 | 自定义 `agy` 可执行文件路径 |
| `AGY_ACP_IDLE_MINUTES` | `30` | 会话空闲回收分钟数 |
| `AGY_ACP_TURN_TIMEOUT_SECONDS` | `300` | 单轮生成超时秒数（也可在前端面板热修改） |
| `AGY_ACP_HEARTBEAT_SECONDS` | `10` | 流式 SSE 空包心跳间隔秒数 |
| `AGY_ACP_INCLUDE_THOUGHTS` | `0` | 设为 `1` 将思考流拼入正文（也可在前端面板热切换） |
| `AGY_ACP_INLINE_ERRORS` | `1` | 设为 `0` 关闭楼层内报错展示（改为返回 HTTP 502） |
| `AGY_ACP_KEEP_REROLL_CACHE` | `0` | 设为 `1` 开启纯重 Roll 保缓存省额度模式（也可在前端面板勾选） |
| `AGY_ACP_PROXY` | 留空 | 为 `agy` 子进程单独指定代理（如 `http://127.0.0.1:7890`；也可直接在前端面板填写并持久化保存，无需开启 TUN 模式） |

---

## 常见问题排查

| 现象 | 成因 | 解决方法 |
|---|---|---|
| `[AGY 提示：网络连接或代理超时]` | 没开 TUN 模式导致 `agy` 子进程直连 Google 超时 | 打开酒馆右上角「扩展 → AGY ACP 额度与控制台」，在 **「AGY 子进程代理地址」** 填入本地代理端口（如 `127.0.0.1:7890` 或 `127.0.0.1:10808`）并点应用 |
| `403 Forbidden` | 端点错填成 `/api/plugins/agy-acp/...` 被酒馆全局 CSRF 拦截 | 改填 `http://127.0.0.1:8770/v1`（切勿开启 `--disableCsrf`） |
| 端口占用（`EADDRINUSE`） | 残留进程占用了 `8770` | 结束旧进程或设置 `AGY_ACP_PORT=8771` 后重启酒馆 |
| 插件未加载 | `enableServerPlugins` 未开或开启了 `enableUserAccounts: true` 触发单用户守卫 | 检查 `config.yaml` 与 `plugins/agy-acp/agy-acp.log` |
| 首轮等待 7~16 秒 | 新建 `chatKey` 需拉起独立 worker 并注入系统提示词 | 正常冷启动开销；保持预设首段固定，第 2 轮起自动复用缓存 |
| 前端面板显示「未检测到服务端插件」 | 只装了前端扩展，还没把服务端插件放进 `SillyTavern/plugins/agy-acp` 并重启酒馆 | 按「第 1 步」安装服务端插件并重启酒馆 |
