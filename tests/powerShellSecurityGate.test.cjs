'use strict';
// Production gate is evaluated in a VM with FAKE fs, process, parser and spawn.
// No sample can reach a real shell, filesystem write or production credential.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const security = require('../Plugin/PowerShellExecutor/commandSecurity');
const pluginDir = path.resolve(__dirname, '../Plugin/PowerShellExecutor');
const source = fs.readFileSync(path.join(pluginDir, 'PowerShellExecutor.js'), 'utf8');
const securitySource = fs.readFileSync(path.join(pluginDir, 'commandSecurity.js'), 'utf8');
const forbidden = ['rm', 'del', 'format', 'rmdir'];
const auth = ['Set-Content', 'Remove-Item'];
const FAKE_CODE = 'unit-test-code-not-a-credential';

function decision(name) {
    return security.evaluateFacts({ version: 1, results: [{
        errors: [], facts: [{
            kind: 'command', name, resolved: name, inlineBlock: false,
            dotSource: false, providerReference: false, automationType: false,
            line: 1, column: 1
        }]
    }] }, forbidden, auth);
}

async function runGate(args, result, expectedCode = FAKE_CODE, execution = {}) {
    const stdin = new EventEmitter();
    const calls = { checks: [], spawns: [], native: [], writes: [], exits: [], out: [], err: [] };
    const fakeProcess = {
        stdin, env: { DECRYPTED_AUTH_CODE: expectedCode, SystemRoot: 'C:\\Windows' },
        exit: code => calls.exits.push(code)
    };
    const fakeFs = {
        existsSync: p => path.basename(p) === 'config.env',
        readFileSync: () => 'FORBIDDEN_COMMANDS=rm,del,format,rmdir\nAUTH_REQUIRED_COMMANDS=Set-Content,Remove-Item',
        writeFileSync: (...args) => calls.writes.push(args),
        unlinkSync: () => {},
        promises: {
            stat: async () => ({ size: 10 }),
            readFile: async () => Buffer.from('mock output'),
            unlink: async () => {}
        }
    };
    const fakeSpawn = (...args) => {
        calls.spawns.push(args);
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.pid = 999999;
        setImmediate(() => {
            if (execution.stdout) child.stdout.write(execution.stdout);
            if (execution.stderr) child.stderr.write(execution.stderr);
            child.stdout.end();
            child.stderr.end();
            child.emit('exit', execution.exitCode ?? 0);
            child.emit('close', execution.exitCode ?? 0);
        });
        return child;
    };
    const fakeRequire = name => {
        if (name === './developmentReads') return {
            plan: require('../Plugin/PowerShellExecutor/developmentReads').plan,
            run: async op => {
                calls.native.push({ kind: op.kind });
                if (execution.probeError) throw Object.assign(new Error('fake endpoint error'), { diagnosticCode: execution.probeError });
                return '{"ok":true,"scope":"local_admission_not_upstream_health"}';
            }
        };
        if (name === 'fs') return fakeFs;
        if (name === 'child_process') return {
            spawn: fakeSpawn, execSync: () => { throw new Error('NO_REAL_EXECUTION'); },
            execFile: (file, argv, opts, cb) => {
                calls.native.push({ file, argv, opts });
                cb(null, 'FAKE SERVICE STATUS');
            }
        };
        if (name === 'dotenv') return { config: () => {} };
        if (name === 'os') return { platform: () => 'win32', tmpdir: () => 'X:\\fake-tmp' };
        if (name === './commandSecurity') return {
            checkCommands: (...args) => { calls.checks.push(args); return result; }
        };
        return require(name);
    };
    vm.runInNewContext(source, {
        require: fakeRequire, __dirname: pluginDir, process: fakeProcess, Buffer,
        setTimeout, clearTimeout, setInterval, clearInterval,
        console: { log: s => calls.out.push(s), error: s => calls.err.push(s) }
    }, { filename: 'PowerShellExecutor.js', timeout: 2000 });
    stdin.emit('data', JSON.stringify(args));
    await stdin.listeners('end')[0]();
    return calls;
}

