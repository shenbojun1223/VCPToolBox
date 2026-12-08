# VCPToolBox 服务端核心定制账本（LOCAL_PATCH_LEDGER）

> 维护仓库：`C:\VCP\VCPToolBox`（个人分支 `personal/main` → `origin`，官方上游 `upstream/main`）  
> 建立日期：2026-12-07｜对应上游基线：`66e8d5af`（2026-11-29）+ 2026-12-08 选择性同步至 `b4afaaad`（排除 LocalTrustVault 与 Vexus 冷热一体）  
> 用途：明确区分「必须守住的核心护城河 / 可上捐官方 PR / 已退役项 / 待审阅观察项」，作为后续隔离 Worktree 合并上游与回归验收的唯一事实依据。

---

## 一、同步节奏与 Git 防呆硬规矩

1. **节奏控制（双周窗口 + 72 小时冷静期）**
   - 不再逐日追 `upstream/main` 施工态；仅在双周窗口或有明确刚需功能（如已稳定的记忆新特性、严重安全修复）时同步。
   - 若上游核心文件（`streamHandler.js`、`chatCompletionHandler.js`、`nonStreamHandler.js`、`Plugin.js`、`RAGDiaryPlugin.js`）近 72 小时内仍在密集重构，推迟合并。
   - 同步前先跑 1 分钟只读体检：确认「刚需增量 / 撞击核心文件数 / 上游是否处于施工半成品」。
2. **禁止直连上游主线施工**
   - 严禁向 `upstream` 执行 `git push`；所有同步、减法、EOL 对齐必须在独立隔离 Worktree 中完成并跑通定向回归后，再快进合并回 `personal/main`。
3. **仓库级 Git 防呆配置（本仓 `.git/config`）**
   - `rerere.enabled=true`（记住冲突解法，避免重复肉搏）
   - `merge.conflictStyle=zdiff3`（显示共同祖先 `|||||||`，杜绝误删局部逻辑）
   - `core.autocrlf=false`（防止 Windows checkin 把上游原生 CRLF 大文件整体改写为 LF 制造数千行假 diff）
   - 合并上游默认带 `-X ignore-space-at-eol`。
4. **永不参与“与上游混编”的本地优先/自动处理清单**
   - **绝对本地优先（永不拿上游覆盖）**：`Agent/*.txt`、`TVStxt/*.txt`、`ToolConfigs/jev_tool_call_exp.json`、`ToolConfigs/dynamic_tool_bridge.config.json`、`rag_params.json`、`toolApprovalConfig.json`、`ecosystem.config.js`。
   - **永不入库（本地运行态与凭据）**：`config.env`、`Plugin/*/config.env`、`Plugin/LinuxShellExecutor/hosts.json`、`AppData/`、`DebugLog/`、`backups/`。
   - **依赖锁文件**：遇 `package-lock.json` 冲突一律取官方版后按需 `npm install` 重算，绝不手解。

---

## 二、核心保留定制清单（K1–K10，合并上游时必须保住）

### K1. 工具循环安全护栏与防伪造闭环
- **核心能力**：
  - `RollKeeper`（40 轮上限、黄灯预警、连续复读/失败熔断）
  - `ModelOutputGuard`（拦截模型伪造工具回执与越界角色标记）
  - `FieldBoundaryDispatch` / `StrictToolFields`（修复 AGY 等模型在工具块首/中/尾输出字面 `\n` 的边界恢复，含 P2 块首尾兜底）
  - `ToolPayloadTruncator` / `HistorySanitizer` / `ToolCallParser`（超大回执截断、历史清洗、`NextPrompt` 载荷内工具延迟隔离、转义边界对齐）
  - `VcpToolForbiddenReceipt` / `SingleAttempt`（禁工具回执与单次尝试硬控制）
- **涉及官方热点文件**：
  - `modules/handlers/streamHandler.js`
  - `modules/handlers/nonStreamHandler.js`
  - `modules/chatCompletionHandler.js`
  - `modules/vcpLoop/toolCallParser.js`
  - `modules/roleDivider.js`
