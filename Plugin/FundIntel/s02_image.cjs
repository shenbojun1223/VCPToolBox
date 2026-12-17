'use strict';

const {createRequire}=require('node:module');
const sharp=createRequire('C:/VCP/VCPToolBox/package.json')('sharp');

const MAX_PIXELS=8000000;
const MAX_SEGMENT_PIXELS=3000000;
const MAX_ENCODED=4194304;

function check(value,state='IMAGE_EVIDENCE_MISMATCH'){
  if(!value){
    const e=new Error('IMAGE_ASSEMBLY_REJECTED');
    e.imageState=state;
    throw e;
  }
}

function fnv(bytes){
  let h=2166136261;
  for(const b of bytes)h=Math.imul(h^b,16777619)>>>0;
  return h.toString(16).padStart(8,'0');
}

function integer(n,min,max){
  return Number.isSafeInteger(n)&&n>=min&&n<=max;
}

function createS02View(){
  return createView(false);
}

function createS02TileView(){
  return createView(true);
}

function createBoardTileView(source){
  check(source==='S01'||source==='S03');
  return createView(true,source);
}

function createView(nativeTiles,expectedSource='S02'){
  let binding=null,frame=null;
  let tiles=[],encodedTotal=0;
  const tileMap=[];
  let width=0,height=0,end=0,previousOverlap=0;
  let imageIndex=0,nextPart=1;
  let failed=false,busy=false,finished=false;

  return async function consume(p){
    check(!busy&&!failed&&!finished,'IMAGE_ASSEMBLY_CLOSED');
    busy=true;
    try{
      check(p?.ok===true&&p.source===expectedSource);
      check(typeof p.jobId==='string'&&p.jobId.length>0);
      check(typeof p.noteId==='string'&&/^[0-9a-f]{24}$/.test(p.noteId));
      check(typeof p.day==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(p.day));
      check(typeof p.done==='boolean');
      check(p.state===(p.done?'CAPTURE_COMPLETE':'NATIVE_PNG_PART_READY'));
      check(integer(p.imageIndex,0,29)&&p.imageIndex===imageIndex);
      check(integer(p.part,1,100)&&p.part===nextPart);
      if(!binding){
        binding={day:p.day,jobId:p.jobId,noteId:p.noteId};
      }
      check(p.day===binding.day&&p.jobId===binding.jobId&&p.noteId===binding.noteId);

      const s=p.segment;
      check(s&&Array.isArray(s.crop)&&s.crop.length===4);
      check(Array.isArray(s.sourceSize)&&s.sourceSize.length===2);
      const [sw,sh]=s.sourceSize;
      const [x,y,w,h]=s.crop;
      check(integer(sw,1,8192)&&integer(sh,1,65536));
      check(sw*sh<=MAX_PIXELS,'IMAGE_CAPACITY_REVIEW');
      check(x===0&&w===sw&&integer(y,0,sh-1)&&integer(h,1,1920));
      check(w*h<=MAX_SEGMENT_PIXELS&&y+h<=sh);
      check(typeof s.imageDone==='boolean'&&s.imageDone===(y+h===sh));
      check(!p.done||s.imageDone);
      const maxHeight=Math.min(1920,Math.floor(MAX_SEGMENT_PIXELS/w));
      const expectedOverlap=Math.min(384,Math.floor(maxHeight/5));
      const recut=nativeTiles&&expectedSource==='S02'&&
        sh>4*maxHeight-3*expectedOverlap;
      const direct=nativeTiles&&!recut;

      if(recut){
        check(p.imageIndex===0&&p.done===s.imageDone&&
          p.part<=5&&(p.part<5||p.done)&&
          sh<=4*maxHeight-3,'IMAGE_CAPACITY_REVIEW');
      }else if(direct){
        check(tiles.length<4&&(tiles.length<3||p.done),
          'IMAGE_CAPACITY_REVIEW');
        if(expectedSource==='S02'){
          check(p.imageIndex===0&&p.done===s.imageDone,
            'IMAGE_CAPACITY_REVIEW');
          check(tiles.length===p.part-1);
        }else{
          check(tileMap.length===tiles.length);
        }
      }
      check(s.overlapRows===Math.min(expectedOverlap,h));
      check(s.imageDone||h>s.overlapRows);

      if(nextPart===1){
        check(y===0&&frame===null);
        width=sw;
        height=sh;
        if(!direct)frame=Buffer.alloc(width*height*4);
      }else{
        check(frame&&sw===width&&sh===height);
        check(y===end-previousOverlap&&y+h>end);
      }

      check(Array.isArray(p.content)&&p.content.length===1);
      const image=p.content[0];
      const url=image?.image_url?.url;
      check(image?.type==='image_url'&&typeof url==='string'&&
        url.length<=MAX_ENCODED&&
        /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(url));

      if(nativeTiles){
        encodedTotal+=url.length;
        check(encodedTotal<=5*1024*1024,'IMAGE_CAPACITY_REVIEW');
      }
      const bytes=Buffer.from(url.slice(22),'base64');
      check(bytes.length>=45&&bytes.toString('base64')===url.slice(22));
      check(bytes.subarray(0,8).toString('hex')==='89504e470d0a1a0a');
      check(bytes.toString('ascii',12,16)==='IHDR');
      check(bytes.readUInt32BE(16)===w&&bytes.readUInt32BE(20)===h);
      check(bytes.subarray(-12).toString('hex')==='0000000049454e44ae426082');

      const decoded=await sharp(bytes,{
        limitInputPixels:MAX_SEGMENT_PIXELS,
        failOn:'error'
      }).ensureAlpha().raw().toBuffer({resolveWithObject:true});
      const rgba=decoded.data;
      check(decoded.info.width===w&&decoded.info.height===h&&
        decoded.info.channels===4&&rgba.length===w*h*4);
      check(fnv(rgba)===s.fullPartChecksum,'IMAGE_PIXEL_CHECKSUM_MISMATCH');

      const stride=width*4;
      const overlapBytes=s.overlapRows*stride;
      check(fnv(rgba.subarray(0,overlapBytes))===s.topChecksum);
      check(fnv(rgba.subarray(rgba.length-overlapBytes))===s.bottomChecksum);

      if(nextPart>1){
        const overlap=previousOverlap*stride;
        check(overlap>0&&rgba.length>overlap);
        const previousPixels=direct?
          frame:frame.subarray(y*stride,end*stride);
        check(previousPixels.length===overlap&&
          rgba.subarray(0,overlap).equals(previousPixels),
          'IMAGE_SEAM_MISMATCH');
      }

      if(direct){
        check(!tiles.some(t=>t.image_url.url===url),
          'IMAGE_EVIDENCE_MISMATCH');
        tiles.push({type:'image_url',image_url:{url}});
        if(expectedSource!=='S02'){
          tileMap.push(Object.freeze({
            imageIndex:p.imageIndex,
            part:p.part,
            overlapRows:p.part===1?0:previousOverlap
          }));
        }
        frame=s.imageDone?null:
          Buffer.from(rgba.subarray(rgba.length-overlapBytes));
      }else{
        rgba.copy(frame,y*stride);
      }
      end=y+h;
      previousOverlap=s.overlapRows;
      nextPart++;

      if(!s.imageDone){
        check(!p.done&&nextPart<=100);
        return null;
      }

      check(end===height);
      if(recut){
        check(p.done&&p.part===5&&frame.length===width*height*4);
        const overlap=Math.floor((4*maxHeight-height)/3);
        check(overlap>=1&&overlap<=expectedOverlap,
          'IMAGE_CAPACITY_REVIEW');
        const output=[];
        let encoded=0,covered=0;
        for(let i=0;i<4;i++){
          const start=i*(maxHeight-overlap);
          const stop=Math.min(height,start+maxHeight);
          const rows=stop-start;
          check(start===(i===0?0:covered-overlap)&&
            rows>overlap&&rows<=1920&&width*rows<=MAX_SEGMENT_PIXELS);
          const pixels=frame.subarray(start*stride,stop*stride);
          const png=await sharp(pixels,{
            raw:{width,height:rows,channels:4}
          }).png({compressionLevel:9,palette:false}).toBuffer();
          const url='data:image/png;base64,'+png.toString('base64');
          encoded+=url.length;
          check(url.length<=MAX_ENCODED&&encoded<=5*1024*1024,
            'IMAGE_CAPACITY_REVIEW');
          const proof=await sharp(png,{
            limitInputPixels:MAX_SEGMENT_PIXELS,failOn:'error'
          }).ensureAlpha().raw().toBuffer();
          check(proof.equals(pixels),'IMAGE_REENCODE_MISMATCH');
          check(!output.some(x=>x.image_url.url===url),
            'IMAGE_EVIDENCE_MISMATCH');
          output.push({type:'image_url',image_url:{url}});
          covered=stop;
        }
        check(covered===height&&output.length===4);
        frame=null;
        finished=true;
        return {
          ok:true,state:p.state,day:p.day,source:p.source,
          imageIndex:0,part:1,noteId:binding.noteId,
          overlapRows:overlap,content:output,
          captureParts:p.part,losslessRecut:true
        };
      }
      if(direct){
        // An independent next image starts at y=0 and has no pixel
        // continuity requirement with the previous logical image.
        if(!p.done){
          check(expectedSource!=='S02'&&s.imageDone===true);
          check(tiles.length<4,'IMAGE_CAPACITY_REVIEW');
          frame=null;
          width=height=end=previousOverlap=0;
          imageIndex++;
          nextPart=1;
          return null;
        }
        if(expectedSource==='S02'){
          check(tiles.length===p.part);
        }else{
          check(tileMap.length===tiles.length&&tileMap.length>0);
        }
        const view={
          ok:true,state:p.state,
          day:p.day,source:p.source,
          imageIndex:0,part:1,
          ...(expectedSource==='S02'?
            {overlapRows:expectedOverlap,noteId:binding.noteId}:
            {tileMap:Object.freeze([...tileMap])}),
          content:tiles
        };
        tiles=[];
        frame=null;
        finished=true;
        return view;
      }
      const output=await sharp(frame,{
        raw:{width,height,channels:4}
      }).png({compressionLevel:9,palette:false}).toBuffer();

      const encodedLength=22+4*Math.ceil(output.length/3);
      check(encodedLength<=MAX_ENCODED,'IMAGE_CAPACITY_REVIEW');

      const proof=await sharp(output,{
        limitInputPixels:MAX_PIXELS,
        failOn:'error'
      }).ensureAlpha().raw().toBuffer();
      check(proof.equals(frame),'IMAGE_REENCODE_MISMATCH');

      // A view is not a capture receipt. Preserve the actual job,
      // cursor and completion evidence exclusively in the gateway.
      const view={
        ok:p.ok,
        state:p.state,
        day:p.day,
        source:p.source,
        imageIndex:p.imageIndex,
        part:1,
        content:[{
          type:'image_url',
          image_url:{url:'data:image/png;base64,'+output.toString('base64')}
        }]
      };

      frame=null;
      width=height=end=previousOverlap=0;
      imageIndex++;
      nextPart=1;
      finished=p.done;
      return view;
    }catch(error){
      failed=true;
      frame=null;
      tiles=[];
      const allowed=[
        'IMAGE_CAPACITY_REVIEW','IMAGE_PIXEL_CHECKSUM_MISMATCH',
        'IMAGE_SEAM_MISMATCH','IMAGE_REENCODE_MISMATCH',
        'IMAGE_EVIDENCE_MISMATCH'
      ];
      const e=new Error('IMAGE_ASSEMBLY_REJECTED');
      e.imageState=allowed.includes(error?.imageState)?
        error.imageState:'IMAGE_EVIDENCE_MISMATCH';
      throw e;
    }finally{
      busy=false;
    }
  };
}

module.exports={createS02View,createS02TileView,createBoardTileView};