'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { spawn, execSync } = require('node:child_process');

const security = require('../Plugin/PowerShellExecutor/commandSecurity');
const pluginDir = path.resolve(__dirname, '../Plugin/PowerShellExecutor');
const entryPath = path.join(pluginDir, 'PowerShellExecutor.js');
const source = fs.readFileSync(entryPath, 'utf8');
const FAKE_CODE = 'unit-test-lifecycle-code-not-a-credential';
const forbidden = ['rm', 'del', 'format', 'rmdir'];
const auth = ['Set-Content', 'Remove-Item'];

function decision(name) {
    return security.evaluateFacts({
        version: 1,
        results: [{
            errors: [],
            facts: [{
                kind: 'command', name, resolved: name, inlineBlock: false,
                dotSource: false, providerReference: false, automationType: false,
                line: 1, column: 1
            }]
        }]
    }, forbidden, auth);
}

async function runInVm(args, {
    securityResult = decision('Write-Output'),
    env = {},
    onSpawn = null
} = {}) {
    const stdin = new EventEmitter();
    const calls = {
        spawns: [],
        writes: [],
        unlinks: [],
        kills: [],
        exits: [],
        out: [],
        err: [],
        children: []
    };
    const fakeProcess = {
        stdin,
        env: { DECRYPTED_AUTH_CODE: FAKE_CODE, SystemRoot: 'C:\\Windows', ...env },
        exit: code => calls.exits.push(code)
    };
    const fakeFs = {
        existsSync: p => path.basename(p) === 'config.env',
        readFileSync: () => 'FORBIDDEN_COMMANDS=rm,del,format,rmdir\nAUTH_REQUIRED_COMMANDS=Set-Content,Remove-Item',
        writeFileSync: (...writeArgs) => calls.writes.push(writeArgs),
        unlinkSync: filePath => calls.unlinks.push(filePath),
        promises: {
            stat: async () => ({ size: 12 }),
            readFile: async () => Buffer.from('mock background output'),
            unlink: async filePath => { calls.unlinks.push(filePath); }
        }
    };
    const fakeSpawn = (...spawnArgs) => {
        calls.spawns.push(spawnArgs);
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 999999;
        child.unrefCalled = false;
        child.unref = () => { child.unrefCalled = true; };
        calls.children.push(child);
        if (typeof onSpawn === 'function') {
            onSpawn(child, spawnArgs);
        } else {
            setImmediate(() => {
                child.stdout.end();
                child.stderr.end();
                child.emit('exit', 0, null);
                child.emit('close', 0, null);
            });
        }
        return child;
    };
    const fakeRequire = name => {
        if (name === './developmentReads') {
            return { plan: () => null, run: async () => '' };
        }
        if (name === 'fs') return fakeFs;
        if (name === 'child_process') {
            return {
                spawn: fakeSpawn,
                execSync: cmd => {
                    if (typeof cmd === 'string' && cmd.startsWith('taskkill ')) {
                        calls.kills.push(cmd);
                        return '';
                    }
                    throw new Error('NO_REAL_EXECUTION');
                },
                execFile: () => { throw new Error('NO_REAL_EXECFILE'); }
            };
        }
        if (name === 'dotenv') return { config: () => {} };
        if (name === 'os') return { platform: () => 'win32', tmpdir: () => 'X:\\fake-tmp' };
        if (name === './commandSecurity') {
            return { checkCommands: () => securityResult };
        }
        return require(name);
    };

    vm.runInNewContext(source, {
        require: fakeRequire,
        __dirname: pluginDir,
        process: fakeProcess,
        Buffer,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        console: {
            log: s => calls.out.push(s),
            error: s => calls.err.push(s)
        }
    }, { filename: 'PowerShellExecutor.js', timeout: 5000 });

    stdin.emit('data', JSON.stringify(args));
    await stdin.listeners('end')[0]();
    return calls;
}

