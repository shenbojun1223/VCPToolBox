'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const https=require('node:https');
const {createHash,randomBytes}=require('node:crypto');
const {isUtf8}=require('node:buffer');

const ROOT='C:/VCP/VCPToolBox/tmp/research_brief/_work';
const CACHE_ROOT='C:/VCP/ResearchData/fund_intel/market_cache';
const UNIVERSE_DIR='C:/VCP/VCPToolBox/tmp/research_brief/_cache';
const MIN_DYNAMIC_ROWS=4000;
const CSV_HEADER='code,name,close,pre_close,open,high,low,volume,amount_wan,change_pct,turnover_pct,float_cap_yi,cap_yi,limit_up,limit_down';

// An immutable legacy anchor prevents replacing the original accepted baseline.
// Additional trusted dates are registered separately from the untrusted P2 files.
const PINS=Object.freeze({
  '2026-12-14':Object.freeze({
    sha256:'b2047d314eab4d6bf62c5e00d4b69f7ade3277133a1d8c10076b77ecde440034',
    rows:5223
  })
});

function normalizeName(s){
  if(typeof s!=='string'||!s.length||s.length>48||s!==s.trim())
    throw Error('INVALID_SECURITY_NAME');
  const half=s.replace(/[\uFF21-\uFF3A]/g,
    c=>String.fromCharCode(c.charCodeAt(0)-0xFEE0));
  return half.replace(/^(\*?)[sS\uFF33\uFF53][tT\uFF34\uFF54]/,'$1ST');
}

function parseCode(s){
  if(typeof s!=='string')throw Error('INVALID_MARKET_CODE');
  const match=/^(?:sh(6\d{5})|sz([03]\d{5}))$/.exec(s);
  if(!match)throw Error('INVALID_MARKET_CODE');
  return match[1]||match[2];
}

function buildIndex(day,entries){
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||
     !Array.isArray(entries)||!entries.length||entries.length>20000)
    throw Error('INVALID_IDENTITY_INDEX');

  const byName=new Map();
  const codes=new Set();

  for(const entry of entries){
    const code=parseCode(entry.code);
    const name=normalizeName(entry.name);
    if(codes.has(code))throw Error('DUPLICATE_MARKET_CODE');
    codes.add(code);
    if(!byName.has(name))byName.set(name,code);
    else byName.set(name,null);
  }

  function resolve(name,printedCode){
    let normalized;
    try{normalized=normalizeName(name)}
    catch{return {ok:false,state:'INVALID_SECURITY_NAME'}}

    if(!byName.has(normalized))
      return {ok:false,state:'SECURITY_NOT_FOUND'};

    const code=byName.get(normalized);
    if(code===null)
      return {ok:false,state:'SECURITY_NAME_AMBIGUOUS'};

    if(printedCode!==null&&printedCode!==code)
      return {ok:false,state:'SECURITY_CODE_CONFLICT'};

    return {ok:true,state:'UNIQUE_SECURITY',code};
  }

  return Object.freeze({
    day,
    size:codes.size,
    resolve
  });
}

function assertAdmissibleDay(day,now=Date.now){
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day)||
     day<'2026-12-01'||day==='2026-12-15')
    throw Error('IDENTITY_SNAPSHOT_UNAVAILABLE');
  const parsed=Date.parse(day+'T00:00:00Z');
  if(!Number.isFinite(parsed)||new Date(parsed).toISOString().slice(0,10)!==day)
    throw Error('IDENTITY_SNAPSHOT_UNAVAILABLE');
  const current=new Date(now()+28800000).toISOString();
  if(day>current.slice(0,10)||
     (day===current.slice(0,10)&&current.slice(11,23)<='15:05:00.000'))
    throw Error('IDENTITY_SNAPSHOT_UNAVAILABLE');
}

