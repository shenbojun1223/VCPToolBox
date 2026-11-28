'use strict';
// vcp-main 优雅重启 · 常驻执行器
//
// 背景（实测结论，详见 docs/vcp-main-restart-playbook-20261125.md）
//   - Windows 上 pm2 stop/restart/delete 由 libuv 退化为 TerminateProcess(handle,1)，
//     退出码恒为 1 且零个 shutdown phase 执行，插件清理与 SQLite checkpoint 全部丢失。
//   - 只有应用内 POST /admin_api/server/restart 会真正跑完 gracefulShutdown 的 10 个阶段。
//     activeRequests=0 时实测约 2 秒完成，远低于 pm2 的 kill_timeout=15000ms。
//   - Agent 不能在承载自身 SSE 的请求链内触发重启（断流后 Flowlock 不认领），
//     因此必须由进程外的一次性计划任务执行。
//
// 用法
//   node restart-main.cjs --arm [--delay 300] [--reason "..."] [--job <dir>]
//        只读抓取基线 → 写 job.json → 注册 T+delay 的一次性计划任务，随后立即返回。
//        Agent 在同一轮里接着用 JEV `交班` 挂 Flowlock 唤醒，然后正常收口。
//   node restart-main.cjs --preflight [--job <dir>]
//        仅跑闸门，不做任何改动。
//   node restart-main.cjs --execute [--job <dir>]
//        由计划任务调用：闸门 → POST restart → 验收 → 写 result.json → 自删任务。
//   node restart-main.cjs --status [--job <dir>]
//        查看最近一次作业的结论。
//
// 硬规则
//   - 单次不可重入：executed.marker 以 {flag:'wx'} 独占创建。
//   - 重启 POST 永不重投；非 202 即写 trigger-unknown.json 后失败退出。
//   - 从不调用 pm2 restart / stop / delete。
//   - 从不删除或移动任何 *.db / *.db-wal / *.db-shm。
//   - 鉴权 401/429 立即退出，绝不重试（adminAuth 会把失败 IP 写入 tempBlocks）。
//   - 计划任务无论成功失败都自删。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');

process.env.PM2_HOME = process.env.PM2_HOME || path.join(os.homedir(), '.pm2');

const ROOT = 'C:\\VCP\\VCPToolBox';
const CONFIG_ENV = path.join(ROOT, 'config.env');
const NODE_EXE = process.execPath;
const PS_EXE = path.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'
);
const DEFAULT_JOB_DIR = path.join(ROOT, 'DebugLog', 'restart-jobs', 'current');
const TASK_PREFIX = 'VCP-MainRestart-';

// 这些服务进程必须在重启前后保持同一个 pid，vcp-main 自己除外。
const SELF_NAME = 'vcp-main';

// ---------------- 参数 ----------------

function parseArgs(argv) {
    const out = { mode: null, delay: 300, reason: null, jobDir: DEFAULT_JOB_DIR };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--arm' || a === '--preflight' || a === '--execute' || a === '--status') {
            if (out.mode) throw new Error('只能指定一个模式');
            out.mode = a.slice(2);
        } else if (a === '--delay') {
            out.delay = Number(argv[++i]);
        } else if (a === '--reason') {
            out.reason = String(argv[++i] || '');
        } else if (a === '--job') {
            out.jobDir = path.resolve(String(argv[++i] || ''));
        } else {
            throw new Error('无法识别的参数: ' + a);
        }
    }
    return out;
}

// ---------------- 日志与结果 ----------------

let JOB_DIR = DEFAULT_JOB_DIR;
let MODE = '';
const trace = [];

function log(msg) {
    const line = '[' + new Date().toISOString() + '] ' + msg;
    trace.push(line);
    try {
        fs.mkdirSync(JOB_DIR, { recursive: true });
        fs.appendFileSync(path.join(JOB_DIR, 'run.log'), line + '\n');
    } catch { /* best effort */ }
    console.log(line);
}

function writeResultOnce(obj) {
    const payload = Object.assign(
        { mode: MODE, finishedAt: new Date().toISOString() },
        obj
    );
    const target = path.join(JOB_DIR, 'result.json');
    try {
        fs.writeFileSync(target, JSON.stringify(payload, null, 2), { flag: 'wx' });
    } catch {
        try {
            fs.appendFileSync(path.join(JOB_DIR, 'result-extra.log'), JSON.stringify(payload) + '\n');
        } catch { /* ignore */ }
    }
}

