'use strict';

const {AsyncLocalStorage}=require('node:async_hooks');
const {isIP}=require('node:net');
const {createBatchConsent}=require('./batch_consent.cjs');

const LOOM='LoomController';
const ASK='WaitingForUrReply';

function check(value){
  if(!value)throw Error('CLIENT_CHANNEL_REJECTED');
}

// Private host dependency. The caller cannot provide a target server,
// a transport, an authorization callback or browser actions.
function createClientChannel({manager,verifyClient,archiveS02=false,archiveAll=false}={}){
  check(typeof archiveS02==='boolean'&&typeof archiveAll==='boolean'&&!(archiveS02&&archiveAll));
  check(typeof manager?.processToolCall==='function');
  check(typeof manager?.getPlugin==='function');
  // PluginManager injects WebSocketServer after cold plugin initialization.
  // Validate it at dispatch time, never treat missing transport as authority.
  check(typeof verifyClient==='function');

  const storage=new AsyncLocalStorage();
  let closed=false;
  let running=false;

  function route(tool,ctx){
    check(!closed&&!ctx?.signal?.aborted);
    check(ctx?.sourceNode==='post');
    check(typeof ctx.requestIp==='string'&&ctx.requestIp.length>0);
    check(tool===LOOM||tool===ASK);

    const plugin=manager.getPlugin(tool);
    check(plugin?.isDistributed===true);

    const ws=manager.webSocketServer;
    check(typeof ws?.resolveDistributedToolServer==='function');
    const resolved=ws.resolveDistributedToolServer(
      tool,ctx.requestIp,plugin.serverId,null
    );

    check(resolved?.connected===true);
    check(['source_ip','connection_ip'].includes(resolved.reason));
    check(typeof resolved.serverId==='string'&&
      resolved.serverId.length>0&&resolved.serverId.length<=160);
    check(verifyClient(resolved,ctx,ws)===true);
    check(manager.webSocketServer===ws);

    return resolved.serverId;
  }

  function verifyScope(scope){
    check(scope&&scope.active===true&&!closed);
    check(scope.bridge===manager.webSocketServer);
    check(!scope.context.signal?.aborted);
    check(route(LOOM,scope.context)===scope.serverId);
    check(route(ASK,scope.context)===scope.serverId);
  }

  async function dispatch(tool,args,scope){
    verifyScope(scope);
    check(args&&typeof args==='object'&&!Array.isArray(args));
    for(const key of [
      'targetServer','target_server','targetClient','target_client',
      'tool_password','timely_contact','archery','river','maid','valet'
    ])check(!Object.hasOwn(args,key));

    const response=await manager.processToolCall(
      tool,
      {...args,targetServer:scope.serverId,maid:'FCollector'},
      scope.context.requestIp,
      scope.context.sourceNode
    );

    verifyScope(scope);
    check(response&&typeof response==='object'&&
      !response.isError&&!response.error&&
      !response.plugin_error&&!response.plugin_execution_error&&
      response.status!=='error');
    return response;
  }

  const consent=createBatchConsent({
    archiveS02,
    archiveAll,
    ask:async args=>{
      const scope=storage.getStore();
      check(scope&&!scope.approved&&!scope.asked);
      scope.asked=true;
      const response=await dispatch(ASK,args,scope);
      const value=response.original_plugin_output;
      check(Object.hasOwn(response,'original_plugin_output')&&
        typeof value==='string');
      return value;
    }
  });

  async function authorize(request,ctx){
    const scope=storage.getStore();
    if(!scope||scope.context!==ctx||scope.authorized)return false;
    try{
      verifyScope(scope);
      const readOnly=['GetDay','GetSecurity','ListDays','F01Preflight']
        .includes(request?.command);
      if(!readOnly&&request?.command!=='CollectDay')return false;
      scope.authorized=true;
      if(readOnly){
        const accepted=await consent.confirmRead(request,ctx.signal);
        verifyScope(scope);
        if(accepted!==true)return false;
        scope.readOnly=true;
        return true;
      }
      const accepted=await consent.confirm({
        day:request.day,sources:request.sources
      },ctx.signal);
      verifyScope(scope);
      if(accepted!==true)return false;
      scope.day=request.day;
      scope.sources=Object.freeze([...request.sources]);
      scope.saveS02=archiveS02===true&&scope.sources.includes('S02');
      scope.saveAll=archiveAll===true;
      scope.approved=true;
      return true;
    }catch{
      return false;
    }
  }

  async function loom(args){
    const scope=storage.getStore();
    check(scope?.approved===true);
    check(['OpenVCPChatBrowser','ExecuteAction','ExecuteSkill'].includes(args?.command));

    if(args.command==='ExecuteAction'){
      check(args.appId==='vcpchat-browser');
      check(['target_list','target_activate','runtime_execute_script'].includes(args.actionId));
      if(args.actionId==='runtime_execute_script')
        check(args.params?.executionWorld==='ISOLATED');
    }
    if(args.command==='ExecuteSkill'){
      check(args.appId==='vcpchat-browser'&&args.mode==='sync');
      check(Array.isArray(scope.sources)&&scope.sources.some(source=>{
        if(!['S01','S02','S03'].includes(source))return false;
        return ['f02-profile-discover','f02-note-step-r2','f02-image-read-r2']
          .includes(args.skillId);
      }));
    }
    return dispatch(LOOM,args,scope);
  }

  async function run(context,operation){
    check(!closed&&!running&&typeof operation==='function');
    running=true;
    let scope;
    try{
      const bridge=manager.webSocketServer;
      const serverId=route(LOOM,context);
      check(route(ASK,context)===serverId);
      check(bridge===manager.webSocketServer);
      scope={
        serverId,context,bridge,active:true,
        asked:false,authorized:false,approved:false
      };
      const result=await storage.run(scope,operation);
      verifyScope(scope);
      return result;
    }finally{
      if(scope){
        scope.active=false;
        scope.approved=false;
        scope.saveS02=false;
        scope.saveAll=false;
      }
      running=false;
    }
  }

  function stillAuthorized(day,source){
    try{
      const scope=storage.getStore();
      verifyScope(scope);
      return scope.approved===true&&scope.day===day&&
        Array.isArray(scope.sources)&&scope.sources.includes(source);
    }catch{
      return false;
    }
  }

  function canPublish(day,source){
    const scope=storage.getStore();
    if(archiveAll===true){
      return scope?.saveAll===true&&stillAuthorized(day,source);
    }
    return archiveS02===true&&source==='S02'&&
      scope?.saveS02===true&&stillAuthorized(day,source);
  }
  return Object.freeze({
    authorize,loom,run,stillAuthorized,canPublish,
    close(){closed=true}
  });
}

