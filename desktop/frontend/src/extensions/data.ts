// Runtime validation of the native binding boundary. These are inventory
// records, not installed extensions, verified signatures, or granted permissions.
export type Source='directory'|'zip'|'xpi';
export type SelectionKind='file'|'directory';
export type PermissionSummary={
  permissions:string[];optionalPermissions:string[];hostPermissions:string[];
  optionalHostPermissions:string[];contentScriptMatches:string[];
};
export type Metadata={
  name:string;version:string;versionName?:string;description?:string;
  manifestVersion:2|3;localizationUnresolved?:boolean;declaredPermissions:PermissionSummary;
};
export type ExtensionRecord={id:string;sha256:string;source:Source;metadata:Metadata;fileCount:number;sizeBytes:number;importedAt:string};
export type Candidate={token:string;extension:ExtensionRecord};
export type Selection={cancelled:true}|({cancelled:false}&Candidate);
export type ImportResult={extension:ExtensionRecord;duplicate:boolean;durabilityUncertain:boolean};
export type ExtensionBinding={
  ListPreviewExtensions?:()=>Promise<unknown>;
  SelectPreviewExtension?:(kind:SelectionKind)=>Promise<unknown>;
  CommitPreviewExtensionImport?:(token:string)=>Promise<unknown>;
  CancelPreviewExtensionImport?:(token:string)=>Promise<void>;
  VerifyPreviewExtension?:(id:string)=>Promise<unknown>;
  RemovePreviewExtension?:(id:string)=>Promise<void>;
};
export type ImportBinding=Required<Pick<ExtensionBinding,'ListPreviewExtensions'|'SelectPreviewExtension'|'CommitPreviewExtensionImport'|'CancelPreviewExtensionImport'>>;
export function supportsImport(binding?:ExtensionBinding):binding is ImportBinding{
  return typeof binding?.ListPreviewExtensions==='function'&&typeof binding.SelectPreviewExtension==='function'&&
    typeof binding.CommitPreviewExtensionImport==='function'&&typeof binding.CancelPreviewExtensionImport==='function';
}

