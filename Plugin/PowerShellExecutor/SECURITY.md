# ServerPowerShellExecutor：AST 安全检查（v1.2.1）

## 目的与实现
纠正全文关键词误报，不修改部署中的 `config.env`。
固定的 `inspect-command-ast.ps1` 通过 stdin 接收 JSON，调用 PowerShell 原生 Parser，
返回命令身份、位置及少量标志；绝不执行输入源码。`commandSecurity.js` 按事实决定策略。
使用与执行阶段相同的 Shell，`-NoProfile`；一次解析整个 command/command1..N 批次。
检查早于执行和验证码比较，任一禁止项阻止整批执行。

## 决策与授权
- `allow`：未命中本检查器已覆盖的限制，不代表任意副作用都已审计。执行器不要求验证码，忽略多传的 `tool_password` 或 `requireAdmin`；过期或错误的值不阻断执行。
- `auth-required`：命中授权配置；仍需正确验证码，不是 Windows 权限提升。
- `forbidden`：命中禁止配置；验证码不可覆盖。
- `review-required`：不能可靠检查或检测到间接执行（如 Start-Process、动态求值、外部脚本等）；需要管理员验证码授权后方可执行（canAuthorize=true）。未提供或验证码错误时拒绝执行。
  这是一种高级审查机制，允许在提供 tool_password 时作为终审通行证放行。
  禁止项（forbidden）依然不可覆盖。

Windows 原生只读命令：`sc.exe query <服务名>`、`sc.exe queryex <服务名>`、`sc.exe getdisplayname <服务名>` 分别查本机服务状态、扩展状态和显示名称；另支持 `curl.exe --version`、`curl.exe --help`、`reg.exe /?`、`schtasks.exe /?`。服务名须为字面值，以 ASCII 字母、数字或下划线开头，其后可含点和连字符。执行器从系统目录调用固定程序，只传核对过的参数；curl 跳过用户配置，不接受 URL。以上形式可分别前台使用，也可用 `command1` … `command8` 合为一批，前提是每一项都是上述原生读操作或下列已登记的普通只读查询：`Get-Date`（可选 `-Format o`、`s`、`yyyy-MM-dd`）、`Get-Process -Id <正整数>`、`Get-Process -Name <字面进程名>`、`Get-Service -Name <字面服务名>`。后两项不接受通配符。普通查询单独使用时仍走原有策略；这里放宽的是它们与原生读操作同批时的判断。先检查整批再执行；不自动拆分含修改操作的批次。管道、远程、后台、任意参数不在此例外内，显式禁止、显式授权和解析异常均优先。`net.exe help` 没有覆盖部署中的 `net` 授权规则。以下 HTTP 只读探针仍须单独调用。
开发读操作由执行器代码判定，不依赖 Agent 提示词。`Invoke-RestMethod -Uri http://127.0.0.1:8799/health` 是已登记的本机 Bridge 接入状态查询（不是上游模型健康检查）。前台单独调用时，插件直接做固定的 HTTP GET，不执行提交的 Shell、转发任意 headers 或跟随重定向。成功只返回 `ok`、`scope` 两个字段，不是完整 `/health` 报告。若部署要求 Bridge bearer，可由管理员为执行器独立配置专用的 `VCP_BRIDGE_HEALTH_TOKEN`，仅在命令明确带 `-Headers @{Authorization=("Bearer " + $env:VCP_BRIDGE_HEALTH_TOKEN)}` 时使用。不要把真实值填进工具参数、提示词或日志。接口拒绝访问报 `PROBE_ACCESS_DENIED`，专用凭据未配置报 `PROBE_CREDENTIAL_MISSING`；两者均不应向用户索取 VCP 工具验证码。
这不是通用 HTTP 豁免。端口、路径、方法、调用方式不匹配，复合脚本、后台调用、调用方计算的 URL 或自定义 headers，仍按现有命令策略判断。显式授权、禁止策略与解析异常优先。修改受信端点或凭据绑定前应核对服务端路由；不以放宽授权解决接口自身的 401。

返回诊断包含 decision、rule、commandName、commandIndex（从0开始）、line、column、canAuthorize。
不返回参数全文、原脚本或解析器错误正文。待检脚本不通过命令行参数传输。
解析进程不继承 DECRYPTED_AUTH_CODE。

## 匹配语义与兼容性
- 匹配实际命令位置；普通字符串、注释、路径参数不是命令。
- 执行目标完整路径、模块限定名取命令身份，不把它们当数据路径删除。
- 同时检查原始别名和无配置 Shell 的解析目标。rm/del/rmdir 的禁止规则不会
  被 Remove-Item 的授权规则覆盖；Remove-Item 仍按其自身配置判定。
- 配置 format 时兼顾 Format-Volume；Format-Table/List/Wide 不视为磁盘格式化。
- 配置 restart 时涵盖 Restart-Computer/Restart-Service。
- 遍历嵌套脚本块及字符串中的可执行子表达式；即使脚本块未调用，也保守检查。
- 文件重定向 > / >> 分别按 Set-Content / Add-Content 配置处理；2>&1 不算文件写入。