async function readPinRegistry(pinsFile){
  const file=path.resolve(pinsFile);
  const directory=await fs.lstat(path.dirname(file));
  const stat=await fs.lstat(file);
  if(!directory.isDirectory()||directory.isSymbolicLink()||
     !stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||
     stat.size<2||stat.size>262144||
     (await fs.realpath(file)).toLowerCase()!==file.toLowerCase())
    throw Error('IDENTITY_REGISTRY_REJECTED');

  const bytes=await fs.readFile(file);
  if(!isUtf8(bytes)||bytes.length!==stat.size)
    throw Error('IDENTITY_REGISTRY_REJECTED');
  const registry=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  if(!registry||Object.getPrototypeOf(registry)!==Object.prototype||
     Object.keys(registry).sort().join(',')!=='days,schema'||
     registry.schema!=='F02-MARKET-PINS-1'||
     !registry.days||Object.getPrototypeOf(registry.days)!==Object.prototype||
     Object.keys(registry.days).length>1500)
    throw Error('IDENTITY_REGISTRY_REJECTED');

  for(const [anchorDay,anchor] of Object.entries(PINS)){
    if(Object.hasOwn(registry.days,anchorDay)){
      const pin=registry.days[anchorDay];
      if(!pin||pin.sha256!==anchor.sha256||pin.rows!==anchor.rows)
        throw Error('IDENTITY_ANCHOR_CONFLICT');
    }
  }
  return registry;
}

function extractPin(registry,day){
  if(!Object.hasOwn(registry.days,day))return null;
  const pin=registry.days[day];
  if(!pin||Object.getPrototypeOf(pin)!==Object.prototype||
     Object.keys(pin).sort().join(',')!=='rows,sha256'||
     typeof pin.sha256!=='string'||!/^[a-f0-9]{64}$/.test(pin.sha256)||
     !Number.isSafeInteger(pin.rows)||pin.rows<1||pin.rows>20000)
    throw Error('IDENTITY_REGISTRY_REJECTED');

  if(Object.hasOwn(PINS,day)&&
     (PINS[day].sha256!==pin.sha256||PINS[day].rows!==pin.rows))
    throw Error('IDENTITY_ANCHOR_CONFLICT');

  return Object.freeze({sha256:pin.sha256,rows:pin.rows});
}

async function statOrNull(file){
  try{return await fs.lstat(file)}
  catch(e){if(e?.code==='ENOENT')return null;throw e}
}

async function ensureSafeDir(target,create=false){
  const resolved=path.resolve(target);
  const parent=path.dirname(resolved);
  if(parent!==resolved){
    if(!await ensureSafeDir(parent,create))return false;
  }
  let st=await statOrNull(resolved);
  if(!st&&create&&parent!==resolved){
    try{await fs.mkdir(resolved,{mode:0o700})}
    catch(e){if(e?.code!=='EEXIST')throw e}
    st=await statOrNull(resolved);
  }
  if(!st)return false;
  if(!st.isDirectory()||st.isSymbolicLink()||
     path.relative(resolved,await fs.realpath(resolved))!=='')
    throw Error('IDENTITY_SNAPSHOT_REJECTED');
  return true;
}

async function readSafeFile(file,maxBytes=8*1024*1024){
  const resolved=path.resolve(file);
  const st=await statOrNull(resolved);
  if(!st)return null;
  if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1||
     st.size<1||st.size>maxBytes)
    throw Error('IDENTITY_SNAPSHOT_REJECTED');
  const actual=await fs.realpath(resolved);
  if(actual.toLowerCase()!==resolved.toLowerCase())
    throw Error('IDENTITY_SNAPSHOT_REJECTED');
  const bytes=await fs.readFile(resolved);
  if(bytes.length!==st.size||!isUtf8(bytes))
    throw Error('IDENTITY_SNAPSHOT_REJECTED');
  return bytes;
}

