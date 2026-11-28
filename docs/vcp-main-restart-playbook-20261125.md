# vcp-main 优雅重启与工作接续 · 实测 Playbook

> 验收来源：2026-11-25 14:44:13 真实执行的 SyncHub 孤儿割接。
> 脚本本体：`C:/VCP/ClaudeBridge/operations/synchub-orphan-cutover-20261125/`
> （`before.json` 基线 + `probe.ps1` 探针 + `cutover.cjs` 执行器）
> 结果：`status=success` / `code=SINGLE_INSTANCE_AND_PORTS_READY`，8860 → 6220。

---

## 1. 平台语义（Windows + PM2 6.0.14，已实证）

| 通道 | 实际行为 | 退出码 | Shutdown Phase |
|---|---|---|---|
| `pm2 stop` / `restart` / `delete` | libuv 将 `SIGINT`/`SIGTERM` 退化为 `TerminateProcess(handle, 1)` | **恒为 1** | **零** |
| `POST /admin_api/server/restart` | `gracefulShutdown(1,'admin_restart')` → 10 Phase → `process.exit(1)` → PM2 autorestart | 1 | **全部 10 个** |

证据：`pm2.log` 中 `vcp-main` 共 243 次退出，直方图 `{"1":233,"4294967295":10}`，
**`code 0` 出现 0 次**；而 `process.on('SIGINT', () => gracefulShutdown(0,...))` 走完必然 `exit(0)`。
`SIGKILL / still alive after` 命中 0 次（强杀是瞬时的，PM2 无需升级手段）。

> ⚠️ **两条通道共用退出码 1**，退出码**不能**用于区分「优雅退出」与「被强杀」。
> 唯一可靠区分：`DebugLog/ServerLog.txt` 中是否存在 `[Server][ShutdownTrace] Phase N/10`。

**结论：要让插件清理、SQLite checkpoint、WS drain、日志 flush 真正执行，只有应用内端点这一条路。**

---

## 2. 实测时序（2026-11-25，`activeRequests=0`）

```
14:44:16.000  taskkill 孤儿
14:44:19.576  端口释放确认（processGone + free5975 + free3100）
14:44:19.581  POST /admin_api/server/restart → 202
14:44:19      Phase 3/10 drain result=true remaining=0
14:44:19      Phase 4..7/10（abort skipped / SHUTTING_DOWN / taskScheduler / WebSocket）
14:44:21      Phase 8/10 pluginManager.shutdownAllPlugins done     ← 优雅停机共约 2 秒
14:44:21      Phase 9/10 tdbKnowledge + knowledgeBase done
14:44:21.425  新实例 pid=6220 启动
14:44:37      DailyNoteSearcher sidecar 重建（ppid=6220）
14:44:44      6005 就绪，lifecycle HTTP 200
14:45:05      5975 WS 绑定成功（ws://0.0.0.0:5975）
```

关键数字：

- **gracefulShutdown 耗时约 2 秒**（历史另一次 `admin_restart` 为 7 秒），
  远低于 `vcp-main` 的 `kill_timeout = 15000ms`。
- **HTTP 不可用窗口约 25 秒**；**同步完全恢复需 49 秒**。
- **5975 比 6005 晚约 21 秒**，因为 `Plugin/VCPChatSyncHub/index.js` 启动顺序为
  `initDb → reconcileLocalFiles`（全量扫 `history.json`）`→ startWsServer`。

### 时序硬约束

1. 触发前必须把 `activeRequestCount` 压到 **0**。
   否则 Phase 3 会等 `waitForActiveRequestsToDrain(30000)`，而 PM2 在第 15 秒强杀 —— 结构性不可能走完。
2. drain 等待**必须在进程外**完成。在同一请求链里自等会被自身请求永久锁死（历史教训）。
3. 验收轮询窗口 **≥180 秒**，且不能只等 HTTP 200 就收口，必须等到 WS 端口归属正确。

---

## 3. 八道前置闸门（任一不过 → 写失败码 → 自删任务 → 不重试）

