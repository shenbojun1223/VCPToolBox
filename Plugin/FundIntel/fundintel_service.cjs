'use strict';

const {createRuntime,createHostRuntime}=require('./runtime.cjs');
const {createHostChannel}=require('./client_channel.cjs');

const MODEL='deepseek-flash';
const MODES=Object.freeze(['read','preview','archive_s02','archive_all']);
const READ_COMMANDS=Object.freeze([
  'GetDay','GetSecurity','ListDays','F01Preflight'
]);

const policy=Object.freeze({
  freeze_eligible:false,
  trading_authority:false
});

function failure(state){
  return {ok:false,state,...policy};
}

function wrap(result){
  return {
    status:'success',
    result:{
      content:[{
        type:'text',
        text:JSON.stringify({...result,...policy})
      }]
    }
  };
}

// Trusted factory only. Not a user-controlled configuration surface.
function createService({config,manager}={}){
  const mode=config?.FUNDINTEL_MODE;
  if(!MODES.includes(mode))
    throw Error('FUNDINTEL_DISABLED');

  const archiveS02=mode==='archive_s02';
  const archiveAll=mode==='archive_all';
  const channel=createHostChannel(manager,{archiveS02,archiveAll});
  const pubMod=require('./s02_publication.cjs');
  const publication=archiveAll?
    pubMod.createAllPublication(channel.canPublish):
    archiveS02?pubMod.createS02Publication(channel.canPublish):null;
  const cancel=new AbortController();
  let closed=false;
  let busy=false;
  let preview;

  const read=createRuntime({
    archive:require('./archive.cjs'),
    f01:require('./f01.cjs'),
    authorize:channel.authorize
  });

  if(mode==='preview'||archiveS02||archiveAll){
    preview=createHostRuntime({
      config,
      model:MODEL,
      loom:channel.loom,
      authorize:channel.authorize,
      ...(publication?{publication}:{})
    });
  }

  async function handle(raw,ctx){
    if(closed)return failure('SERVICE_CLOSED');
    if(busy)return failure('SERVICE_BUSY');
    if(!ctx||ctx.pluginName!=='FundIntel'||ctx.sourceNode!=='post')
      return failure('NOT_AUTHORIZED');
    if(ctx.signal?.aborted)return failure('CANCELLED');

    if(!raw||typeof raw!=='object'||Array.isArray(raw))
      return failure('INVALID_REQUEST');
    const descriptor=Object.getOwnPropertyDescriptor(raw,'command');
    if(!descriptor||!Object.hasOwn(descriptor,'value'))
      return failure('INVALID_REQUEST');

    const command=descriptor.value;
    const collecting=command==='CollectDay';
    if(!collecting&&!READ_COMMANDS.includes(command))
      return failure('INVALID_REQUEST');

    if(collecting&&!preview)
      return failure('CAPTURE_DISABLED');

    const signal=ctx.signal?
      AbortSignal.any([ctx.signal,cancel.signal]):cancel.signal;

    const context=Object.freeze({
      pluginName:'FundIntel',
      sourceNode:ctx.sourceNode,
      requestIp:ctx.requestIp,
      signal
    });

    busy=true;
    publication?.reset();
    const interrupted=defaultState=>failure(
      publication?.commitAttempted()?
        'PUBLICATION_UNCONFIRMED_CHECK_ARCHIVE':defaultState
    );
    try{
      const runtime=collecting?preview:read;
      const result=await channel.run(context,async()=>{
        if(closed||signal.aborted)return failure('CANCELLED');
        return runtime.handle(raw,context);
      });
      if(closed||signal.aborted)return interrupted('CANCELLED');
      if(!result||typeof result.ok!=='boolean'||
         typeof result.state!=='string')
        return interrupted('INVALID_BUSINESS_RECEIPT');

      if(publication?.commitAttempted()){
        const attemptedSources=typeof publication.attemptedSources==='function'?
          publication.attemptedSources():['S02'];
        const verified=Array.isArray(result.results)&&
          attemptedSources.length>0&&
          attemptedSources.every(src=>result.results.some(x=>x?.source===src&&
            (x.state==='CREATED'||x.state==='UNCHANGED')&&
            x.ok===true&&x.published===true&&x.readback===true));
        if(!verified)
          return failure('PUBLICATION_UNCONFIRMED_CHECK_ARCHIVE');
      }

      const publishEnabled=collecting&&(archiveS02||archiveAll);
      const scopeSources=archiveAll?['S01','S02','S03']:['S02'];
      return {
        ...result,
        ...policy,
        operationMode:collecting?
          (archiveAll?'CONTROLLED_ALL_ARCHIVE':
           archiveS02?'CONTROLLED_S02_ARCHIVE':'PREVIEW'):'READ_ONLY',
        publicationEnabled:publishEnabled,
        ...(publishEnabled?{
          publicationScope:scopeSources,
          freshPublicationVerified:Array.isArray(result.results)&&
            result.results.some(x=>scopeSources.includes(x.source)&&
              x.state==='CREATED'&&x.published===true&&x.readback===true)
        }:{})
      };
    }catch{
      return interrupted(closed||signal.aborted?
        'CANCELLED':'CLIENT_CHANNEL_UNAVAILABLE');
    }finally{
      publication?.reset();
      busy=false;
    }
  }

  function close(){
    if(closed)return;
    closed=true;
    cancel.abort();
    channel.close();
    read.close();
    if(preview)preview.close();
  }

  return Object.freeze({handle,close});
}

let instance=null;

function initialize(config,dependencies){
  if(instance){
    instance.close();
    instance=null;
  }
  if(!MODES.includes(config?.FUNDINTEL_MODE))
    return;

  instance=createService({
    config,
    manager:dependencies?.pluginManager
  });
}

async function processToolCall(args,context){
  const current=instance;
  if(!current)return wrap(failure('SERVICE_DISABLED'));
  try{
    return wrap(await current.handle(args,context));
  }catch{
    return wrap(failure('SERVICE_OPERATION_FAILED'));
  }
}

function shutdown(){
  if(instance)instance.close();
  instance=null;
}

module.exports={
  initialize,processToolCall,shutdown,createService
};