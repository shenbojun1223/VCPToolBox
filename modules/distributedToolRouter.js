'use strict';

function normalizeIpAddress(ip) {
    if (ip === null || ip === undefined) return null;
    let value = String(ip).trim();
    if (!value) return null;

    // X-Forwarded-For 风格值仅取最左侧原始来源。
    if (value.includes(',')) {
        value = value.split(',')[0].trim();
    }
    if (/^::ffff:/i.test(value)) {
        value = value.substring(7);
    }
    if (value === '::1') {
        value = '127.0.0.1';
    }
    const zoneIndex = value.indexOf('%');
    if (zoneIndex > 0) {
        value = value.substring(0, zoneIndex);
    }
    return value.toLowerCase();
}

function getDistributedServerAddressSet(server) {
    const values = [
        server.connectionIp,
        server.publicIP,
        ...(Array.isArray(server.localIPs) ? server.localIPs : [])
    ];
    return new Set(values.map(normalizeIpAddress).filter(Boolean));
}

function describeDistributedCandidates(candidates) {
    return candidates.map(server => ({
        serverId: server.serverId,
        serverName: server.serverName,
        connectionIp: server.connectionIp || null,
        publicIP: server.publicIP || null,
        localIPs: Array.isArray(server.localIPs) ? server.localIPs : []
    }));
}

function createDistributedRoutingError(code, message, details) {
    const error = new Error(`[${code}] ${message} Details: ${JSON.stringify(details)}`);
    error.code = code;
    error.details = details;
    return error;
}

function matchExplicitDistributedServer(candidates, explicitTarget) {
    if (explicitTarget === null || explicitTarget === undefined) return [];
    const raw = String(explicitTarget).trim();
    if (!raw) return [];
    const lower = raw.toLowerCase();

    const exactIdMatches = candidates.filter(server =>
        server.serverId === raw ||
        (server.clientId && server.clientId === raw)
    );
    if (exactIdMatches.length > 0) return exactIdMatches;

    return candidates.filter(server =>
        String(server.serverName || '').trim().toLowerCase() === lower ||
        String(server.serverId || '').trim().toLowerCase() === lower
    );
}

function createDistributedToolRouter({ getSnapshot }) {
    function resolveDistributedToolServer(toolName, requestIp, preferredServerId = null, explicitTarget = null) {
        const snapshot = typeof getSnapshot === 'function' ? getSnapshot() : [];
        const candidates = snapshot.filter(server =>
            server.connected &&
            Array.isArray(server.tools) &&
            server.tools.includes(toolName)
        );

        if (candidates.length === 0) {
            throw createDistributedRoutingError(
                'DISTRIBUTED_TOOL_NO_PROVIDER',
                `No connected distributed server provides tool "${toolName}".`,
                { toolName, requestIp: normalizeIpAddress(requestIp), preferredServerId, explicitTarget }
            );
        }

        const normalizedExplicitTarget = explicitTarget !== null && explicitTarget !== undefined
            ? String(explicitTarget).trim()
            : '';
        if (normalizedExplicitTarget) {
            const targetMatches = matchExplicitDistributedServer(candidates, normalizedExplicitTarget);
            if (targetMatches.length === 1) {
                return {
                    ...targetMatches[0],
                    reason: 'explicit_target',
                    requestIp: normalizeIpAddress(requestIp),
                    explicitTarget: normalizedExplicitTarget
                };
            }
            if (targetMatches.length === 0) {
                throw createDistributedRoutingError(
                    'DISTRIBUTED_TOOL_TARGET_NOT_FOUND',
                    `Specified targetServer "${normalizedExplicitTarget}" does not match any connected provider for tool "${toolName}".`,
                    {
                        toolName,
                        explicitTarget: normalizedExplicitTarget,
                        candidates: describeDistributedCandidates(candidates)
                    }
                );
            }
            throw createDistributedRoutingError(
                'DISTRIBUTED_TOOL_TARGET_AMBIGUOUS',
                `Specified targetServer "${normalizedExplicitTarget}" matches multiple providers for tool "${toolName}". Use exact serverId.`,
                {
                    toolName,
                    explicitTarget: normalizedExplicitTarget,
                    candidates: describeDistributedCandidates(targetMatches)
                }
            );
        }

        const normalizedRequestIp = normalizeIpAddress(requestIp);
        if (normalizedRequestIp) {
            const sourceMatches = candidates.filter(server =>
                getDistributedServerAddressSet(server).has(normalizedRequestIp)
            );

            if (sourceMatches.length === 1) {
                return {
                    ...sourceMatches[0],
                    reason: 'source_ip',
                    requestIp: normalizedRequestIp
                };
            }

            if (sourceMatches.length > 1) {
                const exactConnMatches = sourceMatches.filter(server =>
                    normalizeIpAddress(server.connectionIp) === normalizedRequestIp
                );
                if (exactConnMatches.length === 1) {
                    return {
                        ...exactConnMatches[0],
                        reason: 'connection_ip',
                        requestIp: normalizedRequestIp
                    };
                }

                throw createDistributedRoutingError(
                    'DISTRIBUTED_TOOL_TARGET_AMBIGUOUS',
                    `Request source IP matches multiple providers for tool "${toolName}". Refusing cross-device execution. Pass targetServer (serverId or serverName) to disambiguate.`,
                    {
                        toolName,
                        requestIp: normalizedRequestIp,
                        preferredServerId,
                        candidates: describeDistributedCandidates(sourceMatches)
                    }
                );
            }
        }

        if (candidates.length === 1) {
            return {
                ...candidates[0],
                reason: 'sole_provider',
                requestIp: normalizedRequestIp
            };
        }

        throw createDistributedRoutingError(
            'DISTRIBUTED_TOOL_TARGET_AMBIGUOUS',
            `Multiple devices provide tool "${toolName}", but request source could not be matched uniquely. Refusing cross-device execution. Pass targetServer (serverId or serverName) to disambiguate.`,
            {
                toolName,
                requestIp: normalizedRequestIp,
                preferredServerId,
                candidates: describeDistributedCandidates(candidates)
            }
        );
    }

    return { resolveDistributedToolServer };
}

module.exports = {
    normalizeIpAddress,
    getDistributedServerAddressSet,
    describeDistributedCandidates,
    createDistributedRoutingError,
    matchExplicitDistributedServer,
    createDistributedToolRouter
};