export const permissionKeys=['permissions','optionalPermissions','hostPermissions','optionalHostPermissions','contentScriptMatches'] as const;
const HASH=/^[a-f0-9]{64}$/,TOKEN=/^[a-f0-9]{32}$/;
const ZERO_TIME='0001-01-01T00:00:00Z';
const ISO=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const rec=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null&&!Array.isArray(x);
function safeText(x:unknown,max:number,empty:boolean,multiline=false):x is string{
  if(typeof x!=='string'||x.length>max||(!empty&&!x.trim()))return false;
  let bytes=0;
  for(const ch of x){
    const cp=ch.codePointAt(0)!;
    if(cp>=0xd800&&cp<=0xdfff||
       (cp<32&&!(multiline&&[9,10,13].includes(cp)))||
       (cp>=0x7f&&cp<=0x9f)||[0x61c,0x200e,0x200f].includes(cp)||
       (cp>=0x202a&&cp<=0x202e)||(cp>=0x2066&&cp<=0x2069))return false;
    bytes+=cp<=0x7f?1:cp<=0x7ff?2:cp<=0xffff?3:4;
    if(bytes>max)return false;
  }
  return true;
}
function version(x:unknown):x is string{
  if(typeof x!=='string'||x.length>23||!/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){0,3}$/.test(x))return false;
  const parts=x.split('.').map(Number);
  return parts.every(n=>n<=65535)&&parts.some(n=>n!==0);
}
function date(x:unknown,pending:boolean):x is string{
  if(typeof x!=='string'||!ISO.test(x))return false;
  if(pending)return x===ZERO_TIME;
  if(x===ZERO_TIME)return false;
  const date=Date.parse(x);
  if(!Number.isFinite(date))return false;
  // Reject the Date parser's permissive normalization of e.g. February 31.
  return new Date(date).toISOString().slice(0,19)===x.slice(0,19);
}
function permissions(x:unknown):PermissionSummary|null{
  if(!rec(x))return null;
  const out:PermissionSummary={permissions:[],optionalPermissions:[],hostPermissions:[],optionalHostPermissions:[],contentScriptMatches:[]};
  let count=0;
  for(const key of permissionKeys){
    const a=x[key];
    if(!Array.isArray(a)||a.length>512)return null;
    count+=a.length;if(count>512)return null;
    for(let i=0;i<a.length;i++){const value:unknown=a[i];if(!safeText(value,1024,false))return null;out[key].push(value);}
  }
  return out;
}
function metadata(x:unknown):Metadata|null{
  if(!rec(x)||!safeText(x.name,256,false)||!version(x.version)||(x.manifestVersion!==2&&x.manifestVersion!==3))return null;
  if(x.versionName!==undefined&&!safeText(x.versionName,256,true))return null;
  if(x.description!==undefined&&!safeText(x.description,4096,true,true))return null;
  if(x.localizationUnresolved!==undefined&&typeof x.localizationUnresolved!=='boolean')return null;
  const p=permissions(x.declaredPermissions);if(!p)return null;
  return {name:x.name,version:x.version,...(x.versionName?{versionName:x.versionName}:{}),...(x.description?{description:x.description}:{}),
    manifestVersion:x.manifestVersion,...(x.localizationUnresolved===true?{localizationUnresolved:true}:{}),declaredPermissions:p};
}
function boundedInt(x:unknown,max:number):x is number{return typeof x==='number'&&Number.isSafeInteger(x)&&x>=1&&x<=max;}
export function decodeRecord(x:unknown,pending=false):ExtensionRecord|null{
  if(!rec(x)||typeof x.id!=='string'||!HASH.test(x.id)||x.sha256!==x.id||
    (x.source!=='directory'&&x.source!=='zip'&&x.source!=='xpi')||
    !boundedInt(x.fileCount,4096)||!boundedInt(x.sizeBytes,256*1024*1024)||!date(x.importedAt,pending))return null;
  const m=metadata(x.metadata);if(!m)return null;
  return {id:x.id,sha256:x.id,source:x.source,metadata:m,fileCount:x.fileCount,sizeBytes:x.sizeBytes,importedAt:x.importedAt};
}
export function decodeList(x:unknown):ExtensionRecord[]|null{
  if(!Array.isArray(x)||x.length>512)return null;
  const out:ExtensionRecord[]=[],seen=new Set<string>();let bytes=0;
  for(let i=0;i<x.length;i++){
    const r=decodeRecord(x[i]);if(!r||seen.has(r.id))return null;
    bytes+=r.sizeBytes;if(bytes>4*1024*1024*1024)return null;
    seen.add(r.id);out.push(r);
  }
  return out;
}
export function decodeSelection(x:unknown):Selection|null{
  if(!rec(x)||typeof x.cancelled!=='boolean')return null;
  if(x.cancelled){return x.token===undefined&&x.extension===undefined?{cancelled:true}:null;}
  if(typeof x.token!=='string'||!TOKEN.test(x.token))return null;
  const r=decodeRecord(x.extension,true);return r?{cancelled:false,token:x.token,extension:r}:null;
}
// A valid token from this particular rejected native selection can be used
// once to cancel staging; never use a malformed token, or guess one.
export function knownSelectionToken(x:unknown):string|null{
  return rec(x)&&x.cancelled===false&&typeof x.token==='string'&&TOKEN.test(x.token)?x.token:null;
}
export function decodeImportResult(x:unknown,reviewed:ExtensionRecord):ImportResult|null{
  if(!rec(x)||typeof x.duplicate!=='boolean'||typeof x.durabilityUncertain!=='boolean'||x.duplicate&&x.durabilityUncertain)return null;
  const extension=decodeRecord(x.extension);if(!extension||
    extension.id!==reviewed.id||extension.fileCount!==reviewed.fileCount||extension.sizeBytes!==reviewed.sizeBytes||
    (!x.duplicate&&extension.source!==reviewed.source)||JSON.stringify(extension.metadata)!==JSON.stringify(reviewed.metadata))return null;
  return {extension,duplicate:x.duplicate,durabilityUncertain:x.durabilityUncertain};
}
export function formatBytes(bytes:number,locale:string):string{
  const units=['B','KiB','MiB','GiB'];let i=0,n=bytes;
  while(n>=1024&&i<units.length-1){n/=1024;i++;}
  return new Intl.NumberFormat(locale,{maximumFractionDigits:i===0?0:1}).format(n)+' '+units[i];
}
