'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8').replace(/\r\n/g, '\n');
function section(start, end) {
    const a = source.indexOf(start), b = source.indexOf(end, a);
    assert.ok(a >= 0 && b > a, 'production route anchors must exist');
    return source.slice(a, b);
}

function harness() {
    const middleware = [];
    let handler, calls = 0, saves = 0, fail = true;
    const ipBlacklist = ['192.0.2.99'];
    const context = {
        app: { use(fn) { middleware.push(fn); }, post(route, fn) { handler = fn; } },
        console: { log() {}, warn() {}, error() {} },
        ipBlacklist, apiErrorCounts: new Map(), MAX_API_ERRORS: 5,
        saveBlacklist() { saves++; },
        DEBUG_MODE: false, serverKey: 'test-key',
        normalizeHumanToolRequest: require('../modules/humanToolRequest.js').normalizeHumanToolRequest,
        pluginManager: { async processToolCall() {
            calls++;
            if (fail) throw new Error(calls % 2 ? 'service startup failed' : '{"plugin_execution_error":"timeout"}');
            return { status: 'success' };
        } }
    };
    // Include the production error-accounting function, if present, so the old
    // implementation reproduces the five-failure ban in this regression test.
    vm.runInNewContext(section('// 新增：IP追踪中间件', '\napp.use((req, res, next) => {\n    if (isServerDraining())'), context);
    const blacklist = middleware.at(-1);
    vm.runInNewContext(section('// General API authentication (Bearer token)', '// Model allowlists'), context);
    const authenticate = middleware.at(-1);
    vm.runInNewContext(section("app.post('/v1/human/tool'", '// --- Admin API Router'), context);
    return {
        ipBlacklist, calls: () => calls, saves: () => saves,
        recover() { fail = false; },
        async request(ip = '::ffff:192.0.2.10', token = 'test-key') {
            const req = {
                ip,
                path: '/v1/human/tool',
                body: '<<<[TOOL_REQUEST]>>>\ntool_name:「始」DailyNoteSearcher「末」,\nquery:「始」fixture「末」\n<<<[END_TOOL_REQUEST]>>>',
                headers: { authorization: `Bearer ${token}` },
                is: () => false
            };
            const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
            let allowed = false;
            blacklist(req, res, () => { authenticate(req, res, () => { allowed = true; }); });
            if (allowed) await handler(req, res);
            return res;
        }
    };
}

test('repeated plugin exceptions return errors without banning the authenticated caller', async () => {
    const h = harness();
    for (let i = 0; i < 6; i++) {
        const res = await h.request();
        assert.equal(res.statusCode, 500);
        assert.ok(res.body.error || res.body.plugin_execution_error);
    }
    assert.deepEqual(h.ipBlacklist, ['192.0.2.99']);
    assert.equal(h.saves(), 0);
    h.recover();
    assert.equal((await h.request()).statusCode, 200);
    assert.equal(h.calls(), 7);
});

test('existing blacklist entries still block tool execution', async () => {
    const h = harness();
    assert.equal((await h.request('::ffff:192.0.2.99')).statusCode, 403);
    assert.equal(h.calls(), 0);
});

test('invalid API credentials still block tool execution', async () => {
    const h = harness();
    assert.equal((await h.request('192.0.2.10', 'wrong-key')).statusCode, 401);
    assert.equal(h.calls(), 0);
});
