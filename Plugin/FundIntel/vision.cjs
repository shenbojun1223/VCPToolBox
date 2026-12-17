'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {randomBytes,randomUUID}=require('node:crypto');
const tfr=require('C:/VCP/VCPToolBox/modules/vcpToolForbiddenReceipt.js');
const prompt=fs.readFileSync(path.join(__dirname,'FCollector.txt'),'utf8');
const marker='[[VCPToolUse=Forbidden]]';
const fields={
  S01:['order','match','amplitude'],
  S02:['changePct','dark','publicFlow','ratio'],
  S03:['label','amount','window']
};
const kinds=['TABLE','PROMOTION','UNREADABLE','DATE_CONFLICT','IDENTITY_CONFLICT'];
const fail=state=>({ok:false,state,freeze_eligible:false,trading_authority:false});
const plain=o=>o!==null&&typeof o==='object'&&!Array.isArray(o)
  &&[Object.prototype,null].includes(Object.getPrototypeOf(o));
const exact=(o,keys)=>plain(o)&&Object.keys(o).length===keys.length
  &&keys.every(k=>Object.hasOwn(o,k));
function check(value){
  if(!value)throw new Error('INVALID');
}

function boardLayout(source,tiles,count){
  check(source==='S01'||source==='S03');
  check(Array.isArray(tiles)&&tiles.length===count&&count>=1&&count<=4);
  let page=-1,part=0;
  const descriptions=[];
  for(const tile of tiles){
    check(exact(tile,['imageIndex','part','overlapRows']));
    const i=tile.imageIndex,p=tile.part,o=tile.overlapRows;
    check(Number.isSafeInteger(i)&&i>=0&&i<4);
    check(Number.isSafeInteger(p)&&p>=1&&p<=4);
    check(Number.isSafeInteger(o)&&o>=0&&o<=384);
    if(i===page+1){
      check(p===1&&o===0);
      page=i;
      part=1;
    }else{
      check(i===page&&p===part+1&&o>0);
      part=p;
    }
    descriptions.push('imageIndex='+i+',part='+p+',overlapRows='+o);
  }
  const instruction=source==='S01'?
    'Output compact single-line JSON with no extra spaces or newlines. Preserve rush amount, matched amount and amplitude as separate observations.':
    'Output compact single-line JSON with no extra spaces or newlines. Use globally increasing position 1..N across the image (never reset per section). Red buy +, green sell -, convert w to 万 and y to 亿. Strip (三日)/3日 into window D3 (else D1 or UNKNOWN). Uppercase ST/*ST prefix. Keep English seat labels like bike770. If a section prints no amounts (e.g. 拉萨天团), use amount:null and include AMOUNT_NOT_PRINTED in issues. Preserve each label, amount and D1, D3 or UNKNOWN window separately. Never sum across windows.';
  const layout='F02/'+source+' native PNGs in input order: '+
    descriptions.join('; ')+
    '. Equal imageIndex means consecutive overlapping crops of one original image. Different imageIndex means independent original images. Read all images in one pass. Use original imageIndex and original row location, not crop number. Return each overlapping row once. If no six-digit code is printed, use null; never guess. Preserve signs, units and precision. '+instruction;
  check(layout.length<=1200);
  return {layout,pageCount:page+1};
}

const CREDENTIAL=/(?:bearer|password|passwd|cookie|secret|token|credential|api[ _-]?key|private[ _-]?key|authorization|验证码|密钥|令牌|密码|口令)/iu;