1. **单次不可重入**：`result.json` 或 `executed.marker` 存在即拒绝；marker 以 `{flag:'wx'}` 独占创建。
2. **目标身份指纹**：`name` + `ppid` + `CreationDate` 前缀三者全等。
   —— 防 PID 重用误杀。本次实测 `2026-11-19T18:57:47.0993930` 逐位吻合。
3. **脱管三册确认**（仅清理孤儿时）：目标须同时不在
   `pm2 jlist` / `dump.pm2` / `.pm2/pids/*.pid`。出现在任一名册即拒绝硬杀。
4. **端口基线**：`6005 → 当前 main`，其余端口归属与 `before.json` 完全一致。
5. **主进程身份**：`pm2 jlist` 中 `vcp-main` 的 pid 等于基线、`status=online`、
   **`autorestart === true`**（为 false 时优雅退出不会被拉起 → 服务直接消失）。
6. **非目标进程零漂移**：`vcp-admin` / `codex-bridge` / `forge-hub` /
   `antigravity-*` / `commandcode-bridge` 的 pid 全部与基线一致。
7. **无在途托管浏览器**：无 `chrome-for-testing` / `managed-profile` 进程
   （主进程退出后会变孤儿并占住 DevTools 端口）。
8. **drain 闸门**：`lifecycle.state === 'RUNNING'` 且 `activeRequestCount === 0`，
   最多轮询 60 秒；超时报 `REQUESTS_ACTIVE_ABORTED` 主动放弃。

### 鉴权纪律（`server.js` adminAuth 实读）

- `/admin_api/server/lifecycle` **不在** `readOnlyDashboardPaths` 白名单，必须带 **HTTP Basic**
  （来源 `config.env` 的 `AdminUsername` / `AdminPassword`，实测无引号无首尾空格）。
- `isActiveLoginAttempt = !!credentials` —— **带错凭据的重试会累计 `loginAttempts` 并把 IP 写入
  `tempBlocks`**，之后连管理面板都进不去。
- 因此：**401 → 立即 `CREDENTIAL_INVALID` 退出；429 → 立即 `IP_BLOCKED` 退出。绝不重试。**
- 未配置凭据时端点返回 **503**（而非 401），需与鉴权失败区分。

---

## 4. 成功判据（服务与进程映射六点 + 两项佐证）

必须全部成立：

1. `pid` 变化 **且** `pm_uptime` 前推（基线必须在动作**之前**记录）。
2. **每个业务端口的 `OwningPid` 等于新 pid**：本例 `6005` / `5975` / `3100`。
   —— `pm2 list` 全 online **不等于**端口归属正确。本次割接前的 6 天就是反例。
3. `pm_cwd === C:\VCP\VCPToolBox` 且 `pm_exec_path` 以 `server.js` 结尾。
4. `lifecycle.state === 'RUNNING'`（应用层自述，区别于 OS 层活着）。
5. 非目标进程 pid 全部未变。
6. sidecar 无孤儿：不存在 `ppid !== 新 pid` 的 `DailyNoteSearcher` / `projectforge_indexer`。

佐证（不可作唯一判据）：

- `restart_time` 递增（本次 0 → 1）。注意 `pm2 delete` + `start` 会把它**重置为 0**。
- SQLite WAL 发生 checkpoint（本次 `4,136,512 → 2,006,472` 字节），证明 `closeDb()` 被真正调用。

### 明确不可用的判据

| 判据 | 为什么不可用 |
|---|---|
| 退出码 | 优雅退出与强杀都是 `1` |
| `pm2 list` 全 online | 脱管孤儿照样占着端口；PM2 不认它 |
| 文件/日志 `LastWriteTime` | 大文件持续追加时 Windows 元数据缓存会滞后。实测 `vcp-main-out.log` 4 秒增长 11.6 MB 而 mtime 未动；反之也出现过 mtime 更新但体积 delta=0。**只能用体积差或 `fs.statSync` 实时比对** |
| 看不到 `Phase 10/10` 与 `Final` | Phase 10 本身就是关闭日志写入流，之后的输出进不去 `ServerLog.txt`。**预期行为，不是失败** |
| `vcp-main-out.log` | 已被聊天正文污染（1.76 GB），且已停止增长。真相源是 `DebugLog/ServerLog.txt`，按日归档于 `DebugLog/archive/<日期>/ServerLog/00N.txt` |