function parseMarketCsv(day,bytes,{pin=null,minRows=1}={}){
  const digest=createHash('sha256').update(bytes).digest('hex');
  if(pin&&digest!==pin.sha256)
    throw Error('IDENTITY_SNAPSHOT_CHANGED');

  const lines=bytes.toString('utf8').replace(/^\uFEFF/,'').split(/\r?\n/);
  const header=lines.shift().split(',');
  const amountColumn=header.indexOf('amount_wan');
  const changeColumn=header.indexOf('change_pct');
  if(header[0]!=='code'||header[1]!=='name'||
     amountColumn<2||changeColumn<2||
     new Set(header).size!==header.length)
    throw Error('IDENTITY_HEADER_MISMATCH');

  if(lines.at(-1)==='')lines.pop();
  if(pin){
    if(lines.length!==pin.rows)throw Error('IDENTITY_COUNT_MISMATCH');
  }else if(lines.length<minRows||lines.length>20000){
    throw Error('IDENTITY_COUNT_MISMATCH');
  }

  function parseRow(line){
    const fields=[];
    const cell=/(?:"((?:[^"\r\n]|"")*)"|([^",\r\n]*))(,|$)/y;
    for(;;){
      const m=cell.exec(line);
      if(!m||fields.length>=header.length)
        throw Error('IDENTITY_ROW_INVALID');
      fields.push(m[1]!==undefined?m[1].replaceAll('""','"'):m[2]);
      if(!m[3])break;
    }
    if(fields.length!==header.length)
      throw Error('IDENTITY_ROW_INVALID');
    return fields;
  }

  // Identity and market observations remain separate projections.
  // No market metrics enter the name-resolution index.
  const quotes=new Map();
  const entries=lines.map(line=>{
    const cells=parseRow(line);
    const code=parseCode(cells[0]);
    if(quotes.has(code))throw Error('DUPLICATE_MARKET_CODE');
    quotes.set(code,Object.freeze({
      amountWan:cells[amountColumn],
      changePct:cells[changeColumn]
    }));
    return {code:cells[0],name:cells[1]};
  });

  const index=buildIndex(day,entries);
  return Object.freeze({
    day,
    size:index.size,
    sha256:digest,
    resolve:index.resolve,
    lookupQuote(code){
      if(typeof code!=='string'||!/^\d{6}$/.test(code))return null;
      return quotes.get(code)??null;
    }
  });
}

function csvCell(v){
  const s=String(v??'');
  if(/[",\r\n]/.test(s))return `"${s.replaceAll('"','""')}"`;
  return s;
}

async function loadCodePool({universeDir,workRoot,minRows}){
  const map=new Map();
  if(universeDir&&await statOrNull(universeDir)){
    const names=(await fs.readdir(universeDir))
      .filter(n=>/^universe_\d{4}-\d{2}-\d{2}\.json$/.test(n))
      .sort().reverse();
    for(const name of names){
      const uDay=name.slice(9,19);
      if(uDay<'2026-12-01')continue;
      const bytes=await readSafeFile(path.join(universeDir,name),4*1024*1024);
      if(!bytes)continue;
      let parsed;
      try{parsed=JSON.parse(bytes.toString('utf8'))}catch{continue}
      const rows=Array.isArray(parsed?.rows)?parsed.rows:null;
      if(!rows)continue;
      for(const row of rows){
        const raw=typeof row?.code==='string'?row.code.replace('.',''):'';
        if(!/^(?:sh6\d{5}|sz[03]\d{5})$/.test(raw))continue;
        if(!map.has(raw)){
          const fallback=typeof row.code_name==='string'?row.code_name.trim():'';
          map.set(raw,fallback);
        }
      }
      if(map.size>=minRows)return map;
      map.clear();
    }
  }

  if(workRoot&&await statOrNull(workRoot)){
    const days=(await fs.readdir(workRoot))
      .filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d)&&d>='2026-12-01'&&d!=='2026-12-15')
      .sort().reverse();
    for(const d of days){
      const bytes=await readSafeFile(path.join(workRoot,d,'market.csv'));
      if(!bytes)continue;
      const lines=bytes.toString('utf8').replace(/^\uFEFF/,'').split(/\r?\n/);
      lines.shift();
      for(const line of lines){
        if(!line)continue;
        const comma=line.indexOf(',');
        if(comma<=0)continue;
        const code=line.slice(0,comma).replace(/^"|"$/g,'');
        if(!/^(?:sh6\d{5}|sz[03]\d{5})$/.test(code))continue;
        const second=line.indexOf(',',comma+1);
        const name=(second>comma?line.slice(comma+1,second):'').replace(/^"|"$/g,'').trim();
        if(!map.has(code))map.set(code,name);
      }
      if(map.size>=minRows)return map;
      map.clear();
    }
  }

  throw Error('IDENTITY_UNIVERSE_UNAVAILABLE');
}