function candidate(text,source,index,pageCount=1,part=null){
  check(typeof text==='string'&&Buffer.byteLength(text)<=240000);
  const raw=JSON.parse(text);
  check(exact(raw,['kind','rows','issues'])&&kinds.includes(raw.kind));
  check(Array.isArray(raw.rows)&&raw.rows.length<=256);
  const v=source==='S02'?
    require('./s02_units.cjs').normalizeS02Units(raw,part):raw;
  check(Array.isArray(v.issues)&&v.issues.length<=24);
  check(v.issues.every(s=>typeof s==='string'&&s.length<=48&&/^[A-Z]+(?:_[A-Z]+)*$/.test(s)));
  check(v.kind==='TABLE'?v.rows.length>0:v.rows.length===0);
  const keys=['code','name','imageIndex','position',...fields[source]];
  const positions=new Set();
  for(const row of v.rows){
    check(exact(row,keys));
    // A missing printed code is never an archive-ready identity.
    check(row.code===null||
      (typeof row.code==='string'&&/^\d{6}$/.test(row.code)));
    check(typeof row.name==='string'&&/^[\p{Script=Han}A-Za-z0-9*· -]{1,24}$/u.test(row.name));
    check(Number.isSafeInteger(row.imageIndex)&&
      row.imageIndex>=index&&row.imageIndex<index+pageCount&&
      Number.isSafeInteger(row.position)&&row.position>=1&&row.position<=2048);
    const location=row.imageIndex+':'+row.position;
    check(!positions.has(location));
    positions.add(location);
    for(const k of fields[source]){
      const n=row[k];
      if(k==='window'){
        check(['D1','D3','UNKNOWN'].includes(n));
      }else if(k==='label'){
        check(typeof n==='string'&&n===n.trim()&&!CREDENTIAL.test(n)&&
          /^[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9· -]{0,23}$/u.test(n));
      }else if(n===null){
        check(source==='S03'&&k==='amount'
          ?(v.issues.includes('VALUE_OCCLUDED')||v.issues.includes('AMOUNT_NOT_PRINTED'))
          :v.issues.includes('VALUE_OCCLUDED'));
      }else{
        const percentage=['amplitude','changePct','ratio'].includes(k);
        check(typeof n==='string'&&(percentage?
          /^[+-]?\d{1,24}(?:\.\d{1,16})?%$/:
          /^[+-]?\d{1,24}(?:\.\d{1,16})?[万亿元]$/).test(n));
      }
    }
  }
  if(v!==raw){
    const {_unitSource,...clean}=v;
    return {...clean,unitNormalization:{
      source:_unitSource||'VERIFIED_IMAGE_HEADER',
      unit:'万',
      suffixesAdded:clean.rows.length*2,
      numericValuesChanged:0
    }};
  }
  return v;
}

function verify(response,binding){
  check(response?.status===200);
  const pairs=Object.entries(response.headers||{}).filter(([k])=>k.toLowerCase()===tfr.RECEIPT_HEADER);
  check(pairs.length===1);
  const raw=pairs[0][1];
  check(typeof raw==='string'&&raw.length>0&&raw.length<=tfr.MAX_HEADER_CHARS);
  const r=JSON.parse(raw);
  check(plain(r));
  for(const key of ['v','runId','turn','nonce','model','digest'])check(r[key]===binding[key]);
  check(r.markerConsumed===true&&r.toolForbidden===true&&r.toolParsingSkipped===true);
  check(r.toolsExecuted===0&&r.producer===tfr.PRODUCER_ID);
  if(Object.hasOwn(r,'backendModel')){
    check(binding.model!=='deepseek-flash');
    check(typeof r.backendModel==='string'&&/^[A-Za-z0-9._:-]{1,64}$/.test(r.backendModel));
    check(r.backendModel!==binding.model);
  }
  const rawBody=response.rawBody;
  check(Buffer.isBuffer(rawBody)&&rawBody.length>0&&rawBody.length<=2097152);
  check(require('node:buffer').isUtf8(rawBody));
  const wire=rawBody.toString('utf8');
  check(tfr.sha256(wire)===r.responseDigest);
  const envelope=JSON.parse(wire);
  check(plain(envelope)&&!envelope.error);
  check(!Object.hasOwn(envelope,'vcp_status')&&
    !Object.hasOwn(envelope,'vcp_incomplete')&&
    !Object.hasOwn(envelope,'vcp_context_budget'));
  const choices=envelope.choices;
  check(Array.isArray(choices)&&choices.length===1);
  const choice=choices[0],m=choice?.message;
  check(choice?.finish_reason==='stop'&&m?.role==='assistant');
  check(!m.tool_calls&&!m.function_call&&typeof m.content==='string');
  check(Buffer.byteLength(m.content)<=240000);
  return {text:m.content,responseDigest:r.responseDigest};
}