行为变化：动态命令名、常见动态求值/调用、别名变更、模块导入、
外部 .ps1/.psm1、dot-source、嵌套 PowerShell/cmd、Start-Process 等需审查（review-required），
由管理员动态验证码 tool_password 统一授权。普通对象方法不是一律禁止；
已识别的 Invoke、ScriptBlock.Create 等求值入口均需要验证码授权。
禁止类指令（如磁盘格式化、强制删除等）依然严格拦截，任何验证码均不可覆盖。

## 故障边界
输入 JSON 上限512 KiB，解析输出上限2 MiB，单次解析超时10秒。
输入错误、解析进程失败、超时、输出异常均返回 review-required；未提供正确验证码时拒绝，不回退旧全文正则。
当前实现允许这些检查故障在提供正确 tool_password 后进入执行；这不是无条件拒绝策略。
“禁止项不可覆盖”仅指已被成功解析并识别为 forbidden 的命令；检查器失败不证明命令不含禁止项，授权者须独立审查准确命令及副作用。
额外成本是每次工具请求启动一个只解析的 PowerShell 进程。

这不是 OS 沙箱、程序白名单或全语言安全分析器：
不会审计 node/python 等外部运行时的脚本内容，不完整模拟 .NET 方法、反射、
自定义运行时命令解析或所有系统写入。授权对象和副作用仍需调用者审核。
本次只修改服务端插件，不同步修改客户端同名执行器。

## 执行生命周期、句柄隔离与超时边界
- **blocking 模式输入与非交互隔离**：调用 Shell 时固定使用 `stdio: ['ignore', 'pipe', 'pipe']` 并附加 `-NonInteractive`，避免读取标准输入的子进程无限等待 `stdin` EOF。
- **管道句柄继承泄露收口（`detachedStdioHeld`）**：在 Windows 上，若后台或常驻孙进程继承了 `PowerShellExecutor ↔ pwsh` 的 `stdout`/`stderr` 写端句柄导致 `pwsh` 退出后管道无法自然 EOF，插件在 `child.once('exit')` 后最多等待 `PIPE_DRAIN_TIMEOUT_MS`（`1500ms`）排空缓冲区；到期仍未 EOF 时主动销毁管道流、`unref` 子进程、清理临时脚本并返回已捕获输出与真实退出码，同时在响应中设置 `result.notice` 并在文本顶部附带 `> [!WARNING]` 提示（`stderr` 记录一条诊断日志）。极端 CPU 饥饿场景下若 `pwsh` 退出后仍有未消费完的超大输出超过 `1500ms`，排空窗口也会提前截断并给出该告警。
- **background 模式隔离**：通过 `Tee-Object` 落盘轮询，`spawn` 使用 `stdio: 'ignore'`，避免未消费管道阻塞输出或被孙进程继承句柄锁死插件事件循环；轮询结束或异常时执行流销毁、`unref` 与临时日志清理。
- **内外超时余量与 `EXECUTION_TIMEOUT`**：blocking 模式内部默认超时为 `570000ms`（较 `plugin-manifest.json` 的 `600000ms` 预留 `30s` 余量），支持通过环境变量 `VCP_PS_BLOCKING_TIMEOUT_MS` 向下调整（仅接受纯十进制整数，下限 `1000ms`，上限锁定 `570000ms`）。触发内部超时时，插件主动强杀进程树、销毁流并清理临时 `.ps1` 脚本，返回脱敏诊断码 `EXECUTION_TIMEOUT` 及仅含白名单安全整数字段的 `execution: { timeoutMs, stdoutBytes, stderrBytes }`；不回泄原始命令、参数、脚本正文或标准输出内容。

## 验收方式
仓库根目录运行：
    node --test --test-reporter=spec tests/powerShellSecurityAst.test.cjs tests/powerShellSecurityGate.test.cjs tests/powerShellDevelopmentReads.test.cjs tests/powerShellExecutorLifecycle.test.cjs

AST 测试覆盖本机 PS7 与 PS5.1，危险样本仅作为解析数据。
入口门禁测试使用 VM 和模拟 fs/process/spawn，不使用真实验证码，不执行危险样本。
生命周期测试使用 VM 与隔离临时目录 E2E，覆盖常驻孙进程句柄泄露、background 模式、`stdin` 立即 EOF 及真实阻塞超时清理与 `EXECUTION_TIMEOUT` 脱敏。
现场烟测仅使用输出文字、显示命令等无害操作；不重放旧 Flash 脚本。

## 部署和恢复
PowerShellExecutor 是每次启动 node 入口的 stdio 插件，入口源码在下一次调用时读取。
清单展示信息是否重新加载取决于插件管理器；不为刷新版本展示自动重启服务器。
本次修改前备份位于 `tmp/powershell-ast-20260915/`。
恢复入口和清单前先比对当前变更，避免覆盖后续工作；不要删除唯一备份。