function taskName() {
    try {
        const job = JSON.parse(fs.readFileSync(path.join(JOB_DIR, 'job.json'), 'utf8'));
        if (job.taskName) return job.taskName;
    } catch { /* ignore */ }
    return null;
}

function selfDeleteTask() {
    if (MODE !== 'execute') return;
    const name = taskName();
    if (!name) { log('WARN 无法确定任务名，跳过自删'); return; }
    try {
        cp.execFileSync('schtasks', ['/Delete', '/TN', name, '/F'],
            { encoding: 'utf8', timeout: 30000, stdio: 'pipe' });
        log('计划任务已自删: ' + name);
    } catch (e) {
        log('WARN 自删失败: ' + (e && e.message));
    }
}

function fail(code, detail) {
    log('FAIL ' + code + (detail ? ' :: ' + detail : ''));
    writeResultOnce({ status: 'failed', code: code, detail: detail || null, trace: trace });
    selfDeleteTask();
    process.exit(1);
}

function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
}

// ---------------- 平台探针 ----------------

const PROBE_SRC = `
param([string]$Ports = '', [string]$Pids = '', [string]$Names = '')
$ErrorActionPreference = 'SilentlyContinue'
$result = @{}

$lp = @{}
foreach($p in ($Ports -split ',' | Where-Object { $_ -ne '' })){
  $port = [int]$p
  $lp["$port"] = @(Get-NetTCPConnection -LocalPort $port -State Listen | Select-Object -ExpandProperty OwningProcess)
}
$result.listeners = $lp

$pi = @{}
foreach($q in ($Pids -split ',' | Where-Object { $_ -ne '' })){
  $procId = [int]$q
  $pr = Get-CimInstance Win32_Process -Filter "ProcessId=$procId"
  if($pr){
    $pi["$procId"] = @{
      pid = $pr.ProcessId
      ppid = $pr.ParentProcessId
      name = $pr.Name
      created = $(if($pr.CreationDate){ $pr.CreationDate.ToString('o') } else { $null })
    }
  } else { $pi["$procId"] = $null }
}
$result.procs = $pi

$own = @()
foreach($q in ($Pids -split ',' | Where-Object { $_ -ne '' })){
  $procId = [int]$q
  foreach($c in @(Get-NetTCPConnection -State Listen | Where-Object { $_.OwningProcess -eq $procId })){
    $own += @{ pid = $procId; port = $c.LocalPort; address = $c.LocalAddress }
  }
}
$result.owned = @($own)

$kids = @()
foreach($q in ($Pids -split ',' | Where-Object { $_ -ne '' })){
  $procId = [int]$q
  foreach($pr in @(Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $procId })){
    $kids += @{
      parent = $procId
      pid = $pr.ProcessId
      name = $pr.Name
      created = $(if($pr.CreationDate){ $pr.CreationDate.ToString('o') } else { $null })
    }
  }
}
$result.children = @($kids)

# 按名全局反查。只查"某个 pid 的子进程"无法发现孤儿：那样得到的条目父进程
# 必然就是传入的 pid。要判断 sidecar 是否脱离了新实例，必须按名扫描全机。
$bn = @()
foreach($n in ($Names -split ',' | Where-Object { $_ -ne '' })){
  foreach($pr in @(Get-CimInstance Win32_Process -Filter "Name='$n'")){
    $bn += @{
      name = $pr.Name
      pid = $pr.ProcessId
      ppid = $pr.ParentProcessId
      created = $(if($pr.CreationDate){ $pr.CreationDate.ToString('o') } else { $null })
    }
  }
}
$result.byName = @($bn)

$cf = @()
foreach($pr in @(Get-CimInstance Win32_Process -Filter "Name='chrome.exe'")){
  if($pr.CommandLine -and ($pr.CommandLine -like '*chrome-for-testing*' -or $pr.CommandLine -like '*managed-profile*')){
    $cf += @{ pid = $pr.ProcessId; ppid = $pr.ParentProcessId }
  }
}
$result.cft = @($cf)

$result | ConvertTo-Json -Depth 6 -Compress
`;

let probePath = null;

function ensureProbe() {
    if (probePath && fs.existsSync(probePath)) return probePath;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-restart-'));
    probePath = path.join(dir, 'probe.ps1');
    fs.writeFileSync(probePath, PROBE_SRC, 'utf8');
    return probePath;
}

