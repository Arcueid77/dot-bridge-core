import {BridgeError,object} from '../router/common.js';

// Offsets count UTF-16 units, as do the existing text and MCP length limits.
// No option identifies an attachment: every read must authorize its source again.
const integer=(minimum,maximum)=>({type:'integer',minimum,maximum});
export const rangeFields=Object.freeze({
  text_offset:integer(0,Number.MAX_SAFE_INTEGER),
  text_limit:integer(2,12000),
  page:integer(1,2147483647),
  page_count:integer(1,30),
  start_ms:integer(0,2147483647),
  duration_ms:integer(1000,120000)
});
// Describe only the media the provider can actually read. A platform-supplied
// transcript alone does not give us access to the source audio.
export function rangeContract(read){
  const audio=read.includes('audio'),file=read.includes('file');
  if(!audio&&!file)return {fields:{},output:{},hint:''};
  const {text_offset,text_limit,page,page_count,start_ms,duration_ms}=rangeFields;
  const fields={text_offset,text_limit,...(file?{page,page_count}:{}),...(audio?{start_ms,duration_ms}:{})};
  const hint=' For more text call again with the same message_id and attachment_index plus all fields of next. Range requests return text only. Use text_offset (UTF-16, zero-based) and text_limit (2–12000).'+
    (file?' Use page (PDF page or Office part, one-based) with optional page_count (1–30).':'')+
    (audio?' Use start_ms and duration_ms for local audio (1–120s, default 15s). For long voice, try start_ms=0 even if a full read fails.':'')+
    ' Offsets apply within the first selected segment. Never treat a truncated excerpt as the whole file.';
  return {fields,output:{next:{type:'object',properties:fields,additionalProperties:false}},hint};
}
const full=rangeContract(['file','audio']);
export const nextSchema=full.output.next,rangeHint=full.hint;
const invalid=()=>new BridgeError('Invalid attachment range');
export const isRange=args=>Object.keys(rangeFields).some(key=>Object.hasOwn(args,key));

export function attachmentRange(args,kind){
  const range={};
  for(const [key,{minimum,maximum}] of Object.entries(rangeFields)){
    if(!Object.hasOwn(args,key))continue;
    const value=args[key];
    if(!Number.isSafeInteger(value)||value<minimum||value>maximum)throw invalid();
    range[key]=value;
  }
  const timed=range.start_ms!==undefined||range.duration_ms!==undefined;
  const paged=range.page!==undefined||range.page_count!==undefined;
  if(timed&&paged||kind&&isRange(range)&&!['audio','file'].includes(kind)||
     kind==='file'&&timed||kind==='audio'&&paged)throw invalid();
  return range;
}

export function excerpt(text,range,limit=12000){
  const offset=range?.text_offset??0;
  const length=range?.text_limit??limit;
  if(!text||offset>=text.length||offset>0&&/[\udc00-\udfff]/u.test(text[offset]))return {extraction_status:'unsupported'};
  let end=Math.min(offset+length,text.length);
  if(/[\ud800-\udbff]/u.test(text[end-1]))end--;
  if(end<=offset)return {extraction_status:'unsupported'};
  return {
    extracted_text:text.slice(offset,end),extraction_status:end<text.length?'truncated':'complete',
    ...(range&&end<text.length?{next:{...range,text_offset:end}}:{})
  };
}

// Range calls must never downgrade rich-result validation for ordinary calls.
// Only the projected, schema-checked structured text is forwarded to the host.
export function checkRangeResult(args,value,content){
  const kind=value.kind??value.type;
  const range=attachmentRange(args,kind),text=value.extracted_text;
  if(['complete','truncated'].includes(value.extraction_status)!==(typeof text==='string'&&text.length>0))throw invalid();
  if(text!==undefined&&text.length>(range.text_limit??(isRange(range)?12000:30000)))throw invalid();
  const next=value.next;
  if(next!==undefined){
    object(next,Object.keys(rangeFields));
    attachmentRange(next,kind);
    if(!['truncated','unsupported'].includes(value.extraction_status)||!['audio','file'].includes(kind))throw invalid();
    const time=next.start_ms??0,page=next.page??1,offset=next.text_offset??0;
    const oldTime=range.start_ms??0,oldPage=range.page??1,oldOffset=range.text_offset??0;
    if(time<oldTime||page<oldPage||time-oldTime>(range.duration_ms??120000)||
       page-oldPage>(range.page_count??(range.page?1:30))||
       time===oldTime&&page===oldPage&&(!text||offset!==oldOffset+text.length)||
       time>oldTime&&offset!==0)throw invalid();
  }
  if(!isRange(range))return false;
  if(!Array.isArray(content)||content.length!==1||content[0]?.type!=='text'||
     content[0].text!==JSON.stringify(value)||Object.keys(content[0]).length!==2||
     !['complete','truncated','unsupported'].includes(value.extraction_status)||
     (value.extraction_status==='truncated'&&!next))throw invalid();
  return true;
}
