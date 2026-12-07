'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const util = require('node:util');

const vcpLog = require('../Plugin/VCPLog/VCPLog');
const { createDefaultExecutionBridgeRegistry } = require('../modules/pluginBridgeRegistry');

test('VCPLog.initialize redacts VCP_Key and sensitive config fields in DebugMode without mutating config', t => {
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => { logged.push(args); };
    t.after(() => { console.log = origLog; });

    const circular = { safeFlag: true, password: 'nested-secret-password' };
    circular.self = circular;

    const config = {
        DebugMode: true,
        PORT: 6005,
        VCP_Key: 'synthetic-vcp-secret-key-999',
        VCPKey: 'synthetic-vcp-camel-key-666',
        API_Key: 'synthetic-api-key-888',
        APIKey: 'synthetic-api-camel-key-555',
        JWTToken: 'synthetic-jwt-token-444',
        SSHPassword: 'synthetic-ssh-pass-333',
        authToken: 'synthetic-token-777',
        emptySecret: '',
        cacheKey: 'non-secret-cache-key',
        nested: circular
    };

    vcpLog.initialize(config);

    const initCall = logged.find(args => String(args[0] || '').includes('[VCPLog] Initializing with config:'));
    assert.ok(initCall, 'expected VCPLog initialize debug log');
    const serialized = util.inspect(initCall[1], { depth: 6 });

    assert.doesNotMatch(serialized, /synthetic-vcp-secret-key-999/);
    assert.doesNotMatch(serialized, /synthetic-vcp-camel-key-666/);
    assert.doesNotMatch(serialized, /synthetic-api-key-888/);
    assert.doesNotMatch(serialized, /synthetic-api-camel-key-555/);
    assert.doesNotMatch(serialized, /synthetic-jwt-token-444/);
    assert.doesNotMatch(serialized, /synthetic-ssh-pass-333/);
    assert.doesNotMatch(serialized, /synthetic-token-777/);
    assert.doesNotMatch(serialized, /nested-secret-password/);
    assert.equal(initCall[1].VCP_Key, '[REDACTED]');
    assert.equal(initCall[1].VCPKey, '[REDACTED]');
    assert.equal(initCall[1].API_Key, '[REDACTED]');
    assert.equal(initCall[1].APIKey, '[REDACTED]');
    assert.equal(initCall[1].JWTToken, '[REDACTED]');
    assert.equal(initCall[1].SSHPassword, '[REDACTED]');
    assert.equal(initCall[1].authToken, '[REDACTED]');
    assert.equal(initCall[1].nested.password, '[REDACTED]');
    assert.equal(initCall[1].nested.self, '[Circular]');
    assert.equal(initCall[1].emptySecret, '');
    assert.equal(initCall[1].DebugMode, true);
    assert.equal(initCall[1].PORT, 6005);
    assert.equal(initCall[1].cacheKey, 'non-secret-cache-key');
    assert.equal(initCall[1].nested.safeFlag, true);

    // 原始配置对象不得被篡改
    assert.equal(config.VCP_Key, 'synthetic-vcp-secret-key-999');
    assert.equal(config.API_Key, 'synthetic-api-key-888');
    assert.equal(config.nested.password, 'nested-secret-password');
});