// 瞬时壳进程不是 sidecar：它们随探针、计划任务与终端命令反复生灭，
// 纳入归属判据只会制造噪声与假阴性。node.exe 必须排除——vcp-main 自身即
// node.exe，一旦入列会把全机所有 Node 进程都当成本实例的 sidecar 来判。
const TRANSIENT_PROCESS_NAMES = new Set([
    'cmd.exe',
    'conhost.exe',
    'powershell.exe',
    'pwsh.exe',
    'node.exe',
    'wmiprvse.exe',
    'schtasks.exe',
    'taskkill.exe'
]);

// 进程名会被拼进 WMI 过滤串，只允许可执行文件名的安全字符集。
function safeProcessNames(names) {
    return Array.from(new Set(arrify(names)
        .map(function (n) { return String(n || '').trim(); })
        .filter(function (n) { return /^[A-Za-z0-9._-]+$/.test(n); })
        .filter(function (n) { return !TRANSIENT_PROCESS_NAMES.has(n.toLowerCase()); })));
}

// byName 来自外部探针进程，必须先按形状校验再读属性。
// 2026-11-25 17:17:37 的实测崩溃即因某个条目为 null 而直接读了 .ppid。
// 该 null 的生成机制经六种形态复现均未重现，机制未查明；因此这里做的是
// 对任何来源都成立的防御，而不是针对某一猜测成因的特判。
function sidecarRows(probeResult) {
    return arrify(probeResult && probeResult.byName).filter(function (row) {
        if (!row || typeof row !== 'object') return false;
        // Number(null) 与 Number('') 都是 0 且能通过 isFinite，会把缺失的 ppid
        // 伪装成 0。由于 0 永不等于新实例 pid，这类条目会被当成孤儿，使一次
        // 健康的重启被误报为"存在孤儿 sidecar"。必须先显式排除空值。
        if (row.ppid === null || row.ppid === undefined || row.ppid === '') return false;
        return Number.isFinite(Number(row.ppid));
    });
}

function probe(ports, pids, names) {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', ensureProbe()];
    // 仅在非空时追加。execFileSync 直传 argv 时空串可用，但经 shell 中介调用
    // 时空参数会被丢弃并触发 PowerShell 的缺少参数错误，这里统一规避。
    const portArg = (ports || []).join(',');
    const pidArg = (pids || []).join(',');
    const nameArg = safeProcessNames(names).join(',');
    if (portArg) args.push('-Ports', portArg);
    if (pidArg) args.push('-Pids', pidArg);
    if (nameArg) args.push('-Names', nameArg);
    const raw = cp.execFileSync(PS_EXE, args,
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 90000 });
    const start = raw.indexOf('{');
    if (start < 0) throw new Error('探针未返回 JSON');
    return JSON.parse(raw.slice(start));
}

function arrify(v) {
    if (v === null || v === undefined || v === '') return [];
    return Array.isArray(v) ? v : [v];
}

function owners(p, port) {
    return arrify(p && p.listeners && p.listeners[String(port)])
        .map(Number).filter(function (n) { return !isNaN(n); });
}