function runRealExecutor(payload, envOverrides = {}, hardTimeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        const startedAt = Date.now();
        const child = spawn(process.execPath, [entryPath], {
            cwd: pluginDir,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            env: { ...process.env, ...envOverrides }
        });
        let stdout = '';
        let stderr = '';
        let stdoutEnded = false;
        let stderrEnded = false;
        let settled = false;

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { execSync(`taskkill /F /T /PID ${child.pid}`, { windowsHide: true, stdio: 'ignore' }); } catch { /* ignore kill error */ }
            reject(new Error(`PowerShellExecutor subprocess exceeded hardTimeoutMs=${hardTimeoutMs}; stdout=${stdout.slice(0, 300)}`));
        }, hardTimeoutMs);

        child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
        child.stdout.once('end', () => { stdoutEnded = true; });
        child.stderr.once('end', () => { stderrEnded = true; });

        child.once('error', err => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(err);
        });

        child.once('close', (code, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({
                code,
                signal,
                durationMs: Date.now() - startedAt,
                stdout,
                stderr,
                stdoutEnded,
                stderrEnded
            });
        });

        child.stdin.write(JSON.stringify(payload));
        child.stdin.end();
    });
}

function killPidQuietly(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
        execSync(`taskkill /F /T /PID ${pid}`, { windowsHide: true, stdio: 'ignore' });
    } catch {
        // already exited
    }
}

async function waitForFile(filePath, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) return true;
        await new Promise(r => setTimeout(r, 100));
    }
    return fs.existsSync(filePath);
}

function extractPid(text, key) {
    const m = new RegExp(`${key}=(\\d+)`).exec(text);
    return m ? Number.parseInt(m[1], 10) : null;
}

test('VM: blocking mode closes stdin, uses -NonInteractive, and settles via drain window when grandchild holds pipes', async () => {
    const res = await runInVm({ command: 'Write-Output ok' }, {
        onSpawn: child => {
            setImmediate(() => {
                child.stdout.write('CAPTURED_BEFORE_EXIT\n');
                // Simulate Windows inherited write handle: child exits, but pipes never EOF and close never fires.
                child.emit('exit', 0, null);
            });
        }
    });

    assert.equal(res.spawns.length, 1);
    const [, argv, opts] = res.spawns[0];
    assert.ok(argv.includes('-NonInteractive'));
    assert.ok(argv.includes('-NoProfile'));
    assert.ok(argv.includes('-File'));
    assert.deepEqual(Array.from(opts.stdio), ['ignore', 'pipe', 'pipe']);
    const child = res.children[0];
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
    assert.equal(child.unrefCalled, true);
    assert.equal(res.unlinks.length, 1);
    assert.deepEqual(res.exits, []);

    const payload = JSON.parse(res.out.at(-1));
    assert.equal(payload.status, 'success');
    assert.equal(typeof payload.result.notice, 'string');
    assert.ok(payload.result.content[0].text.includes('CAPTURED_BEFORE_EXIT'));
    assert.ok(payload.result.content[0].text.includes('> [!WARNING]'));
});

test('VM: blocking timeout kills child tree, removes temp script, and reports sanitized EXECUTION_TIMEOUT', async () => {
    const res = await runInVm({ command: 'Write-Output PRIVATE_COMMAND_MARKER' }, {
        env: { VCP_PS_BLOCKING_TIMEOUT_MS: '1000' },
        onSpawn: child => {
            setImmediate(() => {
                child.stdout.write('PRIVATE_TIMEOUT_STDOUT');
                child.stderr.write('PRIVATE_TIMEOUT_STDERR ' + FAKE_CODE);
            });
        }
    });

    assert.equal(res.kills.length, 1);
    assert.ok(res.kills[0].includes('/PID 999999'));
    assert.equal(res.unlinks.length, 1);
    assert.equal(res.children[0].stdout.destroyed, true);
    assert.equal(res.children[0].stderr.destroyed, true);
    assert.equal(res.children[0].unrefCalled, true);
    assert.deepEqual(res.exits, [1]);

    const diag = JSON.parse(res.out[0]);
    assert.deepEqual(diag, JSON.parse(res.err.at(-1)));
    assert.equal(diag.status, 'error');
    assert.equal(diag.code, 'EXECUTION_TIMEOUT');
    assert.equal(diag.stage, 'execution');
    assert.equal(diag.execution.timeoutMs, 1000);
    assert.ok(diag.execution.stdoutBytes > 0);
    assert.ok(diag.execution.stderrBytes > 0);

    const combined = JSON.stringify([...res.out, ...res.err]);
    for (const secret of ['PRIVATE_COMMAND_MARKER', 'PRIVATE_TIMEOUT_STDOUT', 'PRIVATE_TIMEOUT_STDERR', FAKE_CODE]) {
        assert.equal(combined.includes(secret), false, `leaked ${secret}`);
    }
});