function connectionAddress(raw){
  if(typeof raw!=='string'||raw!==raw.trim()||
     raw.includes(',')||raw.includes('%')||!isIP(raw))
    return null;
  const ip=raw.toLowerCase();
  if(ip.startsWith('::ffff:')&&isIP(ip.slice(7))===4)
    return ip.slice(7);
  return ip==='::1'?'127.0.0.1':ip;
}

function createHostChannel(manager,{archiveS02=false,archiveAll=false}={}){
  check(typeof archiveS02==='boolean'&&typeof archiveAll==='boolean'&&!(archiveS02&&archiveAll));
  function verifyClient(resolved,ctx,ws){
    if(ctx?.pluginName!=='FundIntel'||ctx?.sourceNode!=='post')
      return false;
    if(!ws||ws!==manager?.webSocketServer||
       typeof ws.getDistributedServerSnapshot!=='function')
      return false;
    const ip=connectionAddress(ctx.requestIp);
    if(!ip||connectionAddress(resolved.connectionIp)!==ip)
      return false;

    const snapshot=ws.getDistributedServerSnapshot();
    if(!Array.isArray(snapshot))return false;

    const candidates=snapshot.filter(peer=>
      peer?.connected===true&&
      connectionAddress(peer.connectionIp)===ip&&
      Array.isArray(peer.tools)&&
      (peer.tools.includes(LOOM)||peer.tools.includes(ASK))
    );
    if(candidates.length!==1)return false;
    const peer=candidates[0];
    if(!peer.tools.includes(LOOM)||!peer.tools.includes(ASK))
      return false;
    if(typeof peer.clientId!=='string'||!peer.clientId||
       peer.serverId!=='dist-'+peer.clientId)
      return false;
    return peer.serverId===resolved.serverId&&
      peer.clientId===resolved.clientId;
  }

  return createClientChannel({manager,verifyClient,archiveS02,archiveAll});
}

module.exports={createClientChannel,createHostChannel};