'use strict';

const {validateCandidate}=require('./archive.cjs');

const ALL_SOURCES=Object.freeze(['S01','S02','S03']);
const S01_ISSUES=new Set(['ROW_CUT','VALUE_OCCLUDED','IDENTITY_UNCERTAIN','POSITION_UNCERTAIN']);
const S03_ISSUES=new Set(['AMOUNT_NOT_PRINTED','VALUE_OCCLUDED','WINDOW_UNKNOWN','ROW_CUT','IDENTITY_UNCERTAIN','POSITION_UNCERTAIN']);

function createPublication(canPublish,{sources=['S02']}={}){
  if(typeof canPublish!=='function')
    throw Error('TRUSTED_PUBLICATION_SCOPE_REQUIRED');
  if(!Array.isArray(sources)||sources.length<1||
     !sources.every(s=>ALL_SOURCES.includes(s)))
    throw Error('INVALID_PUBLICATION_SOURCES');

  const allowed=new Set(sources);
  const grants=new Map();
  const attempted=new Set();

  function keyOf(day,source){
    return `${day}:${source}`;
  }

  function reset(){
    grants.clear();
    attempted.clear();
  }

  function permitted(day,source){
    try{
      return allowed.has(source)&&canPublish(day,source)===true;
    }catch{
      return false;
    }
  }

  function verifyS02(v,evidence){
    if(v.dateState!=='INDIRECT'||v.rows.length!==20||evidence.images!==1)
      return false;

    const codes=new Set();
    let occluded=0;
    const money=/^[+-]\d{1,16}\.\d{2}万$/;
    const percentage=/^[+-]\d{1,16}\.\d{2}%$/;

    for(let i=0;i<v.rows.length;i++){
      const r=v.rows[i];
      if(r.imageIndex!==0||r.position!==i+1||
         !/^\d{6}$/.test(r.code)||codes.has(r.code)||
         !money.test(r.dark)||!money.test(r.publicFlow)||
         !percentage.test(r.changePct))
        return false;
      codes.add(r.code);

      if(r.ratio===null)occluded++;
      else if(!percentage.test(r.ratio))return false;
    }

    if(occluded>1)return false;
    if(occluded===1){
      if(v.status!=='PARTIAL'||v.issues.length!==1||
         v.issues[0]!=='VALUE_OCCLUDED')return false;
    }else{
      if(v.status!=='COMPLETE'||v.issues.length!==0)return false;
    }

    const c=evidence.crosscheck;
    if(c?.state!=='S02_CROSSCHECK_CONSISTENT'||
       c.requiresReview!==false||c.rowCount!==20||
       c.correctedValues!==0||c.inferredMissingValues!==0||
       c.freeze_eligible!==false||c.trading_authority!==false||
       !Array.isArray(c.discrepancies)||c.discrepancies.length!==0||
       c.counts?.ratio?.consistent!==20-occluded||
       c.counts.ratio.occluded!==occluded||
       c.counts.ratio.review!==0||
       c.counts?.changePct?.consistent!==20||
       c.counts.changePct.review!==0||
       c.counts.changePct.occluded!==0)
      return false;

    return true;
  }

  function verifyS01(v,evidence){
    if(!['UNVERIFIED','INDIRECT'].includes(v.dateState))return false;
    if(v.rows.length<1||v.rows.length>256)return false;
    if(!v.issues.every(i=>S01_ISSUES.has(i)))return false;
    if(v.issues.length===0&&v.status!=='COMPLETE')return false;
    if(v.issues.length>0&&v.status!=='PARTIAL')return false;

    const covered=new Set();
    for(const r of v.rows){
      if(!/^\d{6}$/.test(r.code)||
         r.imageIndex<0||r.imageIndex>=evidence.images)
        return false;
      covered.add(r.imageIndex);
    }
    return covered.size===evidence.images;
  }

  function verifyS03(v,evidence){
    if(v.dateState!=='INDIRECT')return false;
    if(v.rows.length<1||v.rows.length>256)return false;
    if(!v.issues.every(i=>S03_ISSUES.has(i)))return false;
    if(v.issues.length===0&&v.status!=='COMPLETE')return false;
    if(v.issues.length>0&&v.status!=='PARTIAL')return false;

    const covered=new Set();
    for(const r of v.rows){
      if(!/^\d{6}$/.test(r.code)||
         r.imageIndex<0||r.imageIndex>=evidence.images)
        return false;
      if(r.amount===null&&!v.issues.includes('AMOUNT_NOT_PRINTED')&&
         !v.issues.includes('VALUE_OCCLUDED'))
        return false;
      covered.add(r.imageIndex);
    }
    return covered.size===evidence.images;
  }

  function review(candidate,evidence){
    const key=candidate?.day&&candidate?.source?keyOf(candidate.day,candidate.source):null;
    if(key)grants.delete(key);
    try{
      if(!candidate||!key||attempted.has(key)||
         !allowed.has(candidate.source)||
         candidate.day==='2026-12-15'||
         !permitted(candidate.day,candidate.source))
        return false;

      const checked=validateCandidate({command:'PutSource',...candidate});
      if(!checked.ok||checked.state!=='VALIDATED_CANDIDATE')
        return false;

      const v=checked.candidate;
      if(v.published!==false||v.freeze_eligible!==false||
         v.trading_authority!==false)
        return false;

      if(!evidence||evidence.visionCalls!==1||
         !Number.isSafeInteger(evidence.images)||
         evidence.images<1||evidence.images>4||
         !Number.isSafeInteger(evidence.parts)||
         evidence.parts<1||
         (evidence.parts>4&&!(
           v.source==='S02'&&evidence.parts===5&&
           evidence.images===1&&evidence.visionTiles===4&&
           evidence.losslessRecut===true
         ))||
         (evidence.parts<=4&&(
           evidence.losslessRecut!==undefined||
           evidence.visionTiles!==undefined
         ))||
         evidence.contentSha256!==v.contentSha256||
         !/^[a-f0-9]{64}$/.test(evidence.identitySnapshotSha256||''))
        return false;

      if(evidence.images>evidence.parts)return false;
      if(v.source==='S01'||v.source==='S03'){
        const titled=['TITLE_YEAR_EXPLICIT','TITLE_MONTH_DAY_ONLY']
          .includes(evidence.captureDateState);
        const undated=v.source==='S01'&&
          evidence.captureDateState==='DATE_UNVERIFIED';
        if(!titled&&!undated)return false;
        if(v.dateState!==(undated?'UNVERIFIED':'INDIRECT'))return false;
        if(v.issues.some(x=>x==='IDENTITY_UNCERTAIN'||x==='POSITION_UNCERTAIN'))
          return false;
        if(v.source==='S03'&&v.rows.some((r,i)=>r.position!==i+1))
          return false;
      }
      const valid=v.source==='S02'?verifyS02(v,evidence):
        v.source==='S01'?verifyS01(v,evidence):
        v.source==='S03'?verifyS03(v,evidence):false;
      if(!valid)return false;

      if(!permitted(v.day,v.source))return false;

      grants.set(key,Object.freeze({
        day:v.day,source:v.source,
        observedAt:v.observedAt,
        contentSha256:v.contentSha256,
        identitySnapshotSha256:evidence.identitySnapshotSha256,
        nextPhase:'prepare'
      }));
      return true;
    }catch{
      if(key)grants.delete(key);
      return false;
    }
  }

  // A trusted local archive invokes this synchronously at each boundary.
  function guard(day,source,observedAt,contentSha256,phase,lease){
    const key=keyOf(day,source);
    const current=grants.get(key);
    if(!current||attempted.has(key)||
       current.nextPhase!==phase||
       current.day!==day||current.source!==source||
       current.observedAt!==observedAt||
       current.contentSha256!==contentSha256||
       !permitted(day,source)){
      grants.delete(key);
      return false;
    }
    if(phase==='commit'){
      attempted.add(key);
      // The grant is consumed exactly once. A spent marker cannot pass
      // any publication phase; it only identifies this in-flight rename.
      const spent=Object.freeze({spent:true});
      grants.set(key,spent);
      if(lease&&typeof lease==='object'){
        Object.defineProperty(lease,'recheck',{
          value:()=>grants.get(key)===spent&&attempted.has(key)&&
            permitted(day,source),
          configurable:false,writable:false
        });
      }
    }else{
      grants.set(key,Object.freeze({
        ...current,nextPhase:phase==='prepare'?'stage':'commit'
      }));
    }
    return true;
  }

  return Object.freeze({
    review,guard,reset,
    allSources:ALL_SOURCES.every(s=>allowed.has(s)),
    sources:Object.freeze([...allowed]),
    commitAttempted:(source)=>source?
      [...attempted].some(k=>k.endsWith(':'+source)):attempted.size>0,
    attemptedSources:()=>[...new Set([...attempted].map(k=>k.split(':')[1]))]
  });
}

function createS02Publication(canPublish){
  return createPublication(canPublish,{sources:['S02']});
}

function createAllPublication(canPublish){
  return createPublication(canPublish,{sources:ALL_SOURCES});
}

module.exports={createS02Publication,createAllPublication,createPublication};