test('VM: background mode spawns with stdio ignore and unrefs child process upon completion', async () => {
    const res = await runInVm({ command: 'Write-Output ok', executionType: 'background' }, {
        onSpawn: child => {
            child.exitCode = 0;
            setImmediate(() => child.emit('exit', 0, null));
        }
    });

    assert.equal(res.spawns.length, 1);
    assert.equal(res.spawns[0][2].stdio, 'ignore');
    assert.equal(res.children[0].unrefCalled, true);
    assert.deepEqual(res.exits, []);
    assert.equal(JSON.parse(res.out.at(-1)).status, 'success');
});

test('E2E: blocking mode with detached node daemon returns promptly while daemon survives', {
    skip: process.platform !== 'win32'
}, async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ps-e2e-detach-'));
    const isolatedTmp = path.join(workDir, 'tmp');
    fs.mkdirSync(isolatedTmp);
    let daemonPid = null;
    try {
        const daemonScript = path.join(workDir, 'daemon.js');
        const launcherScript = path.join(workDir, 'launcher.js');
        const markerFile = path.join(workDir, 'daemon-alive.txt');
        const outLog = path.join(workDir, 'daemon.out');
        const errLog = path.join(workDir, 'daemon.err');

        fs.writeFileSync(daemonScript, [
            "const fs = require('fs');",
            'setTimeout(() => { try { fs.writeFileSync(process.argv[2], "SURVIVED"); } catch {} }, 2500);',
            'setTimeout(() => {}, 5000);'
        ].join('\n'));
        fs.writeFileSync(launcherScript, [
            "const fs = require('fs');",
            "const { spawn } = require('child_process');",
            `const out = fs.openSync(${JSON.stringify(outLog)}, 'a');`,
            `const err = fs.openSync(${JSON.stringify(errLog)}, 'a');`,
            `const child = spawn(process.execPath, [${JSON.stringify(daemonScript)}, ${JSON.stringify(markerFile)}], { detached: true, windowsHide: true, stdio: ['ignore', out, err] });`,
            'child.unref();',
            'console.log("DAEMON_PID=" + child.pid);'
        ].join('\n'));

        const cmd = `Write-Output 'BEFORE_DAEMON'; & node '${launcherScript}'; Write-Output 'AFTER_DAEMON'`;
        const res = await runRealExecutor(
            { command: cmd, executionType: 'blocking' },
            { TEMP: isolatedTmp, TMP: isolatedTmp },
            10000
        );

        assert.equal(res.code, 0, `stderr=${res.stderr}`);
        assert.equal(res.stdoutEnded, true);
        assert.equal(res.stderrEnded, true);
        assert.ok(res.durationMs < 4500, `expected exit before daemon lifetime, got ${res.durationMs}ms`);

        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.status, 'success');
        assert.equal(typeof parsed.result.notice, 'string');
        const text = parsed.result.content[0].text;
        assert.ok(text.includes('BEFORE_DAEMON'));
        assert.ok(text.includes('AFTER_DAEMON'));
        daemonPid = extractPid(text, 'DAEMON_PID');
        assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);

        const survived = await waitForFile(markerFile, 3500);
        assert.equal(survived, true, 'detached daemon should survive after executor closes inherited pipes');

        const leftoverScripts = fs.readdirSync(isolatedTmp).filter(f => f.startsWith('vcp-server-ps-'));
        assert.deepEqual(leftoverScripts, []);
    } finally {
        killPidQuietly(daemonPid);
        await new Promise(r => setTimeout(r, 150));
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
});