- **本地新增支撑文件**：
  - `modules/vcpLoop/{rollKeeper,modelOutputGuard,fieldBoundaryDispatch,strictToolFields,historySanitizer,toolPayloadTruncator}.js`
  - `modules/vcpToolForbiddenReceipt.js`（已收束 TFR/SingleAttempt 入口门禁与拒绝应答辅助，`chatCompletionHandler.js` 仅保留 4 行薄钩子）
  - `modules/sourcePrivacyPolicy.js`（已收束 `respondSourcePrivacyFailure` 应答辅助）
- **回归验收命令**：
  ```powershell
  node --test tests/roll-keeper.test.cjs tests/roll-keeper-handler.test.cjs tests/modelOutputGuard.test.cjs tests/modelProtocolHandlers.test.cjs tests/fieldBoundaryDispatch.test.js tests/historySanitizer.test.js tests/nextPromptToolScope.test.cjs tests/roleDividerEscapeBoundary.test.cjs tests/mergeUpstreamRetention.test.js tests/chatControlGateThinHook.test.js
  ```
- **中长期减负策略**：将分散在 `streamHandler.js` 与 `nonStreamHandler.js` 中的零碎 hunk 逐步收束到 `modules/vcpLoop/runtimeHooks.js`，官方原文件仅保留极薄挂点。

---

### K2. 托管原生 FC 白名单、隔离边界与跨模型投影
- **核心能力**：
  - 按 `VCP_FC_MODEL_ALLOWLIST` 决定托管原生 `vcptools` FC（如 DeepSeek 系列），对 AGY/隔离模型严格剥离出站原生 FC 字段并强制走文本协议
  - 跨模型历史投影（`hostedFcHistoryProjection.js`）、`protocolBridge.js` 过滤与 `OneRing` 工具邻接保护
  - 原生工具回执有界截断（`buildBoundedNativeReceipts`）
- **涉及官方热点文件**：
  - `modules/chatCompletionHandler.js`
  - `modules/handlers/streamHandler.js`
  - `modules/handlers/nonStreamHandler.js`
  - `modules/toolResultBatch.js`
  - `modules/nativeToolDebug.js`
  - `modules/nativeToolLoop.js`
  - `routes/protocolBridge.js`
  - `Plugin/OneRing/OneRing.js`
- **本地新增支撑文件**：
  - `modules/hostedFcHistoryProjection.js`、`modules/nativeToolIsolation.js`
- **回归验收命令**：
  ```powershell
  node --test tests/hostedFcCrossModelAndBridge.test.js tests/nativeFcRoutePolicy.test.js tests/nativeFcReadHostHint.test.js tests/nativeToolIsolationOptIn.test.js tests/toolBatchProjectionLiterals.test.cjs tests/protocolBridgeGemini.test.js
  ```

---

### K3. 结构化上游报错与可中断重试
- **核心能力**：统一 `UpstreamError` 封装、可中断延迟重试、可读错误信封透传、`ClaudeBridge` 特定错误归一化。
- **涉及官方热点文件**：`modules/chatCompletionHandler.js`、`modules/handlers/streamHandler.js`、`modules/handlers/nonStreamHandler.js`
- **本地新增支撑文件**：`modules/upstreamErrors.js`
- **回归验收命令**：
  ```powershell
  node --test tests/upstreamErrors.test.js tests/newApiOverloadDiagnostics.test.cjs
  ```

---

### K4. 双机多节点分布式路由、Failover 与通用 Stdio 插件加固
- **核心能力**：
  - 分布式工具按来源 IP / 显式目标节点精准路由与多提供者故障切换（家机 + 公司机同时在线刚需）
  - 通用 stdio 插件增量 JSON 首包解析与同步退出前 stdout/stderr drain 门禁（保护 `ServerProjectForge`、`PowerShellExecutor` 及全部异步插件）
  - 热重载保护常驻 `service`/`hybridservice` 插件不被误杀
- **涉及官方热点文件**：
  - `WebSocketServer.js`（仅保留 3 行 `distributedToolRouter` 接线薄钩子，对上游净差异仅 +6 行）
  - `Plugin.js`（多提供者 Failover、热重载常驻保护、stdio 增量与 close-gate）
