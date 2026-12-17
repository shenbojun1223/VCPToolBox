'use strict';

const {isDeepStrictEqual}=require('node:util');
const {validateCandidate}=require('./archive.cjs');
const {checkS02Rows}=require('./s02_crosscheck.cjs');
const timers=require('node:timers/promises');
const SOURCES=Object.freeze(['S01','S02','S03']);
const POLICY=Object.freeze({freeze_eligible:false,trading_authority:false});
const safeState=s=>typeof s==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(s)
  ?s:'OPERATION_FAILED';
const fail=(state,extra={})=>({ok:false,state:safeState(state),...extra,...POLICY});
const ok=(state,extra={})=>({ok:true,state,...extra,...POLICY});

function admissible(day){
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day))return false;
  const ms=Date.parse(day+'T00:00:00Z');
  if(!Number.isFinite(ms)||new Date(ms).toISOString().slice(0,10)!==day)return false;
  const now=new Date(Date.now()+28800000).toISOString();
  return day>='2026-12-01'&&day!=='2026-12-15'&&
    (day<now.slice(0,10)||(day===now.slice(0,10)&&now.slice(11,23)>'15:05:00.000'));
}

function describe(record){
  return {
    source:record.source,version:record.version,
    rowCount:record.rows.length,
    securityCount:new Set(record.rows.map(r=>r.code)).size,
    dateState:record.dateState,status:record.status,
    issues:[...record.issues],observedAt:record.observedAt,
    sha256:record.sha256
  };
}

