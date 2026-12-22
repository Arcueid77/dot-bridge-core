import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setPriority} from 'node:os';
import {attachmentRange,excerpt} from '../channels/attachment-range.js';
import {pcm16Wave} from './wav.js';

const INPUT_LIMIT=8*1024*1024, BYTES_PER_MS=32, TEXT_LIMIT=12000, DEFAULT_WINDOW=15000;
const unavailable=()=>({extraction_status:'unsupported'});

function trustedFile(file){
  if(typeof file!=='string'||!path.isAbsolute(file)||path.resolve(file)!==file)throw Error();
  let current=path.resolve(file);
  for(;;){
    const stat=fs.lstatSync(current);
    if(stat.isSymbolicLink()||stat.uid!==0||(stat.mode&0o022))throw Error();
    if(current===file&&(!stat.isFile()||stat.nlink!==1))throw Error();
    const parent=path.dirname(current);if(parent===current)break;current=parent;
  }
  return file;
}
// Media conversion uses the same executable/guard trust boundary as speech
// recognition, including protected parents and refusal of aliases.
export const assertTrustedRuntimeFile=trustedFile;
function runtime(env){
  return {ffmpeg:trustedFile('/usr/bin/ffmpeg'),prlimit:trustedFile('/usr/bin/prlimit'),flock:trustedFile('/usr/bin/flock'),
    binary:trustedFile(env.DOT_BRIDGE_WHISPER_BINARY),model:trustedFile(env.DOT_BRIDGE_WHISPER_MODEL),guard:trustedFile(env.DOT_BRIDGE_AUDIO_GUARD)};
}
function lockFile(env){
  const directory=env.BRIDGE_LOCK_DIRECTORY;
  if(typeof directory!=='string'||!path.isAbsolute(directory)||fs.realpathSync(directory)!==directory)throw Error();
  const parent=fs.lstatSync(directory);
  if(!parent.isDirectory()||parent.uid!==process.getuid()||(parent.mode&0o077))throw Error();
  const fd=fs.openSync(path.join(directory,'voice-transcription.lock'),fs.constants.O_CREAT|fs.constants.O_RDWR|fs.constants.O_NOFOLLOW,0o600);
  try{const stat=fs.fstatSync(fd);if(!stat.isFile()||stat.nlink!==1||stat.uid!==process.getuid()||(stat.mode&0o077))throw Error();}
  catch(error){fs.closeSync(fd);throw error;}
  return {fd,close:()=>fs.closeSync(fd)};
}
export {lockFile as openAudioWorkLock};
function run(command,args,input,{limit,timeout,fd,guard}){
  return new Promise((resolve,reject)=>{
    let child,failed=false,size=0;const chunks=[];
    const stop=()=>{failed=true;child?.kill('SIGKILL');};
    const timer=setTimeout(stop,timeout);
    try{
      child=spawn(command,args,{shell:false,windowsHide:true,cwd:'/',stdio:['pipe','pipe','pipe',...(fd===undefined?[]:[fd])],env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',LD_PRELOAD:guard}});
      try{if(child.pid)setPriority(child.pid,10);}catch{/* CPU and memory limits still apply. */}
      child.stdout.on('data',chunk=>{size+=chunk.length;if(size>limit){chunk.fill(0);stop();}else chunks.push(chunk);});
      child.stderr.on('data',chunk=>chunk.fill(0));child.stdin.on('error',()=>{});
      child.once('error',()=>{failed=true;});
      child.once('close',code=>{
        clearTimeout(timer);
        if(failed||code!==0){chunks.forEach(chunk=>chunk.fill(0));reject(Error('Local transcription unavailable'));}
        else{const output=Buffer.concat(chunks);chunks.forEach(chunk=>chunk.fill(0));resolve(output);}
      });
      child.stdin.end(input);
    }catch{clearTimeout(timer);stop();reject(Error('Local transcription unavailable'));}
  });
}

// Code-only injection supports offline tests. Remote tool arguments cannot select
// programs, model paths, subprocess options, files, or network destinations.
export function createAudioTranscriber({env=process.env,platform=process.platform,validate=runtime,lock=lockFile,execute=run}={}){
  let active=false;
  return async(bytes,{authorize=()=>{},deadline=Date.now()+35000,range={},decodedWindow}={})=>{
    authorize();
    if(env.DOT_BRIDGE_AUDIO_TRANSCRIPTION!=='local-whisper'||platform!=='linux'||active)return unavailable();
    if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>INPUT_LIMIT)return unavailable();
    range=attachmentRange(range,'audio');
    const timed=range.start_ms!==undefined||range.duration_ms!==undefined;
    const start=range.start_ms??0;
    let duration=decodedWindow?.duration??range.duration_ms??(timed?DEFAULT_WINDOW:120000);
    if(!Number.isSafeInteger(duration)||duration<1000||duration>120000)return unavailable();
    const limit=(duration+1)*BYTES_PER_MS;
    let pcm,wav,output,guard;active=true;
    try{
      const tools=validate(env);guard=lock(env);authorize();
      const budget=max=>{const remaining=Math.min(max,deadline-Date.now());if(remaining<1000)throw Error();return remaining;};
      // Output seeking works on a pipe. One extra millisecond distinguishes
      // an exact boundary from a segment with more audio after it.
      const seconds=ms=>(ms/1000).toFixed(3);
      const seek=decodedWindow?0:start;
      pcm=await execute(tools.prlimit,['--as=536870912','--cpu=6','--core=0','--fsize=0','--',tools.ffmpeg,
        '-nostdin','-hide_banner','-loglevel','error','-protocol_whitelist','pipe','-i','pipe:0',
        '-ss',seconds(seek),'-t',seconds(duration+1),'-vn','-map_metadata','-1','-threads','1',
        '-ar','16000','-ac','1','-c:a','pcm_s16le','-f','s16le','pipe:1'],bytes,{limit,timeout:budget(6000),guard:tools.guard});
      if(!pcm.length||pcm.length>limit||pcm.length%2)throw Error();
      const more=decodedWindow?.more===true||pcm.length>duration*BYTES_PER_MS;
      if(!timed&&more)duration=DEFAULT_WINDOW;
      const chunk=pcm.subarray(0,duration*BYTES_PER_MS);
      const cursor={start_ms:start+duration,duration_ms:duration,...(range.text_limit?{text_limit:range.text_limit}:{})};
      const silent=()=>({...unavailable(),...(more?{next:cursor}:{})});
      authorize();
      // Avoid transcribing digital silence into a hallucinated sentence.
      let energy=0;for(let i=0;i<chunk.length;i+=2){const sample=chunk.readInt16LE(i);energy+=sample*sample;}
      if(Math.sqrt(energy/(chunk.length/2))<10)return silent();
      wav=pcm16Wave(chunk);authorize();
      // An explicit unused output basename keeps the CLI's stdout transcript
      // callback enabled for stdin input; no output-file format is requested.
      output=await execute(tools.flock,['--no-fork','--nonblock','/proc/self/fd/3',tools.prlimit,'--as=1610612736','--cpu=28','--core=0','--fsize=0','--',tools.binary,'--model',tools.model,'--file','-','--output-file','/dev/null','--language','auto','--threads','1','--no-prints','--no-timestamps'],wav,{limit:256*1024,timeout:budget(28000),fd:guard.fd,guard:tools.guard});
      authorize();
      const text=new TextDecoder('utf-8',{fatal:true}).decode(output).trim();
      if(!text)return silent();
      if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\p{Surrogate}/u.test(text))return unavailable();
      const result=excerpt(text,{...range,start_ms:start,duration_ms:duration},TEXT_LIMIT);
      if(more&&!result.next&&result.extracted_text){
        result.extraction_status='truncated';
        result.next=cursor;
      }
      return result;
    }catch(error){if(error?.code===-32012)throw error;return unavailable();}
    finally{pcm?.fill(0);wav?.fill(0);output?.fill(0);try{guard?.close();}finally{active=false;}}
  };
}
export const transcribeAudio=createAudioTranscriber();
