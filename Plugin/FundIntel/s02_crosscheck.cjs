'use strict';

// S02 quality evidence only. No correction, no publication authority.
// Inputs are already schema-validated, independently resolved securities.
// Quote lookup belongs to a trusted, day-pinned market snapshot.
const abs=n=>n<0n?-n:n;

function decimal(s){
  if(typeof s!=='string'||!/^[-+]?\d{1,24}(?:\.\d{1,16})?$/.test(s))
    return null;
  const [whole,frac='']=s.replace(/^[-+]/,'').split('.');
  return {
    n:BigInt(whole+frac)*(s.startsWith('-')?-1n:1n),
    scale:10n**BigInt(frac.length)
  };
}

function displayed(value,unit){
  if(typeof value!=='string'||!value.endsWith(unit))return null;
  const text=value.slice(0,-unit.length);
  if(!/^[+-]?\d{1,24}\.\d{2}$/.test(text))return null;
  return decimal(text);
}

function roundNearest(n,d){
  if(d<=0n)throw Error('INVALID_DENOMINATOR');
  return (n<0n?-1n:1n)*((2n*abs(n)+d)/(2n*d));
}

function checkRatio(row,quote){
  if(row.ratio===null||row.dark===null)return 'OCCLUDED';
  const dark=displayed(row.dark,'万');
  const ratio=displayed(row.ratio,'%');
  if(!dark||!ratio)return 'DISPLAY_FORMAT_REVIEW';

  const amount=decimal(quote?.amountWan);
  if(!amount||amount.n<=0n)return 'REFERENCE_UNAVAILABLE';

  // Basis points: percentage points * 100.
  // dark.n represents hundredths of a ten-thousand yuan.
  const numerator=dark.n*100n*amount.scale;
  const denominator=amount.n;
  const expected=roundNearest(numerator,denominator);
  const observed=ratio.n;

  // Conservative sensitivity screen, not a claim about vendor rounding.
  // Vary each monetary input by one last displayed unit. Neither
  // truncation nor nearest rounding has been established upstream.
  if(amount.n<=1n)return 'REFERENCE_PRECISION_REVIEW';
  if(observed===expected)return 'CONSISTENT';

  // Is the observed two-decimal percentage compatible with any point
  // in the monetary uncertainty rectangle? Bound both signs explicitly.
  // A percentage rounding boundary is included for manual review.
  const low=2n*observed-1n;
  const high=2n*observed+1n;
  let canReachLow=false,canReachHigh=false;
  for(const d of [dark.n-1n,dark.n+1n]){
    for(const a of [amount.n-1n,amount.n+1n]){
      const x=2n*d*100n*amount.scale;
      if(x>=low*a)canReachLow=true;
      if(x<=high*a)canReachHigh=true;
    }
  }
  return canReachLow&&canReachHigh?'ROUNDING_REVIEW':'RATIO_CONFLICT';
}

function checkChange(row,quote){
  if(row.changePct===null)return 'OCCLUDED';
  const observed=displayed(row.changePct,'%');
  if(!observed)return 'DISPLAY_FORMAT_REVIEW';
  const reference=decimal(quote?.changePct);
  if(!reference)return 'REFERENCE_UNAVAILABLE';
  const expected=roundNearest(reference.n*100n,reference.scale);
  if(observed.n===expected)return 'CONSISTENT';
  // A last-place difference still requires review, never acceptance.
  return abs(observed.n-expected)===1n?
    'ROUNDING_REVIEW':'CHANGE_CONFLICT';
}

function checkS02Rows(rows,lookup){
  if(!Array.isArray(rows)||rows.length<1||rows.length>256||
     typeof lookup!=='function')
    throw Error('INVALID_CROSSCHECK_INPUT');

  const seen=new Set();
  const discrepancies=[];
  const counts={
    ratio:{consistent:0,occluded:0,review:0},
    changePct:{consistent:0,occluded:0,review:0}
  };

  for(const row of rows){
    if(!row||typeof row.code!=='string'||!/^\d{6}$/.test(row.code)||
       seen.has(row.code)||!Number.isSafeInteger(row.position)||
       row.position<1||row.position>2048||
       !Number.isSafeInteger(row.imageIndex)||row.imageIndex<0||
       row.imageIndex>=30)
      throw Error('INVALID_CROSSCHECK_ROW');

    seen.add(row.code);
    const quote=lookup(row.code);
    const tests=[
      ['ratio',checkRatio(row,quote)],
      ['changePct',checkChange(row,quote)]
    ];

    for(const [field,state] of tests){
      if(state==='CONSISTENT'){
        counts[field].consistent++;
      }else if(state==='OCCLUDED'){
        counts[field].occluded++;
      }else{
        counts[field].review++;
        discrepancies.push({
          imageIndex:row.imageIndex,
          position:row.position,
          code:row.code,
          field,
          reason:state
        });
      }
    }
  }

  const hasComparable=counts.ratio.consistent+counts.changePct.consistent>0;
  const requiresReview=discrepancies.length>0||!hasComparable;
  return {
    state:requiresReview?'S02_CROSSCHECK_REVIEW':
      'S02_CROSSCHECK_CONSISTENT',
    requiresReview,
    rowCount:rows.length,
    counts,
    discrepancies,
    referencePolicy:'PINNED_MARKET_DISPLAY_PRECISION',
    uncheckedFields:['publicFlow'],
    darkCheckedOnlyThroughRatio:true,
    inferredMissingValues:0,
    correctedValues:0,
    freeze_eligible:false,
    trading_authority:false
  };
}

module.exports={checkS02Rows};