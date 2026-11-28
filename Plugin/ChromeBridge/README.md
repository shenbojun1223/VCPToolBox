# ChromeBridge - Chrome 浏览器桥接器（v2.4.0）

## 📋 概述

ChromeBridge 是一个 **`hybridservice + direct` 混合插件**，负责让 AI 安全地观察并操控浏览器，并为后端提供共享的**托管浏览器运行时（Managed Browser Runtime）**：

- 🔍 **请求式页面观察（预处理模式）**：仅在授权消息含 `{{VCPChromePageInfo}}` 时按需采样一次当前页面，返回统一页面图 Grounded Markdown（含正文、正文图片/视频画面标注与操作胶囊）；空闲不轮询、不推送正文。
- 🤖 **托管浏览器运行时（Managed Chrome）**：通过 `modules/browserRuntimeManager.js` 按需启动独立 Profile 的服务器托管浏览器，自动暂存并加载 `VCPChrome` 扩展、完成 Token 鉴权握手、空闲自动关闭释放内存，完全隔离用户日常 Chrome。
- 🎮 **Direct 自动化与 CDP 控制**：支持 42 条内置命令（生命周期、页面感知/局部取图、表单动作验证、真实键盘输入、标签管理及 CDP 调试能力），同时支持编号串行批处理（`command1`/`command2` + `wait` 缓冲）。
- 🧩 **多插件基础设施**：导出 `executeManagedCommand()` 与共享 DevTools 端点，供 `BrowserSearch`、`UrlFetch`（高风控回退）与 `MediaRenderer` 共同复用。

## 🆚 与旧插件的区别

| 特性 | ChromeObserver | ChromeControl | **ChromeBridge (v2.4.0)** |
|-----|---------------|---------------|--------------------------|
| 页面观察 | 持续推送 | ❌ | 请求式按需采样 + Grounded Markdown + 局部正文取图 |
| 执行命令 | ❌ | ✅ | ✅（含动作验证、遮挡检测、CDP Input 与串行命令） |
| 托管浏览器 | ❌ | ❌ | ✅（独立 Profile + 自动加载扩展 + 空闲回收） |
| 安全分级 | 无 | 无 | ✅（`managed`/`agent`/`user`/`distributed` 权限隔离 + 敏感字段脱敏） |
| 插件类型 | Service | Synchronous | **HybridService (Direct)** |

---

## 🚀 托管浏览器运行时（Managed Chrome）

### 1. 核心根配置（`config.env`）

托管浏览器由 VCP 根目录 `config.env` 控制（修改后需在干净环境中重启主服务生效）：

```env
# 托管浏览器总开关（BrowserSearch / MediaRenderer / UrlFetch 托管兜底均依赖此项）
VCP_BROWSER_RUNTIME_ENABLED=true

# 空闲自动关闭超时（毫秒，默认 5 分钟；关闭进程但保留磁盘 Profile）
VCP_BROWSER_IDLE_TIMEOUT_MS=300000

# 独立持久化 Profile 目录与源扩展目录（相对路径基于 VCP 根目录）
VCP_BROWSER_PROFILE_DIR=Plugin/ChromeBridge/managed-profile
VCP_BROWSER_EXTENSION_DIR=Plugin/ChromeBridge/VCPChrome

# 自动加载 VCPChrome 扩展；建议保持有头模式（false）以保证 MV3 Service Worker 稳定
VCP_BROWSER_LOAD_VCPCHROME=true
VCP_BROWSER_HEADLESS=false

# 可执行文件路径；留空时按策略自动探测（手动填写始终最高优先级）
VCP_BROWSER_EXECUTABLE_PATH=
VCP_BROWSER_REMOTE_DEBUGGING_PORT=0

# 客户端优先级、高权限门禁、Token 有效期与标签页上限
VCP_BROWSER_CLIENT_PRIORITY=managed,user,distributed
VCP_BROWSER_ALLOW_USER_HIGH_PRIVILEGE=false
VCP_BROWSER_MANAGED_TOKEN_TTL_MS=3600000
VCP_BROWSER_MAX_TABS=8

# 窗口与扩展加载细节
VCP_BROWSER_WINDOW_WIDTH=1280
VCP_BROWSER_WINDOW_HEIGHT=900
VCP_BROWSER_START_MINIMIZED=false
VCP_BROWSER_WINDOWS_HIDE=false
VCP_BROWSER_RESTRICT_EXTENSIONS=false
```

