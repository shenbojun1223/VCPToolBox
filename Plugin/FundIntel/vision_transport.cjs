'use strict';

const http=require('node:http');
const tfr=require('C:/VCP/VCPToolBox/modules/vcpToolForbiddenReceipt.js');
const CONTROL=tfr.CONTROL_HEADER;
const RECEIPT=tfr.RECEIPT_HEADER;
const SINGLE=tfr.SINGLE_ATTEMPT_HEADER;
const MAX_INPUT=5*1024*1024;
const MAX_OUTPUT=2*1024*1024;

function requireTrue(v){
  if(!v)throw new Error('VISION_TRANSPORT_REJECTED');
}

function createLocalPost(config,model){
  requireTrue(config&&typeof config==='object');
  const portText=String(config.PORT??'');
  requireTrue(/^[1-9]\d{0,4}$/.test(portText));
  const port=Number(portText);
  requireTrue(port>=1&&port<=65535);
  const key=config.Key;
  requireTrue(typeof key==='string'&&key.length>0&&key.length<=4096);
  requireTrue(!/[\r\n\0]/.test(key));
  requireTrue(typeof model==='string'&&/^[A-Za-z0-9._:-]{1,64}$/.test(model));

  return async function post(body,headers){
    requireTrue(body&&body.model===model&&body.stream===false);
    requireTrue(Object.keys(body).sort().join(',')==='max_tokens,messages,model,stream');
    requireTrue(body.max_tokens===32000);
    requireTrue(Array.isArray(body.messages)&&body.messages.length===2);
    const [system,user]=body.messages;
    requireTrue(system.role==='system'&&typeof system.content==='string');
    requireTrue(system.content.startsWith('[[VCPToolUse=Forbidden]]'));
    requireTrue(user.role==='user'&&Array.isArray(user.content)&&
      user.content.length>=2&&user.content.length<=5);
    const metaBlock=user.content[0];
    requireTrue(metaBlock?.type==='text'&&
      Object.keys(metaBlock).sort().join(',')==='text,type'&&
      typeof metaBlock.text==='string'&&Buffer.byteLength(metaBlock.text)<=2048);
    const metadata=JSON.parse(metaBlock.text);
    requireTrue(metadata&&typeof metadata==='object'&&!Array.isArray(metadata));
    const imageCount=user.content.length-1;
    const hasLayout=imageCount>1||metadata.source!=='S02';
    const expectedKeys=hasLayout?
      'day,imageIndex,layout,part,source':'day,imageIndex,part,source';
    requireTrue(Object.keys(metadata).sort().join(',')===expectedKeys);
    requireTrue(['S01','S02','S03'].includes(metadata.source));
    requireTrue(typeof metadata.day==='string'&&
      /^\d{4}-\d{2}-\d{2}$/.test(metadata.day)&&
      metadata.day!=='2026-12-15');
    requireTrue(Number.isSafeInteger(metadata.imageIndex)&&
      metadata.imageIndex>=0&&metadata.imageIndex<30);
    requireTrue(Number.isSafeInteger(metadata.part)&&
      metadata.part>=1&&metadata.part<=100);
    if(hasLayout){
      requireTrue(metadata.imageIndex===0&&metadata.part===1&&
        typeof metadata.layout==='string'&&
        metadata.layout.length>0&&metadata.layout.length<=1200);
      if(metadata.source==='S02'){
        const words=['','','Two','Three','Four'];
        requireTrue(metadata.layout.startsWith(
          words[imageCount]+' consecutive native-resolution crops'));
      }else{
        requireTrue(metadata.layout.startsWith(
          'F02/'+metadata.source+' native PNGs in input order: '));
      }
    }
    const seen=new Set();
    let imageChars=0;
    for(const image of user.content.slice(1)){
      requireTrue(image?.type==='image_url'&&
        Object.keys(image).sort().join(',')==='image_url,type');
      requireTrue(image.image_url&&typeof image.image_url==='object'&&
        Object.keys(image.image_url).join(',')==='url');
      const url=image.image_url.url;
      requireTrue(typeof url==='string'&&url.length<=4194304&&
        /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(url));
      requireTrue(!seen.has(url));
      seen.add(url);
      imageChars+=url.length;
      requireTrue(imageChars<=MAX_INPUT);
    }
    requireTrue(headers&&Object.keys(headers).length===2);
    requireTrue(Object.hasOwn(headers,CONTROL)&&Object.hasOwn(headers,SINGLE));
    requireTrue(headers[SINGLE]==='1');
    requireTrue(typeof headers[CONTROL]==='string');

    const payload=Buffer.from(JSON.stringify(body),'utf8');
    requireTrue(payload.length<=MAX_INPUT);
    const actualBody=JSON.parse(payload.toString('utf8'));
    const control={
      [CONTROL]:headers[CONTROL],
      [SINGLE]:'1'
    };
    const binding=tfr.beginVcpToolForbiddenReceipt({headers:control},actualBody);
    requireTrue(binding?.valid===true&&binding.turn===1&&binding.model===model);

    return await new Promise((resolve,reject)=>{
      let settled=false;
      let req;
      let timer;
      function finish(value){
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        resolve(value);
      }
      function stop(reason,upstreamEnvelope=false){
        if(settled)return;
        settled=true;
        clearTimeout(timer);
        const known=new Set([
          'DEADLINE','TFR_REFUSED','ENCODING','SIZE_LIMIT',
          'INCOMPLETE','ABORTED','RESPONSE_ERROR',
          'ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE',
          'REQUEST_ERROR'
        ]);
        const code=typeof reason==='string'&&
          (known.has(reason)||/^HTTP_[1-5]\d{2}$/.test(reason))
          ?reason:'REQUEST_ERROR';
        if(req&&!req.destroyed)req.destroy();
        const failure=new Error('VISION_LOCAL_REQUEST_FAILED');
        failure.code=code;
        if(code==='HTTP_409')failure.upstreamEnvelope=upstreamEnvelope===true;
        reject(failure);
      }

      try{
        req=http.request({
          protocol:'http:',
          hostname:'127.0.0.1',
          port,
          path:'/v1/chat/completions',
          method:'POST',
          agent:false,
          headers:{
            'Authorization':'Bearer '+key,
            'Content-Type':'application/json',
            'Accept':'application/json',
            'Accept-Encoding':'identity',
            'Content-Length':payload.length,
            ...control
          }
        },res=>{
          if(res.statusCode!==200){
            const receipt=res.headers[RECEIPT];
            const refused=typeof receipt==='string'&&receipt.startsWith('rejected:');
            if(res.statusCode===409&&!refused){
              const chunks=[];
              let bytes=0;
              const refuse=()=>stop('HTTP_409');
              res.once('error',refuse);
              res.once('aborted',refuse);
              res.on('data',chunk=>{
                if(settled)return;
                bytes+=chunk.length;
                if(bytes>8192){
                  refuse();
                  res.destroy();
                  return;
                }
                chunks.push(chunk);
              });
              res.once('end',()=>{
                if(settled)return;
                let recognized=false;
                try{
                  if(res.complete&&bytes>0&&bytes<=8192){
                    const value=JSON.parse(Buffer.concat(chunks,bytes).toString('utf8'));
                    const error=value?.error;
                    recognized=error?.type==='upstream_error'&&
                      error.status===409&&
                      error.phase==='initial'&&
                      Number.isSafeInteger(error.attempt)&&error.attempt>=1;
                  }
                }catch{}
                stop('HTTP_409',recognized);
              });
              return;
            }
            stop(refused?'TFR_REFUSED':'HTTP_'+res.statusCode);
            res.destroy();
            return;
          }
          const encoding=res.headers['content-encoding'];
          if(encoding&&encoding!=='identity'){
            stop('ENCODING');
            res.destroy();
            return;
          }
          const declared=res.headers['content-length'];
          if(declared!==undefined&&
             (!/^\d+$/.test(declared)||Number(declared)>MAX_OUTPUT)){
            stop('SIZE_LIMIT');
            res.destroy();
            return;
          }
          const receipts=[];
          for(let i=0;i<res.rawHeaders.length;i+=2){
            if(res.rawHeaders[i].toLowerCase()===RECEIPT){
              receipts.push(res.rawHeaders[i+1]);
            }
          }
          const chunks=[];
          let size=0;
          res.once('error',()=>stop('RESPONSE_ERROR'));
          res.once('aborted',()=>stop('ABORTED'));
          res.on('data',chunk=>{
            size+=chunk.length;
            if(size>MAX_OUTPUT){
              stop('SIZE_LIMIT');
              res.destroy();
              return;
            }
            chunks.push(chunk);
          });
          res.once('end',()=>{
            if(!res.complete||!size||
              (declared!==undefined&&Number(declared)!==size)){
              stop('INCOMPLETE');
              return;
            }
            finish({
              status:200,
              headers:receipts.length===1?{[RECEIPT]:receipts[0]}:{},
              rawBody:Buffer.concat(chunks,size)
            });
          });
        });
        req.once('error',error=>stop(error?.code));
        timer=setTimeout(()=>stop('DEADLINE'),90000);
        req.end(payload);
      }catch{
        stop();
      }
    });
  };
}

module.exports={createLocalPost};