function defaultFetchTencentBatch(codes){
  return new Promise((resolve,reject)=>{
    const url='https://qt.gtimg.cn/q='+codes.join(',');
    const req=https.get(url,{
      headers:{
        'Referer':'https://finance.qq.com/',
        'User-Agent':'Mozilla/5.0'
      },
      timeout:15000
    },res=>{
      if(res.statusCode!==200){
        res.resume();
        reject(Error('TENCENT_HTTP_'+res.statusCode));
        return;
      }
      const chunks=[];
      let total=0;
      res.on('data',chunk=>{
        total+=chunk.length;
        if(total>4*1024*1024){
          req.destroy();
          reject(Error('TENCENT_RESPONSE_TOO_LARGE'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end',()=>{
        try{
          const td=new TextDecoder('gbk');
          resolve(td.decode(Buffer.concat(chunks,total)));
        }catch(e){reject(e)}
      });
      res.on('error',reject);
    });
    req.on('timeout',()=>{req.destroy(Error('TENCENT_TIMEOUT'))});
    req.on('error',reject);
  });
}

function parseTencentQuotes(text,wanted,day,fallbackNames){
  const compactDay=day.replaceAll('-','');
  const rows=new Map();
  if(typeof text!=='string')return rows;
  const lineRe=/^v_([a-z]{2}\d{6})="([^"\r\n]*)";?$/;
  const numRe=/^-?\d+(?:\.\d+)?$/;

  for(const rawLine of text.split(/\r?\n/)){
    const m=lineRe.exec(rawLine.trim());
    if(!m||!wanted.has(m[1]))continue;
    const code=m[1];
    const parts=m[2].split('~');
    if(parts.length<=48||parts[2]!==code.slice(2)||!/^\d{14}$/.test(parts[30]))continue;
    if(parts[30].slice(0,8)!==compactDay)continue;

    const name=(parts[1]||'').trim()||(fallbackNames.get(code)||'');
    if(!name)continue;
    const close=parts[3],preClose=parts[4],open=parts[5],volume=parts[6];
    const changePct=parts[32],high=parts[33],low=parts[34];
    const amountWan=parts[37],turnoverPct=parts[38];
    const floatCapYi=parts[44],capYi=parts[45];
    if(!numRe.test(volume)||!numRe.test(amountWan)||!numRe.test(changePct))continue;
    const volNum=Number(volume);
    if(!Number.isFinite(volNum)||(volNum>0&&(!numRe.test(close)||Number(close)<=0)))continue;

    const existing=rows.get(code);
    if(!existing||existing.ts<parts[30]){
      rows.set(code,{
        ts:parts[30],
        code,name,close,preClose,open,high,low,volume,
        amountWan,changePct,turnoverPct,floatCapYi,capYi
      });
    }
  }
  return rows;
}

async function fetchMarketSnapshot(day,codePool,{fetchBatch,minRows}){
  const allCodes=[...codePool.keys()].sort();
  let missing=allCodes;
  const collected=new Map();

  for(const [batchSize,concurrency] of [[150,6],[50,4]]){
    if(!missing.length)break;
    const batches=[];
    for(let i=0;i<missing.length;i+=batchSize)
      batches.push(missing.slice(i,i+batchSize));
    let cursor=0;
    const workers=Array.from({length:Math.min(concurrency,batches.length)},async()=>{
      while(cursor<batches.length){
        const batch=batches[cursor++];
        try{
          const text=await fetchBatch(batch);
          const parsed=parseTencentQuotes(text,new Set(batch),day,codePool);
          for(const [code,row] of parsed){
            const prev=collected.get(code);
            if(!prev||prev.ts<row.ts)collected.set(code,row);
          }
        }catch{}
      }
    });
    await Promise.all(workers);
    missing=allCodes.filter(c=>!collected.has(c));
  }

  if(collected.size<minRows)
    throw Error('IDENTITY_SNAPSHOT_UNAVAILABLE');

  const lines=[CSV_HEADER];
  for(const code of allCodes){
    const r=collected.get(code);
    if(!r)continue;
    lines.push([
      r.code,r.name,r.close,r.preClose,r.open,r.high,r.low,r.volume,
      r.amountWan,r.changePct,r.turnoverPct,r.floatCapYi,r.capYi,'',''
    ].map(csvCell).join(','));
  }
  return Buffer.from(lines.join('\n')+'\n','utf8');
}

function verifyBaoStock(meta,day,digest,minRows,now){
  const at=Date.parse(meta?.fetchedAt);
  if(meta?.schema!=='F02-BAOSTOCK-MARKET-CANDIDATE-1'||
     meta.day!==day||meta.source!=='baostock'||
     meta.sha256!==digest||meta.adjustflag!=='3'||
     meta.amountUnit!=='wan'||
     !Number.isSafeInteger(meta.rows)||
     meta.rows<Math.max(MIN_DYNAMIC_ROWS,minRows)||meta.rows>10000||
     meta.quotes!==meta.rows||
     !Array.isArray(meta.queries)||meta.queries.length!==2||
     meta.queries[0]!=='query_all_stock'||
     meta.queries[1]!=='query_daily_history_k_AStock'||
     meta.productionPublished!==false||
     meta.freeze_eligible!==false||meta.trading_authority!==false||
     typeof meta.fetchedAt!=='string'||
     !/(?:Z|[+-]\d{2}:\d{2})$/.test(meta.fetchedAt)||
     !Number.isFinite(at)||at<=Date.parse(day+'T15:05:00+08:00')||
     at>now())
    throw Error('IDENTITY_HISTORICAL_EVIDENCE_REJECTED');
}

async function readMarketCache(cacheRoot,day,minRows,project=index=>index,now=Date.now,expectedSource){
  const dir=path.resolve(cacheRoot,day);
  if(!await ensureSafeDir(dir,false))return null;
  const bytes=await readSafeFile(path.join(dir,'market.csv'));
  const metadata=await readSafeFile(path.join(dir,'meta.json'),65536);
  if(!bytes||!metadata)throw Error('IDENTITY_CACHE_INCOMPLETE');
  const meta=JSON.parse(metadata.toString('utf8'));
  const digest=createHash('sha256').update(bytes).digest('hex');
  if(expectedSource!==undefined&&meta?.source!==expectedSource)
    throw Error('IDENTITY_CACHE_CONFLICT');
  if(meta?.source==='baostock'){
    verifyBaoStock(meta,day,digest,minRows,now);
    if(!/^code,name,amount_wan,change_pct\r?\n/.test(bytes.toString('utf8')))
      throw Error('IDENTITY_HEADER_MISMATCH');
  }else if(meta?.schema!=='F02-MARKET-CACHE-1'||meta.day!==day||
     meta.source!=='qt.gtimg.cn'||meta.sha256!==digest||
     !Number.isSafeInteger(meta.rows)||meta.rows<minRows||meta.rows>20000||
     typeof meta.fetchedAt!=='string'||!Number.isFinite(Date.parse(meta.fetchedAt)))
    throw Error('IDENTITY_SNAPSHOT_CHANGED');
  const index=parseMarketCsv(day,bytes,{minRows});
  if(index.size!==meta.rows)throw Error('IDENTITY_COUNT_MISMATCH');
  return project(index,bytes);
}

async function writeCacheAtomic(cacheRoot,day,csvBytes,rowCount,minRows,history=null,now=Date.now,signal){
  if(signal?.aborted)throw Error('CANCELLED');
  const parent=path.resolve(cacheRoot);
  if(!await ensureSafeDir(parent,true))throw Error('IDENTITY_CACHE_UNAVAILABLE');
  const target=path.join(parent,day);
  const digest=createHash('sha256').update(csvBytes).digest('hex');
  const stage=path.join(parent,'.stage-'+day+'-'+randomBytes(12).toString('hex'));
  if(signal?.aborted)throw Error('CANCELLED');
  await fs.mkdir(stage,{mode:0o700});
  const write=async(name,bytes)=>{
    const fd=await fs.open(path.join(stage,name),'wx',0o600);
    try{
      await fd.writeFile(bytes);
      await fd.sync();
    }finally{await fd.close()}
  };
  try{
    if(!await ensureSafeDir(stage,false))
      throw Error('IDENTITY_CACHE_UNAVAILABLE');
    await write('market.csv',csvBytes);
    const meta=history??{
      schema:'F02-MARKET-CACHE-1',
      day,rows:rowCount,sha256:digest,source:'qt.gtimg.cn',
      fetchedAt:new Date(now()).toISOString()
    };
    if(history)verifyBaoStock(meta,day,digest,minRows,now);
    const metadata=Buffer.from(JSON.stringify(meta,null,2)+'\n','utf8');
    if(metadata.length>65536)throw Error('IDENTITY_CACHE_INCOMPLETE');
    await write('meta.json',metadata);
    const stagedMeta=await readSafeFile(path.join(stage,'meta.json'),65536);
    if(!stagedMeta||!stagedMeta.equals(metadata))
      throw Error('IDENTITY_CACHE_INCOMPLETE');

    const staged=await readSafeFile(path.join(stage,'market.csv'));
    if(!staged||createHash('sha256').update(staged).digest('hex')!==digest)
      throw Error('IDENTITY_SNAPSHOT_CHANGED');

    const delays=[30,80,160];
    for(let attempt=0;;attempt++){
      if(await statOrNull(target))break;
      if(!await ensureSafeDir(stage,false))
        throw Error('IDENTITY_CACHE_UNAVAILABLE');
      if(signal?.aborted)throw Error('CANCELLED');
      try{
        await fs.rename(stage,target);
        break;
      }catch(e){
        if(await statOrNull(target))break;
        if(e?.code!=='EPERM'||attempt>=delays.length)throw e;
        await new Promise(resolve=>setTimeout(resolve,delays[attempt]));
      }
    }
    const published=await readMarketCache(parent,day,minRows,undefined,now,meta.source);
    if(!published||published.sha256!==digest||published.size!==rowCount)
      throw Error('IDENTITY_CACHE_CONFLICT');
    return published;
  }finally{
    if(path.dirname(stage)===parent&&
       path.basename(stage).startsWith('.stage-'+day+'-'))
      await fs.rm(stage,{recursive:true,force:true}).catch(()=>{});
  }
}

function createIdentityLoader(options){
  return buildLoader(options,false);
}

// R3 can inspect only an already available snapshot. No fallback to
// external quotes, universe files or cache writes in this adapter.
function createLocalSnapshotLoader(options={}){
  return buildLoader({...options,allowNetwork:false},true);
}

function buildLoader({
  workRoot=ROOT,
  cacheRoot=CACHE_ROOT,
  universeDir=UNIVERSE_DIR,
  pinsFile=path.resolve(__dirname,'market_pins.json'),
  fetchBatch=defaultFetchTencentBatch,
  fetchHistorical,
  allowNetwork=true,
  minRows=MIN_DYNAMIC_ROWS,
  now=Date.now
}={},snapshot=false){
  function project(identity,bytes){
    if(!snapshot)return identity;
    // Local observation time, not a claim about original publication.
    return Object.freeze({
      identity,bytes:Buffer.from(bytes),
      observedAt:new Date(now()).toISOString()
    });
  }
  return async function loadIdentity(day,signal){
    if(signal?.aborted)throw Error('CANCELLED');
    assertAdmissibleDay(day,now);
    const registry=await readPinRegistry(pinsFile);
    const pin=extractPin(registry,day);
    if(!pin&&(Object.hasOwn(PINS,day)||day==='2026-12-11'))
      throw Error('IDENTITY_ANCHOR_CONFLICT');

    if(pin){
      const pinnedFile=path.resolve(workRoot,day,'market.csv');
      const bytes=await readSafeFile(pinnedFile);
      if(!bytes)throw Error('IDENTITY_SNAPSHOT_UNAVAILABLE');
      return project(parseMarketCsv(day,bytes,{pin}),bytes);
    }

    // Unpinned dates belong to FundIntel's own immutable day cache.
    // Never install or consume a temporary brief-builder market.csv.
    const cached=await readMarketCache(cacheRoot,day,minRows,project,now);
    if(cached)return cached;
    if(snapshot||!allowNetwork)throw Error('IDENTITY_SNAPSHOT_UNAVAILABLE');

    const today=new Date(now()+28800000).toISOString().slice(0,10);
    if(day<today){
      if(typeof fetchHistorical!=='function')
        throw Error('IDENTITY_SNAPSHOT_UNAVAILABLE');
      if(signal?.aborted)throw Error('CANCELLED');
      const input=await fetchHistorical(day,signal);
      if(signal?.aborted)throw Error('CANCELLED');
      if(!Buffer.isBuffer(input?.bytes)||!input.bytes.length||
         input.bytes.length>8*1024*1024||!isUtf8(input.bytes))
        throw Error('IDENTITY_HISTORICAL_EVIDENCE_REJECTED');
      const bytes=Buffer.from(input.bytes);
      const digest=createHash('sha256').update(bytes).digest('hex');
      const evidence=structuredClone(input.evidence);
      verifyBaoStock(evidence,day,digest,minRows,now);
      if(!/^code,name,amount_wan,change_pct\r?\n/.test(bytes.toString('utf8')))
        throw Error('IDENTITY_HEADER_MISMATCH');
      const loaded=parseMarketCsv(day,bytes,{minRows});
      if(loaded.size!==evidence.rows)
        throw Error('IDENTITY_COUNT_MISMATCH');
      assertAdmissibleDay(day,now);
      if(signal?.aborted)throw Error('CANCELLED');
      return writeCacheAtomic(cacheRoot,day,bytes,loaded.size,minRows,evidence,now,signal);
    }

    const codePool=await loadCodePool({universeDir,workRoot,minRows});
    const csvBytes=await fetchMarketSnapshot(day,codePool,{fetchBatch,minRows});
    const loaded=parseMarketCsv(day,csvBytes,{minRows});
    assertAdmissibleDay(day,now);
    return writeCacheAtomic(cacheRoot,day,csvBytes,loaded.size,minRows,null,now,signal);
  };
}

const loadPinnedIdentity=createIdentityLoader();

module.exports={
  buildIndex,
  loadPinnedIdentity,
  createIdentityLoader,
  createLocalSnapshotLoader,
  normalizeName,
  parseTencentQuotes
};