---

## 5. 与 Agent + JEV 的接续形态

```
[本轮对话内 · 流内安全]
  ① 只读预检 + 落盘 before.json 基线
  ② 落盘执行器（参数化后为常驻脚本，无需每次重写）
  ③ 注册一次性 schtasks（T+N，建议 N ≥ 300 秒）
  ④ JEV `交班` 挂 Flowlock 唤醒（T_wake > T_restart + 90 秒）
  ⑤ 正常收口 type:'end'   ← 必须！断流不认领

[T+N · 进程外]
  八道闸门 → marker 独占 → 动作 → POST restart(202，永不重投)
  → 六点验收轮询 → 写 result.json → schtasks 自删

[T_wake]
  Flowlock 唤醒 → 读 result.json → 独立复核 → 汇报
```

### 为什么必须进程外触发

Agent 在流内重启承载自身 SSE 的 `vcp-main` → undici `TypeError: terminated`
→ `chatHandlers.js` 包成 `VCP流读取错误: terminated`；
而 `Flowlockmodules/flowlock.js:341` 仅在 `type !== 'error' && !isUpstreamError` 时才
`claimAndHandoffPendingTopic` —— **断流不认领，请求留 pending，接续直接失败**。

### 其他接续纪律

- **单 pending 硬门禁**：`flowlock.js:317` 当 `requests.length !== 1` 时整体 `CONFLICT` 放弃。
  不要「多挂两个保险」。
- 等待期间需保持 VCPChat 客户端运行（定时器在客户端侧，这正是它能跨 `vcp-main` 重启的原因）。
  可跨后端重启，**不保证**跨客户端退出 / 重载 / 关机。
- 它是定时唤醒，**不是**服务就绪检测。醒来后必须先核验健康与结果，不得重复已完成的写操作。

---

## 6. 禁忌清单

- ❌ 用 `pm2 restart / stop / delete` 做「优雅」重启（Windows 下等于硬杀，零 Phase）。
- ❌ 对 `POST /admin_api/server/restart` 做任何重投（非 202 时写 `trigger-unknown.json` 后停止）。
- ❌ 对 lifecycle 鉴权失败（401/429）做重试。
- ❌ 删除或移动 `sync_state.db` / `-wal` / `-shm`（WAL 本身崩溃安全，下次打开自动恢复）。
- ❌ 在同一请求链内等待 `activeRequestCount` 归零。
- ❌ 在同一轮用 `VCPSleep` 等待承载当前对话的 `vcp-main` 重启。
- ❌ 对出现在任一 PM2 名册中的进程执行硬杀。
- ❌ 跳过身份指纹复核直接按 pid 杀（PID 会被重用）。
- ❌ 忘记自删计划任务（本机曾累积 59 个 `VCP-*` 残留，历次实现无一自删成功）。

---

## 7. 历史故障归档：本次被清除的孤儿是怎么产生的

```
2026-11-19T18:57:46  Stopping app:vcp-main id:0
2026-11-19T18:57:47  starting in -fork mode-   ← fork A 诞生 = pid 10672
2026-11-19T18:57:47  online                     ← A 上线
2026-11-19T18:57:47  exited with code [1] via signal [SIGINT]   ← 旧进程退出事件迟到
2026-11-19T18:57:47  starting in -fork mode-   ← PM2 误判 A 已死，又 fork 一个 B
2026-11-19T18:57:47  online                     ← PM2 从此只认 B
```

**PM2 事件错序竞态**：旧进程的退出回调晚于新 fork 上线，PM2 把它记到新 fork 头上，
于是再 fork 一个，第一个（10672）就此从三份名册中消失。

它随后持有 `5975`（VCPChatSyncHub）与 `3100`（VCPBridgeServer）达 6 天。
后果：

- 每个新 `vcp-main` 的 SyncHub 绑定必然 `EADDRINUSE`
  （11-19 22:14 / 11-20 15:14 / 11-24 14:43 / 16:07 / 17:15 五次复现）；