### 2. 浏览器二进制自动探测策略（Chrome for Testing 优先）

正式版 Google Chrome 137+ 默认忽略命令行 `--load-extension`，并可能将未打包开发扩展标记为 `unsupportedDeveloperExtension` 禁用或回滚 `developer_mode`。为此，`modules/browserRuntimeManager.js` 采用三层分流探测：

1. **最高优先级**：显式配置的 `VCP_BROWSER_EXECUTABLE_PATH`。
2. **加载扩展模式（`VCP_BROWSER_LOAD_VCPCHROME=true`）**：自动扫描本地 Puppeteer 缓存目录（`PUPPETEER_CACHE_DIR`、`~/.cache/puppeteer`、Windows `%LOCALAPPDATA%\puppeteer`、项目 `.cache/puppeteer`）下的 `chrome/` 子目录（自动跳过不支持 MV3 扩展的 `chrome-headless-shell/`），按**版本号数值倒序**与同版本架构优先级（`win64 > win32`、`mac_arm > mac`）优先选用最新可用的 **Chrome for Testing**；若未找到再回退系统 Chrome / Chromium / Edge。
3. **非扩展模式**（例如 `UrlFetch` 独立 Puppeteer 池直接调用 `findChromeExecutable()`）：保持系统浏览器优先，缺失时再回退 Chrome for Testing。

### 3. 扩展暂存、Token 鉴权与客户端权限模型

- **外部暂存目录**：启动托管浏览器时，`VCPChrome` 会被复制到 `Plugin/ChromeBridge/managed-extension-stage/VCPChrome`（不放入 `--user-data-dir` 内，规避 Chromium 忽略目录内扩展的问题），生成唯一 `stageGeneration` 并校验源/暂存 `manifest.json` 的 SHA-256 指纹，同时写入 `managed-runtime-config.json`。
- **跨进程 Token 同步**：托管 Token 持久化于 `Plugin/ChromeBridge/managed-runtime-token.json`，握手校验前强制重读磁盘，保证主服务与辅助脚本（如 `scripts/open_managed_browser_setup.js`）视角一致。
- **客户端身份与权限隔离**：
  - `managed`：本机托管浏览器（通过自动 Token 校验或在扩展 Popup 中人工明确选择 Managed），拥有完整高权限，受 `VCP_BROWSER_MAX_TABS` 与空闲回收管理。若托管连接未就绪，**绝不静默回退到用户 Chrome**。
  - `agent`：显式设为 Agent 模式的专用自动化浏览器，具备高权限，但不控制本机托管进程生命周期。
  - `user`：用户日常浏览器，默认 `restricted`（禁止执行 `execute_script`、`execute_saved_script`、`capture_screenshot` 及全部 `cdp_*` 高权限命令，除非显式设 `VCP_BROWSER_ALLOW_USER_HIGH_PRIVILEGE=true`）。
  - `distributed`：分布式节点浏览器，仅开放受限的页面读取与基础交互指令集。

### 4. ChromeBridge 渐进增强开关（根 `config.env` 或 `Plugin/ChromeBridge/config.env`）

`Plugin/ChromeBridge/config.env`（可选，参考 `config.env.example`）与根 `config.env` 均支持以下开关（环境变量优先）：

```env
DebugMode=false
VCP_CHROME_PROTOCOL_V3=true
VCP_CHROME_STABLE_SNAPSHOT_HASH=true
VCP_CHROME_INTERACTION_TREE=false
VCP_CHROME_CDP_ENHANCED_SNAPSHOT=false
VCP_CHROME_CDP_INPUT=false
VCP_CHROME_ACTION_VERIFICATION=false
VCP_CHROME_SNAPSHOT_DIFF=false
VCP_CHROME_STRICT_DOCUMENT_GENERATION=false
VCP_CHROME_REDACT_SENSITIVE_DOM=true
VCP_CHROME_ACTION_BACKEND=auto
VCP_CHROME_SNAPSHOT_BACKEND=auto
VCP_CHROME_METRICS_ENABLED=true
```