- **本地新增支撑文件**：`modules/distributedToolRouter.js`、`modules/incrementalJsonObjectParser.js`
- **回归验收命令**：
  ```powershell
  node --test tests/distributedToolSourceRouting.test.js tests/distributedReconnectAndHeartbeat.test.js tests/plugin-hot-reload-resident-service.test.js tests/plugin-stdout-close-gate.test.js tests/plugin-stdout-incremental.test.js
  ```
- **中长期减负策略**：`modules/distributedToolRouter.js` 已于 2026-12-08 完成薄钩子抽离，后续可直接评估上捐上游 PR；关注上游 `Plugin.js` 若补齐 `close` 阶段 drain 门禁即可进一步收薄。

---

### K5. 多端同步中枢 `VCPChatSyncHub`
- **核心能力**：托管桌面（Wire 1.4，含工具卡与 LoomApps 同步）与手机 `VCPMobile`（Wire 1.5 DTO 裁剪保护）的中央同步服务。
- **涉及官方文件**：仅 `server.js` 6 行（`/api/mobile-sync` 走独立同步 Token 鉴权放行）。
- **独立目录**：`Plugin/VCPChatSyncHub/`（与上游零冲突）。
- **回归验收命令**：
  ```powershell
  node --test tests/vcpChatSyncHub-*.test.js
  ```

---

### K6. `ServerProjectForge` 工程施工与 `AgentAssistant` 委托生命周期绑定
- **核心能力**：服务端 AST 符号施工、跨端 Catalog/Hub 同步、子代理派工绑定 Forge Todo（`ForgeDelegation v1`）与独立核验登记（`RecordDelegationReview`）。
- **涉及官方文件**：`Plugin/AgentAssistant/{AgentAssistant.js,flowlockProtocol.js,plugin-manifest.json,README.md}`
- **独立目录/支撑文件**：`Plugin/ServerProjectForge/`、`Plugin/AgentAssistant/{delegationStream.js,forgeLifecycle.js}`
- **回归验收命令**：
  ```powershell
  node --test tests/forgeDelegation*.test.cjs tests/serverProjectForgeBundleDelegation.test.js tests/agentAssistant*.test.js
  ```

---

### K7. `OneRing` 时间线保真、`SourcePrivacy`、`MemoryThinkingTray` 联动与记忆精排增强
- **核心能力**：
  - `OneRing` 活跃/非活跃请求保真、Claude 源隐私脱时间戳投影（`sourcePrivacyPolicy.js`）、`OneRingMemo` `disableThinking` 开关与会话头解析
  - `MemoryThinkingTray` 托盘与 `OneRingMemo` 声明联动
  - `RAGDiaryPlugin` / `LightMemo` 的 JEV `Noul` 独立概率精排模式（`modules/jevMemoryReranker.js`）与 `GroupPresentationOrder` 跨轮保序
- **涉及官方文件**：
  - `Plugin/OneRing/{OneRing.js,OneRingMemo.js,OneRingConfig.json,OneRingServerInferredTimeline.js,plugin-manifest.json}`
  - `Plugin/MemoryThinkingTray/MemoryThinkingTray.js`
  - `Plugin/RAGDiaryPlugin/{RAGDiaryPlugin.js,ContextBridge.js,RAGConfigManager.js,RerankService.js,TDBPlaceholderProcessor.js}`（含 `ContextBridge.retrieveDiary` 对 `warped_ann`/`degraded` 降级拒止与标签修正）
  - `Plugin/LightMemo/{LightMemo.js,nativeQuery.js,plugin-manifest.json}`
- **本地新增支撑文件**：`modules/sourcePrivacyPolicy.js`、`modules/memoryTrayMemoProvenance.js`、`modules/jevMemoryReranker.js`、`Plugin/RAGDiaryPlugin/GroupPresentationOrder.js`
- **回归验收命令**：
  ```powershell
  node --test tests/oneRing*.test.js Plugin/OneRing/tests/memo-session-header.test.js tests/memoryTrayOneRingMemo.test.js tests/ragGroupPresentationOrder*.test.js tests/ragJevNoulRerank.test.js tests/ragRefreshSystemBoundary.test.js
  ```