- `startWsServer` 的 EADDRINUSE 走 `wss.on('error')` 异步回调，**无任何重试**，
  但 `initDb` + `reconcileLocalFiles` 已先执行完 —— 于是形成
  **两个 watcher 并行 ingest 同一批 `history.json`**，这是 `SQLITE_BUSY` 的结构性来源。

> 注：SyncHub 的 `shutdown()` 链路本身是**完整正确**的
> （`index.js:926 stopWsServer()` → `transport/websocket.js:329` terminate 全部 client → `wss.close()` → 置空）。
> 本例并非代码缺陷，而是**脱管后从未收到任何终止信号**。
> 调查中曾因截断读取误判为「漏关 wss」，已更正。

### 防复发建议（未实施，待裁决）

- 启动期脱管检测：绑定 `MobileSyncPort` 失败时，比对端口 OwningPid 是否存在于 PM2 名册，
  命中脱管则输出显式告警而非静默异步回调。
- 避免使用 `pm2 delete` + `pm2 start` 组合换版（这是竞态高发路径），优先走应用内端点。---

## 8. 第二次实战（2026-11-25 17:17:28）：重启成功但脚本自判失败

常驻脚本 `scripts/restart-main.cjs` 的首次真实执行。**重启动作成功，脚本结论错误。**

### 8.1 实测数据

```
17:17:28.770  execute 开始
17:17:29.342  闸门 1 目标实例核对通过 pid=6220 autorestart=true
17:17:30.889  闸门 2 端口归属核对通过 [3100,5975,6005] -> 6220
17:17:30.890  闸门 3 无脱管端口占用
17:17:30.890  闸门 4 其他服务未漂移（6 项）
17:17:30.891  闸门 5 无在途托管浏览器
17:17:30.892  闸门 6 子进程归属干净（按名核 1 个）
17:17:30.905  闸门 7 排空通过 state=RUNNING activeRequestCount=0
17:17:30.908  POST /admin_api/server/restart
17:17:30.911  → 202 accepted
17:17:30  Phase 6/7/8/9 全部执行（taskScheduler / webSocketServer /
          pluginManager.shutdownAllPlugins / tdbKnowledge / knowledgeBase）
17:17:31.508  新实例 pid=24852 上线（优雅停机约 1 秒）
17:17:37.101  *** FAIL UNEXPECTED_EXCEPTION ***
              TypeError: Cannot read properties of null (reading 'ppid')
              at restart-main.cjs:572  (arrify(p.byName).filter)
17:17:37.135  计划任务已自删
17:17:38      DailyNoteSearcher 重建 pid=23272 ppid=24852
17:18:03      WebSocket 同步总线已启动: ws://0.0.0.0:5975
```

独立复核（不采信脚本自报）八项全部通过：pid 6220→24852（restarts 1→2）；
`6005`/`5975`/`3100` 的 OwningPid 全为 24852；六个非目标服务 PID 零漂移；
`6006`→19260、`18765`→22772 未变；lifecycle `RUNNING`；sidecar 正确重建且无同名孤儿；
计划任务已自删；SQLite `db` 未变、`wal` 2266032→2121832 发生 checkpoint、`shm` 重建；
手机端 `5975` ESTABLISHED 重连至 24852。

### 8.2 两个教训

**教训一：观测阶段的异常不得等同于动作失败。**

崩溃发生在 `POST` 返回 202 之后的纯观测循环里。此刻重启已不可撤销地下发，
把观测故障写成 `status=failed` 属于**假阴性**——它会诱导下一个接手的人去
"重试"一个已经成功的操作。正确做法：验收循环单轮包 `try/catch`，
异常只记录并重试下一轮，由总时限统一裁决。

**教训二：被我自己判定为"不阻塞"的瑕疵，就是崩溃点。**

`--arm` 快照把探针自身的临时 `cmd.exe` 收进了 `childrenBefore`。
当时已识别为瑕疵，但判断为"本次安全"——结果它正是崩溃现场的组成条件。
**在自动化判据里，"看起来无害的噪声数据"没有安全余量。**