test('pluginBridgeRegistry local-stdio redacts tool_password and nested secrets in debugLog while passing intact args to executeStdio', async () => {
    const registry = createDefaultExecutionBridgeRegistry();
    const debugCalls = [];
    let receivedExecutionParam = null;

    const plugin = {
        name: 'ServerPowerShellExecutor',
        pluginType: 'synchronous',
        communication: { protocol: 'stdio' }
    };
    const makeContext = onExec => ({
        debugMode: false,
        toolName: 'ServerPowerShellExecutor',
        requestIp: '127.0.0.1',
        executionOptions: {},
        debugLog: (...args) => { debugCalls.push(args.join(' ')); },
        debugWarn: () => {},
        triggerSleepDream: () => {},
        filterFuzzyDiff: () => {},
        getTimestamp: () => '2026-12-01T00:00:00Z',
        executeStdio: async (_name, param) => {
            onExec(param);
            return { status: 'success', result: JSON.stringify({ ok: true }) };
        }
    });

    // 1. 短载荷验证 tool_password 在 100 字符截断窗内明确变为 [REDACTED]
    const toolArgs = {
        maid: '赞妮',
        tool_password: 'synthetic-otp-999000',
        cmd: 'ok'
    };
    const result = await registry.execute(plugin, toolArgs, makeContext(param => {
        receivedExecutionParam = param;
    }));
    assert.deepEqual(result, { result: { ok: true } });

    const paramLog = debugCalls.find(line => line.includes('with prepared param:'));
    assert.ok(paramLog, 'expected local-stdio prepared param debug log');
    assert.match(paramLog, /"tool_password":"\[REDACTED\]"/);
    assert.doesNotMatch(paramLog, /synthetic-otp-999000/);
    assert.equal(receivedExecutionParam, JSON.stringify(toolArgs));
    assert.equal(toolArgs.tool_password, 'synthetic-otp-999000');

    // 2. 短嵌套载荷（总长 <= 100 字符）验证 Authorization / apiKey / APIKey 均不被截断掩盖
    debugCalls.length = 0;
    let nestedExecutionParam = null;
    const nestedArgs = {
        h: {
            Authorization: 'Bearer synth-tok',
            apiKey: 'synth-k1',
            APIKey: 'synth-k2'
        }
    };
    await registry.execute(plugin, nestedArgs, makeContext(param => {
        nestedExecutionParam = param;
    }));
    const nestedLog = debugCalls.find(line => line.includes('with prepared param:'));
    assert.ok(nestedLog, 'expected nested local-stdio prepared param debug log');
    assert.match(nestedLog, /"Authorization":"\[REDACTED\]"/);
    assert.match(nestedLog, /"apiKey":"\[REDACTED\]"/);
    assert.match(nestedLog, /"APIKey":"\[REDACTED\]"/);
    assert.doesNotMatch(nestedLog, /synth-tok|synth-k1|synth-k2/);
    assert.equal(nestedExecutionParam, JSON.stringify(nestedArgs));
    assert.equal(nestedArgs.h.Authorization, 'Bearer synth-tok');

    // 3. 长载荷验证 100 字符截断仍保留且不泄露 tool_password
    debugCalls.length = 0;
    let longExecutionParam = null;
    const longArgs = {
        tool_password: 'synthetic-long-otp-123456',
        command: 'Write-Output ' + 'x'.repeat(140)
    };
    await registry.execute(plugin, longArgs, makeContext(param => {
        longExecutionParam = param;
    }));
    const longLog = debugCalls.find(line => line.includes('with prepared param:'));
    assert.ok(longLog && longLog.endsWith('...'), 'expected truncated logParam ending with ...');
    assert.match(longLog, /"tool_password":"\[REDACTED\]"/);
    assert.doesNotMatch(longLog, /synthetic-long-otp-123456/);
    assert.equal(longExecutionParam, JSON.stringify(longArgs));

    // 空参数对象保持 null 语义
    let emptyParam = 'unset';
    await registry.execute(plugin, {}, {
        debugMode: false,
        toolName: 'ServerPowerShellExecutor',
        requestIp: '127.0.0.1',
        executionOptions: {},
        debugLog: () => {},
        debugWarn: () => {},
        triggerSleepDream: () => {},
        filterFuzzyDiff: () => {},
        getTimestamp: () => '2026-12-01T00:00:00Z',
        executeStdio: async (_name, param) => {
            emptyParam = param;
            return { status: 'success', result: JSON.stringify({ ok: true }) };
        }
    });
    assert.equal(emptyParam, null);
});