---

### K8. 服务端安全底线（`PowerShellExecutor` AST 门禁 + 敏感日志脱敏 + 优雅重启）
- **核心能力**：
  - `PowerShellExecutor` AST 静态安全审查与开发读白名单（`commandSecurity.js`、`inspect-command-ast.ps1`、`developmentReads.js`）
  - `VCPLog` 与 `pluginBridgeRegistry.js` 敏感键/验证码/密码脱敏
  - `ToolCallRecordQuery` 支持 `caller=all/*` 与精确 ID 跨署名回查
  - 进程外 7 闸门优雅重启 `scripts/restart-main.cjs` + `server.js` HTTP 连接 Drain 关机序
- **涉及官方文件**：
  - `Plugin/PowerShellExecutor/{PowerShellExecutor.js,plugin-manifest.json}`
  - `Plugin/VCPLog/VCPLog.js`、`modules/pluginBridgeRegistry.js`
  - `Plugin/ToolCallRecordQuery/{ToolCallRecordQuery.js,plugin-manifest.json}`、`config/tool-call-records.config.json`
  - `server.js`
- **回归验收命令**：
  ```powershell
  node --test tests/powerShell*.test.cjs tests/sensitiveLogRedaction.test.js tests/toolCallRecordQuery.test.js tests/serverGracefulShutdown.test.cjs tests/humanToolIpBlacklist.test.cjs
  ```

---

### K9. JEV 自有日用与桌面路由
- **核心能力**：`交班`（`flowlock_handoff`）、`重启后端`（`restart_main`）、`ScreenPilot`/`DesktopRemote` 桌面操控语义规划。
- **涉及官方文件**：`modules/jevToolCallExp.js`、`ToolConfigs/jev_tool_call_exp.json`、`TVStxt/JevToolCall.txt`
- **回归验收命令**：
  ```powershell
  node --test tests/jevDesktopIntegration.test.js tests/jevInstalledConfig.test.js
  ```

---

### K10. 运行期轻定制、Admin 面板增强与本地提示词体系
- **核心能力**：
  - `UsageMonitor` 配额聚合与 Admin 仪表盘无损 ENV 持久化（`modules/usageMonitor/`、`AdminPanel-Vue/`、`adminServer.js`、`scripts/ensure_admin_panel.js`）
  - `SoftContextBudget`（500k 软预警）、`OpenCodeGoSession`、`Sol` 固定 reasoning effort、`escapeAgyNul`
  - `RequestDiagnostics` 与 `CpuSampler`（默认关闭、按需启用）
  - `messageProcessor.js` 静态折叠前缀缓存保稳、`finalContextStore.js` 落盘快照
  - 团队 Agent 长期人格与工具契约（`Agent/*.txt`、`TVStxt/*.txt`）
- **回归验收命令**：
  ```powershell
  node --test tests/usage-monitor.test.js tests/adminPanelStartupSafety.test.js tests/softContextBudget.test.js tests/opencodeGoSession.test.js tests/diagnostics.test.js tests/localAgentPromptContracts.test.js
  ```

---

## 三、零冲突独立自研目录与低冲突官方插件小修

- **纯自研独立目录（与上游零冲突）**：
  - 活跃主力：`Plugin/ServerProjectForge/`、`Plugin/VCPChatSyncHub/`、`Plugin/GuanLan/`、`Plugin/SerpSearch/`、`Plugin/CodexNativeBridge/`
  - 低频/备用：`Plugin/GitOperator/`、`Plugin/DistributeFileOperator/`、`Plugin/TagFolder/`、`Plugin/CommandCodeBridge/`