### 8.3 null 的生成机制：未查明

逐字复现探针的 `byName` 段，六种形态均**未能重现** null：

| 形态 | 结果 |
|---|---|
| 两名同查（均存在） | `length=2` `NULL=0` |
| 单名 | `length=1` `NULL=0`（无数组塌缩） |
| 零实例名 | `length=0` `NULL=0` |
| 缺席在前 + 存在在后 | `length=1` `NULL=0` |
| 存在在前 + 缺席在后 | `length=1` `NULL=0` |
| 崩溃时刻同形（sidecar 缺席、壳存在） | `length=1` `NULL=0` |
| 尾随逗号 | `length=1` `NULL=0` |

并已确认 PowerShell 在 `foreach` 阶段即跳过缺席名字，不会产生 null 条目。

> **机制记为"未查明"。** 它只出现在重启瞬时窗口内（旧 sidecar 已消失、
> 新 sidecar 未诞生的约 7 秒间隙）。要确证须再做一次真实重启，不在授权范围内。
> **不编造解释，不针对猜测成因做特判。**

### 8.4 三层加固（不依赖定因）

批次 `b1500` + `b1501`：

1. **`TRANSIENT_PROCESS_NAMES` 黑名单**：从 `childNames` 剔除
   `cmd.exe` / `conhost.exe` / `powershell.exe` / `pwsh.exe` / `node.exe` /
   `WmiPrvSE.exe` / `schtasks.exe` / `taskkill.exe`。
   **`node.exe` 必须排除**——`vcp-main` 自身即 `node.exe`，入列会把全机所有
   Node 进程都当成本实例 sidecar 判定。
2. **`sidecarRows()` 形状校验**：非 null、是对象、`ppid` 非空且为有限数，
   之后才允许读属性。对任何产生 null 的机制都有效。
3. **验收循环异常隔离**：单轮 `try/catch`，异常记录后 `continue`，
   由 240 秒时限裁决。

### 8.5 加固过程中自己引入又修掉的缺陷

`b1500` 的形状校验初版写作 `Number.isFinite(Number(row.ppid))`。
但 `Number(null) === 0`、`Number('') === 0`，两者都能通过 `isFinite` ——
缺失的 `ppid` 被**伪装成 0**，而 `0` 永不等于新实例 pid，于是该条目被判为孤儿，
**一次健康的重启会被报成"存在孤儿 sidecar"**。

即：把假阴性换成了假阳性。`b1501` 显式排除 `null` / `undefined` / `''` 后修正。

12 格边界矩阵实测全过；`ppid` 为 `0` 字面量时**仍判为孤儿**是刻意保留——
真实 `ppid` 不会是 0，若探针真报 0 则确属异常，应当暴露而非静默丢弃。

> **纪律**：形状过滤必须连同边界值一起验证。只验"有没有崩"不够，
> 还要验"没崩的那些条目，判定结果对不对"。

### 8.6 当前验证状态（如实区分）

| 交付物 | 验证程度 |
|---|---|
| 重启动作本身（路径 A + 7 闸门 + 进程外触发 + 自删） | **已真实执行并八项复核通过** |
| `b1495` SyncHub 绑定状态与告警 | **已加载进运行实例**（进程创建 17:17:31 晚于文件 mtime 17:02:56），`5975` 绑定成功、无 `EADDRINUSE`。但**告警分支本身未被触发**（本次无冲突），其输出效果未经实证 |
| `b1500` / `b1501` 加固 | **仅逻辑测试**（12 格边界矩阵 + 结构配平 + 语法）。**未经真实重启检验**，下一次真实重启才是它的验收 |
| 日志清理 | 已完成，`.pm2/logs` 2.124 GB → 8.2 MB |

### 8.7 补充禁忌

- ❌ 把任何"临时壳进程"纳入 sidecar 归属判据。
- ❌ 在 `POST` 已返回 202 之后，因观测异常而判定重启失败。
- ❌ 用 `Number.isFinite(Number(x))` 单独校验必填数值字段（`null`/`''` 会被当成 0）。
- ❌ 对自动化判据中的噪声数据判断"本次无害"而放过。