for (const name of ['format', 'Remove-Item', 'Invoke-Expression']) {
    const expected = decision(name);
    test(`gate ${expected.decision} rejects before execution without code`, async () => {
        const result = await runGate({ command: name }, expected);
        assert.equal(result.checks.length, 1);
        assert.equal(result.spawns.length, 0);
        assert.equal(result.writes.length, 0);
        assert.deepEqual(result.exits, [1]);
        const error = JSON.parse(result.err.at(-1));
        assert.equal(error.security.decision, expected.decision);
        assert.equal(error.security.canAuthorize, expected.canAuthorize);
    });
}
test('code never overrides forbidden', async () => {
    const result = await runGate({ command: 'format', tool_password: FAKE_CODE }, decision('format'));
    assert.equal(result.spawns.length, 0);
    assert.equal(result.writes.length, 0);
    assert.deepEqual(result.exits, [1]);
    assert.equal(JSON.parse(result.err.at(-1)).security.canAuthorize, false);
});
test('code allows review-required', async () => {
    const result = await runGate({ command: 'Invoke-Expression', tool_password: FAKE_CODE }, decision('Invoke-Expression'));
    assert.equal(result.spawns.length, 1);
    assert.deepEqual(result.exits, []);
});
test('authorized command needs exact code', async () => {
    for (const supplied of ['incorrect', undefined]) {
        const result = await runGate({ command: 'Remove-Item', tool_password: supplied }, decision('Remove-Item'));
        assert.equal(result.spawns.length, 0);
        assert.deepEqual(result.exits, [1]);
    }
});
test('correct code reaches FAKE execution only', async () => {
    const result = await runGate({ command: 'Remove-Item', tool_password: FAKE_CODE }, decision('Remove-Item'));
    assert.equal(result.spawns.length, 1);
    assert.deepEqual(result.exits, []);
});
test('missing expected code rejects', async () => {
    const result = await runGate({ command: 'Remove-Item', tool_password: FAKE_CODE }, decision('Remove-Item'), '');
    assert.equal(result.spawns.length, 0);
});
test('ordinary command works without a code', async () => {
    const result = await runGate({ command: "Write-Output 'format'" }, decision('Write-Output'));
    assert.equal(result.spawns.length, 1);
    assert.deepEqual(result.exits, []);
});
test('batch is checked once before execution; forbidden last stops whole batch', async () => {
    const result = await runGate({
        command1: "Write-Output 'format'", command2: 'format', tool_password: FAKE_CODE
    }, decision('format'));
    assert.deepEqual(Array.from(result.checks[0][0]), ["Write-Output 'format'", 'format']);
    assert.equal(result.checks.length, 1);
    assert.equal(result.spawns.length, 0);
});
test('parser result requiring review without code stops the production gate', async () => {
    const result = await runGate({ command: 'Write-Output ok' },
        security.evaluateFacts(null, forbidden, auth));
    assert.equal(result.spawns.length, 0);
    assert.equal(result.writes.length, 0);
});
test('parser result requiring review with code allows execution', async () => {
    const result = await runGate({ command: 'Write-Output ok', tool_password: FAKE_CODE },
        security.evaluateFacts(null, forbidden, auth));
    assert.equal(result.spawns.length, 1);
    assert.deepEqual(result.exits, []);
});

// Fault injection replaces only the parser process; no sample is executed.
function loadWithParser(stub) {
    const module = { exports: {} };
    vm.runInNewContext(securitySource, {
        module, __dirname: pluginDir, Buffer, process: { env: {} },
        require: name => name === 'node:child_process' ? { spawnSync: stub } : require(name)
    }, { timeout: 2000 });
    return module.exports;
}
for (const [label, child, expected] of [
    ['timeout', { error: { code: 'ETIMEDOUT' } }, 'PARSER_TIMEOUT'],
    ['exit error', { status: 1, stderr: 'SECRET' }, 'PARSER_PROCESS_FAILED'],
    ['output limit', { error: { code: 'ENOBUFS' } }, 'PARSER_PROCESS_FAILED'],
    ['malformed JSON', { status: 0, stdout: 'SECRET' }, 'PARSER_OUTPUT_INVALID'],
    ['wrong result count', { status: 0, stdout: '{"version":1,"results":[]}' }, 'PARSER_SCHEMA']
]) {
    test(`parser fault: ${label}`, () => {
        const checker = loadWithParser(() => child);
        const result = checker.checkCommands(['Write-Output ok'], forbidden, auth);
        assert.equal(result.decision, 'review-required');
        assert.equal(result.matchedKeyword, expected);
        assert.equal(JSON.stringify(result).includes('SECRET'), false);
    });
}
test('parser start exception fails closed', () => {
    const checker = loadWithParser(() => { throw new Error('SECRET'); });
    const result = checker.checkCommands(['Write-Output ok'], forbidden, auth);
    assert.equal(result.matchedKeyword, 'PARSER_START_FAILED');
    assert.equal(JSON.stringify(result).includes('SECRET'), false);
});test('background gate denies forbidden format even with code', async () => {
    const result = await runGate({
        command: 'format', executionType: 'background', tool_password: FAKE_CODE
    }, decision('format'));
    assert.equal(result.spawns.length, 0);
    assert.equal(result.writes.length, 0);
    assert.deepEqual(result.exits, [1]);
});
test('background gate denies review-required Invoke-Expression without code', async () => {
    const result = await runGate({
        command: 'Invoke-Expression', executionType: 'background'
    }, decision('Invoke-Expression'));
    assert.equal(result.spawns.length, 0);
    assert.equal(result.writes.length, 0);
    assert.deepEqual(result.exits, [1]);
});
test('background gate allows review-required Invoke-Expression with code', async () => {
    const result = await runGate({
        command: 'Invoke-Expression', executionType: 'background', tool_password: FAKE_CODE
    }, decision('Invoke-Expression'));
    assert.equal(result.spawns.length, 1);
    assert.deepEqual(result.exits, []);
});

