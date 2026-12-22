import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {attachmentRange,checkRangeResult,excerpt,rangeContract} from '../channels/attachment-range.js';
import {createDocumentReader} from '../channels/document-process.js';
import {createAudioTranscriber} from '../audio/transcription.js';
import {decodeSilkWindow} from '../audio/silk.js';
import {pcm16Wave} from '../audio/wav.js';

const python=process.env.DOT_BRIDGE_TEST_PYTHON||(process.platform==='win32'?'python':'python3');
const available=module=>spawnSync(python,['-I','-B','-c','import '+module],{windowsHide:true}).status===0;
function run(args,input){
  const task=spawnSync(python,args,{input,windowsHide:true,timeout:10000});
  assert.equal(task.status,0,task.stderr?.toString());
  return task.stdout;
}
const read=createDocumentReader({trusted:p=>p,execute:async(_,args,input)=>run(args,input)});
const project=(range,result,kind='file')=>{
  const value={kind,...result};
  return checkRangeResult(range,value,[{type:'text',text:JSON.stringify(value)}]);
};

test('catalog only offers ranges for supported sources',()=>{
  const file=rangeContract(['image','file']);
  assert.deepEqual(Object.keys(file.fields),['text_offset','text_limit','page','page_count']);
  assert.equal(file.output.next.properties.start_ms,undefined);
  assert.doesNotMatch(file.hint,/start_ms/);
  const audio=rangeContract(['audio']);
  assert.equal(audio.fields.page,undefined);assert.doesNotMatch(audio.hint,/page_count/);
  assert.deepEqual(rangeContract(['image']),{fields:{},output:{},hint:''});
});

test('ranges reject malformed or incompatible inputs and untrusted continuation hints',()=>{
  for(const args of [{text_limit:1},{page:0},{page_count:31},{start_ms:-1},{duration_ms:999},
    {duration_ms:120001},{text_offset:0.5},{page:'3'},{page:2,start_ms:0}]){
    assert.throws(()=>attachmentRange(args));
  }
  for(const [args,kind] of [[{page:1},'audio'],[{duration_ms:1000},'file'],[{text_offset:0},'image']]){
    assert.throws(()=>attachmentRange(args,kind));
  }
  const r={extracted_text:'ab',extraction_status:'truncated'};
  for(const next of [{},{text_offset:3},{text_offset:2,url:'x'},{start_ms:3},{page:80},undefined]){
    assert.throws(()=>project({text_offset:0},{...r,next}));
  }
  assert.throws(()=>project({text_offset:0},{extraction_status:'complete'}));
  assert.throws(()=>project({start_ms:20,duration_ms:1000},{...r,next:{start_ms:1021}},'audio'));
  assert.throws(()=>checkRangeResult({page:1},{kind:'file',extraction_status:'unsupported'},[{type:'text',text:'secret'}]));
});

test('plain text uses UTF-16 boundary-safe offsets, including an exact final window',async()=>{
  const source='x🙂中文y'.repeat(7),data=Buffer.from(source);
  let range={text_limit:3},all='';
  for(let i=0;range&&i<30;i++){
    const result=await read(data,{range});assert.ok(project(range,result));
    assert.ok(result.extracted_text.isWellFormed());all+=result.extracted_text;
    range=result.next;
  }
  assert.equal(all,source);assert.equal(range,undefined);
  for(const invalid of [{text_offset:2},{text_offset:source.length},{page:1}]){
    assert.deepEqual(await read(data,{range:invalid}),{extraction_status:'unsupported'});
  }
  assert.deepEqual(excerpt('aa',{text_limit:2}),{extraction_status:'complete',extracted_text:'aa'});
});

