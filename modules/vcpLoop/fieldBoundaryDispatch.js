'use strict';
const P = require('./toolCallParser');
const M = require('./toolMarkerFuzzyMatcher');
const {inspectBatch} = require('./strictToolFields');

const STATUS = 'VCP_TOOL_FIELD_BOUNDARY_INVALID';
const NOTICE = '\n[VCP 工具格式错误：字段分隔不明确，本批未执行。请用真实换行分隔字段；此前轮次不会自动重放。]\n';
const legacy = Object.freeze({ kind:'legacy' });
const invalid = Object.freeze({ kind:'invalid', status:Object.freeze({code:STATUS,reason:'ambiguous_field_boundary'}) });

// Examine only the bytes AFTER canonical, closed value spans; a literal in a
// path, script, or protected payload is not itself evidence of a malformed key.
function hasBoundary(body) {
    const starts = /\u300c始(ESCAPE)?\u300d/g;
    const sep = /[ \t]*,?[ \t\r\n]*\\n/y;
    let m;
    while ((m=starts.exec(body))) {
        const end = m[1] ? '\u300c末ESCAPE\u300d' : '\u300c末\u300d';
        const at=body.indexOf(end,starts.lastIndex);
        if(at<0) break;
        starts.lastIndex=at+end.length;
        sep.lastIndex=starts.lastIndex;
        if(sep.test(body))return true;
    }
    return false;
}

// Input is the already guarded execution projection, never raw SSE, reasoning,
// tool output, or historical messages. Keep legacy behavior unless the targeted
// separator is found. One damaged block cannot release a valid sibling.
function inspectFieldBoundaryTurn(executionText) {
    if(typeof executionText!=='string'||!executionText.includes('\\n'))return legacy;
    const text=P.maskNextPromptRegions(P.stripReasoningBlocks(executionText));
    let offset=0, count=0, suspect=false, incomplete=false;
    const blocks=[];
    for(;;){
        const m=M.findBlockStartMarker(text,offset);
        if(!m)break;
        const b=P.extractNextToolBlock(text,m.index);
        if(!b){
            incomplete=true;
            suspect ||= hasBoundary(text.slice(m.index+m.marker.length));
            break;
        }
        count++;
        if(count<=64)blocks.push(b.blockContent);
        suspect ||= hasBoundary(b.blockContent);
        offset=b.nextOffset;
    }
    if(!suspect)return legacy;
    if(incomplete||count>64)return invalid;
    const result=inspectBatch(blocks);
    return result.status==='parsed'&&result.corrections>0
        ? {kind:'repaired',calls:result.calls,corrections:result.corrections}
        : invalid;
}
module.exports={inspectFieldBoundaryTurn,STATUS,NOTICE};