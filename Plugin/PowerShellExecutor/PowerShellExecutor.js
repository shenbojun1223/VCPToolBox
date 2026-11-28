const { spawn, execSync, execFile } = require('child_process');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const fs = require('fs');
const fsPromises = require('fs').promises;
const os = require('os');
const { checkCommands } = require('./commandSecurity');
const developmentReads = require('./developmentReads');
require('dotenv').config({ path: path.join(__dirname, 'config.env') });

// --- Shell 检测（PS7 优先） ---
// 与前端 PowerShellExecutor v1.1.0 保持一致的检测逻辑
// 检测顺序：Program Files 标准路径 → where.exe PATH 查找 → 回退 powershell.exe
let resolvedShell = 'powershell.exe';

if (os.platform() === 'win32') {
    const pwshPath = path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
    if (fs.existsSync(pwshPath)) {
        resolvedShell = pwshPath;
    } else {
        // 二级回退：尝试 where.exe 查找 PATH 中的 pwsh
        // 注意：winget/MSIX 安装的 PS7 位于 WindowsApps（AppExecution Alias），
        // 该路径下的 pwsh.exe 是特殊占位文件，fs.existsSync 可能返回 false，
        // 但 where.exe 能正确找到它且可直接 spawn。因此直接信任 where 结果。
        try {
            const whereResult = execSync('where.exe pwsh', { windowsHide: true, encoding: 'utf8', timeout: 5000 }).trim();
            const firstLine = whereResult.split(/\r?\n/)[0].trim();
            if (firstLine) {
                resolvedShell = firstLine;
            }
        } catch (e) {
            // where.exe 失败（pwsh 不在 PATH 中），保持 powershell.exe 回退
        }
    }
}

console.error(`[ServerPowerShellExecutor] Using shell: ${resolvedShell}`);

// --- 配置加载 ---
const defaultConfig = {
    returnMode: 'delta',
    forbiddenCommands: [],
    authRequiredCommands: []
};

try {
    const configPath = path.join(__dirname, 'config.env');
    if (fs.existsSync(configPath)) {
        const configContent = fs.readFileSync(configPath, 'utf-8');

        const returnModeMatch = configContent.match(/^POWERSHELL_RETURN_MODE\s*=\s*(delta|full)/m);
        if (returnModeMatch) {
            defaultConfig.returnMode = returnModeMatch[1];
        }

        const forbiddenMatch = configContent.match(/^FORBIDDEN_COMMANDS\s*=\s*(.*)/m);
        if (forbiddenMatch && forbiddenMatch[1]) {
            defaultConfig.forbiddenCommands = forbiddenMatch[1].split(',').map(c => c.trim().toLowerCase()).filter(c => c);
        }

        const authRequiredMatch = configContent.match(/^AUTH_REQUIRED_COMMANDS\s*=\s*(.*)/m);
        if (authRequiredMatch && authRequiredMatch[1]) {
            defaultConfig.authRequiredCommands = authRequiredMatch[1].split(',').map(c => c.trim().toLowerCase()).filter(c => c);
        }
    }
} catch (error) {
    console.error('[ServerPowerShellExecutor] Error reading config.env:', error);
}

// --- AST safety gate: inspect source as data, never execute it during inspection. ---
function securityError(message, security, code) {
    const error = new Error(message);
    error.security = security;
    error.diagnosticCode = code;
    return error;
}

