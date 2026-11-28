'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { responseError, safeErrorFields, isBridgeFailure, sendFailure } = require('../modules/upstreamErrors');
const { BoundedJsonlWriter } = require('../modules/diagnostics/requestDiagnostics');

const cpu = 'system_cpu_overloaded';
const gatewayId = '2026112306322700000000000000TestAb12';
const privateText = 'fixture-private-text-must-not-escape';
const cpuBody = () => ({ error: { type: 'new_api_error', code: cpu, message: privateText } });
function decode(body, { status = 503, headers = { 'x-oneapi-request-id': gatewayId }, raw } = {}) {
    return responseError({
        status, headers: { get: name => headers[name] ?? null },
        body: Readable.from([Buffer.from(raw === undefined ? JSON.stringify(body) : raw)])
    }, { phase: 'tool_continuation', attempt: 1 });
}
function output(error, stream) {
    const chunks = [];
    const res = {
        statusCode: 0, status(n) { this.statusCode = n; return this; },
        setHeader() {}, write(s) { chunks.push(s); }, end() { this.writableEnded = true; },
        json(obj) { chunks.push(JSON.stringify(obj)); this.end(); }
    };
    sendFailure(res, error, stream);
    const wire = chunks.join('');
    assert.ok(!wire.includes(privateText));
    if (!stream) return { http: res.statusCode, fields: JSON.parse(wire).error,
                         visible: JSON.parse(wire).error.message };
    const lines = wire.split('\n').filter(l => l.startsWith('data: '));
    assert.equal(lines.length, 2);
    assert.equal(lines[1], 'data: [DONE]');
    const packet = JSON.parse(lines[0].slice(6));
    return { http: res.statusCode, fields: packet.error, visible: packet.choices[0].delta.content };
}

test('explicit NewAPI 503 CPU overload survives parsing, without becoming a bridge error', async () => {
    const e = await decode(cpuBody());
    assert.equal(e.code, cpu);
    assert.equal(e.requestId, gatewayId);
    assert.equal(isBridgeFailure(e), false);
    assert.equal(e.retryableTokenFailure, false);
    assert.deepEqual(safeErrorFields(e), {status:503, code:cpu, phase:'tool_continuation', attempt:1, requestId:gatewayId});
});
for (const stream of [true, false]) {
    test(`client sees the reason and correlation ID in ${stream ? 'SSE' : 'JSON'}`, async () => {
        const x = output(await decode(cpuBody()), stream);
        assert.equal(x.http, stream ? 200 : 503);
        assert.equal(x.fields.code, cpu);
        assert.equal(x.fields.requestId, gatewayId);
        assert.match(x.visible, /CPU\s*过载/i);
        assert.ok(x.visible.includes(gatewayId));
    });
}
test('structured diagnostics preserve CPU code and gateway ID, not the remote message', async () => {
    const e = safeErrorFields(await decode(cpuBody()));
    const w = new BoundedJsonlWriter({ enabled:true, role:'main' });
    let data;
    w.enqueue = line => { data = JSON.parse(line); return true; };
    w.writeEvent({ upstreamPhase:e.phase, upstreamStatus:e.status, upstreamCode:e.code,
                   upstreamRequestId:e.requestId, upstreamAttempt:e.attempt, body:privateText });
    assert.equal(data.upstreamCode, cpu);
    assert.equal(data.upstreamRequestId, gatewayId);
    assert.ok(!JSON.stringify(data).includes(privateText));
});
test('gateway ID remains available for an otherwise unclassified 503', async () => {
    const e = await decode(null, {raw:'not-json'});
    assert.equal(e.code, 'unknown');
    assert.equal(e.requestId, gatewayId);
    assert.doesNotMatch(output(e, true).visible, /CPU\s*过载/i);
});
test('a string in a message, a different error type, or a different HTTP status is not CPU proof', async () => {
    for (const [body,status] of [
        [{error:{message:cpu}},503], [{error:{code:cpu,type:'bridge_error'}},503],
        [{error:{code:cpu}},503], [cpuBody(),429], [cpuBody(),401],
        [{code:cpu,error:{type:'new_api_error'}},503]
    ]) {
        const e = await decode(body,{status});
        assert.equal(e.code,'unknown');
        assert.doesNotMatch(output(e, false).visible,/CPU\s*过载/i);
    }
});
test('an unusable gateway ID is discarded, not printed; existing standard ID still works', async () => {
    for (const bad of ['a'.repeat(97),'private\nheader','<script>','has spaces']) {
        const e = await decode(cpuBody(),{headers:{'x-oneapi-request-id':bad}});
        assert.equal(e.requestId,null);
        assert.ok(!output(e,true).visible.includes(bad));
    }
    const normal = await decode({error:{code:'runner_result_missing'}},
        {headers:{'x-request-id':'req-existing'}});
    assert.equal(normal.requestId,'req-existing');
    assert.equal(normal.code,'runner_result_missing');
});