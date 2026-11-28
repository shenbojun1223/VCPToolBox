'use strict';

// Policy is supplied by the server after model redirection, never by a request field.
function routeAllowsManagedFc(model, policy) {
    const { allowlist, candidates, isIsolated } = policy;
    if (typeof allowlist !== 'string' || !allowlist.trim() || allowlist.length > 4096 ||
        typeof isIsolated !== 'function' || (candidates !== null && !Array.isArray(candidates))) return false;
    const names = allowlist.split(',').map(name => name.trim());
    if (names.some(name => !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(name))) return false;
    const allowed = new Set(names);
    for (const candidate of [model, ...(candidates ?? [])]) {
        if (!allowed.has(candidate) || /^agy-/i.test(candidate) || isIsolated(candidate)) return false;
    }
    return true;
}

function withNativeToolDebug(body, enabled = process.env.VCP_FC_DEBUG, policy) {
    // An explicitly empty allowlist means off. Unset preserves historical opt-in debug behaviour.
    if (policy && policy.allowlist !== undefined) {
        enabled = routeAllowsManagedFc(body?.model, policy) ? 'true' : 'false';
    }
    if (enabled !== 'true' || !body || ['tools', 'tool_choice', 'functions', 'function_call']
        .some(key => Object.hasOwn(body, key))) return body;

    return {
        ...body,
        tools: [{
            type: 'function',
            function: {
                name: 'vcptools',
                description: 'VCP tools support native function calling in addition to the text protocol. For independent requests, you can issue multiple vcptools calls in the same response using standard parallel tool calling. Submit one server-managed VCP tool request per call. For a direct call, pass tool_name, optional command, and tool parameters as top-level keys. For semantic routing, pass JEV as a string. Do not repeat the same request as a text tool block.' +
                    (policy?.allowlist !== undefined
                        ? ' For file reads, choose the machine named by the user, not the drive letter. To read from the VCP server, use tool_name="ServerFileOperator", command="ReadFile", and filePath set to the requested absolute path. FileOperator targets the VCPChat client, not the server. Do not switch machines after a failed read.'
                        : ''),
                strict: false,
                parameters: { type: 'object', additionalProperties: true }
            }
        }],
        tool_choice: 'auto'
    };
}

module.exports = { withNativeToolDebug };