function assertDiagnostic(result, code, stage, omitted = []) {
    assert.deepEqual(result.exits, [1]);
    assert.equal(result.out.length, 1, 'one machine-readable stdout response');
    const diagnostic = JSON.parse(result.out[0]);
    assert.deepEqual(diagnostic, JSON.parse(result.err.at(-1)));
    assert.equal(diagnostic.status, 'error');
    assert.equal(diagnostic.code, code);
    assert.equal(diagnostic.stage, stage);
    assert.equal(typeof diagnostic.error, 'string');
    assert.equal(result.err.some(line => line.includes('请向用户索取当前最新动态验证码')), false);
    const output = JSON.stringify([...result.out, ...result.err]);
    for (const value of [FAKE_CODE, ...omitted]) {
        assert.equal(output.includes(value), false, 'diagnostic leaked private input');
    }
    return diagnostic;
}

for (const [label, supplied, expected, code] of [
    ['missing argument', undefined, FAKE_CODE, 'AUTH_REQUIRED'],
    ['missing host value', FAKE_CODE, '', 'AUTH_UNAVAILABLE'],
    ['mismatched code', 'wrong-unit-code', FAKE_CODE, 'AUTH_INVALID']
]) {
    test(`structured authorization diagnostic: ${label}`, async () => {
        const command = 'Invoke-Expression PRIVATE_COMMAND_MARKER';
        const result = await runGate({ command, tool_password: supplied },
            decision('Invoke-Expression'), expected);
        assert.equal(result.spawns.length, 0);
        assert.equal(result.writes.length, 0);
        const d = assertDiagnostic(result, code, 'authorization',
            ['PRIVATE_COMMAND_MARKER', 'wrong-unit-code']);
        assert.equal(d.security.decision, 'review-required');
        assert.equal(d.security.canAuthorize, true);
    });
}

test('forbidden diagnostic stays forbidden with a valid synthetic code', async () => {
    const fact = {
        ...decision('format'), reason: 'PRIVATE_POLICY_MARKER',
        commandName: 'PRIVATE_COMMAND_MARKER', matchedKeyword: 'PRIVATE_POLICY_MARKER',
        commandIndex: 0, line: 1, column: 2
    };
    const result = await runGate({
        command: 'format PRIVATE_COMMAND_MARKER', tool_password: FAKE_CODE
    }, fact);
    assert.equal(result.spawns.length, 0);
    assert.equal(result.writes.length, 0);
    const d = assertDiagnostic(result, 'COMMAND_FORBIDDEN', 'security',
        ['PRIVATE_POLICY_MARKER', 'PRIVATE_COMMAND_MARKER']);
    assert.equal(d.security.canAuthorize, false);
    assert.equal(d.security.commandIndex, 0);
    assert.equal(d.security.line, 1);
    assert.equal(d.security.column, 2);
    assert.equal(Object.hasOwn(d.security, 'reason'), false);
    assert.equal(Object.hasOwn(d.security, 'commandName'), false);
});

