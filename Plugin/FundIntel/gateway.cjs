'use strict';

const RULES = Object.freeze({
  StartCapture: ['day','source'],
  NextCapture: ['jobId','cursor'],
  CaptureStatus: ['jobId'],
  FinishCapture: ['jobId'],
  PutSource: ['jobId','dateState','status','rows','issues'],
  GetDay: ['day','source'],
  GetSecurity: ['code','from','to'],
  ListDays: ['limit'],
  F01Preflight: ['day','codes']
});
const SOURCE = /^S0[123]$/;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const NOTE = /^[0-9a-f]{24}$/;
const SECURITY = /^(?:000|001|002|003|300|301|600|601|603|605|688)\d{3}$/;
const has = (o,k) => Object.prototype.hasOwnProperty.call(o,k);
const plain = o => o !== null && typeof o==='object' && !Array.isArray(o)
  && [Object.prototype,null].includes(Object.getPrototypeOf(o));
const failure = state => ({ok:false,state,freeze_eligible:false,trading_authority:false});
const validDay = d => {
  if(typeof d!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(d))return false;
  const date=new Date(d+'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10)===d;
};
function normalize(raw){
  if(!plain(raw)||typeof raw.command!=='string'||!has(RULES,raw.command))throw Error('COMMAND');
  const req={command:raw.command};
  const fields=RULES[req.command];
  for(const k of Object.keys(raw)){
    if(k==='command')continue;
    if(!fields.includes(k))throw Error('FIELD');
    let v=raw[k];
    if(['rows','issues','codes'].includes(k)){
      if(typeof v==='string'){
        if(Buffer.byteLength(v)>240000)throw Error('SIZE');
        v=JSON.parse(v);
      }
      if(!Array.isArray(v))throw Error('ARRAY');
    }
    if(k==='limit'&&typeof v==='string'&&/^[1-9]\d{0,2}$/.test(v))v=Number(v);
    req[k]=v;
  }
  if(Buffer.byteLength(JSON.stringify(req))>256000)throw Error('SIZE');
  for(const k of fields){
    if((k==='source'&&req.command==='GetDay')||k==='limit')continue;
    if(!has(req,k))throw Error('MISSING');
  }
  for(const k of ['day','from','to']){
    if(has(req,k)&&!validDay(req[k]))throw Error('DAY');
  }
  if(has(req,'source')&&(typeof req.source!=='string'||!SOURCE.test(req.source)))throw Error('SOURCE');
  if(has(req,'jobId')&&(typeof req.jobId!=='string'||!ID.test(req.jobId)))throw Error('JOB');
  if(has(req,'cursor')&&!(typeof req.cursor==='string'&&ID.test(req.cursor))
    &&!(Number.isSafeInteger(req.cursor)&&req.cursor>=0))throw Error('CURSOR');
  if(has(req,'code')&&(typeof req.code!=='string'||!SECURITY.test(req.code)))throw Error('CODE');
  if(has(req,'codes')&&(!req.codes.length||req.codes.length>30||
    new Set(req.codes).size!==req.codes.length||
    req.codes.some(c=>typeof c!=='string'||!SECURITY.test(c))))throw Error('CODES');
  if(has(req,'limit')&&(!Number.isSafeInteger(req.limit)||req.limit<1||req.limit>90))throw Error('LIMIT');
  if(req.command==='PutSource'){
    if(!['VERIFIED','INDIRECT','UNVERIFIED'].includes(req.dateState))throw Error('DATE_STATE');
    if(!['COMPLETE','PARTIAL'].includes(req.status))throw Error('STATUS');
    if(!req.rows.length||req.rows.length>256||req.rows.some(r=>!plain(r)))throw Error('ROWS');
    if(req.issues.length>24||req.issues.some(s=>typeof s!=='string'||s.length>48||!/^[A-Z]+(?:_[A-Z]+)*$/.test(s)))throw Error('ISSUES');
  }
  return req;
}

function createGateway({archive,capture,f01,clock=Date.now}={}){
  if(!archive||typeof archive.handle!=='function')throw Error('ARCHIVE_REQUIRED');
  const jobs=new Map();
  const pending=new Set();
  const TTL=30*60*1000;
  function sweep(){
    for(const [id,j] of jobs)if(clock()-j.seen>TTL&&!pending.has(id))jobs.delete(id);
  }
  function bind(req,out){
    if(!plain(out)||out.ok!==true)return;
    if(typeof out.jobId!=='string'||!ID.test(out.jobId))return;
    const j=jobs.get(out.jobId);
    if(req.command==='StartCapture'){
      if(j||jobs.size>=32)return;
      if(out.day!==req.day||out.source!==req.source)return;
      jobs.set(out.jobId,{day:req.day,source:req.source,seen:clock(),complete:false});
    }else if(req.command!=='NextCapture'||req.jobId!==out.jobId||!j)return;
    const job=jobs.get(out.jobId);
    if(!job)return;
    if(out.day!==job.day||out.source!==job.source||
      typeof out.noteId!=='string'||!NOTE.test(out.noteId)||
      (job.noteId&&out.noteId!==job.noteId)){
      jobs.delete(out.jobId);
      return;
    }
    const validDateState=out.source==='S01'
      ?['TITLE_YEAR_EXPLICIT','TITLE_MONTH_DAY_ONLY','DATE_UNVERIFIED'].includes(out.dateState)
      :['TITLE_YEAR_EXPLICIT','TITLE_MONTH_DAY_ONLY'].includes(out.dateState);
    if(typeof out.observedAt!=='string'||!Number.isFinite(Date.parse(out.observedAt))||
      !Number.isSafeInteger(out.imageIndex)||out.imageIndex<0||out.imageIndex>29||
      !Number.isSafeInteger(out.part)||out.part<1||out.part>100||
      !validDateState||(job.dateState&&out.dateState!==job.dateState)||
      (out.done===true?out.state!=='CAPTURE_COMPLETE':out.state!=='NATIVE_PNG_PART_READY')){
      jobs.delete(out.jobId);
      return;
    }
    job.noteId=out.noteId;
    job.observedAt=out.observedAt;
    job.dateState=out.dateState;
    job.lastImage=out.imageIndex;
    job.seen=clock();
    job.complete=out.done===true&&out.state==='CAPTURE_COMPLETE';
    job.cursor=!job.complete&&typeof out.cursor==='string'&&
      ID.test(out.cursor)?out.cursor:null;
  }
  async function handle(raw,capacityCursor){
    let req;
    try{req=normalize(raw)}catch{return failure('INVALID_REQUEST')}
    sweep();
    const id=req.jobId;
    const command=req.command;
    if(capacityCursor!==undefined){
      const owner=jobs.get(id);
      if(command!=='FinishCapture'||!owner||owner.complete||
         typeof capacityCursor!=='string'||!capacityCursor||
         capacityCursor!==owner.cursor||owner.archived)
        return failure('CURSOR_MISMATCH');
    }
    try{
      if(['GetDay','GetSecurity','ListDays'].includes(command))return await archive.handle(req);
      if(command==='F01Preflight'){
        if(!f01||typeof f01.handle!=='function')return failure('F01_UNAVAILABLE');
        return await f01.handle(req);
      }
      if(command==='PutSource'){
        const j=jobs.get(id);
        if(!j||!j.complete||!j.noteId||!j.observedAt)return failure('COMPLETED_CAPTURE_REQUIRED');
        if(pending.has(id))return failure('JOB_BUSY');
        if(j.source==='S01'&&req.dateState==='VERIFIED')return failure('UNDATED_SOURCE_REVIEW_REQUIRED');
        if(req.dateState==='VERIFIED')return failure('DATE_EVIDENCE_REQUIRED');
        if(j.dateState==='DATE_UNVERIFIED'){
          if(j.source!=='S01'||req.dateState!=='UNVERIFIED')return failure('UNDATED_SOURCE_REVIEW_REQUIRED');
        }else if(req.dateState!=='INDIRECT'){
          return failure('DATE_EVIDENCE_REQUIRED');
        }
        if(req.rows.some(r=>!Number.isSafeInteger(r.imageIndex)||r.imageIndex<0||r.imageIndex>j.lastImage))
          return failure('IMAGE_EVIDENCE_REQUIRED');
        pending.add(id);
        try{
          const result=await archive.handle({
            command,day:j.day,source:j.source,noteId:j.noteId,
            observedAt:j.observedAt,dateState:req.dateState,
            status:req.status,issues:req.issues,rows:req.rows
          });
          if(result?.ok===true)j.archived=true;
          return result;
        }finally{pending.delete(id)}
      }
      if(!capture||typeof capture.handle!=='function')return failure('CAPTURE_UNAVAILABLE');
      if(command==='StartCapture'&&jobs.size>=32)return failure('CAPTURE_CAPACITY');
      if(id&&command!=='CaptureStatus'&&pending.has(id))return failure('JOB_BUSY');
      if(id&&command!=='CaptureStatus')pending.add(id);
      try{
        const out=await capture.handle(req,capacityCursor);
        if(!plain(out)||typeof out.ok!=='boolean')return failure('INVALID_CAPTURE_RECEIPT');
        bind(req,out);
        if(command==='FinishCapture'&&out.ok)jobs.delete(id);
        return out;
      }finally{if(id&&command!=='CaptureStatus')pending.delete(id)}
    }catch{return failure('BUSINESS_OPERATION_FAILED')}
  }
  return Object.freeze({handle});
}

module.exports={createGateway,normalize};