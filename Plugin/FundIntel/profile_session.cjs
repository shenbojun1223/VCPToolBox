'use strict';

const APP='vcpchat-browser';
const ORIGIN='https://www.xiaohongshu.com';
const AUTHORS=new Set([
  '667453410000000007004e7c',
  '6856f457000000001d02dc12',
  '67f21fa6000000000d0084b1'
]);
const TAB=/^browser:[0-9]{1,16}$/;

function check(value,code='PROFILE_SESSION_REJECTED'){
  if(!value)throw Error(code);
}

function profileOf(raw){
  try{
    if(typeof raw!=='string'||raw.length>4096)return null;
    const u=new URL(raw);
    if(u.origin!==ORIGIN||u.username||u.password)return null;
    const m=/^\/user\/profile\/([0-9a-f]{24})\/?$/.exec(u.pathname);
    return m&&AUTHORS.has(m[1])?m[1]:null;
  }catch{return null}
}

function validTab(t){
  return t&&typeof t==='object'&&t.appId===APP&&
    typeof t.targetId==='string'&&TAB.test(t.targetId)&&
    (t.id===undefined||t.id===t.targetId);
}

function ready(t,author){
  check(validTab(t)&&profileOf(t.url)===author,'PROFILE_IDENTITY_MISMATCH');
  check(!t.assistance||t.assistance.status==='completed','ASSISTANCE_REQUIRED');
  check(t.loading===false&&!t.error,'PROFILE_NOT_READY');
}

function envelope(raw,action){
  check(raw&&!raw.isError&&!raw.error&&raw.ok!==false&&raw.success!==false);
  check(!['error','failure','failed','partial_failure','timeout'].includes(raw.status));
  const d=raw.details;
  check(d&&d.appId===APP&&d.actionId===action&&!d.error);
  check(d.response?.status==='success'&&!d.response.error);
  return d.response.result?.result;
}

function createProfileSession(send){
  check(typeof send==='function','LOOM_REQUIRED');

  async function open(url){
    const author=profileOf(url);
    check(author&&url===ORIGIN+'/user/profile/'+author,'PROFILE_NOT_REGISTERED');

    const started=Date.now();
    const inTime=()=>{
      const elapsed=Date.now()-started;
      check(elapsed>=0&&elapsed<25000,'PROFILE_SESSION_TIMEOUT');
    };

    const list=await send({
      command:'ExecuteAction',appId:APP,
      actionId:'target_list',params:{}
    });
    const result=envelope(list,'target_list');
    check(Array.isArray(result?.tabs)&&result.tabs.length<=12);
    check(result.tabs.every(validTab));
    check(new Set(result.tabs.map(t=>t.targetId)).size===result.tabs.length);
    check(result.tabs.filter(t=>t.active===true).length<=1);

    if(result.tabs.some(t=>t.assistance&&t.assistance.status!=='completed'))
      throw Error('ASSISTANCE_REQUIRED');

    const matches=result.tabs.filter(t=>profileOf(t.url)===author);
    check(matches.length<=1,'AMBIGUOUS_PROFILE_TABS');

    if(!matches.length){
      check(result.tabs.length<12,'BROWSER_TAB_LIMIT');
      inTime();
      const raw=await send({command:'OpenVCPChatBrowser',url});
      const d=raw?.details;
      check(raw&&!raw.isError&&!raw.error&&raw.ok!==false&&raw.success!==false);
      check(!['error','failure','failed','partial_failure','timeout'].includes(raw.status));
      check(d?.appId===APP&&d?.browser?.targetId===d.targetId);
      check(!d.error&&!d.pageInfoError&&d.status!=='error');
      check(d.browser.ready===true);
      ready(d.browser,author);
      check(d.browser.active===true);
      return {details:{appId:APP,targetId:d.targetId,
        browser:{appId:APP,targetId:d.targetId,active:true}}};
    }

    let target=matches[0];
    ready(target,author);
    if(target.active!==true){
      inTime();
      const raw=await send({
        command:'ExecuteAction',appId:APP,
        actionId:'target_activate',params:{targetId:target.targetId}
      });
      const activated=envelope(raw,'target_activate');
      check(activated?.code==='TARGET_ACTIVATED');
      const next=activated.result;
      ready(next,author);
      check(next.targetId===target.targetId&&next.active===true,
        'PROFILE_IDENTITY_MISMATCH');
      target=next;
    }

    return {details:{appId:APP,targetId:target.targetId,
      browser:{appId:APP,targetId:target.targetId,active:true}}};
  }

  // This adapter is private to the capture implementation.
  // It is never exposed as a model-callable browser command.
  return Object.freeze({open});
}

module.exports={createProfileSession};