function createVision({post,model}={}){
  check(typeof post==='function');
  check(typeof model==='string'&&/^[A-Za-z0-9._:-]{1,64}$/.test(model));
  check(prompt.startsWith(marker)&&prompt.split(marker).length===2);
  return Object.freeze({
    async transcribe(part){
      let stage='INVALID_CAPTURE_INPUT';
      try{
        check(plain(part)&&part.ok===true);
        check(['NATIVE_PNG_PART_READY','CAPTURE_COMPLETE'].includes(part.state));
        const {day,source,imageIndex,part:number}=part;
        check(typeof day==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(day));
        check(day>='2026-12-01'&&day!=='2026-12-15');
        check(new Date(day+'T00:00:00Z').toISOString().slice(0,10)===day);
        const local=new Date(Date.now()+28800000).toISOString();
        check(day<local.slice(0,10)||(day===local.slice(0,10)&&local.slice(11,23)>'15:05:00.000'));
        check(typeof source==='string'&&Object.hasOwn(fields,source));
        check(Number.isSafeInteger(imageIndex)&&imageIndex>=0&&imageIndex<30);
        check(Number.isSafeInteger(number)&&number>=1&&number<=100);
        check(Array.isArray(part.content)&&part.content.length>=1&&
          part.content.length<=4);
        const count=part.content.length;
        const metadata={day,source,imageIndex,part:number};
        let pageCount=1;
        if(source!=='S02'){
          check(imageIndex===0&&number===1&&
            part.state==='CAPTURE_COMPLETE');
          const board=boardLayout(source,part.tileMap,count);
          metadata.layout=board.layout;
          pageCount=board.pageCount;
        }else if(count>1){
          check(source==='S02'&&imageIndex===0&&number===1&&
            part.state==='CAPTURE_COMPLETE');
          check(Number.isSafeInteger(part.overlapRows)&&
            part.overlapRows>=1&&part.overlapRows<=384);
          const words=['','','Two','Three','Four'];
          metadata.layout=words[count]+
            ' consecutive native-resolution crops of ONE continuous table, ordered from top to bottom. Adjacent crops overlap by '+
            part.overlapRows+' pixels. Read all '+words[count].toLowerCase()+
            ' images together. Use the original global ranking and imageIndex 0 throughout. Return each complete row exactly once; do not duplicate overlapping rows. Preserve every printed digit, sign and decimal place. Output compact single-line JSON.';
        }
        const images=[];
        const urls=new Set();
        let total=0;
        for(const image of part.content){
          const url=image?.image_url?.url;
          check(image?.type==='image_url'&&typeof url==='string'&&
            url.length<=4194304&&!urls.has(url));
          total+=url.length;
          check(total<=5*1024*1024);
          check(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(url));
          const bytes=Buffer.from(url.slice(22),'base64');
          check(bytes.length>=45&&bytes.toString('base64')===url.slice(22));
          check(bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a');
          check(bytes.subarray(-12).toString('hex')==='0000000049454e44ae426082');
          urls.add(url);
          images.push({type:'image_url',image_url:{url}});
        }
        const messages=[
          {role:'system',content:prompt},
          {role:'user',content:[
            {type:'text',text:JSON.stringify(metadata)},
            ...images
          ]}
        ];
        const binding=Object.freeze({
          v:tfr.RECEIPT_VERSION,runId:'fund-'+randomUUID(),turn:1,
          nonce:randomBytes(16).toString('hex'),model,
          digest:tfr.canonicalMessagesDigest(messages)
        });
        const body={model,messages,stream:false,max_tokens:32000};
        check(Buffer.byteLength(JSON.stringify(body),'utf8')<=5*1024*1024);
        const headers={
          [tfr.CONTROL_HEADER]:JSON.stringify(binding),
          [tfr.SINGLE_ATTEMPT_HEADER]:'1'
        };
        stage='VISION_TRANSPORT_FAILED';
        const response=await post(body,headers);
        stage='TOOL_FORBIDDEN_RECEIPT_REJECTED';
        const verified=verify(response,binding);
        stage='VISION_OUTPUT_REJECTED';
        const data=candidate(verified.text,source,imageIndex,pageCount,part);
        if(source==='S02'&&count>1&&data.kind==='TABLE'){
          const positions=data.rows.map(row=>row.position).sort((a,b)=>a-b);
          check(positions.every((p,i)=>p===i+1));
          check(data.rows.every(row=>row.code===null));
        }
        return {
          ok:true,state:'CANDIDATE_ONLY',day,source,imageIndex,part:number,
          ...data,responseDigest:verified.responseDigest,
          freeze_eligible:false,trading_authority:false
        };
      }catch(error){
        const result=fail(stage);
        if(stage==='VISION_TRANSPORT_FAILED'){
          const code=error?.code;
          if(typeof code==='string'&&
             /^(?:HTTP_[1-5]\d{2}|DEADLINE|TFR_REFUSED|ENCODING|SIZE_LIMIT|INCOMPLETE|ABORTED|RESPONSE_ERROR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|REQUEST_ERROR)$/.test(code)){
            result.transportCode=code;
          }
        }
        return result;
      }
    }
  });
}

module.exports={createVision};