test('E2E: blocking mode with Start-Process redirected daemon returns promptly while daemon survives', {
    skip: process.platform !== 'win32'
}, async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ps-e2e-sp-'));
    const isolatedTmp = path.join(workDir, 'tmp');
    fs.mkdirSync(isolatedTmp);
    let daemonPid = null;
    try {
        const daemonScript = path.join(workDir, 'daemon.js');
        const markerFile = path.join(workDir, 'sp-alive.txt');
        const outLog = path.join(workDir, 'sp.out');
        const errLog = path.join(workDir, 'sp.err');

        fs.writeFileSync(daemonScript, [
            "const fs = require('fs');",
            'setTimeout(() => { try { fs.writeFileSync(process.argv[2], "SP_SURVIVED"); } catch {} }, 2500);',
            'setTimeout(() => {}, 5000);'
        ].join('\n'));

        const cmd = [
            `$p = Start-Process -FilePath '${process.execPath}' -ArgumentList @('${daemonScript}', '${markerFile}') -RedirectStandardOutput '${outLog}' -RedirectStandardError '${errLog}' -PassThru`,
            'Write-Output ("SP_STARTED_PID=" + $p.Id)'
        ].join('; ');

        const res = await runRealExecutor(
            { command: cmd, executionType: 'blocking', tool_password: FAKE_CODE },
            { TEMP: isolatedTmp, TMP: isolatedTmp, DECRYPTED_AUTH_CODE: FAKE_CODE },
            10000
        );

        assert.equal(res.code, 0, `stderr=${res.stderr}`);
        assert.ok(res.durationMs < 4500, `expected exit before daemon lifetime, got ${res.durationMs}ms`);

        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.status, 'success');
        assert.equal(typeof parsed.result.notice, 'string');
        const text = parsed.result.content[0].text;
        daemonPid = extractPid(text, 'SP_STARTED_PID');
        assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);

        const survived = await waitForFile(markerFile, 3500);
        assert.equal(survived, true, 'Start-Process daemon should survive after executor closes inherited pipes');

        const leftoverScripts = fs.readdirSync(isolatedTmp).filter(f => f.startsWith('vcp-server-ps-'));
        assert.deepEqual(leftoverScripts, []);
    } finally {
        killPidQuietly(daemonPid);
        await new Promise(r => setTimeout(r, 150));
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
});

test('E2E: background mode with detached daemon exits cleanly without hanging on inherited pipes', {
    skip: process.platform !== 'win32'
}, async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ps-e2e-bg-'));
    let daemonPid = null;
    const logsBefore = new Set(fs.readdirSync(pluginDir).filter(f => f.endsWith('.log')));
    try {
        const daemonScript = path.join(workDir, 'daemon.js');
        const launcherScript = path.join(workDir, 'launcher.js');
        const outLog = path.join(workDir, 'bg.out');
        const errLog = path.join(workDir, 'bg.err');

        fs.writeFileSync(daemonScript, 'setTimeout(() => {}, 7000);');
        fs.writeFileSync(launcherScript, [
            "const fs = require('fs');",
            "const { spawn } = require('child_process');",
            `const out = fs.openSync(${JSON.stringify(outLog)}, 'a');`,
            `const err = fs.openSync(${JSON.stringify(errLog)}, 'a');`,
            `const child = spawn(process.execPath, [${JSON.stringify(daemonScript)}], { detached: true, windowsHide: true, stdio: ['ignore', out, err] });`,
            'child.unref();',
            'console.log("BG_DAEMON_PID=" + child.pid);'
        ].join('\n'));

        const res = await runRealExecutor(
            { command: `& node '${launcherScript}'`, executionType: 'background' },
            {},
            12000
        );

        assert.equal(res.code, 0, `stderr=${res.stderr}`);
        assert.ok(res.durationMs < 6500, `expected background mode exit before 7s daemon lifetime, got ${res.durationMs}ms`);

        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.status, 'success');
        const text = parsed.result.content[0].text;
        daemonPid = extractPid(text, 'BG_DAEMON_PID');
        assert.ok(Number.isInteger(daemonPid) && daemonPid > 0);

        const logsAfter = fs.readdirSync(pluginDir).filter(f => f.endsWith('.log') && !logsBefore.has(f));
        assert.deepEqual(logsAfter, []);
    } finally {
        killPidQuietly(daemonPid);
        await new Promise(r => setTimeout(r, 150));
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
});

