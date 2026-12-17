'use strict';

const {createCapture}=require('./capture.cjs');
const {createGateway,normalize}=require('./gateway.cjs');
const {createVision}=require('./vision.cjs');
const {createLocalPost}=require('./vision_transport.cjs');
const {createCollector}=require('./collector.cjs');

const POLICY=Object.freeze({
  freeze_eligible:false,
  trading_authority:false
});

const COMMANDS=Object.freeze([
  'CollectDay','GetDay','GetSecurity','ListDays','F01Preflight'
]);

const fail=state=>({ok:false,state,...POLICY});

function plain(value){
  return value!==null&&typeof value==='object'&&!Array.isArray(value)
    &&[Object.prototype,null].includes(Object.getPrototypeOf(value));
}

function request(raw){
  if(!plain(raw))throw Error('INVALID_REQUEST');
  const keys=Reflect.ownKeys(raw);
  if(keys.some(k=>typeof k!=='string'||
    !Object.hasOwn(Object.getOwnPropertyDescriptor(raw,k),'value')))
    throw Error('INVALID_REQUEST');

  if(!Object.hasOwn(raw,'command')||!COMMANDS.includes(raw.command))
    throw Error('INVALID_REQUEST');

  const req={...raw};
  // Tracking metadata is not authorization.
  delete req.maid;

  if(req.command==='CollectDay'){
    if(Object.keys(req).some(k=>!['command','day','sources'].includes(k)))
      throw Error('INVALID_REQUEST');
    if(typeof req.sources==='string'){
      if(Buffer.byteLength(req.sources)>128)throw Error('INVALID_REQUEST');
      req.sources=JSON.parse(req.sources);
    }
    if(req.sources!==undefined){
      if(!Array.isArray(req.sources)||req.sources.length<1||req.sources.length>3)
        throw Error('INVALID_REQUEST');
      if(!req.sources.every(s=>['S01','S02','S03'].includes(s)))
        throw Error('INVALID_REQUEST');
      if(new Set(req.sources).size!==req.sources.length)
        throw Error('INVALID_REQUEST');
      req.sources=[...req.sources];
    }
  }

  if(req.command!=='CollectDay'){
    const checked=normalize(req);
    if(Array.isArray(checked.codes))
      checked.codes=Object.freeze([...checked.codes]);
    return Object.freeze(checked);
  }
  if(req.sources!==undefined)
    req.sources=Object.freeze([...req.sources]);
  return Object.freeze(req);
}

// Trusted host factory only. Never pass a model-controlled request into this factory.
// archive, loom, review, post, model and authorization are not business parameters.
function createRuntime(options={}){
  if(!plain(options))throw Error('INVALID_RUNTIME');
  const {
    archive,
    f01,
    loom,
    post,
    model,
    review,
    loadIdentity,
    authorize
  }=options;

  if(typeof archive?.handle!=='function'||
     typeof authorize!=='function')
    throw Error('TRUSTED_RUNTIME_REQUIRED');

  if(review!==undefined&&typeof review!=='function')
    throw Error('INVALID_REVIEWER');

  if(f01!==undefined&&typeof f01?.handle!=='function')
    throw Error('INVALID_F01');

  const capture=typeof loom==='function'?
    createCapture({loom,s02Top20Only:true}):undefined;
  const gateway=createGateway({archive,capture,f01});

  const collector=capture&&typeof post==='function'?
    createCollector({
      gateway,
      vision:createVision({post,model}),
      loadIdentity,
      makeS02View:options.makeS02View??
        require('./s02_image.cjs').createS02TileView,
      ...(review?{review}:{}),
      ...(options.reviewS02?{reviewS02:options.reviewS02}:{})
    }):undefined;

  let closed=false;

  async function handle(raw,context={}){
    if(closed)return fail('RUNTIME_CLOSED');
    let req;
    try{req=request(raw)}
    catch{return fail('INVALID_REQUEST')}

    // Authorization comes from trusted host context, never maid or request fields.
    try{
      const scope=req.command==='CollectDay'?
        Object.freeze({
          command:req.command,
          day:typeof req.day==='string'?req.day:null,
          sources:Object.freeze([...(req.sources||['S01','S02','S03'])])
        }):req;
      const permit=await authorize(scope,context);
      if(permit!==true)return fail('NOT_AUTHORIZED');
    }catch{
      return fail('NOT_AUTHORIZED');
    }

    if(closed)return fail('RUNTIME_CLOSED');
    if(context?.signal?.aborted)return fail('CANCELLED');

    try{
      if(req.command==='CollectDay'){
        if(!collector)return fail('COLLECTOR_UNAVAILABLE');
        const result=await collector.collect(req,{signal:context.signal});
        return {...result,...POLICY};
      }
      const result=await gateway.handle(req);
      if(!plain(result)||typeof result.ok!=='boolean')
        return fail('INVALID_BUSINESS_RECEIPT');
      return {...result,...POLICY};
    }catch{
      return fail('BUSINESS_OPERATION_FAILED');
    }
  }

  return Object.freeze({
    handle,
    close(){closed=true}
  });
}