- **低冲突官方插件小修（上游近 30 天改动 0～1 次）**：
  - `Plugin/BrowserSearch/BrowserSearch.js`（反爬挑战词扩展）
  - `Plugin/TavilySearch/TavilySearch.js`（结果长度截断防爆上下文）
  - `Plugin/VSearch/VSearch.js`（兼容 grounding/annotations 引证提取）
  - `Plugin/FlashDeepSearch/FlashDeepSearch.js`（NewAPI Grounding 适配）
  - `Plugin/ContextFoldingV2/ContextFoldingV2.js`（去除二次 dotenv 避免环境变量覆盖）
  - `Plugin/DailyNote/dailynote.js`（兼容 `args.Date`）
  - `Plugin/RAGDiaryPlugin/MetaThinkingManager.js`（default 空簇静默跳过）
  - `modules/browserRuntimeManager.js`（Chrome 版本择优）

---

## 四、可上捐官方 PR 候选表（合回上游 = 永久免维护）

| 优先级 | 能力项 | 涉及官方文件 | 现状备注 |
|---|---|---|---|
| P1 | 优雅关机 HTTP 连接 Drain（Phase 2/7，含 Node 22 `socket.closed` 竞态修复）与 `/v1/human/tool` 不触发 IP 封禁 | `server.js` | 通用稳定性修复，已补齐 5/5 单测验证 |
| P1 | `VCPLog` 与 `pluginBridgeRegistry` 敏感字段/密码脱敏 | `Plugin/VCPLog/VCPLog.js`, `modules/pluginBridgeRegistry.js` | 通用安全加固，已有单测 |
| P1 | `ToolCallRecordQuery` 支持 `caller=all/*` 与精确 ID 跨署名查询 | `Plugin/ToolCallRecordQuery/` | 通用排障增强，已有单测 |
| P2 | 热重载保护常驻 Service/HybridService 不被误杀 | `Plugin.js` | 独立 30 行逻辑，已有单测 |
| P2 | 双机多节点分布式路由 & 多提供者 Failover | `WebSocketServer.js`, `modules/distributedToolRouter.js`, `Plugin.js` | `distributedToolRouter.js` 已抽离完成，可按需提 PR |
| P3 | `streamHandler.js` 全请求统一 Keepalive（或评估回归官方三段式） | `modules/handlers/streamHandler.js` | 合并高频撞击点，需与上游统一方案 |

---

## 五、选择性上游同步记录（2026-12-08，`66e8d5af..b4afaaad`）

在保留 K1–K10 全部本地护栏前提下，于隔离 Worktree 选择性摘取上游新能力与稳定小修：

- **已接入核心能力**：
  1. **工具调用极简协议纠错**（`modules/vcpLoop/protocolCorrection.js`）：覆盖文本块冲突/畸变/缺失 `tool_name`/角色插件错位及原生 FC 整批被拒的内存态纠偏重试；保留本地 `maskNextPromptRegions`（K1）、`VCP_TOOL_BLOCK_INCOMPLETE` 未闭合契约与 `length` 截断不重发语义。
  2. **工具循环断点压缩（默认关闭）**（`modules/vcpLoop/breakpointCompaction*.js`、`docs/LOOP_CONTEXT_COMPACTION.md`）与 **Gemini 图片缓存保护网关**（`modules/geminiContextImages.js`）。
  3. **MemoryThread v1（V脉络后端 + `LightMemo(investigate)`）**（`modules/memoryThread*.js`、`routes/memoryThreads.js`、`modules/lightMemoInvestigation.js`、`ToolConfigs/memory_thread.json`）：路由挂载于 `/admin_api/memory/threads`，归档目录 `MemoryThreadArchive/` 已忽略入库。
  4. **JEV 工具调用审查（默认关闭）**（`modules/jevToolReview.js`、`routes/admin/config.js`、`ToolConfigs/jev_tool_review.json`、`AdminPanel-Vue` 审核视图）：先于人工规则运行、失败安全转人工。
  5. **实用小修**：`WeatherReporter` 迁至 `weatheralert/v1`、`UrlFetch` HTTP 解压/编码防乱码、`ImageFileServer` 媒体扩展名补齐、`RAGDiaryPlugin` 单本刷新与修饰符/标签监听修复、插件空配置回退全局 ENV 与 `configSchema` 分组、`ToolCallRecordQuery` 多 ID 批量（保留 K8 `caller=all/*`）、`DailyNoteManager` JEV 二次筛选与 `archive` 命令、`DailyNote` `preserveFileUrls`、`VCPTaskAssistant` 10 分钟超时及 `VideoGenerator` MiniMax-H3 适配。
