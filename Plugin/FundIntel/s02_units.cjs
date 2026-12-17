'use strict';

const {createHash}=require('node:crypto');

// Independent source evidence, not expected OCR answers.
// A newly encountered layout or image set is not trusted automatically.
const SHEETS=Object.freeze([
  Object.freeze({
    day:'2026-12-14',
    source:'S02',
    noteId:'6b1f9a010000000004024bd7',
    unit:'万',
    rowCount:20,
    pins:Object.freeze([
      '933585a78962660da975685ea086b99454fbb0d113e61e171150cbebfd013177',
      '0f7f6ded12a1c1961c47464373c891498f5b8ded37d0dd98baec35c9f5cfa9bc',
      'ae0332c5b75e552ef2a87f58d8b4b03c7bf9934a6cd894494c9d7bc1728bc105',
      '24454e3a19a0e4f90aca6dec5ebe0ac9bb319da391d01a30b7fc48a60296e920'
    ])
  })
]);

const BARE=/^[+-]\d{1,16}\.\d{2}$/;
const MONEY_FIELDS=Object.freeze(['dark','publicFlow']);
const PINNED_DAYS=new Set(SHEETS.map(s=>s.day));

function normalizeS02Units(table,part){
  if(part?.source!=='S02'||table?.kind!=='TABLE'||
     !Array.isArray(table.rows))return table;

  const amounts=table.rows.flatMap(row=>
    MONEY_FIELDS.map(field=>row?.[field]));
  const bare=amounts.filter(value=>
    typeof value==='string'&&BARE.test(value));

  // Existing explicitly unit-bearing output follows the original validator.
  if(bare.length===0)return table;

  if(bare.length!==amounts.length||
     table.rows.length!==20||
     amounts.length!==40||
     part.state!=='CAPTURE_COMPLETE'||part.imageIndex!==0||
     part.part!==1||!Array.isArray(part.content)||
     part.content.length<1||part.content.length>4)
    throw Error('UNIT_EVIDENCE_REQUIRED');

  const sheet=SHEETS.find(entry=>
    entry.source===part.source&&entry.day===part.day&&
    entry.noteId===part.noteId&&entry.rowCount===table.rows.length&&
    entry.pins.length===part.content.length);

  if(sheet){
    if(sheet.unit!=='万')throw Error('UNIT_EVIDENCE_REQUIRED');
    for(let i=0;i<sheet.pins.length;i++){
      const image=part.content[i];
      const url=image?.image_url?.url;
      if(image?.type!=='image_url'||typeof url!=='string'||
         !url.startsWith('data:image/png;base64,')||
         url.length>4194304)
        throw Error('UNIT_EVIDENCE_REQUIRED');
      const bytes=Buffer.from(url.slice(22),'base64');
      if(bytes.toString('base64')!==url.slice(22)||
         createHash('sha256').update(bytes).digest('hex')!==sheet.pins[i])
        throw Error('UNIT_EVIDENCE_REQUIRED');
    }
    const rows=table.rows.map(row=>({
      ...row,
      dark:row.dark+sheet.unit,
      publicFlow:row.publicFlow+sheet.unit
    }));
    return {...table,rows,_unitSource:'VERIFIED_IMAGE_HEADER'};
  }

  // Pinned days must never bypass their image fingerprint pin.
  if(PINNED_DAYS.has(part.day))
    throw Error('UNIT_EVIDENCE_REQUIRED');

  // For other admissible trading days, strictly all 40 values are bare signed decimals.
  // Provisionally attach '万'; downstream checkS02Rows MUST prove 100% mathematical
  // ratio/changePct consistency before publication is allowed.
  if(typeof part.day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(part.day)||
     part.day<'2026-12-01'||part.day==='2026-12-15')
    throw Error('UNIT_EVIDENCE_REQUIRED');

  const rows=table.rows.map(row=>({
    ...row,
    dark:row.dark+'万',
    publicFlow:row.publicFlow+'万'
  }));

  return {...table,rows,_unitSource:'PROVISIONAL_MATH_VERIFY'};
}

module.exports={normalizeS02Units};