// Only fixed messages and bounded metadata cross the error channel.
// Never serialize raw execution errors, arguments, environment or credentials.
function failureDiagnostic(error, stage) {
    const messages = {
        COMMAND_FORBIDDEN: '命令命中禁止策略；验证码不可覆盖。',
        AUTH_REQUIRED: '需要验证码，但插件未收到有效的授权参数。',
        AUTH_UNAVAILABLE: '插件未获得宿主提供的验证码校验值。',
        AUTH_INVALID: '提交的验证码与宿主提供的校验值不匹配。',
        INPUT_INVALID: '请求格式或参数无效。',
        SECURITY_CHECK_FAILED: '安全检查发生异常，未进入命令执行。',
        PROBE_CREDENTIAL_MISSING: '本机健康接口要求的服务凭据未配置；这不是工具验证码。',
        PROBE_ACCESS_DENIED: '本机健康接口返回 HTTP 401 或 403；请核对接口自身的授权，不需要工具验证码。',
        PROBE_HTTP_ERROR: '本机健康接口返回非预期 HTTP 状态；没有跟随重定向。',
        EXECUTION_TIMEOUT: 'PowerShell 命令执行超时，插件已终止进程树并清理临时脚本。',
        EXECUTION_FAILED: '已通过当前请求的门禁检查，但执行或结果处理失败。'
    };
    const defaults = {
        input: 'INPUT_INVALID', validation: 'INPUT_INVALID',
        security: 'SECURITY_CHECK_FAILED', authorization: 'AUTH_UNAVAILABLE',
        execution: 'EXECUTION_FAILED'
    };
    const supplied = error && error.diagnosticCode;
    const code = Object.hasOwn(messages, supplied) ? supplied : (defaults[stage] || 'INPUT_INVALID');
    const diagnostic = { status: 'error', code, stage, error: `[${code}][${Object.hasOwn(defaults, stage) ? stage : 'input'}] ${messages[code]}` };
    const security = error && error.security;
    if (security) {
        diagnostic.security = {};
        if (['allow', 'auth-required', 'review-required', 'forbidden'].includes(security.decision)) {
            diagnostic.security.decision = security.decision;
        }
        if (typeof security.canAuthorize === 'boolean') {
            diagnostic.security.canAuthorize = security.canAuthorize;
        }
        for (const key of ['commandIndex', 'line', 'column']) {
            if (Number.isSafeInteger(security[key]) && security[key] >= 0) {
                diagnostic.security[key] = security[key];
            }
        }
    }
    const execution = error && error.execution;
    if (execution && code === 'EXECUTION_TIMEOUT') {
        const meta = {};
        for (const key of ['timeoutMs', 'stdoutBytes', 'stderrBytes']) {
            if (Number.isSafeInteger(execution[key]) && execution[key] >= 0) {
                meta[key] = execution[key];
            }
        }
        if (Object.keys(meta).length > 0) {
            diagnostic.execution = meta;
        }
    }
    return diagnostic;
}

// --- 回调函数 ---
function sendCallback(requestId, status, result) {
    const callbackBaseUrl = process.env.CALLBACK_BASE_URL || 'http://localhost:6005/plugin-callback';
    const pluginNameForCallback = process.env.PLUGIN_NAME_FOR_CALLBACK || 'PowerShellExecutor';

    if (!callbackBaseUrl) {
        console.error('错误: CALLBACK_BASE_URL 环境变量未设置。');
        return;
    }

    const callbackUrl = `${callbackBaseUrl}/${pluginNameForCallback}/${requestId}`;
    const payload = JSON.stringify({ requestId, status, result });
    const protocol = callbackBaseUrl.startsWith('https') ? require('https') : require('http');

    const options = {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
            'Authorization': `Bearer ${process.env.Key || ''}`
        }
    };

    const req = protocol.request(callbackUrl, options, (res) => {
        console.error(`回调响应状态 ${requestId}: ${res.statusCode}`);
    });
    req.on('error', (e) => {
        console.error(`回调请求错误 ${requestId}: ${e.message}`);
    });
    req.write(payload);
    req.end();
}

/**
 * 在 Windows 上强制终止进程树
 */
function forceKillProcessTree(pid) {
    try {
        execSync(`taskkill /F /T /PID ${pid}`, { windowsHide: true, stdio: 'ignore' });
    } catch (e) {
        // 进程可能已经退出
    }
}

// 低于 plugin-manifest.json 的 600000ms，留出 30s 余量由插件自身清理进程树与临时脚本
const DEFAULT_BLOCKING_TIMEOUT_MS = 570000;
const MIN_BLOCKING_TIMEOUT_MS = 1000;
// pwsh 退出后等待管道自然 flush/EOF 的最大窗口，防止常驻孙进程继承写端句柄导致 close 永不触发
const PIPE_DRAIN_TIMEOUT_MS = 1500;

function resolveBlockingTimeoutMs() {
    const raw = process.env && process.env.VCP_PS_BLOCKING_TIMEOUT_MS;
    if (typeof raw === 'string' && /^[0-9]+$/.test(raw.trim())) {
        const parsed = Number.parseInt(raw.trim(), 10);
        if (Number.isSafeInteger(parsed) && parsed >= MIN_BLOCKING_TIMEOUT_MS) {
            return Math.min(parsed, DEFAULT_BLOCKING_TIMEOUT_MS);
        }
    }
    return DEFAULT_BLOCKING_TIMEOUT_MS;
}