- **明确排除的两项上游架构大改**（待上游稳定并经主人授权后再评估）：
  1. `LocalTrustVault` 本地信任库与鉴权物理深隔离（`17dad9cb` 系，上游文档明示中间态勿直接部署）。
  2. `Vexus` 冷热一体与 TDB 退役（`29ae7003` / `8bb2336e` / `bff8b913` 系）。
- **本机解耦适配（未来跟进上述大改时可直接回归官方）**：
  - `modules/memoryThreadBackend.js`：不引入冷热一体 Rust 二进制；当旧版 native `hydrateChunksByIds` 省略 `chunkOrdinal`/`revision` 时，从同一 `VectorStore/knowledge_base.sqlite`（WAL 模式）只读补齐 `chunks.chunk_index` 与 `files.checksum`（单测 `tests/memoryThreadSqliteBackfill.test.js`）。
  - `modules/jevToolReview.js`：解除 `./trustRuntime` 硬依赖，默认以 `process.env.Key` / `VCP_Key` / `JEV_API_KEY` 脱敏；`ToolConfigs/jev_tool_review.json` 初始为关闭且空规则，不含 `VCPSafe` 规则。
- **本轮新增回归验收命令**：
  ```powershell
  node --test tests/protocolCorrection.test.js tests/breakpointCompaction*.test.js tests/geminiContextImages.test.js tests/memoryThread*.test.js tests/jevToolReview.test.js tests/dailyNoteManager*.test.js tests/pluginEmptyConfigGlobalFallback.test.js tests/urlFetchDirectHttpDecoding.test.js tests/imageFileServerPathSecurity.test.js Plugin/WeatherReporter/weather-reporter.test.js
  ```

---

## 六、退役记录与现存非侵入说明

### 已退役（2026-12-07 获主人授权执行）