test('isolated Office reader resumes in a 31k XML part and beyond part 30',{skip:!available('zipfile')},async()=>{
  const zip=run(['-I','-B','-c',[
    'import io,zipfile,sys','buf=io.BytesIO()','with zipfile.ZipFile(buf,"w") as z:',
    ' for i in range(1,33):',
    '  text="a"*11999+chr(0x1f642)+"z"*19000 if i==1 else "part-"+str(i)',
    '  z.writestr("ppt/slides/slide%d.xml"%i,"<doc><t>"+text+"</t></doc>")',
    'sys.stdout.buffer.write(buf.getvalue())'].join('\n')]);
  let range={page:1},all='';
  for(let n=0;range?.page===1&&n<4;n++){
    const result=await read(zip,{range});assert.ok(project(range,result));
    if(n===0)assert.equal(result.next.text_offset,11999);
    all+=result.extracted_text;range=result.next;
  }
  assert.equal(all,'a'.repeat(11999)+'🙂'+'z'.repeat(19000));
  // Simulate a Windows process whose text stdout cannot represent emoji.
  const legacy=createDocumentReader({trusted:p=>p,execute:async(_,args,input)=>run([
    '-I','-B','-c',"import runpy,sys;sys.stdout.reconfigure(encoding='cp1252');sys.argv=sys.argv[1:];runpy.run_path(sys.argv[0])",
    ...args.slice(2)],input)});
  const resumed=await legacy(zip,{range:{page:1,text_offset:11999,text_limit:3}});
  assert.equal(resumed.extracted_text,'🙂z');
  assert.deepEqual(range,{page:2,page_count:1});
  const block=await read(zip,{range:{page:2,page_count:30}});
  assert.deepEqual(block.next,{page:32,page_count:30});
  assert.deepEqual(await read(zip,{range:block.next}),{extraction_status:'complete',extracted_text:'part-32'});
  assert.equal((await read(zip,{range:{page:1,text_offset:12000}})).extraction_status,'unsupported');
});