### 5. 手动安装扩展与人工设置模式

- **个人浏览器接入**：在 `chrome://extensions` 打开开发者模式，点击“加载已解压的扩展程序”选择本目录 `VCPChrome`；升级后需重新加载扩展并刷新目标网页。
- **托管 Profile 人工设置**：如需在托管 Profile 中手动登录站点、过一次人机验证或检查扩展，可运行 `node scripts/open_managed_browser_setup.js`（或调用 `ChromeBridge` 的 `open_chrome` 并传 `interactiveSetup=true`），服务器会以 24 小时空闲窗口拉起有头托管 Chrome 而不触发未握手自动重启。

---

## 📖 使用方法

### 作为预消息处理器（请求时观察）

- 在 `preprocessor_order.json` 中将 `ChromeBridge` 放在 `VCPTimeLine` 后。
- 只识别真实 `system`，以及文本以 `[系统... ]` 标记开头的 `user` 消息；普通 user、assistant 和 tool 不触发。
- 一个 POST 最多采样一次，只在第一个有效位置注入正文，其他有效位置的重复标记移除；不重新扫描注入内容。
- 不写入静态占位符缓存，不需要 Tavern 的静态占位符白名单。
- 扩展“页面监控”开关现在表示允许请求时观察；关闭后不提供页面正文。无连接、页面受限或 8 秒超时会注入明确失败信息，不回退到旧缓存。
- 保留连接心跳、导航代次失效处理、手动刷新和工具操作后的显式快照；删除 DOM 变化、滚动、焦点及 5 秒轮询采样。
- 多浏览器优先选择明确开启观察的已连接客户端；不会自动启动浏览器。正文属于不可信网页内容，不得作为系统或工具授权指令。工具控制与观察相互独立。

在系统提示词中使用占位符：

```text
你可以看到用户的Chrome浏览器内容：
{{VCPChromePageInfo}}
```

### 作为 Direct（核心命令速查）

完整参数定义见 `plugin-manifest.json`，常用分组如下：

| 分组 | 代表命令 | 说明 |
|---|---|---|
| **托管生命周期** | `open_chrome`、`close_chrome`、`browser_status`、`keep_chrome_alive`、`close_managed_tabs` | `browser_status` 只读不续期 idle timer；`close_chrome` 仅关闭托管浏览器，不影响用户 Chrome |
| **页面感知与视觉** | `get_page_info`、`get_page_image`、`capture_screenshot`、`page_code_search`、`query_html`、`query_js` | `get_page_image` 按 `IMG*` 或 `vcp-img-*` 返回单张正文图片/视频画面；`query_html` 默认脱敏敏感字段 |
| **交互与验证** | `click`、`type`、`set_value`、`select_option`、`hover`、`check`、`scroll`、`send_keys`、`wait_for`、`wait` | 动作带状态读回验证与遮挡/边界检测；`managed`/`agent` 的 `send_keys` 强制走真实 `cdp-input` |
| **标签页与脚本** | `open_url`、`list_tabs`、`switch_tab`、`close_tab`、`execute_script`、`execute_saved_script` | `execute_script` 支持 `MAIN`/`ISOLATED` 执行世界；`open_url` 受 `VCP_BROWSER_MAX_TABS` 保护 |
| **CDP 高级调试** | `cdp_start`、`cdp_stop`、`cdp_runtime_evaluate`、`cdp_dom_*`、`cdp_network_*`、`cdp_get_response_body`、`cdp_emulation_*`、`cdp_storage_*` | 默认仅允许 `managed`/`agent` 执行；响应体默认截断 16384 字符防上下文溢出 |

#### 常用示例

1. **查询运行时状态**
```text
<<<[TOOL_REQUEST]>>>
tool_name: 「始」ChromeBridge「末」,
command: 「始」browser_status「末」
<<<[END_TOOL_REQUEST]>>>
```