function pm2List() {
    const attempts = [
        function () {
            return cp.execFileSync(NODE_EXE,
                [path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', 'pm2', 'bin', 'pm2'), 'jlist'],
                { encoding: 'utf8', maxBuffer: 96 * 1024 * 1024, timeout: 45000 });
        },
        function () {
            return cp.execSync('pm2 jlist',
                { encoding: 'utf8', maxBuffer: 96 * 1024 * 1024, timeout: 45000 });
        }
    ];
    for (let i = 0; i < attempts.length; i++) {
        try {
            const raw = attempts[i]();
            const start = raw.indexOf('[');
            if (start < 0) continue;
            return JSON.parse(raw.slice(start));
        } catch { /* try next */ }
    }
    return null;
}

// ---------------- 鉴权与端点 ----------------

function readAdminAuth() {
    let lines;
    try { lines = fs.readFileSync(CONFIG_ENV, 'utf8').split(/\r?\n/); }
    catch { return null; }
    function pick(key) {
        for (let i = 0; i < lines.length; i++) {
            const m = lines[i].match(new RegExp('^' + key + '\\s*=(.*)$'));
            if (m) return m[1].trim();
        }
        return null;
    }
    const user = pick('AdminUsername');
    const pass = pick('AdminPassword');
    const port = Number(pick('PORT') || 6005);
    if (!user || !pass || !port) return null;
    return {
        header: 'Basic ' + Buffer.from(user + ':' + pass).toString('base64'),
        port: port
    };
}

function adminRequest(auth, method, urlPath, timeoutMs) {
    return new Promise(function (resolve) {
        const req = http.request({
            host: '127.0.0.1', port: auth.port, path: urlPath, method: method,
            headers: { Authorization: auth.header }, timeout: timeoutMs || 12000
        }, function (res) {
            let body = '';
            res.on('data', function (d) { body += d; });
            res.on('end', function () {
                let json = null;
                try { json = JSON.parse(body); } catch { /* not json */ }
                resolve({ status: res.statusCode, body: String(body).slice(0, 400), json: json });
            });
        });
        req.on('timeout', function () { req.destroy(); resolve({ status: 0, body: 'TIMEOUT', json: null }); });
        req.on('error', function (e) { resolve({ status: -1, body: String(e && e.message), json: null }); });
        req.end();
    });
}

async function readLifecycle(auth) {
    const res = await adminRequest(auth, 'GET', '/admin_api/server/lifecycle', 10000);
    if (res.status === 401) fail('CREDENTIAL_INVALID', 'lifecycle 返回 401，禁止重试以免 IP 被封');
    if (res.status === 429) fail('IP_BLOCKED', 'lifecycle 返回 429');
    if (res.status === 503) fail('ADMIN_CREDENTIALS_NOT_CONFIGURED', 'lifecycle 返回 503');
    return res;
}

// ---------------- 基线快照 ----------------

function snapshotBaseline() {
    const list = pm2List();
    if (!list) fail('PM2_UNREADABLE', 'pm2 jlist 未返回可解析 JSON');

    const main = list.filter(function (x) { return x.name === SELF_NAME; })[0];
    if (!main || !main.pid) fail('VCP_MAIN_MISSING', '进程表中没有 ' + SELF_NAME);
    if (String(main.pm2_env.status) !== 'online') fail('VCP_MAIN_NOT_ONLINE', String(main.pm2_env.status));
    if (main.pm2_env.autorestart !== true) {
        fail('AUTORESTART_DISABLED', '优雅退出后不会被重新拉起，拒绝继续');
    }

    const mainPid = Number(main.pid);
    const p = probe([], [mainPid]);

    // 动态收集当前实例实际持有的全部监听端口，避免硬编码遗漏。
    const ports = arrify(p.owned)
        .filter(function (o) { return Number(o.pid) === mainPid; })
        .map(function (o) { return Number(o.port); })
        .filter(function (n) { return !isNaN(n); });
    const uniquePorts = Array.from(new Set(ports)).sort(function (a, b) { return a - b; });
    if (uniquePorts.length === 0) fail('NO_LISTENING_PORT', 'pid ' + mainPid + ' 未持有任何监听端口');

    const others = {};
    for (let i = 0; i < list.length; i++) {
        if (list[i].name === SELF_NAME) continue;
        others[list[i].name] = Number(list[i].pid);
    }

    const children = arrify(p.children)
        .filter(function (c) { return Number(c.parent) === mainPid; })
        .map(function (c) { return { name: c.name, pid: Number(c.pid) }; });

    return {
        capturedAt: new Date().toISOString(),
        root: ROOT,
        vcpMain: {
            pid: mainPid,
            uptimeIso: new Date(Number(main.pm2_env.pm_uptime)).toISOString(),
            restartTime: Number(main.pm2_env.restart_time),
            cwd: String(main.pm2_env.pm_cwd || ''),
            script: String(main.pm2_env.pm_exec_path || ''),
            killTimeout: Number(main.pm2_env.kill_timeout),
            ports: uniquePorts
        },
        otherServices: others,
        childrenBefore: children
    };
}

// ---------------- 闸门 ----------------

async function preflight(job) {
    log('--- 闸门开始 ---');

    if (fs.existsSync(path.join(JOB_DIR, 'result.json'))) {
        fail('ALREADY_RUN', 'result.json 已存在，拒绝二次执行');
    }
    if (MODE === 'execute' && fs.existsSync(path.join(JOB_DIR, 'executed.marker'))) {
        fail('ALREADY_RUN', 'executed.marker 已存在，拒绝二次执行');
    }

    const auth = readAdminAuth();
    if (!auth) fail('CREDENTIALS_MISSING', '无法从 config.env 解析 AdminUsername / AdminPassword / PORT');

    const base = job.baseline;
    const basePid = base.vcpMain.pid;
    const childNames = safeProcessNames(
        arrify(base.childrenBefore).map(function (c) { return c.name; })
    );

    const list = pm2List();
    if (!list) fail('PM2_UNREADABLE', 'pm2 jlist 未返回可解析 JSON');

    // 1. 目标实例必须仍是登记基线时的那一个。
    const main = list.filter(function (x) { return x.name === SELF_NAME; })[0];
    if (!main || !main.pid) fail('VCP_MAIN_MISSING', '进程表中没有 ' + SELF_NAME);
    if (Number(main.pid) !== Number(basePid)) {
        fail('VCP_MAIN_ALREADY_CHANGED',
            'pid=' + main.pid + ' 与基线 ' + basePid + ' 不一致；应改为复核而非再次重启');
    }
    if (String(main.pm2_env.status) !== 'online') fail('VCP_MAIN_NOT_ONLINE', String(main.pm2_env.status));
    if (main.pm2_env.autorestart !== true) fail('AUTORESTART_DISABLED', '优雅退出后不会被拉起');
    log('目标实例核对通过 pid=' + basePid + ' autorestart=true');

    // 2. 端口归属必须与基线一致。
    const p = probe(base.vcpMain.ports, [basePid], childNames);
    for (let i = 0; i < base.vcpMain.ports.length; i++) {
        const port = base.vcpMain.ports[i];
        const o = owners(p, port);
        if (o.length !== 1 || o[0] !== basePid) {
            fail('PORT_OWNERSHIP_DRIFT', 'port ' + port + ' owners=' + JSON.stringify(o) + ' 期望 ' + basePid);
        }
    }
    log('端口归属核对通过 ' + JSON.stringify(base.vcpMain.ports) + ' -> ' + basePid);

    // 3. 不得存在脱离进程管理器、却占用目标端口的残留实例。
    //    进程管理器的进程列表全部正常时，只有端口归属能暴露这种情况。
    const livePids = list.map(function (x) { return Number(x.pid); });
    const strayOwners = [];
    for (let i = 0; i < base.vcpMain.ports.length; i++) {
        const o = owners(p, base.vcpMain.ports[i]);
        for (let k = 0; k < o.length; k++) {
            if (livePids.indexOf(o[k]) < 0) strayOwners.push({ port: base.vcpMain.ports[i], pid: o[k] });
        }
    }
    if (strayOwners.length) {
        fail('UNMANAGED_PORT_HOLDER',
            '发现脱管实例占用目标端口 ' + JSON.stringify(strayOwners) + '；需人工处置后再重启');
    }
    log('无脱管端口占用');

    // 4. 其他服务不得漂移。
    const drift = [];
    Object.keys(base.otherServices).forEach(function (name) {
        const cur = list.filter(function (x) { return x.name === name; })[0];
        const curPid = cur ? Number(cur.pid) : null;
        if (curPid !== Number(base.otherServices[name])) {
            drift.push(name + ': ' + curPid + ' != ' + base.otherServices[name]);
        }
    });
    if (drift.length) fail('OTHER_SERVICE_DRIFT', drift.join(' | '));
    log('其他服务未漂移（已核 ' + Object.keys(base.otherServices).length + ' 项）');

    // 5. 不得有在途托管浏览器：主进程退出后它会变成孤儿并继续占用调试端口。
    const cft = arrify(p.cft);
    if (cft.length) fail('MANAGED_BROWSER_ACTIVE', JSON.stringify(cft));
    log('无在途托管浏览器');

    // 6. 启动前不得已有孤儿 sidecar：否则是在带病底座上重启，
    //    重启后无法区分"新产生的孤儿"与"原本就有的孤儿"。
    const preRows = sidecarRows(p);
    const preOrphans = preRows.filter(function (s) {
        return Number(s.ppid) !== Number(basePid);
    });
    if (preOrphans.length) {
        fail('SIDECAR_ORPHAN_PRESENT',
            '重启前已存在脱离当前实例的子进程 ' + JSON.stringify(preOrphans));
    }
    log('子进程归属干净（已按名核 ' + preRows.length + ' 个，名单 ' + JSON.stringify(childNames) + '）');

    // 7. 排空闸门。必须在进程外等待，否则会被自身请求永久锁死。
    const deadline = Date.now() + 60000;
    for (;;) {
        const life = await readLifecycle(auth);
        if (life.status !== 200 || !life.json || !life.json.lifecycle) {
            fail('LIFECYCLE_UNREADABLE', 'status=' + life.status + ' body=' + life.body);
        }
        const state = life.json.lifecycle.state;
        const active = Number(life.json.lifecycle.activeRequestCount);
        if (state !== 'RUNNING') fail('LIFECYCLE_NOT_RUNNING', String(state));
        if (active === 0) { log('排空闸门通过 state=RUNNING activeRequestCount=0'); break; }
        if (Date.now() > deadline) {
            fail('REQUESTS_ACTIVE_ABORTED',
                'activeRequestCount 持续为 ' + active + ' 超过 60 秒；请先结束在途会话');
        }
        log('等待排空，activeRequestCount=' + active);
        await sleep(5000);
    }

    log('--- 闸门通过 ---');
    return { auth: auth, list: list };
}

// ---------------- 执行与验收 ----------------

async function execute(job, pre) {
    const auth = pre.auth;
    const base = job.baseline;
    const basePid = base.vcpMain.pid;

    fs.writeFileSync(path.join(JOB_DIR, 'executed.marker'),
        JSON.stringify({ startedAt: new Date().toISOString(), basePid: basePid }, null, 2),
        { flag: 'wx' });
    log('单次执行标记已写入');

    log('POST /admin_api/server/restart');
    const res = await adminRequest(auth, 'POST', '/admin_api/server/restart', 15000);
    log('重启端点返回 status=' + res.status + ' body=' + res.body);
    if (res.status === 401) fail('CREDENTIAL_INVALID', '重启端点返回 401');
    if (res.status === 429) fail('IP_BLOCKED', '重启端点返回 429');
    if (res.status !== 202) {
        try {
            fs.writeFileSync(path.join(JOB_DIR, 'trigger-unknown.json'),
                JSON.stringify({ status: res.status, body: res.body, at: new Date().toISOString() }, null, 2));
        } catch { /* ignore */ }
        fail('TRIGGER_UNKNOWN_INSPECT_NO_AUTOMATIC_RETRY', '期望 202，实际 ' + res.status);
    }

    // 验收窗口须足够长：WebSocket 类端口要等索引完成后才绑定，
    // 实测可比 HTTP 端口晚 20 秒以上，不能只等 HTTP 就绪就收口。
    const limitMs = 240000;
    const deadline = Date.now() + limitMs;
    const childNames = safeProcessNames(
        arrify(base.childrenBefore).map(function (c) { return c.name; })
    );
    log('开始验收，最长 ' + (limitMs / 1000) + ' 秒，子进程名单 ' + JSON.stringify(childNames));

    let newPid = null;
    let last = {};
    let ok = false;

    while (Date.now() < deadline) {
        await sleep(4000);

        // 观测阶段的异常不等于重启失败：此刻 POST 已返回 202，动作早已下发。
        // 单轮失败只记录并重试，由 240 秒时限统一裁决，避免把一次成功的重启
        // 误判成 failed（2026-11-25 17:17:37 实测教训）。
        let iterationFailed = null;
        try {

        const list = pm2List();
        if (!list) { log('验收: pm2 jlist 暂不可读，继续'); continue; }
        const main = list.filter(function (x) { return x.name === SELF_NAME; })[0];
        if (!main || !main.pid) { log('验收: ' + SELF_NAME + ' 尚未起来'); continue; }

        newPid = Number(main.pid);
        const checks = {};
        checks.pidChanged = newPid !== Number(basePid);
        checks.online = String(main.pm2_env.status) === 'online';
        checks.uptimeAdvanced = Number(main.pm2_env.pm_uptime) > Date.parse(base.vcpMain.uptimeIso);
        checks.cwdOk = String(main.pm2_env.pm_cwd || '').toLowerCase() === String(base.vcpMain.cwd).toLowerCase();
        checks.scriptOk = String(main.pm2_env.pm_exec_path || '').toLowerCase() === String(base.vcpMain.script).toLowerCase();

        const p = probe(base.vcpMain.ports, [newPid], childNames);

        const portState = {};
        let portsOk = true;
        for (let i = 0; i < base.vcpMain.ports.length; i++) {
            const port = base.vcpMain.ports[i];
            const o = owners(p, port);
            const good = o.length === 1 && o[0] === newPid;
            portState[String(port)] = { owners: o, ok: good };
            if (!good) portsOk = false;
        }
        checks.portsOk = portsOk;

        const drift = [];
        Object.keys(base.otherServices).forEach(function (name) {
            const cur = list.filter(function (x) { return x.name === name; })[0];
            const curPid = cur ? Number(cur.pid) : null;
            if (curPid !== Number(base.otherServices[name])) drift.push(name);
        });
        checks.othersUnchanged = drift.length === 0;
        checks.otherDrift = drift;

        // 子进程判据：按名全局反查，凡与基线同名的进程，父进程都必须是新实例。
        // 不要求"必须被重建"——部分 sidecar 为懒启动，重启后不运行属于正常。
        const sidecars = sidecarRows(p);
        const orphanKids = sidecars.filter(function (s) {
            return Number(s.ppid) !== newPid;
        });
        checks.sidecarRowCount = sidecars.length;
        checks.childrenUnderNew = arrify(p.children)
            .filter(function (c) { return c && Number(c.parent) === newPid; })
            .map(function (c) { return c.name; });
        checks.orphanedChildren = orphanKids;
        checks.noOrphanedChildren = orphanKids.length === 0;

        const life = await adminRequest(auth, 'GET', '/admin_api/server/lifecycle', 10000);
        checks.lifecycleStatus = life.status;
        checks.lifecycleRunning = life.status === 200 && life.json
            && life.json.lifecycle && life.json.lifecycle.state === 'RUNNING';

        last = { newPid: newPid, checks: checks, ports: portState };

        ok = checks.pidChanged && checks.online && checks.uptimeAdvanced
            && checks.cwdOk && checks.scriptOk && checks.portsOk
            && checks.othersUnchanged && checks.noOrphanedChildren && checks.lifecycleRunning;

        log('验收: pid=' + newPid + ' ok=' + ok
            + ' ports=' + JSON.stringify(Object.keys(portState).map(function (k) { return k + ':' + portState[k].ok; }))
            + ' life=' + checks.lifecycleStatus
            + ' others=' + checks.othersUnchanged);

        } catch (err) {
            iterationFailed = String((err && err.stack) || err);
        }
        if (iterationFailed) {
            log('验收迭代异常，将在下一轮重试: ' + iterationFailed.split('\n')[0]);
            continue;
        }

        if (ok) break;
    }

    const payload = {
        previousMainPid: basePid,
        newMainPid: newPid,
        expectedPorts: base.vcpMain.ports,
        verification: last,
        trace: trace
    };

    if (ok) {
        log('RESULT SUCCESS 新实例 pid=' + newPid + '，端口与进程映射全部一致');
        writeResultOnce(Object.assign({ status: 'success', code: 'RESTART_VERIFIED' }, payload));
        selfDeleteTask();
        process.exit(0);
    }
    log('RESULT FAILED 验收未在时限内收敛');
    writeResultOnce(Object.assign({ status: 'failed', code: 'VERIFICATION_TIMEOUT' }, payload));
    selfDeleteTask();
    process.exit(1);
}

// ---------------- 布防 ----------------

function registerTask(name, startAt, jobDir) {
    // 必须用 cmdlet 分离 Execute 与 Argument。schtasks /TR 会把含空格的
    // 解释器路径在命令行拼接阶段拆成两个参数，导致注册失败。
    const script = [
        "$ErrorActionPreference='Stop'",
        "$action = New-ScheduledTaskAction -Execute '" + NODE_EXE.replace(/'/g, "''") + "'" +
            " -Argument '\"" + __filename.replace(/'/g, "''") + "\" --execute --job \"" + jobDir.replace(/'/g, "''") + "\"'" +
            " -WorkingDirectory '" + path.dirname(__filename).replace(/'/g, "''") + "'",
        "$trigger = New-ScheduledTaskTrigger -Once -At ([datetime]'" + startAt + "')",
        "$principal = New-ScheduledTaskPrincipal -UserId '" + (process.env.USERNAME || 'Administrator') + "' -LogonType S4U -RunLevel Highest",
        "$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -MultipleInstances IgnoreNew",
        "$r = Register-ScheduledTask -TaskName '" + name + "' -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'One-shot graceful vcp-main restart. Single attempt, self-deleting, no retry.' -Force",
        "Write-Output ('registered=' + $r.TaskName + ' state=' + $r.State)"
    ].join('; ');

    const out = cp.execFileSync(PS_EXE,
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        { encoding: 'utf8', timeout: 90000 });
    return String(out).trim();
}

function arm(opts) {
    if (!Number.isFinite(opts.delay) || opts.delay < 60 || opts.delay > 86400) {
        fail('DELAY_OUT_OF_RANGE', '--delay 需在 60 至 86400 秒之间，收到 ' + opts.delay);
    }

    if (fs.existsSync(path.join(JOB_DIR, 'job.json'))) {
        fail('JOB_DIR_NOT_EMPTY',
            JOB_DIR + ' 已有作业；确认上一次结果后请换 --job 目录或清理该目录');
    }
    fs.mkdirSync(JOB_DIR, { recursive: true });

    const auth = readAdminAuth();
    if (!auth) fail('CREDENTIALS_MISSING', '无法从 config.env 解析管理凭据');

    const baseline = snapshotBaseline();
    log('基线: pid=' + baseline.vcpMain.pid
        + ' ports=' + JSON.stringify(baseline.vcpMain.ports)
        + ' others=' + Object.keys(baseline.otherServices).length
        + ' children=' + baseline.childrenBefore.length);

    const startDate = new Date(Date.now() + opts.delay * 1000);
    const pad = function (n) { return String(n).padStart(2, '0'); };
    const startAt = startDate.getFullYear() + '-' + pad(startDate.getMonth() + 1) + '-' + pad(startDate.getDate())
        + 'T' + pad(startDate.getHours()) + ':' + pad(startDate.getMinutes()) + ':' + pad(startDate.getSeconds());

    const name = TASK_PREFIX + startDate.getFullYear()
        + pad(startDate.getMonth() + 1) + pad(startDate.getDate())
        + '-' + pad(startDate.getHours()) + pad(startDate.getMinutes()) + pad(startDate.getSeconds());

    const job = {
        createdAt: new Date().toISOString(),
        mode: 'arm',
        reason: opts.reason || null,
        delaySeconds: opts.delay,
        scheduledAt: startAt,
        taskName: name,
        jobDir: JOB_DIR,
        baseline: baseline
    };
    fs.writeFileSync(path.join(JOB_DIR, 'job.json'), JSON.stringify(job, null, 2), { flag: 'wx' });
    log('job.json 已写入');

    let reg;
    try { reg = registerTask(name, startAt, JOB_DIR); }
    catch (e) { fail('TASK_REGISTRATION_FAILED', String((e && e.message) || e)); }
    log('计划任务已注册: ' + reg);

    console.log('');
    console.log('ARMED');
    console.log('  task        = ' + name);
    console.log('  scheduledAt = ' + startAt + '  (T+' + opts.delay + 's)');
    console.log('  jobDir      = ' + JOB_DIR);
    console.log('  baselinePid = ' + baseline.vcpMain.pid);
    console.log('  ports       = ' + baseline.vcpMain.ports.join(', '));
    console.log('');
    console.log('下一步：用 JEV `交班` 为当前话题挂一个晚于 T+' + (opts.delay + 90) + 's 的唤醒，然后正常收口本轮；');
    console.log('        唤醒后读取 ' + path.join(JOB_DIR, 'result.json') + ' 并独立复核。');
    process.exit(0);
}

function status() {
    const files = ['job.json', 'result.json', 'executed.marker', 'trigger-unknown.json'];
    for (let i = 0; i < files.length; i++) {
        const p = path.join(JOB_DIR, files[i]);
        if (!fs.existsSync(p)) { console.log('  absent  ' + files[i]); continue; }
        console.log('  ----- ' + files[i] + ' -----');
        try {
            const o = JSON.parse(fs.readFileSync(p, 'utf8'));
            if (o.trace) o.trace = '(' + o.trace.length + ' lines, see run.log)';
            console.log(JSON.stringify(o, null, 2));
        } catch (e) { console.log('  parse fail: ' + e.message); }
    }
    process.exit(0);
}

// ---------------- 入口 ----------------

(async function main() {
    let opts;
    try { opts = parseArgs(process.argv.slice(2)); }
    catch (e) {
        console.log('错误: ' + e.message);
        console.log('用法: node restart-main.cjs --arm [--delay 300] [--reason "..."] [--job <dir>]');
        console.log('      node restart-main.cjs --preflight | --execute | --status [--job <dir>]');
        process.exit(2);
    }
    if (!opts.mode) {
        console.log('用法: node restart-main.cjs --arm [--delay 300] [--reason "..."] [--job <dir>]');
        console.log('      node restart-main.cjs --preflight | --execute | --status [--job <dir>]');
        process.exit(2);
    }

    JOB_DIR = opts.jobDir;
    MODE = opts.mode;

    if (MODE === 'status') { status(); return; }
    if (MODE === 'arm') { log('=== arm delay=' + opts.delay + 's ==='); arm(opts); return; }

    log('=== ' + MODE + ' jobDir=' + JOB_DIR + ' ===');
    let job;
    try { job = JSON.parse(fs.readFileSync(path.join(JOB_DIR, 'job.json'), 'utf8')); }
    catch (e) { fail('JOB_UNREADABLE', String((e && e.message) || e)); }

    const pre = await preflight(job);

    if (MODE === 'preflight') {
        log('仅闸门模式：未做任何改动，可以执行 --execute。');
        process.exit(0);
    }
    await execute(job, pre);
})().catch(function (e) {
    fail('UNEXPECTED_EXCEPTION', String((e && e.stack) || e));
});