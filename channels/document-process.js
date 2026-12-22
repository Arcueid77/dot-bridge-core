import {fileURLToPath} from 'node:url';
import {extractDocumentText} from './documents.js';
import {protectedMediaProcess} from '../audio/media-process.js';
import {assertTrustedRuntimeFile} from '../audio/transcription.js';
import {attachmentRange,excerpt,isRange} from './attachment-range.js';

export function createDocumentReader({execute=protectedMediaProcess,trusted=assertTrustedRuntimeFile}={}) {
  return async function readableDocument(bytes,{mimeType='',maxCharacters=12000,range,authorize=()=>{},deadline=Date.now()+20000}={}) {
    let output;
    try {
      if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>5*1024*1024||!Number.isSafeInteger(maxCharacters)||maxCharacters<1||maxCharacters>30000)return {extraction_status:'unsupported'};
      if(range)range=attachmentRange(range,'file');
      const limit=range?.text_limit??(range&&isRange(range)?12000:maxCharacters);
      authorize();
      const pdf=bytes.subarray(0,5).toString()==='%PDF-',office=bytes.subarray(0,2).toString()==='PK';
      if(!pdf&&!office)return extractDocumentText(bytes,{mimeType,maxCharacters:limit,range});
      const worker=trusted(fileURLToPath(new URL('../audio/read-document.py',import.meta.url)));
      const timeout=Math.min(20000,deadline-Date.now());if(timeout<=0)throw Error('Document deadline passed');
      const window=[range?.page??1,range?.page_count??(range?.page?1:30),range?.text_offset??0,limit];
      output=await execute('python3',['-I','-B',worker,pdf?'pdf':'office',...window.map(String)],bytes,{limit:300000,timeout});authorize();
      const value=JSON.parse(output.toString('utf8'));
      if(!['complete','truncated','unsupported'].includes(value.status)||typeof value.text!=='string'||value.text.length>30000||!value.text.isWellFormed())throw Error('Invalid bounded document result');
      if(value.status==='unsupported')return {extraction_status:'unsupported'};
      const result=excerpt(value.text,undefined,limit);
      if(value.status==='truncated'){
        if(result.extracted_text)result.extraction_status='truncated';
        if(range&&value.next){
          result.next=attachmentRange({...value.next,...(range.text_limit?{text_limit:range.text_limit}:{})},'file');
        }
      }
      return result;
    } catch {authorize();return {extraction_status:'unsupported'};}
    finally {output?.fill(0);}
  };
}
export const readableDocument=createDocumentReader();