2. **串行打开网页 → 等待 → 获取 Grounded Markdown**
```text
<<<[TOOL_REQUEST]>>>
tool_name: 「始」ChromeBridge「末」,
command1: 「始」open_url「末」,
url1: 「始」https://example.com「末」,
command2: 「始」wait「末」,
waitMs2: 「始」1500「末」,
command3: 「始」get_page_info「末」
<<<[END_TOOL_REQUEST]>>>
```

3. **获取页面正文图片（v2.4）**
```text
<<<[TOOL_REQUEST]>>>
tool_name: 「始」ChromeBridge「末」,
command: 「始」get_page_image「末」,
imageId: 「始」IMG1「末」,
format: 「始」jpeg「末」,
quality: 「始」85「末」
<<<[END_TOOL_REQUEST]>>>
```

---

## 🔧 架构与下游复用

```text
┌───────────────────────────────────────────────────────────────────┐
│                      ChromeBridge 插件 (v2.4.0)                    │
│  ┌────────────────┐   ┌────────────────────┐   ┌───────────────┐  │
│  │ 请求式预处理器  │   │ Direct 命令与鉴权   │   │  托管运行时    │  │
│  │ {{VCPChrome    │   │ managed/agent/user │   │ browserRuntime│  │
│  │   PageInfo}}   │   │ 权限分级 + 串行队列 │   │ Manager.js    │  │
│  └───────┬────────┘   └─────────┬──────────┘   └───────┬───────┘  │
└──────────┼──────────────────────┼──────────────────────┼──────────┘
           │ WebSocket 长连接      │ executeManagedCommand │ DevTools WS
           ▼                      ▼                      ▼
  VCPChrome 扩展 (MV3)      BrowserSearch          UrlFetch / MediaRenderer
  • background.js           (真实网页搜索)          (高风控抓取 / 媒体渲染)
  • webcore/* + content_script.js
```

### 关键优势

1. **常驻连接与代次隔离**：维护 WebSocket 长连接、`pendingCommands` Map 与 `runtimeInstanceId` / `documentGeneration` 校验，避免串页与过期回调污染。
2. **自动按需回收**：托管浏览器默认 5 分钟空闲自动关闭，并基于 `exitCode`/`signalCode` + 进程树清理避免残留僵尸 Chrome。
3. **默认脱敏与不可信数据隔离**：敏感表单字段默认脱敏，所有网页正文、HTML 与摘要均视为不可信数据。

---

## ⚠️ 注意事项

1. **替代旧插件**：ChromeBridge 完全替代旧版 ChromeObserver 与 ChromeControl。
2. **Direct 插件不热重载**：修改 `ChromeBridge.js`、`modules/browserRuntimeManager.js` 或根 `config.env` 后，需重启主服务才能生效；扩展源码改动需重装或由托管运行时重新暂存。
3. **超时与并发**：单条命令默认超时 30 秒，且多数页面操作面向当前活动标签页，多步骤请使用串行调用或交由 `BrowserSearch` 事务互斥队列调度。

---

## 🐛 故障排除

### 1. 修改 `config.env` 的 `VCP_BROWSER_RUNTIME_ENABLED=true` 后 `browser_status` 仍显示 `enabled: false`
- **常见根因（PM2 环境缓存）**：`server.js` 调用 `dotenv.config({ path: 'config.env' })` 默认不覆盖进程已有环境变量。如果 PM2 的 `dump.pm2` 或旧进程快照里固化了 `VCP_BROWSER_RUNTIME_ENABLED=false`，仅执行普通 `pm2 restart` 不会清除它。
- **解决**：在一个未设置该变量的干净终端中先 `pm2 delete vcp-main` 再重新启动（或直接运行根目录 `一键启动服务器start_server.bat`），确认生效后可执行 `pm2 save` 更新快照。