1. **`AICodeWorker` 魔改与 `WorkerPanel`（服务端 + 客户端同步退役）**
   - **原因**：代码施工主力已全面迁移至 `ServerProjectForge` + `ProjectForge`；`AICodeWorker` 自 2026-10-29 起零真实派单，黑匣子 62 条记录全为面板 `listJobs` 轮询；后台遗留 8 个 10 月僵尸进程及 15.32 GB 旧作业目录。
   - **备份位置**：`C:\VCP\Backups\aicodeworker-retirement-20261207\` + Git 永久归档标签 `archive/aicodeworker-workerpanel-20261207`。
   - **服务端处置**：`Plugin/AICodeWorker/` 还原为 `upstream/main` 官方原版；移除 `Plugin/AICodeWorkerMonitor/`；移除 `WebSocketServer.js` 中 4 处 `WorkerPanel` 钩子；摘除 7 个锁定 `vcp/aicw/*` worktree；清理 `Plugin/AICodeWorker/jobs/`（释放约 15.32 GB）。
   - **客户端处置（`D:\VCP\VCPChat`）**：同步移除 `WorkerPanelClient` / `AICodeWorkerStore` / `AICodeWorkerDrawer` / `AICodeWorkerTabView` / `preloads/api/workerPanel.js` / 2 份 CSS / 5 份专属测试，以及 `main.js`、`main.html`、`next-shell-controller.js`、`global-settings-manager.js`、`mainChatSettingsPresentationOwner.js` 中的连接与挂载入口（回滚标签 `backup/pre-workerpanel-retirement-20261207`）。

2. **`GravityStub`（引力上下文实验 + Embedding 溯源元数据链路）**
   - **原因**：`VCP_GRAVITY_ENABLED=false`，线上 `ServerLog` 累计 333 次 100% `skipped (anchor-cache-unavailable)`，2026-09-08 后停更；占 `RAGDiaryPlugin.js` 约 76% 定制代码，且是 `EmbeddingUtils.js`、`EmbeddingService.js`、`CacheManager.js`、`ContextBridge.js` 溯源差异的唯一消费者。
   - **处置（主人批准直接退役、不另做物理备份；Git 历史留有标签 `backup/pre-gravity-memov2-retirement-20261207`）**：
     - 移除 74 个受跟踪实验文件（5 份 docs、14 份 `modules/vcpLoop/*gravity*` 含 `safeGravityProjection.js`、31 份 `scripts/*gravity*`、19 份 `tests/gravity*.test.js`、5 份 Embedding 溯源测试）及磁盘 10 个 `.bak*` 与 5 处实验输出目录；
     - `EmbeddingUtils.js`、`Plugin/RAGDiaryPlugin/CacheManager.js`、`Plugin/RAGDiaryPlugin/EmbeddingService.js` 完整回归 `upstream/main`（与上游差异归零）；
     - 摘除 `Plugin/RAGDiaryPlugin/ContextBridge.js` 的 `getEmbeddingRecordFromCache`（保留 `RIVERMEMO_FALLBACK_DISALLOWED` 校验）、`RAGDiaryPlugin.js` 的 `onGravityVectors` 挂点及 `streamHandler.js` / `nonStreamHandler.js` 的 `gravityReceiver` 与 `safeGravityProjection` 挂点；清理 `config.env` 中 `VCP_GRAVITY_*` 三行。

3. **`OneRing MemoV2`（独立影子架构实验）**
   - **原因**：独立影子实现，生产 V1 链路（`OneRing.js` / `OneRingMemo.js`）零引用，2026-08 后停更。
   - **处置（主人批准直接退役、不另做物理备份）**：移除 26 个受跟踪文件（`Plugin/OneRing/lib/*`、`OneRingMemoV2.js`、`README-MEMO-V2.md`、`scripts/memo-v2*`、`tests/memo-v2*`）及磁盘残留 `Plugin/OneRing/{memo-v2,_migration_backups,tmp}`；生产 V1 数据目录 `Plugin/OneRing/{memo,data}` 完整不动。

4. **6 个误提交副本/临时脚本与行尾假噪声清零**
   - 移除 `modules/vcpLoop/gravityStub(1).js`、`scripts/gravity-task-residual-check-20260908(1).cjs`、`Plugin/CodexNativeBridge/bridgeServer(1).js`、`_wire15_verify.js`、`inspect_onering_weiming.js`、`test_exec_deepseek.js`。
   - 补齐 `Plugin/ContextFoldingV2/config.env.example` 行尾对齐上游，服务端非日记目录的纯行尾假 diff 已清零（0 文件）。

### 现存非侵入说明（不改写磁盘日记）
- **`dailynote/希夷星池簇/`（716 个官方元思考 V3 星卡）**：磁盘文件与 `upstream/main` 逐字节一致（716/716），仅因历史未入索引表现为删除噪声；已按现盘原样补入索引对齐上游（零磁盘改写）。
- **`dailynote/` 42 份官方示例/元思考簇文件**：仅含本地追加的 `Tag:` 行且上游近 60 天零冲突；为避免触发知识库重算及丢失元思考标签，保持原样不改写。

---

## 七、标准隔离 Worktree 同步 SOP

```powershell
# 1. 只读体检（不改主库）
git fetch upstream
git log --oneline upstream/main@{1}..upstream/main --stat

# 2. 在隔离 worktree 拉出同步分支
git worktree add C:\VCP\ForgeProjects\toolbox-sync-YYYYMMDD -b work/sync-YYYYMMDD personal/main
Set-Location C:\VCP\ForgeProjects\toolbox-sync-YYYYMMDD

# 3. 合并上游（启用忽略行尾差异）
git merge --no-edit -X ignore-space-at-eol upstream/main

# 4. 冲突处置原则：
#    - Agent/* / TVStxt/* / ToolConfigs/* -> 本地优先
#    - package-lock.json -> 取官方版后 npm install
#    - 核心热点文件 -> 按本账本 K1-K10 核对，严禁丢弃已登记护栏

# 5. 跑通本账本 K1-K10 回归后快进合并回 personal/main，再通过 restart-main.cjs 优雅重启
```