test('authorized fake child failure reports execution stage without raw output', async () => {
    const command = 'Invoke-Expression PRIVATE_COMMAND_MARKER';
    const result = await runGate({ command, tool_password: FAKE_CODE },
        decision('Invoke-Expression'), FAKE_CODE, {
            exitCode: 7,
            stdout: 'PRIVATE_STDOUT_MARKER',
            stderr: 'PRIVATE_STDERR_MARKER ' + FAKE_CODE
        });
    assert.equal(result.spawns.length, 1);
    assert.equal(result.writes.length, 1);
    const d = assertDiagnostic(result, 'EXECUTION_FAILED', 'execution',
        ['PRIVATE_COMMAND_MARKER', 'PRIVATE_STDOUT_MARKER', 'PRIVATE_STDERR_MARKER']);
    assert.equal(Object.hasOwn(d, 'security'), false);
});

test('authorized success has no misleading authorization warning', async () => {
    const result = await runGate({
        command: 'Invoke-Expression', tool_password: FAKE_CODE
    }, decision('Invoke-Expression'));
    assert.equal(result.spawns.length, 1);
    assert.deepEqual(result.exits, []);
    assert.equal(JSON.parse(result.out.at(-1)).status, 'success');
    assert.equal(result.err.some(line => /需要验证码授权|AUTH_/.test(line)), false);
});

for (const field of ['tool_password', 'requireAdmin']) {
    test(`allow ignores a stale ${field} with or without a host code`, async () => {
        for (const hostCode of [FAKE_CODE, '']) {
            const result = await runGate({
                command: 'Write-Output ok', [field]: 'wrong-unit-code'
            }, decision('Write-Output'), hostCode);
            assert.equal(result.checks.length, 1);
            assert.equal(result.spawns.length, 1);
            assert.deepEqual(result.exits, []);
            assert.equal(JSON.parse(result.out.at(-1)).status, 'success');
            assert.equal([...result.out, ...result.err].join('').includes('wrong-unit-code'), false);
        }
    });
}

test('requireAdmin legacy credential alias keeps the same authorization semantics', async () => {
    const result = await runGate({
        command: 'Invoke-Expression', requireAdmin: FAKE_CODE
    }, decision('Invoke-Expression'));
    assert.equal(result.spawns.length, 1);
    assert.deepEqual(result.exits, []);
});

test('local service status uses a pinned native reader, no shell and no code', async () => {
    const r = await runGate({ command: 'sc.exe query EventLog' }, decision('sc.exe'), '');
    assert.equal(r.checks.length, 1);
    assert.equal(r.native.length, 1);
    assert.equal(r.native[0].file, 'C:\\Windows\\System32\\sc.exe');
    assert.deepEqual(Array.from(r.native[0].argv), ['query', 'EventLog']);
    assert.equal(r.native[0].opts.shell, false);
    assert.deepEqual(Object.keys(r.native[0].opts.env), ['SystemRoot']);
    assert.equal(r.spawns.length + r.writes.length + r.exits.length, 0);
    assert.equal(JSON.parse(r.out.at(-1)).status, 'success');
});

test('other verbs, compound, remote, dynamic and background requests retain their gate', async () => {
    for (const args of [
        { command: 'sc.exe query' }, { command: 'sc.exe query EventLog extra' },
        { command: 'sc.exe query $name' }, { command: 'sc.exe query EventLog\n' },
        { command: 'sc.exe \\\\host query EventLog' },
        { command: 'sc.exe query EventLog | Out-String' },
        { command: 'sc.exe stop FakeUnitTestService' },
        { command: 'sc.exe query EventLog', executionType: 'background' },
        { command1: 'sc.exe query EventLog', command2: 'Write-Output ok' }
    ]) {
        const r = await runGate(args, decision('sc.exe'));
        assert.equal(r.native.length + r.spawns.length + r.writes.length, 0);
        assertDiagnostic(r, 'AUTH_REQUIRED', 'authorization');
    }
});

test('local status never overrides explicit policy or parser review', async () => {
    const parsed = { version: 1, results: [{ errors: [], facts: [
        { kind: 'command', name: 'sc.exe', resolved: 'sc.exe', inlineBlock: false,
          dotSource: false, providerReference: false, automationType: false, line: 1, column: 1 }
    ] }] };
    for (const [result, code, stage] of [
        [security.evaluateFacts(parsed, [], ['sc']), 'AUTH_REQUIRED', 'authorization'],
        [security.evaluateFacts(parsed, ['sc'], []), 'COMMAND_FORBIDDEN', 'security'],
        [security.evaluateFacts(null, [], []), 'AUTH_REQUIRED', 'authorization']
    ]) {
        const r = await runGate({ command: 'sc.exe query EventLog' }, result);
        assert.equal(r.native.length + r.spawns.length + r.writes.length, 0);
        assertDiagnostic(r, code, stage);
    }
});