function createCollector({gateway,vision,review,reviewS02,loadIdentity,makeS02View,boardStage}={}){
  if(boardStage!==undefined&&typeof boardStage!=='function')
    throw Error('INVALID_BOARD_STAGE');
  if(typeof gateway?.handle!=='function'||typeof vision?.transcribe!=='function')
    throw Error('COLLECTOR_DEPENDENCIES_REQUIRED');
  if(review!==undefined&&typeof review!=='function')throw Error('INVALID_REVIEW');
  if(reviewS02!==undefined&&typeof reviewS02!=='function')
    throw Error('INVALID_S02_REVIEW');
  if(review!==undefined&&reviewS02!==undefined)
    throw Error('AMBIGUOUS_REVIEW_POLICY');
  if(makeS02View!==undefined&&typeof makeS02View!=='function')
    throw Error('INVALID_IMAGE_ASSEMBLER');
  let busy=false;

  async function lookup(day,source){
    const result=await gateway.handle({command:'GetDay',day,source});
    if(!result?.ok||(boardStage&&result.ok!==true)||
       !Array.isArray(result.sources)||result.sources.length!==1){
      const state=safeState(result?.state);
      return {state:boardStage&&['MISSING','FOUND'].includes(state)?
        'INVALID_ARCHIVE_RECEIPT':state};
    }
    const entry=result.sources[0];
    if(entry?.source!==source)return {state:'INVALID_ARCHIVE_RECEIPT'};
    if(entry.state==='MISSING')return {state:'MISSING'};
    const r=entry.record;
    if(entry.state!=='FOUND'||r?.day!==day||r.source!==source||
       !Array.isArray(r.rows)||!r.rows.length||!Array.isArray(r.issues)||
       r.freezeEligible!==false||r.tradingAllowed!==false)
      return {state:'INVALID_ARCHIVE_RECEIPT'};
    return {state:'FOUND',record:r};
  }

  async function one(day,source,signal,loadOnce){
    const previous=await lookup(day,source);
    if(previous.state==='FOUND'){
      return ok('REUSED',describe(previous.record));
    }
    if(previous.state!=='MISSING')return fail(previous.state,{source});
    if(signal?.aborted)return fail('CANCELLED',{source});

    const board=source==='S01'||source==='S03';
    let identity;
    if(typeof loadIdentity!=='function')
      return fail('IDENTITY_SNAPSHOT_UNAVAILABLE',{source});
    try{
      identity=await loadOnce();
    }catch{
      return fail('IDENTITY_SNAPSHOT_UNAVAILABLE',{source});
    }
    if(!identity||identity.day!==day||typeof identity.resolve!=='function')
      return fail('IDENTITY_SNAPSHOT_REJECTED',{source});
    if(source==='S02'&&typeof identity.lookupQuote!=='function')
      return fail('S02_REFERENCE_UNAVAILABLE',{source});
    if(signal?.aborted)return fail('CANCELLED',{source});

    const assemble=board?
      require('./s02_image.cjs').createBoardTileView(source):
      makeS02View?makeS02View():null;
    if((board||makeS02View)&&typeof assemble!=='function')
      return fail('IMAGE_ASSEMBLER_UNAVAILABLE',{source});
    let p=await gateway.handle({command:'StartCapture',day,source});
    if(!p?.ok){
      const cleanStop=!p?.noteId&&[
        'NO_MATCH_IN_OBSERVED_SCOPE',
        'DATE_UNVERIFIED',
        'DUPLICATE_DATE_REVIEW',
        'REVIEW_REQUIRED'
      ].includes(p?.state);
      return fail(p?.state,{
        source,
        ...(cleanStop?{}:{manualReview:true})
      });
    }
    const jobId=p.jobId,noteId=p.noteId;
    const rows=new Map(),issues=new Set(),cursors=new Set();
    const imageKinds=new Map();
    let parts=0,images=0,lastIndex=-1,lastPart=0;
    const firstTable=p.captureScope==='S02_FIRST_IMAGE_TOP20';
    const scopeEvidence=firstTable?{
      captureScope:p.captureScope,logicalImageCount:p.logicalImageCount
    }:{};
    let recutEvidence={};
    let localCapacityRejected=false;
    let result;
    const stop=state=>{throw Object.assign(Error('STOP'),{businessState:state})};
    let visionCalls=0;
    let transportCode=null;
    let unitNormalization=null;
    // Optional R3 host-only evidence path. No raw images are retained.
    const r3Enabled=board&&typeof boardStage==='function';
    const firstDateState=p.dateState;
    let boardVision=null;
    let isolatableFailure=false;
    const advance=async()=>{
      if(p.done!==false||typeof p.cursor!=='string'||!p.cursor||cursors.has(p.cursor))
        stop('CURSOR_MISMATCH');
      const cursor=p.cursor;
      cursors.add(cursor);
      if(signal?.aborted)stop('CANCELLED');
      return await gateway.handle({command:'NextCapture',jobId,cursor});
    };

    try{
      while(true){
        if(signal?.aborted)stop('CANCELLED');
        if(!p?.ok)stop(p?.state);
        if(++parts>100)stop('STEP_LIMIT');
        if(p.jobId!==jobId||p.noteId!==noteId||p.day!==day||p.source!==source)
          stop('IDENTITY_MISMATCH');
        const validDate=source==='S01'
          ?['TITLE_MONTH_DAY_ONLY','TITLE_YEAR_EXPLICIT','DATE_UNVERIFIED'].includes(p.dateState)
          :['TITLE_MONTH_DAY_ONLY','TITLE_YEAR_EXPLICIT'].includes(p.dateState);
        if(!validDate)stop('DATE_UNVERIFIED');
        if(firstTable){
          if(source!=='S02'||p.imageIndex!==0||
             p.captureScope!==scopeEvidence.captureScope||
             !Number.isSafeInteger(p.logicalImageCount)||
             p.logicalImageCount<2||p.logicalImageCount>30||
             p.logicalImageCount!==scopeEvidence.logicalImageCount||
             p.done!==p.segment?.imageDone||!assemble)
            stop('IMAGE_EVIDENCE_MISMATCH');
        }else if(p.captureScope!==undefined){
          stop('IMAGE_EVIDENCE_MISMATCH');
        }
        if(r3Enabled&&p.dateState!==firstDateState)
          stop('CAPTURE_DATE_CONFLICT');
        if(p.done===true?p.state!=='CAPTURE_COMPLETE':p.state!=='NATIVE_PNG_PART_READY')
          stop('INVALID_CAPTURE_RECEIPT');
        if(p.imageIndex===lastIndex+1&&p.part===1){
          images++;
        }else if(p.imageIndex!==lastIndex||p.part!==lastPart+1){
          stop('CONTINUATION_MISMATCH');
        }
        lastIndex=p.imageIndex;
        lastPart=p.part;

        let view=p;
        if(assemble){
          try{view=await assemble(p)}
          catch(e){
            localCapacityRejected=e?.imageState==='IMAGE_CAPACITY_REVIEW'&&
              visionCalls===0;
            stop(e?.imageState||'IMAGE_EVIDENCE_MISMATCH');
          }
          if(view===null){
            if(p.done||typeof p.segment?.imageDone!=='boolean'||
               (!board&&p.segment.imageDone!==false))
              stop('INCOMPLETE_IMAGE');
            p=await advance();
            continue;
          }
          if(p.segment?.imageDone!==true||view.day!==day||
             view.source!==source||
             view.imageIndex!==(board?0:p.imageIndex)||
             view.part!==1||view.state!==p.state)
            stop('IMAGE_EVIDENCE_MISMATCH');
          if(source==='S02'&&(parts>4||view.losslessRecut===true)){
            if(!p.done||p.imageIndex!==0||p.part!==5||
               parts!==5||images!==1||
               view.losslessRecut!==true||view.captureParts!==parts||
               view.noteId!==noteId||
               !Array.isArray(view.content)||view.content.length!==4||
               !Number.isSafeInteger(view.overlapRows)||
               view.overlapRows<1||view.overlapRows>384)
              stop('IMAGE_CAPACITY_REVIEW');
            recutEvidence={
              losslessRecut:true,visionTiles:view.content.length
            };
          }
          if(board){
            if(!p.done||!Array.isArray(view.tileMap)||
               view.tileMap.length!==parts||
               view.content?.length!==parts||
               view.tileMap.at(-1)?.imageIndex!==p.imageIndex||
               view.tileMap.at(-1)?.part!==p.part||
               p.imageIndex!==images-1)
              stop('IMAGE_EVIDENCE_MISMATCH');
          }
        }
        if(signal?.aborted)stop('CANCELLED');
        if(assemble&&visionCalls!==0)stop('VISION_BUDGET_EXCEEDED');
        visionCalls++;
        const v=await vision.transcribe(view);
        if(signal?.aborted)stop('CANCELLED');
        if(!v?.ok||v.state!=='CANDIDATE_ONLY'){
          if(v?.state==='VISION_TRANSPORT_FAILED'&&
            typeof v.transportCode==='string'&&
            /^(?:HTTP_[1-5]\d{2}|DEADLINE|TFR_REFUSED|ENCODING|SIZE_LIMIT|INCOMPLETE|ABORTED|RESPONSE_ERROR|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|REQUEST_ERROR)$/.test(v.transportCode)){
            transportCode=v.transportCode;
          }
          stop(v?.state);
        }
        if(v.day!==day||v.source!==source||v.imageIndex!==view.imageIndex||v.part!==view.part)
          stop('VISION_IDENTITY_MISMATCH');
        if(!['TABLE','PROMOTION'].includes(v.kind))stop(v.kind);
        if(v.unitNormalization!==undefined){
          const u=v.unitNormalization;
          if(source!=='S02'||v.kind!=='TABLE'||!Array.isArray(v.rows)||
             !['VERIFIED_IMAGE_HEADER','PROVISIONAL_MATH_VERIFY'].includes(u?.source)||
             u.unit!=='万'||u.numericValuesChanged!==0||
             u.suffixesAdded!==v.rows.length*2||u.suffixesAdded!==40)
            stop('UNIT_EVIDENCE_REQUIRED');
          unitNormalization=Object.freeze({
            source:u.source,unit:'万',
            suffixesAdded:u.suffixesAdded,numericValuesChanged:0
          });
        }
        if(!Array.isArray(v.rows)||!Array.isArray(v.issues))stop('VISION_OUTPUT_REJECTED');
        const oldKind=imageKinds.get(p.imageIndex);
        if(oldKind&&oldKind!==v.kind)stop('IMAGE_KIND_CONFLICT');
        imageKinds.set(p.imageIndex,v.kind);

        if(v.kind==='TABLE'){
          if(!v.rows.length)stop('EMPTY_TABLE');
          if(r3Enabled){
            if(boardVision!==null||visionCalls!==1||p.done!==true)
              stop('BOARD_EVIDENCE_REJECTED');
            boardVision={
              ok:v.ok,state:v.state,kind:v.kind,
              source:v.source,day:v.day,
              imageIndex:v.imageIndex,part:v.part,
              rows:structuredClone(v.rows),
              issues:[...v.issues],
              responseDigest:v.responseDigest,
              visionCalls,
              freeze_eligible:v.freeze_eligible,
              trading_authority:v.trading_authority
            };
          }
          for(const issue of v.issues)issues.add(issue);
          for(const row of v.rows){
            if(!Number.isSafeInteger(row.imageIndex)||row.imageIndex<0||
               (board?row.imageIndex>=images:row.imageIndex!==p.imageIndex)||
               !Number.isSafeInteger(row.position)||row.position<1)
              stop('IMAGE_EVIDENCE_REQUIRED');
            const key=row.imageIndex+':'+row.position;
            const existing=rows.get(key);
            if(existing&&!isDeepStrictEqual(existing.row,row))stop('OVERLAP_CONFLICT');
            if(existing&&existing.part!==p.part-1)stop('NONADJACENT_DUPLICATE');
            rows.set(key,{row,part:p.part});
            if(rows.size>256)stop('ROW_LIMIT');
            if(row.window==='UNKNOWN')issues.add('WINDOW_UNKNOWN');
            for(const [key,value] of Object.entries(row)){
              if(key==='code'||value!==null)continue;
              if(source==='S03'&&key==='amount'&&issues.has('AMOUNT_NOT_PRINTED'))continue;
              issues.add('VALUE_OCCLUDED');
            }
          }
        }else if(v.rows.length){
          stop('PROMOTION_DATA_CONFLICT');
        }

        if(p.done===true)break;
        p=await advance();
      }

      if(!rows.size)stop('NO_TABLE_DATA');
      if(board){
        const covered=new Set([...rows.values()].map(x=>x.row.imageIndex));
        if(covered.size!==images)stop('BOARD_COVERAGE_REVIEW');
      }
      if(issues.size>24)stop('ISSUE_LIMIT');
      const facts=[...rows.values()].map(x=>{
        const row=x.row;
        const resolved=identity.resolve(row.name,row.code);
        if(!resolved?.ok||resolved.state!=='UNIQUE_SECURITY'){
          isolatableFailure=r3Enabled&&row.code===null&&
            resolved?.ok===false&&
            ['SECURITY_NOT_FOUND','SECURITY_NAME_AMBIGUOUS']
              .includes(resolved.state);
          stop(resolved?.state||'SECURITY_MAPPING_REQUIRED');
        }
        // This S02 layout has no printed security codes. A correct guess
        // must not be mistaken for original image evidence.
        if(source==='S02'&&row.code!==null)stop('UNEXPECTED_SECURITY_CODE');
        return {...row,code:resolved.code};
      }).sort((a,b)=>a.imageIndex-b.imageIndex||a.position-b.position);
      if(facts.some(row=>typeof row.code!=='string'||!/^\d{6}$/.test(row.code)))
        stop('SECURITY_MAPPING_REQUIRED');
      if(source==='S02'&&new Set(facts.map(r=>r.code)).size!==facts.length)
        stop('DUPLICATE_SECURITY');
      if(firstTable&&(facts.length!==20||
         facts.some((r,i)=>r.imageIndex!==0||r.position!==i+1)))
        stop('S02_TOP20_INCOMPLETE');
      const archiveDateState=(source==='S01'&&p.dateState==='DATE_UNVERIFIED')
        ?'UNVERIFIED':'INDIRECT';
      const candidate={
        day,source,noteId,observedAt:p.observedAt,
        dateState:archiveDateState,
        status:issues.size?'PARTIAL':'COMPLETE',
        issues:[...issues].sort(),rows:facts
      };
      const summary={
        source,images,parts,visionCalls,...scopeEvidence,...recutEvidence,rowCount:facts.length,
        ...(unitNormalization?{unitNormalization}:{}),
        securityCount:new Set(facts.map(r=>r.code)).size,
        dateState:candidate.dateState,status:candidate.status,
        issues:candidate.issues,observedAt:p.observedAt
      };

      if(signal?.aborted)stop('CANCELLED');

      const proposal={command:'PutSource',...candidate};
      let checked=validateCandidate(proposal);

      // Client observations and server commits use independent clocks.
      // Preserve the actual observation. Never shift timestamps, relax
      // archive admission, repeat inference or write before validation.
      if(checked?.ok===false&&checked.state==='OBSERVED_IN_FUTURE'){
        const lead=Date.parse(candidate.observedAt)-Date.now();
        if(!Number.isFinite(lead)||lead>60000)
          stop('OBSERVED_IN_FUTURE');

        if(lead>0){
          const started=performance.now();
          try{
            await timers.setTimeout(
              Math.min(60000,lead+10),
              undefined,
              signal?{signal}:{}
            );
          }catch{
            stop(signal?.aborted?'CANCELLED':'CLOCK_WAIT_FAILED');
          }
          summary.clockWaitMs=Math.round(performance.now()-started);
        }

        if(signal?.aborted)stop('CANCELLED');
        checked=validateCandidate(proposal);
      }

      if(checked?.ok!==true||checked.state!=='VALIDATED_CANDIDATE'||
         !checked.candidate)
        stop(checked?.state||'CANDIDATE_VALIDATION_FAILED');

      if(source==='S02'){
        try{
          summary.crosscheck=checkS02Rows(
            checked.candidate.rows,code=>identity.lookupQuote(code)
          );
        }catch{
          stop('S02_CROSSCHECK_FAILED');
        }
      }

      const provisionalUnitUnverified=source==='S02'&&
        unitNormalization?.source==='PROVISIONAL_MATH_VERIFY'&&
        (summary.crosscheck?.state!=='S02_CROSSCHECK_CONSISTENT'||
         summary.crosscheck.requiresReview!==false||
         summary.crosscheck.discrepancies.length!==0||
         summary.crosscheck.counts?.changePct?.consistent!==20||
         summary.crosscheck.counts?.ratio?.review!==0||
         summary.crosscheck.counts?.ratio?.occluded>1||
         summary.crosscheck.counts?.ratio?.consistent<19);

      if(source==='S02'&&unitNormalization?.source==='PROVISIONAL_MATH_VERIFY'&&
         !provisionalUnitUnverified){
        unitNormalization=Object.freeze({
          source:'MATH_CROSSCHECK_VERIFIED',unit:'万',
          suffixesAdded:unitNormalization.suffixesAdded,numericValuesChanged:0
        });
        summary.unitNormalization=unitNormalization;
      }

      const reviewer=source==='S02'&&reviewS02?reviewS02:review;
      // Cross-check rejection must precede any reviewer or archive write.
      // Its evidence contains only field names, positions and fixed reasons.
      if(source==='S02'&&(summary.crosscheck.requiresReview!==false||provisionalUnitUnverified)){
        result=fail('S02_CROSSCHECK_REVIEW',{
          ...summary,status:'PARTIAL',published:false,readback:false
        });
      }else if(!reviewer){
        // A validated preview is not a published record.
        result=fail('REVIEW_REQUIRED',{
          ...summary,
          published:false,
          readback:false,
          preview:checked.candidate,
          ...(typeof identity?.sha256==='string'&&
            /^[a-f0-9]{64}$/.test(identity.sha256)?
            {identitySnapshotSha256:identity.sha256}:{})
        });
      }else if(await reviewer(structuredClone(candidate),structuredClone({
        ...summary,
        captureDateState:p.dateState,
        contentSha256:checked.candidate.contentSha256,
        identitySnapshotSha256:identity.sha256
      }))!==true){
        result=fail('REVIEW_REQUIRED',{
          ...summary,published:false,readback:false
        });
      }else{
        if(signal?.aborted)stop('CANCELLED');
        const saved=await gateway.handle({
          command:'PutSource',jobId,
          dateState:candidate.dateState,status:candidate.status,
          issues:candidate.issues,rows:candidate.rows
        });
        if(!saved?.ok||!['CREATED','UNCHANGED'].includes(saved.state))
          stop(saved?.state);
        const readback=await lookup(day,source);
        const r=readback.record;
        if(readback.state!=='FOUND'||r.sha256!==saved.sha256||
           r.contentSha256!==saved.contentSha256||r.noteId!==noteId||
           r.dateState!==candidate.dateState||r.status!==candidate.status||
           !isDeepStrictEqual(r.rows,candidate.rows)||
           !isDeepStrictEqual(r.issues,candidate.issues))
          stop('ARCHIVE_READBACK_FAILED');
        result=ok(saved.state,{
          ...describe(r),images,parts,visionCalls,...scopeEvidence,...recutEvidence,readback:true,
          published:true,
          ...(unitNormalization?{unitNormalization}:{}),
          ...(typeof identity.sha256==='string'&&
            /^[a-f0-9]{64}$/.test(identity.sha256)?
            {identitySnapshotSha256:identity.sha256}:{}),
          ...(summary.crosscheck?{crosscheck:summary.crosscheck}:{}),
          ...(summary.clockWaitMs!==undefined?
            {clockWaitMs:summary.clockWaitMs}:{})
        });
      }
    }catch(error){
      result=fail(error?.businessState||'COLLECTOR_FAILED',{
        source,parts,images,visionCalls,...scopeEvidence,
        ...(transportCode?{transportCode}:{})
      });
    }

    // Capacity refusal is local, not an uncertain browser action.
    // Only withdraw the current continuation; never request another image.
    const discard=localCapacityRejected&&
      result?.state==='IMAGE_CAPACITY_REVIEW'&&
      p?.ok===true&&p.done===false&&
      p.state==='NATIVE_PNG_PART_READY'&&
      p.day===day&&p.source===source&&
      typeof p.cursor==='string'&&p.cursor.length>0&&
      !cursors.has(p.cursor);
    if(p?.ok&&(p.done===true||discard)&&
       p.jobId===jobId&&p.noteId===noteId&&!signal?.aborted){
      try{
        const restored=await gateway.handle(
          {command:'FinishCapture',jobId},discard?p.cursor:undefined
        );
        result.restored=restored?.ok===true&&restored.state==='PROFILE_RESTORED';
      }catch{
        result.restored=false;
      }
      if(!result.restored)result.manualReview=true;
    }else{
      result.manualReview=true;
    }
    // Reach this branch only after the original capture completed,
    // the browser was restored and the exact resolver failed on an
    // eligible unprinted identity. Never issue a second model request.
    if(isolatableFailure&&result?.restored===true&&
       !result.manualReview&&!signal?.aborted&&boardVision){
      try{
        const staged=await boardStage({
          source,images,identity,restored:true,
          rows:[...rows.values()].map(x=>structuredClone(x.row)),
          capture:{
            source,day,noteId,observedAt:p.observedAt,
            dateState:p.dateState,state:p.state,
            done:p.done,images,parts
          },
          vision:boardVision
        });
        if(signal?.aborted||staged?.state!=='REVIEW_STAGED'||
           staged.day!==day||staged.source!==source||
           staged.storage!=='TASK_MEMORY_ONLY'||
           staged.replayVerified!==true||
           staged.published!==false||staged.readback!==false||
           staged.productionPublishEligible!==false||
           staged.automaticCorrection!==false||
           staged.freeze_eligible!==false||
           staged.trading_authority!==false||
           staged.originalRowCount!==rows.size||
           staged.rowCount+staged.quarantineCount!==rows.size||
           !(staged.quarantineCount>0&&staged.rowCount>0))
          throw Error('INVALID_REVIEW_STAGE');
        result=fail('REVIEW_STAGED',{
          source,images,parts,visionCalls,
          rowCount:staged.rowCount,
          securityCount:staged.securityCount,
          quarantineCount:staged.quarantineCount,
          originalRowCount:staged.originalRowCount,
          dateState:staged.dateState,
          observedAt:staged.observedAt,
          status:'PARTIAL',issues:[...staged.issues],
          reviewSha256:staged.reviewSha256,
          quarantineSha256:staged.quarantineSha256,
          clockWaitMs:staged.clockWaitMs,
          replayVerified:true,
          storage:'TASK_MEMORY_ONLY',
          restored:true,published:false,readback:false,
          productionPublishEligible:false,
          automaticCorrection:false
        });
      }catch{
        result.manualReview=true;
        result.reviewStageRejected=true;
      }
    }
    return result;
  }

  async function collect(req,{signal}={}){
    if(busy)return fail('BUSY');
    if(!req||typeof req!=='object'||Array.isArray(req)||
       Object.keys(req).some(k=>!['command','day','sources'].includes(k))||
       req.command!=='CollectDay')return fail('INVALID_REQUEST');
    const day=req.day;
    if(!admissible(day))return fail('DATE_POLICY_BLOCKED');
    const sources=req.sources===undefined?[...SOURCES]:req.sources;
    if(!Array.isArray(sources)||sources.length<1||sources.length>3||
       new Set(sources).size!==sources.length||
       !sources.every(s=>SOURCES.includes(s)))return fail('INVALID_REQUEST');
    busy=true;
    const started=Date.now(),results=[];
    // One immutable market snapshot per batch, only if needed.
    let market;
    const loadOnce=()=>market??=Promise.resolve().then(()=>{
      if(signal?.aborted)throw Error('CANCELLED');
      return loadIdentity(day,signal);
    });
    try{
      for(const source of [...sources]){
        if(signal?.aborted)break;
        let item;
        try{item=await one(day,source,signal,loadOnce)}
        catch{item=fail('COLLECTOR_FAILED',{source,manualReview:true})}
        results.push(item);
        // A deterministic local rejection is isolated only when the
        // browser was positively restored and no publication occurred.
        if(item.ok===false&&item.source===source&&
           item.restored===true&&item.manualReview!==true&&
           item.published!==true&&item.readback!==true&&
           ((item.state==='IMAGE_CAPACITY_REVIEW'&&item.visionCalls===0)||
            (source==='S02'&&item.state==='S02_CROSSCHECK_REVIEW'&&
             item.visionCalls===1&&item.published===false&&
             item.readback===false))){
          continue;
        }
        if(boardStage){
          const reused=item.ok===true&&item.state==='REUSED';
          const saved=item.ok===true&&
            ['CREATED','UNCHANGED'].includes(item.state)&&
            item.published===true&&item.readback===true&&
            item.restored===true;
          const staged=item.ok===false&&item.state==='REVIEW_STAGED'&&
            ['S01','S03'].includes(source)&&
            item.replayVerified===true&&item.restored===true&&
            item.storage==='TASK_MEMORY_ONLY'&&
            item.published===false&&item.readback===false&&
            item.productionPublishEligible===false&&
            item.automaticCorrection===false&&
            item.visionCalls===1&&item.quarantineCount>0;
          if(!reused&&!saved&&!staged)break;
        }
        if(item.manualReview||item.state==='ASSISTANCE_REQUIRED'||
           item.state==='PUBLICATION_NOT_AUTHORIZED'||
           item.state==='ARCHIVE_READBACK_FAILED'||
           /TIMEOUT|NO_REPLAY|NO_RECLICK|CANCELLED|VISION_TRANSPORT_FAILED|TOOL_FORBIDDEN_RECEIPT_REJECTED|LOOM_FAILED|OBSERVED_IN_FUTURE|CLOCK_WAIT_FAILED/.test(item.state))break;
      }
      const complete=results.length===sources.length&&
        results.every(x=>x.ok&&x.status==='COMPLETE'&&!x.manualReview);
      const summary={
        day,results,
        reused:results.filter(x=>x.state==='REUSED').length,
        elapsedMs:Date.now()-started,
        remaining:sources.slice(results.length)
      };
      return complete?ok('COMPLETE',summary):fail('PARTIAL',summary);
    }finally{
      busy=false;
    }
  }

  return Object.freeze({collect});
}

module.exports={createCollector};