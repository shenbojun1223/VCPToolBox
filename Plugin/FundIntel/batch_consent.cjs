'use strict';

const {randomBytes}=require('node:crypto');
const {performance}=require('node:perf_hooks');
const {normalize}=require('./gateway.cjs');

const LABELS=Object.freeze({
  S01:'抢筹',
  S02:'暗盘',
  S03:'龙虎榜'
});

function validate(day,sources){
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day))
    return false;
  const ms=Date.parse(day+'T00:00:00Z');
  if(!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==day)
    return false;
  if(day<'2026-12-01'||day==='2026-12-15')
    return false;
  const cst=new Date(Date.now()+28800000).toISOString();
  if(day>cst.slice(0,10)||
    (day===cst.slice(0,10)&&cst.slice(11,23)<='15:05:00.000'))
    return false;

  if(!Array.isArray(sources)||sources.length<1||sources.length>3)
    return false;
  const items=[...sources];
  return items.every(s=>typeof s==='string'&&Object.hasOwn(LABELS,s))&&
    new Set(items).size===items.length;
}

// Private dependency: ask must be bound by the trusted host to exactly
// one independently verified client. This module does not perform routing.
function createBatchConsent({ask,archiveS02=false,archiveAll=false,r3Task=false}={}){
  if(typeof r3Task!=='boolean'||
     (r3Task&&(archiveAll!==true||archiveS02!==false)))
    throw Error('INVALID_R3_CONSENT_POLICY');
  if(typeof ask!=='function')throw Error('TRUSTED_CONFIRMATION_REQUIRED');
  if(typeof archiveS02!=='boolean'||typeof archiveAll!=='boolean'||
     (archiveS02&&archiveAll))
    throw Error('INVALID_CONSENT_POLICY');
  let waiting=false;
  let disabled=false;

  async function confirm({day,sources}={},signal){
    if(waiting||disabled||signal?.aborted||!validate(day,sources))
      return false;

    const selected=Object.freeze([...sources]);
    const names=selected.map(s=>LABELS[s]).join('、');
    const challenge=randomBytes(8).toString('hex');
    // Explicit opt-in by the trusted host. Never infer this authority
    // from a business argument, an agent name or an R2 confirmation.
    if(r3Task){
      const title='FCollector R3 · 单次采集与本地异常核查';
      const affirmative=
        `允许本次R3采集、合格榜单归档与本地暂存核查 ${day} ${names} [${challenge}]`;

      const prompt=[
        `交易日：${day}`,
        `信源：${names}`,
        '仅限本次选定日期、信源及当前可信客户端。',
        '复用已发布档案，或打开登记作者的公开主页读取榜单。',
        '每榜最多一次受限视觉请求，最多四幅原生图片或裁片，不自动重试。',
        '独立FCollector主控使用deepseek-flash，最多三轮纯文本决策，仅接收任务摘要。',
        '行情缺失时可按既有规则获取并缓存对应交易日公开行情，不使用其他日期替代。',
        '通过发布守卫的榜单可归档并回读，允许保留明确标记的原图缺失，不覆盖已有档案。',
        ...(selected.includes('S01')?[
          'S01无标题日期仅按当日唯一ID归档，日期标为UNVERIFIED。'
        ]:[]),
        ...(selected.includes('S02')?[
          'S02须通过收盘行情数学核验；遮挡值不补齐，明盘资金未独立核验。'
        ]:[]),
        ...(selected.includes('S03')?[
          'S03严格区分D1和D3，未印金额保留为空。'
        ]:[]),
        ...(selected.some(s=>s==='S01'||s==='S03')?[
          'S01/S03存在可隔离的证券身份异常时，整榜仅在本次任务内存暂存并核查本地候选。',
          '暂存不是永久归档，任务结束后清除，异常行不进入正式统计。'
        ]:[]),
        '不授权额外联网席位调查、自动纠错、直接补录、修改历史档案或执行后台排班。',
        '不操作账户、不冻结、不交易。取消或超时不启动采集。'
      ].join('\n');

      return decide({
        title,prompt,affirmative,
        negative:'取消本次R3任务',
        recheck:()=>validate(day,selected)
      },signal);
    }
    const saveAll=archiveAll===true;
    const saveS02=!saveAll&&archiveS02&&selected.includes('S02');
    const affirmative=saveAll?
      `允许本次采集并归档 ${day} ${names} [${challenge}]`:
      saveS02?
      `允许本次采集并保存暗盘 ${day} ${names} [${challenge}]`:
      `允许本次采集 ${day} ${names} [${challenge}]`;
    const title=saveAll?'FCollector · 单次采集与三榜归档':
      saveS02?'FCollector · 单次采集与暗盘归档':
      'FCollector · 单次采集预览';
    const prompt=[
      `交易日：${day}`,
      `信源：${names}`,
      '仅本次任务：复用或打开登记作者公开主页，读取公开榜单。',
      '行情优先复用当日快照；缺档时允许获取对应日期的公开行情（历史日使用BaoStock，当日使用腾讯行情），按交易日独立缓存，不覆盖已有数据。',
      '每榜最多一次视觉请求、最多四幅原生分辨率PNG；长图可分段读取并无损重切，不自动重试。',
      ...(saveAll?[
        '本次允许将经校验的所选榜单写入独立资金情报研究档案（已存在档案优先复用，不覆盖）。',
        'S01抢筹无标题日期按当日唯一ID归档并显式标UNVERIFIED；S02暗盘经当日收盘行情数学核验；S03龙虎榜保留窗口与原图无金额标记。',
        '异常或核验未通过不写入，不覆盖已有档案。'
      ]:saveS02?[
        '本次仅允许经校验的暗盘榜写入独立资金情报研究档案，抢筹和龙虎榜仅预览。',
        '日期证据仍为间接；仅允许保留最多一项被遮挡的暗盘占比为空，不推算补齐。',
        '明盘资金为原图转录，未经独立金额核验。异常不写入，不覆盖已有档案。'
      ]:['仅预览候选，不创建或修改正式资金情报档案。']),
      '不操作账户、不交易、不执行后台排班。取消或超时不启动采集。'
    ].join('\n');

    return decide({
      title,prompt,affirmative,
      negative:'取消本次采集',
      recheck:()=>validate(day,selected)
    },signal);
  }
  function permittedReadDay(day){
    if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day))
      return false;
    const ms=Date.parse(day+'T00:00:00Z');
    if(!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==day)
      return false;
    const local=new Date(Date.now()+28800000).toISOString();
    return day>='2026-12-01'&&
      (day<local.slice(0,10)||
        (day===local.slice(0,10)&&local.slice(11,23)>'15:05:00.000'));
  }

  function readLabel(req){
    switch(req.command){
      case 'GetDay':
        if(!permittedReadDay(req.day))return null;
        return `查询 ${req.day} ${req.source?LABELS[req.source]:'三榜'}档案`;
      case 'GetSecurity':
        if(!permittedReadDay(req.from)||!permittedReadDay(req.to))
          return null;
        if(req.from>req.to||Date.parse(req.to)-Date.parse(req.from)>=31*86400000)
          return null;
        return `查询 ${req.code}，${req.from} 至 ${req.to}`;
      case 'ListDays':
        return `查看最近 ${req.limit??30} 个归档日期`;
      case 'F01Preflight':
        if(!permittedReadDay(req.day)||req.day<'2026-12-14')
          return null;
        return `F01离线预检 ${req.day}：${req.codes.join('、')}`;
      default:
        return null;
    }
  }

  async function confirmRead(request,signal){
    if(waiting||disabled||signal?.aborted)return false;
    let req;
    try{
      req=normalize(request);
      if(Array.isArray(req.codes))req.codes=Object.freeze([...req.codes]);
      Object.freeze(req);
    }catch{return false}
    const label=readLabel(req);
    if(!label)return false;
    const challenge=randomBytes(8).toString('hex');
    return decide({
      title:'FundIntel · 本次只读查询',
      prompt:[
        label,
        '只读取既有研究档案或执行本地预检。',
        '不打开网页、不调用视觉模型、不联网、不创建或修改档案。'
      ].join('\n'),
      affirmative:`允许本次只读查询 [${challenge}]`,
      negative:'取消本次查询',
      recheck:()=>readLabel(req)===label
    },signal);
  }

  async function decide({title,prompt,affirmative,negative,recheck},signal){
    if(waiting||disabled||signal?.aborted)return false;
    waiting=true;
    const started=performance.now();
    try{
      const output=await ask(Object.freeze({
        title,prompt,
        option01:negative,
        option02:affirmative,
        timeout:90,
        placeholder:''
      }));
      const elapsed=performance.now()-started;
      if(signal?.aborted||elapsed<0||elapsed>=90000)return false;
      if(typeof output!=='string')return false;
      if(output.startsWith('[System Warning] The user has explicitly disabled the WaitingForUrReply tool.')){
        disabled=true;
        return false;
      }
      if(output!==affirmative)return false;
      return recheck()===true;
    }catch{
      return false;
    }finally{
      waiting=false;
    }
  }

  return Object.freeze({confirm,confirmRead});
}

module.exports={createBatchConsent};