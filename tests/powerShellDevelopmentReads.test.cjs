'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {Readable} = require('node:stream');
const {plan,run} = require('../Plugin/PowerShellExecutor/developmentReads');
const base='Invoke-RestMethod -Uri http://127.0.0.1:8799/health';
const d=[{commandIndex:0,commandName:'invoke-restmethod',rule:'INDIRECT_EXECUTION',decision:'review-required'}];
const auth=base+' -Headers @{Authorization=("Bearer " + $env:VCP_BRIDGE_HEALTH_TOKEN)} -TimeoutSec 3';
function mock(statusCode, body) {
    const calls=[];
    return {calls,request(opts,cb) {
        calls.push(opts);
        const req=new EventEmitter();
        req.end=()=>queueMicrotask(()=>{
            const res=Readable.from([Buffer.from(body)]);
            res.statusCode=statusCode;
            res.once('close',()=>req.emit('close'));
            cb(res);
        });
        req.destroy=err=>req.emit('error',err);
        return req;
    }};
}
test('registered literal and explicitly scoped auth are accepted; other shapes are not',()=>{
    assert.equal(plan(base,d,0).secure,false);
    assert.deepEqual(plan(auth,d,0),{kind:'bridge-health',secure:true,timeoutMs:3000});
    for(const cmd of [base.replace('8799','3000'),base.replace('/health','/admin'),base+'?x=y',base+'; Write-Output ok',
        base+' -Body data',base+' -Method Post',base+' -OutFile x',base+' | Out-String',
        base+' -Headers @{Authorization=$other}',base.replace('127.0.0.1','$hostName'),base+'\n']) {
        assert.equal(plan(cmd,d,0),null);
    }
    assert.equal(plan(base,[],0),null);
    assert.equal(plan(base,d,1),null);
    assert.equal(plan(base,[...d,...d],0),null);
});
test('fixed request strips backend details; no implicit credentials, tokens or redirects',async()=>{
    for(const cmd of [base,auth]){
        const http=mock(200,JSON.stringify({ok:true,scope:'local_admission_not_upstream_health',internal:'must not appear'}));
        const output=await run(plan(cmd,d,0),{VCP_BRIDGE_HEALTH_TOKEN:'fake-test-only'},http);
        assert.deepEqual(JSON.parse(output),{ok:true,scope:'local_admission_not_upstream_health'});
        assert.equal(http.calls.length,1);
        const o=http.calls[0];
        assert.equal(o.hostname,'127.0.0.1');assert.equal(o.port,8799);
        assert.equal(o.path,'/health');assert.equal(o.method,'GET');
        assert.equal(o.headers.Authorization,cmd===auth?'Bearer fake-test-only':undefined);
    }
    const h=mock(200,'unused');
    await assert.rejects(run(plan(auth,d,0),{},h),{diagnosticCode:'PROBE_CREDENTIAL_MISSING'});
    assert.equal(h.calls.length,0);
    for(const status of [302,401,403,503]){
        const http=mock(status,'private response');
        await assert.rejects(run(plan(base,d,0),{},http),{diagnosticCode:[401,403].includes(status)?'PROBE_ACCESS_DENIED':'PROBE_HTTP_ERROR'});
        assert.equal(http.calls.length,1);
    }
});