const bridgeHealth = 'Invoke-RestMethod -Uri http://127.0.0.1:8799/health';
test('registered health read reaches native reader without a code and never starts a shell', async () => {
    const r = await runGate({ command: bridgeHealth }, decision('Invoke-RestMethod'), '');
    assert.equal(r.checks.length, 1);
    assert.equal(r.native[0].kind, 'bridge-health');
    assert.equal(r.spawns.length + r.writes.length + r.exits.length, 0);
    assert.equal(JSON.parse(r.out.at(-1)).status, 'success');
});
test('health endpoint authorization has a separate execution diagnostic', async () => {
    const r = await runGate({command: bridgeHealth}, decision('Invoke-RestMethod'), '', {probeError:'PROBE_ACCESS_DENIED'});
    assertDiagnostic(r, 'PROBE_ACCESS_DENIED', 'execution');
    assert.equal(r.spawns.length, 0);
});
test('health read never admits a mixed batch, explicit policy, or parser failure before authorization', async () => {
    const facts = names => ({ version: 1, results: names.map(name => ({ errors: [], facts: [
        { kind: 'command', name, resolved:name, inlineBlock:false, dotSource:false,
          providerReference:false, automationType:false, line:1, column:1 }
    ] })) });
    for (const [args, checked, code] of [
        [{command1:bridgeHealth, command2:'Remove-Item FakeTestPath'}, security.evaluateFacts(facts(['Invoke-RestMethod','Remove-Item']), [], auth),'AUTH_REQUIRED'],
        [{command1:bridgeHealth, command2:'Stop-Service FakeTestService'}, security.evaluateFacts(facts(['Invoke-RestMethod','Stop-Service']), [], auth),'AUTH_REQUIRED'],
        [{command:bridgeHealth},security.evaluateFacts(facts(['Invoke-RestMethod']), [], ['Invoke-RestMethod']),'AUTH_REQUIRED'],
        [{command:bridgeHealth},security.evaluateFacts(facts(['Invoke-RestMethod']), ['Invoke-RestMethod'], []),'COMMAND_FORBIDDEN'],
        [{command:bridgeHealth},security.evaluateFacts(null, [], []),'AUTH_REQUIRED'],
        [{command:bridgeHealth, executionType:'background'}, decision('Invoke-RestMethod'),'AUTH_REQUIRED']
    ]) {
        const r = await runGate(args, checked);
        assert.equal(r.native.length + r.spawns.length + r.writes.length, 0);
        assertDiagnostic(r, code, code === 'COMMAND_FORBIDDEN' ? 'security' : 'authorization');
    }
});

function nativePolicy(names, forbiddenNames = [], authNames = []) {
    return security.evaluateFacts({ version: 1, results: names.map(name => ({ errors: [], facts: [
        { kind: 'command', name, resolved: name, inlineBlock: false, dotSource: false,
          providerReference: false, automationType: false, line: 1, column: 1 }
    ] })) }, forbiddenNames, authNames);
}
test('extended native reads accept just the registered argv and never invoke a shell', async () => {
    for (const [command, exe, argv] of [
        ['sc.exe queryex EventLog','sc.exe',['queryex','EventLog']],
        ['sc.exe getdisplayname EventLog','sc.exe',['getdisplayname','EventLog']],
        ['curl.exe --version','curl.exe',['--disable','--version']],
        ['curl.exe --help','curl.exe',['--disable','--help']],
        ['reg.exe /?','reg.exe',['/?']], ['schtasks.exe /?','schtasks.exe',['/?']]
    ]) {
        const r = await runGate({ command }, nativePolicy([exe]), '');
        assert.equal(r.native.length, 1);
        assert.equal(r.native[0].file, 'C:\\Windows\\System32\\' + exe);
        assert.equal(r.native[0].opts.cwd, 'C:\\Windows\\System32');
        assert.equal(r.native[0].opts.shell, false);
        assert.deepEqual(Array.from(r.native[0].argv), argv);
        assert.equal(r.spawns.length + r.writes.length + r.exits.length, 0);
    }
});
test('a batch of known read operations may run without a code; no partial execution on policy failure', async () => {
    const args = {command1:'sc.exe queryex EventLog',command2:'curl.exe --version'};
    const names = ['sc.exe','curl.exe'];
    const r = await runGate(args, nativePolicy(names));
    assert.equal(r.native.length, 2);
    assert.equal(r.spawns.length + r.writes.length + r.exits.length, 0);
    assert.equal(JSON.parse(r.out.at(-1)).status, 'success');
    for (const [attempt, facts, expected] of [
        [args, nativePolicy(names, [], ['curl']), 'AUTH_REQUIRED'],
        [args, nativePolicy(names, ['curl']), 'COMMAND_FORBIDDEN'],
        [{...args,command2:'Stop-Service FakeService'},nativePolicy(['sc.exe','Stop-Service']), 'AUTH_REQUIRED'],
        [{...args,command2:'Remove-Item FakeFile'},nativePolicy(['sc.exe','Remove-Item'], [], ['Remove-Item']), 'AUTH_REQUIRED'],
        [{command:'curl.exe --help extra'},nativePolicy(['curl.exe']), 'AUTH_REQUIRED'],
        [{command:'net.exe help'},nativePolicy(['net.exe'], [], ['net']), 'AUTH_REQUIRED'],
        [args,security.evaluateFacts(null, [], []), 'AUTH_REQUIRED']
    ]) {
        const out = await runGate(attempt, facts);
        assert.equal(out.native.length + out.spawns.length + out.writes.length, 0);
        assertDiagnostic(out, expected, expected === 'COMMAND_FORBIDDEN' ? 'security' : 'authorization');
    }
});

