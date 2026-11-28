'use strict';

const http = require('node:http');

// Register reviewed endpoints here, not arbitrary URLs/headers from a tool call.
// "secure" selects only an explicitly referenced, purpose-specific host credential.
const endpoint = 'http://127.0.0.1:8799/health';
const credentialRef = "(?:\\(\\s*['\"]Bearer ['\"]\\s*\\+\\s*\\$env:VCP_BRIDGE_HEALTH_TOKEN\\s*\\)|\"Bearer \\$env:VCP_BRIDGE_HEALTH_TOKEN\")";
const header = `(?:[ \\t]+-Headers[ \\t]+@\\{[ \\t]*['"]?Authorization['"]?[ \\t]*=[ \\t]*${credentialRef}[ \\t]*\\})`;
const pattern = new RegExp(`^Invoke-RestMethod[ \\t]+(?:-Method[ \\t]+Get[ \\t]+)?-Uri[ \\t]+(['"]?)(http://127\\.0\\.0\\.1:8799/health)\\1(${header})?(?:[ \\t]+-TimeoutSec[ \\t]+([1-9]|10))?$`, 'i');

function plan(command, diagnostics, index) {
    if (typeof command !== 'string' || command.length > 512 || /[\r\n]/.test(command) ||
        !Array.isArray(diagnostics) || diagnostics.length !== 1) return null;
    const d = diagnostics[0];
    if (d.commandIndex !== index || d.decision !== 'review-required' ||
        d.rule !== 'INDIRECT_EXECUTION' || d.commandName !== 'invoke-restmethod') return null;
    const m = pattern.exec(command);
    if (!m || m[0] !== command || m[2] !== endpoint) return null;
    return { kind: 'bridge-health', secure: Boolean(m[3]), timeoutMs: 1000 * Number(m[4] || 5) };
}

async function run(op, env, transport = http) {
    if (!op || op.kind !== 'bridge-health') throw new Error('UNKNOWN_DEV_READ');
    const headers = { Accept: 'application/json' };
    if (op.secure) {
        const token = env.VCP_BRIDGE_HEALTH_TOKEN;
        if (typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(token)) {
            throw Object.assign(new Error('probe credential not configured'), { diagnosticCode: 'PROBE_CREDENTIAL_MISSING' });
        }
        headers.Authorization = 'Bearer ' + token;
    }
    return new Promise((resolve, reject) => {
        // node:http does not follow redirects; never copy a caller-supplied URI, proxy or headers.
        const req = transport.request({ method: 'GET', hostname: '127.0.0.1', port: 8799,
            path: '/health', agent: false, headers, maxHeaderSize: 8192 }, res => {
            if (res.statusCode !== 200) {
                const code = res.statusCode === 401 || res.statusCode === 403 ? 'PROBE_ACCESS_DENIED' : 'PROBE_HTTP_ERROR';
                res.destroy();
                reject(Object.assign(new Error('health endpoint declined request'), { diagnosticCode: code }));
                return;
            }
            const parts = [];
            let size = 0;
            res.on('error', reject);
            res.on('aborted', () => reject(new Error('probe aborted')));
            res.on('data', buf => {
                size += buf.length;
                if (size > 65536) { res.destroy(); reject(new Error('probe output limit')); }
                else parts.push(buf);
            });
            res.on('end', () => {
                try {
                    const v = JSON.parse(Buffer.concat(parts).toString('utf8'));
                    if (v?.ok !== true || v.scope !== 'local_admission_not_upstream_health') throw new Error('unexpected health response');
                    // Only present the documented health verdict. Never log a raw body or header.
                    resolve(JSON.stringify({ ok: true, scope: v.scope }));
                } catch (e) { reject(e); }
            });
        });
        req.on('error', reject);
        const timer = setTimeout(() => req.destroy(new Error('probe deadline')), op.timeoutMs);
        req.once('close', () => clearTimeout(timer));
        req.end();
    });
}

module.exports = { plan, run };