function pdf(pages){
  const ids=pages.map((_,i)=>(4+2*i)+' 0 R');
  const objects=['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count '+pages.length+' /Kids ['+ids.join(' ')+'] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for(const text of pages){
    const stream='BT /F1 12 Tf 72 720 Td ('+text+') Tj ET\n';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents '+(objects.length+2)+' 0 R >>',
      '<< /Length '+stream.length+' >>\nstream\n'+stream+'endstream');
  }
  let data='%PDF-1.4\n',xref='0000000000 65535 f \n';
  objects.forEach((obj,i)=>{xref+=String(data.length).padStart(10,'0')+' 00000 n \n';data+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';});
  const size=objects.length+1;
  return Buffer.from(data+'xref\n0 '+size+'\n'+xref+'trailer\n<< /Root 1 0 R /Size '+size+' >>\nstartxref\n'+data.length+'\n%%EOF\n');
}
test('real pypdf can resume at page 31, then at a character within it',{skip:!available('pypdf')},async()=>{
  const data=pdf([...Array.from({length:30},(_,i)=>'sample-'+(i+1)),'b'.repeat(12003),'last']);
  const initial=await read(data,{range:{}});
  assert.equal(initial.extraction_status,'truncated');assert.match(initial.extracted_text,/sample-30$/);
  assert.deepEqual(initial.next,{page:31,page_count:30});
  const second=await read(data,{range:initial.next});assert.ok(project(initial.next,second));
  assert.equal(second.extracted_text,'b'.repeat(12000));assert.deepEqual(second.next,{page:31,page_count:30,text_offset:12000});
  assert.deepEqual(await read(data,{range:second.next}),{extraction_status:'complete',extracted_text:'bbb\nlast'});
  assert.equal((await read(data,{range:{page:33}})).extraction_status,'unsupported');
  let authorized=true;
  const revoked=createDocumentReader({trusted:p=>p,execute:async()=>{authorized=false;return Buffer.from('{}');}});
  await assert.rejects(revoked(data,{range:{page:1},authorize(){if(!authorized)throw Error('closed');}}),/closed/);
});

function harness(ms,transcript,silent=false){
  const seeks=[],sizes=[];
  const transcribe=createAudioTranscriber({env:{DOT_BRIDGE_AUDIO_TRANSCRIPTION:'local-whisper'},platform:'linux',
    validate:()=>({prlimit:'limit',ffmpeg:'decoder',binary:'whisper',flock:'lock'}),lock:()=>({fd:3,close(){}}),
    execute:async(command,args,input,options)=>{
      if(command==='limit'){
        const seek=Math.round(Number(args[args.indexOf('-ss')+1])*1000);
        const duration=Math.round(Number(args[args.indexOf('-t')+1])*1000);
        assert.equal(options.limit,duration*32);seeks.push(seek);
        return Buffer.alloc(Math.max(0,Math.min(duration,ms-seek))*32,silent?0:1);
      }
      sizes.push((input.length-44)/32);return Buffer.from(transcript);
    }});
  return {read:(range,decodedWindow)=>transcribe(Buffer.from('synthetic'),{range,decodedWindow}),seeks,sizes};
}

test('voice resumes transcript before advancing time, including the exact audio boundary',async()=>{
  const h=harness(3000,'ab🙂c');
  const range={start_ms:1000,duration_ms:1000,text_limit:3};
  const one=await h.read(range);assert.ok(project(range,one,'audio'));
  assert.deepEqual(one.next,{...range,text_offset:2});
  const two=await h.read(one.next);assert.ok(project(one.next,two,'audio'));
  assert.equal(one.extracted_text+two.extracted_text,'ab🙂c');
  assert.deepEqual(two.next,{start_ms:2000,duration_ms:1000,text_limit:3});
  const last=await h.read(two.next),end=await h.read(last.next);
  assert.equal(end.extraction_status,'complete');assert.equal(end.next,undefined);
  assert.deepEqual(h.seeks,[1000,1000,2000,2000]);assert.deepEqual(h.sizes,[1000,1000,1000,1000]);
});
test('long voice, long transcript, silence and already decoded time windows stay bounded',async()=>{
  const h=harness(121000,'voice');
  assert.deepEqual((await h.read({})).next,{start_ms:15000,duration_ms:15000});
  assert.deepEqual(h.sizes,[15000]);
  const start=await h.read({start_ms:120000});
  assert.equal(start.extraction_status,'complete');assert.equal(h.sizes[1],1000);
  const long=harness(9000,'x'.repeat(12001)),first=await long.read({});
  assert.equal(first.extracted_text.length,12000);
  assert.equal((await long.read(first.next)).extracted_text,'x');
  const silent=harness(2500,'hallucination',true);
  assert.deepEqual(await silent.read({duration_ms:2000}),{extraction_status:'unsupported',next:{start_ms:2000,duration_ms:2000}});
  assert.deepEqual(silent.sizes,[]);
  const silk=harness(1000,'voice');
  assert.deepEqual((await silk.read({start_ms:60000,duration_ms:1000},{duration:1000,more:true})).next,{start_ms:61000,duration_ms:1000});
  assert.deepEqual(silk.seeks,[0]);
});
test('Tencent SILK slices include warm-up but return only selected PCM frames',async()=>{
  const header=Buffer.concat([Buffer.from([2]),Buffer.from('#!SILK_V3')]);
  const input=Buffer.concat([header,...Array.from({length:6200},()=>Buffer.from([1,0,44]))]);
  let decoded;
  const decode=async data=>{decoded=(data.length-header.length)/3;return pcm16Wave(Buffer.alloc(decoded*960,1),24000);};
  const result=await decodeSilkWindow(input,{start_ms:120005,duration_ms:1000},decode);
  assert.equal(decoded,56);assert.equal(result.bytes.length,48044);
  assert.deepEqual(result.decodedWindow,{duration:1000,more:true});
  const last=await decodeSilkWindow(input,{start_ms:123500,duration_ms:1000},decode);
  assert.equal(last.bytes.length,24044);assert.equal(last.decodedWindow.more,false);
  await assert.rejects(decodeSilkWindow(input.subarray(0,-1),{start_ms:0},decode));
  await assert.rejects(decodeSilkWindow(input,{start_ms:124000},decode));
});