test('ordinary time, process and service reads compose with a reviewed native reader', async () => {
    const cmds = ['Get-Date -Format o', 'sc.exe query EventLog', 'Get-Process -Name node',
        'Get-Process -Id 12', 'Get-Service -Name EventLog', 'Get-Date'];
    const names = ['Get-Date','sc.exe','Get-Process','Get-Process','Get-Service','Get-Date'];
    const args = Object.fromEntries(cmds.map((c,i) => ['command' + (i+1),c]));
    const r = await runGate(args, nativePolicy(names), '');
    assert.equal(r.checks.length, 1);
    assert.equal(r.native.length, cmds.length);
    assert.equal(r.spawns.length + r.writes.length + r.exits.length, 0);
    assert.equal(JSON.parse(r.out.at(-1)).status, 'success');
    for (const [i,suffix] of [[0,"Get-Date -Format 'o'"],[2,"Get-Process -Name 'node'"],[3,'Get-Process -Id 12'],
        [4,"Get-Service -Name 'EventLog'"],[5,'Get-Date']]) {
        const p = r.native[i];
        assert.equal(p.file,'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
        assert.equal(p.opts.shell,false);
        assert.ok(p.argv.includes('-NoProfile'));
        assert.ok(p.argv.at(-1).endsWith(suffix));
    }
});
test('mixed reads reject unregistered shapes and unaccounted findings before the first child', async () => {
    const args = {command1:'sc.exe query EventLog', command2:'Get-Date'};
    const base = nativePolicy(['sc.exe','Get-Date']);
    for (const [input,result,expected] of [
        [args,nativePolicy(['sc.exe','Get-Date'],[],['Get-Date']),'AUTH_REQUIRED'],
        [args,nativePolicy(['sc.exe','Get-Date'],['Get-Date']),'COMMAND_FORBIDDEN'],
        [args,{...base,diagnostics:[...base.diagnostics,{...base.diagnostics[0],commandIndex:7}]},'AUTH_REQUIRED'],
        [args,{...base,diagnostics:[...base.diagnostics,...base.diagnostics]},'AUTH_REQUIRED'],
        [{...args,command2:'Get-Process -Name *'},nativePolicy(['sc.exe','Get-Process']),'AUTH_REQUIRED'],
        [{...args,command2:'Get-Date | Out-String'},base,'AUTH_REQUIRED'],
        [{...args,command2:'Get-Date -Format custom'},base,'AUTH_REQUIRED'],
        [{...args,command2:'Get-Date',command3:'Stop-Service Example'},nativePolicy(['sc.exe','Get-Date','Stop-Service']),'AUTH_REQUIRED'],
        [{...args,command3:'Remove-Item TestFixture'},nativePolicy(['sc.exe','Get-Date','Remove-Item'],[],['Remove-Item']),'AUTH_REQUIRED']
    ]) {
        const r = await runGate(input,result);
        assert.equal(r.native.length + r.spawns.length + r.writes.length,0);
        assertDiagnostic(r,expected,expected === 'COMMAND_FORBIDDEN' ? 'security' : 'authorization');
    }
});