function destroyChildStreams(child) {
    if (!child) return;
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
        if (!stream) continue;
        try {
            if (typeof stream.removeAllListeners === 'function') {
                stream.removeAllListeners('data');
                stream.removeAllListeners('end');
                stream.removeAllListeners('close');
            }
            if (typeof stream.on === 'function') {
                stream.on('error', () => {});
            }
            if (typeof stream.destroy === 'function' && !stream.destroyed) {
                stream.destroy();
            }
        } catch {
            // 忽略流销毁异常
        }
    }
}

function unrefChild(child) {
    if (child && typeof child.unref === 'function') {
        try {
            child.unref();
        } catch {
            // 忽略 unref 异常
        }
    }
}

/**
 * 执行 PowerShell 命令
 * blocking 模式使用临时脚本文件（BOM 保护中文）
 * background 模式通过 Tee-Object 落盘轮询（stdio 置为 ignore 避免管道阻塞或句柄泄露）
 */
async function executePowerShellCommand(command, executionType = 'blocking', timeout = resolveBlockingTimeoutMs(), meta = null) {
    return new Promise((resolve, reject) => {
        const stdoutChunks = [];
        const stderrChunks = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let tempScriptPath = null;

        // 预置编码命令
        const fullCommand = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ${command}`;

        if (executionType === 'blocking') {
            // blocking 模式：写入带 BOM 的临时脚本文件执行，确保中文命令在 PS5.1 下也不乱码
            try {
                const tempScriptName = `vcp-server-ps-${crypto.randomUUID()}.ps1`;
                tempScriptPath = path.join(os.tmpdir(), tempScriptName);
                // UTF-8 BOM 前缀保护中文（与前端 v1.1.0 一致）
                fs.writeFileSync(tempScriptPath, `\ufeff${fullCommand}`, 'utf8');
            } catch (e) {
                return reject(new Error(`无法创建临时脚本文件: ${e.message}`));
            }

            const child = spawn(resolvedShell, [
                '-NoProfile',
                '-NoLogo',
                '-NonInteractive',
                '-ExecutionPolicy', 'Bypass',
                '-File', tempScriptPath
            ], {
                windowsHide: true,
                timeout: 0,
                stdio: ['ignore', 'pipe', 'pipe'],
            });

            let settled = false;
            let processExited = false;
            let exitCode = null;
            let exitSignal = null;
            let stdoutEnded = !child.stdout;
            let stderrEnded = !child.stderr;
            let drainTimer = null;

            const finish = (code, signal, detachedStdioHeld) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                if (drainTimer) {
                    clearTimeout(drainTimer);
                    drainTimer = null;
                }
                if (detachedStdioHeld) {
                    if (meta && typeof meta === 'object') {
                        meta.detachedStdioHeld = true;
                    }
                    destroyChildStreams(child);
                    unrefChild(child);
                }
                cleanupTempScript(tempScriptPath);

                const stdout = Buffer.concat(stdoutChunks).toString('utf8');
                const stderr = Buffer.concat(stderrChunks).toString('utf8');

                if (code !== 0) {
                    let errorMessage = `PowerShell 命令执行失败，退出码为 ${code}${signal ? ` (信号: ${signal})` : ''}。`;
                    if (stderr) errorMessage += ` 错误输出: ${stderr}`;
                    if (stdout) errorMessage += ` 标准输出: ${stdout}`;
                    if (!stderr && !stdout) {
                        errorMessage += ` [诊断] 无输出。Shell: ${resolvedShell} | 临时脚本: ${tempScriptPath || 'N/A'}`;
                    }
                    reject(new Error(errorMessage));
                    return;
                }
                resolve(stdout);
            };

            const timeoutId = setTimeout(() => {
                if (settled) return;
                settled = true;
                if (drainTimer) {
                    clearTimeout(drainTimer);
                    drainTimer = null;
                }
                if (child.pid) {
                    forceKillProcessTree(child.pid);
                }
                destroyChildStreams(child);
                unrefChild(child);
                cleanupTempScript(tempScriptPath);
                const timeoutError = new Error(`命令在 ${timeout / 1000} 秒后超时。`);
                timeoutError.diagnosticCode = 'EXECUTION_TIMEOUT';
                timeoutError.execution = { timeoutMs: timeout, stdoutBytes, stderrBytes };
                reject(timeoutError);
            }, timeout);

            if (child.stdout) {
                child.stdout.on('data', (data) => {
                    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
                    stdoutChunks.push(chunk);
                    stdoutBytes += chunk.length;
                });
                child.stdout.once('end', () => {
                    stdoutEnded = true;
                    if (processExited && stdoutEnded && stderrEnded) {
                        finish(exitCode, exitSignal, false);
                    }
                });
                child.stdout.on('error', () => {});
            }

            if (child.stderr) {
                child.stderr.on('data', (data) => {
                    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
                    stderrChunks.push(chunk);
                    stderrBytes += chunk.length;
                });
                child.stderr.once('end', () => {
                    stderrEnded = true;
                    if (processExited && stdoutEnded && stderrEnded) {
                        finish(exitCode, exitSignal, false);
                    }
                });
                child.stderr.on('error', () => {});
            }

            child.once('close', (code, signal) => {
                finish(code, signal, false);
            });

            child.once('exit', (code, signal) => {
                processExited = true;
                exitCode = code;
                exitSignal = signal;
                clearTimeout(timeoutId);
                if (settled) return;
                if (stdoutEnded && stderrEnded) {
                    finish(code, signal, false);
                    return;
                }
                drainTimer = setTimeout(() => {
                    finish(exitCode, exitSignal, true);
                }, PIPE_DRAIN_TIMEOUT_MS);
            });

            child.on('error', (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                if (drainTimer) {
                    clearTimeout(drainTimer);
                    drainTimer = null;
                }
                destroyChildStreams(child);
                unrefChild(child);
                cleanupTempScript(tempScriptPath);
                reject(new Error(`启动PowerShell命令失败: ${err.message}`));
            });

        } else {
            // background 模式：stdio 置为 ignore，避免未消费管道满阻塞 Tee-Object 及孙进程继承句柄挂死事件循环
            const child = spawn(resolvedShell, ['-NoProfile', '-NoLogo', '-Command', fullCommand], {
                windowsHide: false,
                timeout: 0,
                stdio: 'ignore',
            });

            child.on('error', (err) => {
                reject(new Error(`启动后台PowerShell命令失败: ${err.message}`));
            });

            resolve(child);
        }
    });
}

/**
 * 清理临时脚本文件
 */
function cleanupTempScript(filePath) {
    if (filePath) {
        try {
            fs.unlinkSync(filePath);
        } catch {
            // 文件可能已被清理或不存在，忽略
        }
    }
}
// Only replace the generic review of known read operations. Inspect the entire batch first.
function planNativeReads(commands, result, mode) {
    const root = process.env.SystemRoot;
    if (os.platform() !== 'win32' || (mode && mode !== 'blocking') || !commands.length || commands.length > 8 ||
        typeof root !== 'string' || !/^[A-Za-z]:[\\/]/.test(root) || result.decision !== 'review-required' ||
        result.isForbidden || !Array.isArray(result.diagnostics) || !result.diagnostics.length ||
        result.diagnostics.some(d => !d || !Number.isInteger(d.commandIndex) || d.commandIndex < 0 ||
            d.commandIndex >= commands.length || d.decision !== 'review-required' || d.rule !== 'INDIRECT_EXECUTION')) return null;
    const dir = path.win32.join(root, 'System32');
    const plans = [];
    for (const [index, text] of commands.entries()) {
        if (typeof text !== 'string' || text.length > 320 || /[\r\n]/.test(text)) return null;
        const ds = result.diagnostics.filter(d => d.commandIndex === index);
        if (!ds.length) {
            // Absence of a finding is not a read guarantee. Generate only known read operations.
            const time = /^Get-Date(?:[ \t]+-Format[ \t]+(o|s|yyyy-MM-dd))?$/i.exec(text);
            const named = /^Get-(Process|Service)[ \t]+-Name[ \t]+([A-Za-z0-9_][A-Za-z0-9_.-]{0,63})$/i.exec(text);
            const pid = /^Get-Process[ \t]+-Id[ \t]+([1-9][0-9]{0,9})$/i.exec(text);
            let fixed;
            if (time && time[0] === text) {
                const fmt = { o:'o', s:'s', 'yyyy-mm-dd':'yyyy-MM-dd' }[(time[1] || '').toLowerCase()];
                fixed = 'Microsoft.PowerShell.Utility\\Get-Date' + (fmt ? " -Format '" + fmt + "'" : '');
            } else if (named && named[0] === text) {
                const noun = named[1].toLowerCase() === 'process' ? 'Process' : 'Service';
                fixed = 'Microsoft.PowerShell.Management\\Get-' + noun + " -Name '" + named[2] + "'";
            } else if (pid && pid[0] === text && Number(pid[1]) <= 2147483647) {
                fixed = 'Microsoft.PowerShell.Management\\Get-Process -Id ' + Number(pid[1]);
            } else return null;
            plans.push({file: path.win32.join(dir, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), cwd: dir,
                argv: ['-NoLogo','-NoProfile','-NonInteractive','-Command',
                    "$ErrorActionPreference='Stop'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; " + fixed]});
            continue;
        }
        if (ds.length !== 1) return null;
        let name, argv;
        const sc = /^sc\.exe[ \t]+(query|queryex|getdisplayname)[ \t]+([a-z0-9_][a-z0-9_.-]{0,255})$/i.exec(text);
        if (sc && sc[0] === text) {
            name = 'sc'; argv = [sc[1].toLowerCase(), sc[2]];
        } else {
            const utility = /^(curl\.exe)[ \t]+(--version|--help)$|^(reg\.exe|schtasks\.exe)[ \t]+(\/\?)$/i.exec(text);
            if (!utility || utility[0] !== text) return null;
            name = (utility[1] || utility[3]).slice(0, -4).toLowerCase();
            // Never load curl's user config, accept a URL, or contact a server.
            argv = name === 'curl' ? ['--disable', utility[2].toLowerCase()] : ['/?'];
        }
        if (ds[0].commandName !== name) return null;
        plans.push({ file: path.win32.join(dir, name + '.exe'), cwd: dir, argv });
    }
    return plans;
}

function runNativeRead(plan) {
    return new Promise((resolve, reject) => {
        execFile(plan.file, plan.argv, {
            cwd: plan.cwd, shell: false, windowsHide: true, timeout: 10000, maxBuffer: 65536,
            env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8'
        }, (error, stdout) => error ? reject(error) : resolve(stdout));
    });
}
async function main() {
    let input = '';
    process.stdin.on('data', (chunk) => {
        input += chunk;
    });

    process.stdin.on('end', async () => {
        let stage = 'input';
        try {
            const args = JSON.parse(input);

            // 支持 command, command1, command2... 串行执行
            const commands = [];
            if (args.command) {
                commands.push(args.command);
            }
            let i = 1;
            while (args[`command${i}`]) {
                commands.push(args[`command${i}`]);
                i++;
            }

            // Inspect the entire batch BEFORE execution or credential comparison.
            stage = 'security';
            const securityResult = checkCommands(
                commands,
                defaultConfig.forbiddenCommands,
                defaultConfig.authRequiredCommands,
                { shell: resolvedShell }
            );
            if (securityResult.isForbidden) {
                throw securityError('命令命中禁止策略。', securityResult, 'COMMAND_FORBIDDEN');
            }
            const nativeReads = planNativeReads(commands, securityResult, args.executionType);
            // HTTP probes remain single-operation requests.
            const devReadPlan = commands.length === 1 && (!args.executionType || args.executionType === 'blocking') &&
                securityResult.decision === 'review-required' && !securityResult.isForbidden &&
                developmentReads.plan(commands[0], securityResult.diagnostics, 0);
            const isAuthRequiredByConfig = !devReadPlan && !nativeReads &&
                (securityResult.needsAuth || securityResult.requiresReview);
            stage = 'validation';

            let command;
            const isMultiCommand = commands.length > 1;
            if (isMultiCommand) {
                const psCommandObjects = commands.map(cmd => {
                    const escapedCmdForPs = cmd.replace(/'/g, "''");
                    const escapedCmdForJson = cmd.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
                    return `$output = (Invoke-Expression -Command '${escapedCmdForPs}') *>&1 | Out-String; $results.Add([PSCustomObject]@{command='${escapedCmdForJson}'; output=$output.Trim()}) | Out-Null;`;
                }).join('\n');
                command = `$results = New-Object System.Collections.ArrayList; ${psCommandObjects} $results | ConvertTo-Json -Compress -Depth 5;`;
            } else {
                command = commands.join('; ');
            }

            let executionType = args.executionType;
            const toolPassword = args.tool_password || args.requireAdmin;
            let notice;

            if (!executionType) {
                executionType = 'blocking';
            } else if (executionType !== 'blocking' && executionType !== 'background') {
                throw new Error('无效的参数: executionType。必须是 "blocking" 或 "background"。');
            }

            if (!command) {
                throw new Error('缺少必需参数: 必须提供 "command" 或 "command1", "command2", ... 等参数。');
            }

            // allow 不消费可选凭据；受保护的调用仍须匹配宿主当前验证码。
            stage = 'authorization';
            if (isAuthRequiredByConfig) {
                if (!toolPassword) {
                    throw securityError('缺少验证码参数。', securityResult, 'AUTH_REQUIRED');
                }
                const realCode = process.env.DECRYPTED_AUTH_CODE;
                if (!realCode) {
                    throw securityError('宿主未提供验证码校验值。', securityResult, 'AUTH_UNAVAILABLE');
                }
                if (String(toolPassword) !== realCode) {
                    throw securityError('验证码不匹配。', securityResult, 'AUTH_INVALID');
                }
            }

            stage = 'execution';
            if (executionType === 'background') {
                const requestId = crypto.randomUUID();
                const tempFilePath = path.join(__dirname, `${requestId}.log`);
                const finalCommand = `${command} *>&1 | Tee-Object -FilePath "${tempFilePath}"`;

                const childProcess = await executePowerShellCommand(finalCommand, 'background');

                const output = await new Promise((resolve, reject) => {
                    let lastSize = -1;
                    let idleCycles = 0;
                    let totalWaitTime = 0;
                    const maxIdleCycles = 3;
                    const pollingInterval = 2000;
                    const maxTotalWaitTime = 45000;
                    let processExited = typeof childProcess.exitCode === 'number' || typeof childProcess.signalCode === 'string';

                    childProcess.on('exit', () => { processExited = true; });
                    childProcess.on('error', (err) => {
                        processExited = true;
                        console.error(`后台进程启动错误: ${err.message}`);
                    });

                    const intervalId = setInterval(async () => {
                        totalWaitTime += pollingInterval;
                        try {
                            const stats = await fsPromises.stat(tempFilePath).catch(() => null);

                            if (stats) {
                                if (stats.size > 0 && stats.size > lastSize) {
                                    lastSize = stats.size;
                                    idleCycles = 0;
                                } else if (stats.size > 0) {
                                    idleCycles++;
                                }
                            }

                            const shouldFinish = processExited || idleCycles >= maxIdleCycles || totalWaitTime >= maxTotalWaitTime;

                            if (shouldFinish) {
                                clearInterval(intervalId);

                                if (!processExited && totalWaitTime >= maxTotalWaitTime) {
                                    console.error(`后台任务超时 (${maxTotalWaitTime / 1000}s)，强制终止进程树 PID: ${childProcess.pid}`);
                                    if (childProcess.pid) forceKillProcessTree(childProcess.pid);
                                } else if (!processExited && idleCycles >= maxIdleCycles) {
                                    if (childProcess.pid) forceKillProcessTree(childProcess.pid);
                                }

                                await new Promise(r => setTimeout(r, 1000));

                                const fileBuffer = await fsPromises.readFile(tempFilePath).catch(() => null);
                                let fileContent = (totalWaitTime >= maxTotalWaitTime && lastSize === -1)
                                    ? '后台任务启动超时或无输出产生。'
                                    : '未能读取到后台任务输出。';

                                if (fileBuffer && fileBuffer.length > 0) {
                                    fileContent = fileBuffer.toString('utf8');
                                    if (fileContent.includes('\u0000')) {
                                        fileContent = fileBuffer.toString('utf16le');
                                    }
                                }
                                await fsPromises.unlink(tempFilePath).catch(() => {});
                                destroyChildStreams(childProcess);
                                unrefChild(childProcess);
                                resolve(fileContent);
                            }
                        } catch (error) {
                            clearInterval(intervalId);
                            if (!processExited && childProcess.pid) {
                                forceKillProcessTree(childProcess.pid);
                            }
                            await fsPromises.unlink(tempFilePath).catch(() => {});
                            destroyChildStreams(childProcess);
                            unrefChild(childProcess);
                            reject(new Error(`轮询后台任务输出时出错: ${error.message}`));
                        }
                    }, pollingInterval);
                });

                let resultOutput = output;
                if (isMultiCommand) {
                    try {
                        resultOutput = JSON.parse(output);
                        let markdownOutput = `**PowerShell 批量执行结果**\n\n`;
                        if (Array.isArray(resultOutput)) {
                            resultOutput.forEach((res, index) => {
                                markdownOutput += `### 命令行 ${index + 1}\n\`\`\`powershell\n${res.command}\n\`\`\`\n`;
                                markdownOutput += `**输出:**\n\`\`\`\n${res.output || '(无输出)'}\n\`\`\`\n\n`;
                            });
                        } else {
                            markdownOutput += `\`\`\`json\n${JSON.stringify(resultOutput, null, 2)}\n\`\`\``;
                        }
                        resultOutput = markdownOutput;
                    } catch (e) {
                        console.error(`多命令JSON解析错误: ${e.message}。返回原始输出。`);
                        resultOutput = `**PowerShell 原始输出**\n\`\`\`\n${output}\n\`\`\``;
                    }
                } else {
                    resultOutput = `**PowerShell 执行结果**\n\`\`\`\n${output}\n\`\`\``;
                }

                const finalResult = { status: 'success', result: { content: [{ type: 'text', text: resultOutput }] } };
                if (notice) {
                    finalResult.result.notice = notice;
                    finalResult.result.content = [{ type: 'text', text: `> [!WARNING]\n> ${notice}\n\n` + resultOutput }];
                }
                console.log(JSON.stringify(finalResult));

            } else {
                // blocking 模式
                let output;
                const execMeta = { detachedStdioHeld: false };
                if (nativeReads) {
                    const rows = [];
                    for (const [index, plan] of nativeReads.entries()) {
                        rows.push({ command: commands[index], output: await runNativeRead(plan) });
                    }
                    output = isMultiCommand ? JSON.stringify(rows) : rows[0].output;
                } else {
                    output = devReadPlan ? await developmentReads.run(devReadPlan, process.env)
                        : await executePowerShellCommand(command, executionType, resolveBlockingTimeoutMs(), execMeta);
                }
                if (execMeta.detachedStdioHeld) {
                    notice = 'PowerShell 进程已退出，但检测到后台子进程继承了输出管道句柄；插件已主动关闭管道并返回已捕获输出。';
                    console.error('[ServerPowerShellExecutor] Detached child process retained inherited stdio pipe handles after shell exit; closed pipes and returned captured output.');
                }
                let resultOutput = output;
                if (isMultiCommand) {
                    try {
                        resultOutput = JSON.parse(output);
                        let markdownOutput = `**PowerShell 批量执行结果**\n\n`;
                        if (Array.isArray(resultOutput)) {
                            resultOutput.forEach((res, index) => {
                                markdownOutput += `### 命令行 ${index + 1}\n\`\`\`powershell\n${res.command}\n\`\`\`\n`;
                                markdownOutput += `**输出:**\n\`\`\`\n${res.output || '(无输出)'}\n\`\`\`\n\n`;
                            });
                        } else {
                            markdownOutput += `\`\`\`json\n${JSON.stringify(resultOutput, null, 2)}\n\`\`\``;
                        }
                        resultOutput = markdownOutput;
                    } catch (e) {
                        console.error(`多命令JSON解析错误: ${e.message}。返回原始输出。`);
                        resultOutput = `**PowerShell 原始输出**\n\`\`\`\n${output}\n\`\`\``;
                    }
                } else {
                    resultOutput = `**PowerShell 执行结果**\n\`\`\`\n${output}\n\`\`\``;
                }
                const finalResult = { status: 'success', result: { content: [{ type: 'text', text: resultOutput }] } };
                if (notice) {
                    finalResult.result.notice = notice;
                    finalResult.result.content = [{ type: 'text', text: `> [!WARNING]\n> ${notice}\n\n` + resultOutput }];
                }
                console.log(JSON.stringify(finalResult));
            }
        } catch (error) {
            const diagnostic = JSON.stringify(failureDiagnostic(error, stage));
            console.log(diagnostic);
            console.error(diagnostic);
            process.exit(1);
        }
    });
}

main();