// Private host adapter. Invoked only on an authorized historical cache miss.
async function fetchHistorical(day,signal){
  const path=require('node:path');
  const {execFile}=require('node:child_process');
  const {promisify}=require('node:util');
  const {isUtf8}=require('node:buffer');
  const python='C:/VCP/ForgeProjects/vcp-research-v0.2/stage1/.venv/Scripts/python.exe';
  const script=path.join(__dirname,'baostock_daily.py');
  const today=new Date(Date.now()+28800000).toISOString().slice(0,10);
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||
     day<'2026-12-01'||day==='2026-12-15'||day>=today||
     !Number.isFinite(Date.parse(day))||
     new Date(day).toISOString().slice(0,10)!==day)
    throw Error('DATE_POLICY_BLOCKED');
  if(signal?.aborted)throw Error('CANCELLED');

  try{
    const {stdout}=await promisify(execFile)(
      python,['-I','-B','-X','utf8',script,day],{
        cwd:__dirname,
        shell:false,
        windowsHide:true,
        encoding:'buffer',
        timeout:180000,
        maxBuffer:8*1024*1024+65537,
        killSignal:'SIGKILL',
        env:{SystemRoot:'C:\\Windows',WINDIR:'C:\\Windows'},
        ...(signal?{signal}:{})
      }
    );
    if(signal?.aborted)throw Error('CANCELLED');
    if(!Buffer.isBuffer(stdout)||!isUtf8(stdout))
      throw Error('INVALID_HISTORICAL_RESPONSE');
    const split=stdout.indexOf(10);
    if(split<2||split>65536||split+1>=stdout.length)
      throw Error('INVALID_HISTORICAL_RESPONSE');
    const evidence=JSON.parse(stdout.subarray(0,split).toString('utf8'));
    if(!plain(evidence)||evidence.day!==day||
       evidence.source!=='baostock')
      throw Error('INVALID_HISTORICAL_RESPONSE');
    return {evidence,bytes:stdout.subarray(split+1)};
  }catch{
    throw Error(signal?.aborted?'CANCELLED':'IDENTITY_SNAPSHOT_UNAVAILABLE');
  }
}

// The local transport can only be constructed by the trusted plugin initializer.
// Model, credentials, client routing and policy remain inaccessible to callers.
function createHostRuntime({config,model,loom,authorize,review,publication}={}){
  if(typeof loom!=='function'||typeof authorize!=='function')
    throw Error('HOST_BINDING_REQUIRED');

  if(publication!==undefined&&(
    review!==undefined||
    typeof publication?.review!=='function'||
    typeof publication?.guard!=='function'))
    throw Error('INVALID_PUBLICATION_POLICY');
  const core=require('./archive.cjs');
  const archive=publication?
    core.createGuardedProduction(publication.guard):core;
  const f01=require('./f01.cjs');
  const {createProfileSession}=require('./profile_session.cjs');
  const profiles=createProfileSession(loom);

  // Only the trusted capture core reaches this adapter.
  // External business requests never supply a URL, tab or script.
  const managedLoom=async args=>{
    if(args?.command==='OpenVCPChatBrowser'){
      return profiles.open(args.url);
    }
    if(args?.command!=='ExecuteAction'&&args?.command!=='ExecuteSkill')
      throw Error('UNSUPPORTED_CAPTURE_OPERATION');
    return loom(args);
  };

  return createRuntime({
    archive,
    f01,
    loom:managedLoom,
    authorize,
    model,
    post:createLocalPost(config,model),
    loadIdentity:require('./identity.cjs').createIdentityLoader({
      fetchHistorical
    }),
    makeS02View:require('./s02_image.cjs').createS02TileView,
    ...(review?{review}:{}),
    ...(publication?(publication.allSources?{review:publication.review}:{reviewS02:publication.review}):{})
  });
}

module.exports={createRuntime,createHostRuntime};