test('E2E: blocking mode closes child stdin so stdin-reading child gets immediate EOF', {
    skip: process.platform !== 'win32'
}, async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ps-e2e-stdin-'));
    const isolatedTmp = path.join(workDir, 'tmp');
    fs.mkdirSync(isolatedTmp);
    try {
        const readerScript = path.join(workDir, 'read-stdin.js');
        fs.writeFileSync(readerScript, [
            'let total = 0;',
            'process.stdin.on("data", c => { total += c.length; });',
            'process.stdin.on("end", () => { console.log("STDIN_EOF:" + total); });',
            'process.stdin.resume();'
        ].join('\n'));

        const res = await runRealExecutor(
            { command: `& node '${readerScript}'`, executionType: 'blocking' },
            { TEMP: isolatedTmp, TMP: isolatedTmp },
            8000
        );

        assert.equal(res.code, 0, `stderr=${res.stderr}`);
        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.status, 'success');
        assert.equal(parsed.result.notice, undefined);
        assert.ok(parsed.result.content[0].text.includes('STDIN_EOF:0'));

        const leftoverScripts = fs.readdirSync(isolatedTmp).filter(f => f.startsWith('vcp-server-ps-'));
        assert.deepEqual(leftoverScripts, []);
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
});

test('E2E: real blocking timeout terminates child tree, cleans temp script, and returns EXECUTION_TIMEOUT', {
    skip: process.platform !== 'win32'
}, async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ps-e2e-timeout-'));
    const isolatedTmp = path.join(workDir, 'tmp');
    fs.mkdirSync(isolatedTmp);
    try {
        const res = await runRealExecutor(
            { command: "Write-Output 'SECRET_PARTIAL_MARKER'; Start-Sleep -Seconds 20", executionType: 'blocking' },
            { TEMP: isolatedTmp, TMP: isolatedTmp, VCP_PS_BLOCKING_TIMEOUT_MS: '1500' },
            10000
        );

        assert.equal(res.code, 1);
        assert.ok(res.durationMs < 7000, `expected internal timeout well before 20s sleep, got ${res.durationMs}ms`);

        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.status, 'error');
        assert.equal(parsed.code, 'EXECUTION_TIMEOUT');
        assert.equal(parsed.stage, 'execution');
        assert.equal(parsed.execution.timeoutMs, 1500);
        assert.ok(parsed.execution.stdoutBytes > 0);
        assert.equal(res.stdout.includes('SECRET_PARTIAL_MARKER'), false);
        assert.equal(res.stderr.includes('SECRET_PARTIAL_MARKER'), false);

        const leftoverScripts = fs.readdirSync(isolatedTmp).filter(f => f.startsWith('vcp-server-ps-'));
        assert.deepEqual(leftoverScripts, []);
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
});

test('E2E: ordinary UTF-8 blocking command finishes on normal fast path without warning', {
    skip: process.platform !== 'win32'
}, async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-ps-e2e-utf8-'));
    const isolatedTmp = path.join(workDir, 'tmp');
    fs.mkdirSync(isolatedTmp);
    try {
        const res = await runRealExecutor(
            { command: "Write-Output '中文输出正常_OK'", executionType: 'blocking' },
            { TEMP: isolatedTmp, TMP: isolatedTmp },
            8000
        );

        assert.equal(res.code, 0, `stderr=${res.stderr}`);
        const parsed = JSON.parse(res.stdout.trim());
        assert.equal(parsed.status, 'success');
        assert.equal(parsed.result.notice, undefined);
        assert.ok(parsed.result.content[0].text.includes('中文输出正常_OK'));

        const leftoverScripts = fs.readdirSync(isolatedTmp).filter(f => f.startsWith('vcp-server-ps-'));
        assert.deepEqual(leftoverScripts, []);
    } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore cleanup error */ }
    }
});