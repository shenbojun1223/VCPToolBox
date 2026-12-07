'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    CONTROL_HEADER,
    RECEIPT_HEADER,
    SINGLE_ATTEMPT_HEADER,
    canonicalMessagesDigest,
    prepareRequestControlGate,
    handleRequestControlError,
    refuseVcpToolForbiddenReceipt
} = require('../modules/vcpToolForbiddenReceipt.js');
const {
    SourcePrivacyFallbackError,
    SourcePrivacyProcessingError,
    respondSourcePrivacyFailure
} = require('../modules/sourcePrivacyPolicy.js');

function createMockRes() {
    const res = {
        headersSent: false,
        writableEnded: false,
        destroyed: false,
        statusCode: 200,
        headers: {},
        body: null,
        status(code) { this.statusCode = code; return this; },
        setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
        getHeader(k) { return this.headers[String(k).toLowerCase()]; },
        json(payload) { this.headersSent = true; this.writableEnded = true; this.body = payload; return this; }
    };
    return res;
}

function makeValidTfrHeaders(body) {
    const control = {
        v: 'aicw-tfr/1',
        runId: 'run-unit-1',
        turn: 1,
        nonce: '0123456789abcdef0123456789abcdef',
        model: body.model,
        digest: canonicalMessagesDigest(body.messages)
    };
    return { [CONTROL_HEADER]: JSON.stringify(control) };
}

test('prepareRequestControlGate leaves ordinary requests untouched', () => {
    const res = createMockRes();
    const fetchFn = () => 'ordinary';
    const body = { model: 'gpt-test', stream: true, messages: [{ role: 'user', content: 'hi' }] };
    const gate = prepareRequestControlGate({ headers: {} }, res, body, fetchFn);
    assert.equal(gate.handled, false);
    assert.equal(gate.vcpToolForbiddenReceipt, null);
    assert.equal(gate.singleAttemptBudget, null);
    assert.equal(gate.requestFetchWithRetry, fetchFn);
    assert.equal(res.headersSent, false);
    assert.equal(res.getHeader(RECEIPT_HEADER), undefined);
});

test('prepareRequestControlGate fails closed on invalid TFR control header', () => {
    const res = createMockRes();
    const body = { model: 'gpt-test', stream: false, messages: [{ role: 'user', content: 'hi' }] };
    const gate = prepareRequestControlGate(
        { headers: { [CONTROL_HEADER]: 'not-valid-json' } },
        res,
        body,
        () => {}
    );
    assert.equal(gate.handled, true);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error.code, /^vcp_tfr_/);
    assert.match(String(res.getHeader(RECEIPT_HEADER)), /^rejected:/);
});

test('prepareRequestControlGate enforces single-attempt requires valid TFR and consumes once', () => {
    const res1 = createMockRes();
    const body = { model: 'gpt-test', stream: false, messages: [{ role: 'user', content: 'hi' }] };
    const gateNoTfr = prepareRequestControlGate(
        { headers: { [SINGLE_ATTEMPT_HEADER]: '1' } },
        res1,
        body,
        () => {}
    );
    assert.equal(gateNoTfr.handled, true);
    assert.equal(res1.statusCode, 400);
    assert.equal(res1.body.error.code, 'vcp_single_attempt_requires_tfr');
    assert.equal(res1.getHeader(RECEIPT_HEADER), undefined);

    const res2 = createMockRes();
    const receivedOpts = [];
    const baseFetch = (url, options, retryOptions) => {
        receivedOpts.push(retryOptions);
        retryOptions.attemptBudget.consume();
        return 'ok';
    };
    const gateOk = prepareRequestControlGate(
        { headers: { ...makeValidTfrHeaders(body), [SINGLE_ATTEMPT_HEADER]: '1' } },
        res2,
        body,
        baseFetch
    );
    assert.equal(gateOk.handled, false);
    assert.equal(gateOk.requestFetchWithRetry('https://invalid', {}, { retries: 3 }), 'ok');
    assert.equal(receivedOpts[0].retries, 1);
    assert.equal(receivedOpts[0].modelFallbackCandidates, null);
    assert.equal(receivedOpts[0].redirect, 'error');

    let caught = null;
    try {
        gateOk.requestFetchWithRetry('https://invalid', {}, {});
    } catch (err) {
        caught = err;
    }
    assert.ok(caught, 'second upstream attempt must throw VcpSingleAttemptRefusal');
    assert.equal(handleRequestControlError(res2, caught, gateOk.vcpToolForbiddenReceipt), true);
    assert.equal(res2.statusCode, 400);
    assert.equal(res2.body.error.code, 'vcp_single_attempt_exhausted');
    assert.equal(res2.getHeader(RECEIPT_HEADER), 'rejected:vcp_single_attempt_exhausted');
});

test('handleRequestControlError handles TFR refusal and leaves unrelated errors unhandled', () => {
    const res = createMockRes();
    const body = { model: 'gpt-test', stream: false, messages: [{ role: 'user', content: 'hi' }] };
    const gate = prepareRequestControlGate({ headers: makeValidTfrHeaders(body) }, res, body, () => {});
    const refusal = refuseVcpToolForbiddenReceipt(res, gate.vcpToolForbiddenReceipt, 'marker_not_consumed');
    assert.equal(handleRequestControlError(res, refusal, gate.vcpToolForbiddenReceipt), true);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error.code, 'vcp_tfr_marker_not_consumed');
    assert.equal(res.getHeader(RECEIPT_HEADER), 'rejected:marker_not_consumed');

    const resOther = createMockRes();
    assert.equal(handleRequestControlError(resOther, new Error('generic'), null), false);
    assert.equal(resOther.headersSent, false);
});

test('respondSourcePrivacyFailure maps fallback (400) and processing (500) errors cleanly', () => {
    const res400 = createMockRes();
    assert.equal(respondSourcePrivacyFailure(res400, new SourcePrivacyFallbackError()), true);
    assert.equal(res400.statusCode, 400);
    assert.equal(res400.body.error.type, 'invalid_request');
    assert.equal(res400.body.error.code, 'source_privacy_mixed_fallback');

    const res500 = createMockRes();
    assert.equal(respondSourcePrivacyFailure(res500, new SourcePrivacyProcessingError()), true);
    assert.equal(res500.statusCode, 500);
    assert.equal(res500.body.error.type, 'internal_error');
    assert.equal(res500.body.error.code, 'source_privacy_processing_failed');
    assert.equal(respondSourcePrivacyFailure(res500, new SourcePrivacyProcessingError()), false);
});