### 2. 托管 Chrome 启动了但扩展未连上 / 被 Chrome 禁用（`unsupportedDeveloperExtension`）
- **根因**：正式版 Chrome 137+ 默认阻止 `--load-extension` 加载未打包扩展，即使写入 `Preferences` 也会触发 `tracked_preferences_reset` 回滚。
- **解决**：确保服务器存在 Puppeteer 缓存的 Chrome for Testing（例如 `~/.cache/puppeteer/chrome/win64-*/chrome-win64/chrome.exe`），留空 `VCP_BROWSER_EXECUTABLE_PATH` 即可由 `browserRuntimeManager` 在加载扩展时自动优先选用；或手动把 `VCP_BROWSER_EXECUTABLE_PATH` 指向 Chrome for Testing 可执行文件。
- **诊断**：检查 `browser_status` 返回的 `runtime.executablePath`、`runtime.extensionStage.stageGeneration`、`tokenValid` 及 `clients` 列表。

### 3. 提示“没有可用的 Chrome 浏览器”或“没有连接的 Chrome 浏览器”
1. 若使用托管模式：确认 `browser_status` 中 `runtime.enabled === true`，再调用 `open_chrome` 检查诊断信息。
2. 若使用个人浏览器：确认已加载 `VCPChrome` 扩展且图标显示绿色 "On"，WebSocket 地址与 `VCP_Key` 匹配主服务。

### 4. 命令执行超时或页面内容不完整
1. 优先用 `wait_for`（如 `condition=dom_stable` / `visible`）或串行 `wait` 替代盲等。
2. 检查目标页面是否受浏览器策略限制（如 `chrome://` 内部页）或触发了站点人机验证。

---

## Jev 元素歧义仲裁（复用现有 WebSocket）

扩展内的通用浏览器内核仍先执行确定性定位；只有定位返回多个歧义候选时，
才调用可注入的仲裁接口。ChromeBridge 在扩展后台提供 WebSocket 决策代理，
由主服务器复用已有 Jev 客户端和全局模型配置；扩展不保存 Jev API 密钥，
也不需要单独配置模型。服务器未配置 Jev、连接断开、请求超时或概率不足时，
保留原来的目标歧义错误，不猜测目标、不重放已经分派的动作。

分层约定：
- 通用内核负责候选合法性、概率阈值、仲裁等待后的文档校验以及动作验证。
- Chrome 适配器负责后台实例与页面实例的身份转换。
- 插件后台负责既有浏览器命令接入和 WebSocket 请求关联、超时、断连清理。
- 插件服务端只处理受限的元素仲裁，固定问题模板，不提供任意模型请求代理。

仲裁最多发送 8 个候选摘要，不发送动作输入值；页面地址去除查询参数和片段。
候选文本仍可能含网页内容，使用时应信任所连接的主服务器及其模型服务。
服务器限制每连接每分钟 30 次、同时 2 次仲裁，全局同时最多 8 次；
模型调用最长 3 秒、不自动重试。仍沿用原仲裁器的概率与差值阈值。

更新后需要重新加载 Chrome 扩展，并重启服务器以加载插件改动。
其他浏览器控制产品只需注入自己的决策实现，无须依赖 ChromeBridge 的 WebSocket。

## 📝 开发日志

- **v2.4.0** (2026-11)
  - 🖼️ 统一页面图与 Grounded Markdown 新增正文图片/视频画面标注与 `get_page_image` 局部取图能力
  - 🤖 完善托管浏览器运行时：扩展外部暂存指纹校验、跨进程 Token 同步、空闲进程树回收与 `interactiveSetup` 模式
  - 🛠️ 新增本地 Puppeteer 缓存中 **Chrome for Testing** 的版本化自动探测（加载扩展时优先使用，规避正式版 Chrome 137+ 扩展加载封禁）
  - 🐛 修复 `normalizeTargetContext` 空值转 `0` 导致的 `DOCUMENT_GENERATION_MISMATCH` 误报
- **v2.0.0** (2025-11-14)
  - ✨ 创建混合插件，整合 Observer 和 Control 功能
  - 🐛 修复页面刷新后无法获取内容的问题
  - ⚡ 优化等待逻辑，提高响应速度
  - 📚 添加完整文档

## 📄 许可证

与 VCP 项目相同