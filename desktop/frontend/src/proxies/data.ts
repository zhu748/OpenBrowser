export const protocols=['http','https','socks4','socks5'] as const;
export type Protocol=(typeof protocols)[number];
export type ProxyDraft={name:string;protocol:Protocol;host:string;port:number;remark:string};
export type ProxyRecord=ProxyDraft&{id:string;revision:number;authenticated:boolean;createdAt:string;updatedAt:string};
export type ProxyBinding={
  ListPreviewProxies():Promise<unknown>;
  CreatePreviewProxy?(name:string,protocol:string,host:string,port:number,remark:string):Promise<unknown>;
  UpdatePreviewProxy?(id:string,revision:number,name:string,protocol:string,host:string,port:number,remark:string):Promise<unknown>;
  DeletePreviewProxy?(id:string,revision:number):Promise<unknown>;
  CheckPreviewProxy?(id:string,target:string):Promise<unknown>;
};
export type ProxyOutcome='saved'|'conflict'|'durability'|'uncertain';
const rec=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null;
const isProtocol=(p:unknown):p is Protocol=>protocols.some(x=>x===p);
const validID=(x:unknown):x is string=>typeof x==='string'&&/^[a-f0-9]{32}$/.test(x);
const validRevision=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>0;
// Go emits RFC3339Nano. Normalize the fractional part for Date parsing so
// native WebView implementations that require exactly milliseconds agree.
const timeMillis=(s:string)=>Date.parse(s.replace(/\.(\d{1,9})Z$/,(_,fraction:string)=>'.'+fraction.padEnd(3,'0').slice(0,3)+'Z'));
const timestamp=(s:unknown):s is string=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(s)&&Number.isFinite(timeMillis(s))&&new Date(timeMillis(s)).toISOString().slice(0,19)===s.slice(0,19);
const text=(s:unknown,max:number,empty:boolean):s is string=>typeof s==='string'&&Array.from(s).length<=max&&(empty||s.length>0)&&!/[\p{Cc}\p{Cs}]/u.test(s)&&!s.includes('://');
const v4=(s:string):number[]|undefined=>{
  const p=s.split('.');
  if(p.length!==4||p.some(part=>! /^(?:0|[1-9][0-9]{0,2})$/.test(part)||Number(part)>255))return;
  return p.map(Number);
};
const bad4=(p:number[])=>p.every(x=>x===0)||(p[0]!>=224&&p[0]!<=239);
function v6(s:string):string|undefined{
  if(!s.includes(':')||s.includes('%'))return;
  let value=s;
  if(value.includes('.')){
    const at=value.lastIndexOf(':'),last=v4(value.slice(at+1));
    if(!last)return;
    value=value.slice(0,at+1)+((last[0]!<<8)|last[1]!).toString(16)+':'+((last[2]!<<8)|last[3]!).toString(16);
  }
  if(value.includes(':::'))return;
  const compressed=value.includes('::'),parts=value.split('::');
  if(parts.length>2)return;
  const left=parts[0]?parts[0].split(':'):[],right=compressed&&parts[1]?parts[1].split(':'):[];
  const raw=[...left,...right];if(raw.some(x=>!/^[0-9a-fA-F]{1,4}$/.test(x)))return;
  if(compressed?raw.length>=8:raw.length!==8)return;
  const words=[...left.map(x=>parseInt(x,16)),...Array(compressed?8-raw.length:0).fill(0),...right.map(x=>parseInt(x,16))] as number[];
  if(words.every(x=>x===0)||(words[0]!&0xff00)===0xff00)return;
  if(words.slice(0,5).every(x=>x===0)&&words[5]===0xffff){
    const ip=[words[6]!>>>8,words[6]!&255,words[7]!>>>8,words[7]!&255];
    return bad4(ip)?undefined:'::ffff:'+ip.join('.');
  }
  let start=-1,length=1;
  for(let i=0;i<words.length;){if(words[i]!==0){i++;continue;}let end=i;while(end<words.length&&words[end]===0)end++;if(end-i>length){start=i;length=end-i;}i=end;}
  const hex=words.map(x=>x.toString(16));
  return start<0?hex.join(':'):hex.slice(0,start).join(':')+'::'+hex.slice(start+length).join(':');
}
// Syntactic normalization only: no URL parser side effects, DNS or network I/O.
// Mirrors Go netip and ASCII DNS-label checks; rejects ambiguous numeric hosts.
export function normalizeHost(raw:string):string|undefined{
  if(!raw||raw.trim()!==raw||raw.length>255||/[^\x00-\x7f]/.test(raw))return;
  if(raw.startsWith('[')||raw.endsWith(']'))return raw.startsWith('[')&&raw.endsWith(']')?v6(raw.slice(1,-1)):undefined;
  if(raw.includes(':'))return v6(raw);
  const ipv4=v4(raw);if(ipv4)return bad4(ipv4)?undefined:ipv4.join('.');
  if(/[\/\\:@%\[\]?#]/.test(raw)||/^[0-9.]+$/.test(raw))return;
  const host=raw.toLowerCase(),domain=host.endsWith('.')?host.slice(0,-1):host;
  const labels=domain.split('.');
  if(domain.length>253||labels.some(x=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)))return;
  if(labels.every(x=>/^(?:[0-9]+|0x[0-9a-f]+)$/.test(x)))return;
  return host;
}
export type HostKind='ipv4'|'ipv6'|'host';
export function hostKind(raw:string):HostKind|undefined{
  const host=normalizeHost(raw);return host?host.includes(':')?'ipv6':v4(host)?'ipv4':'host':undefined;
}
export function normalizeDraft(d:{name:string;protocol:string;host:string;port:string|number;remark:string}):ProxyDraft|undefined{
  const name=d.name.trim(),remark=d.remark.trim(),protocol=d.protocol.toLowerCase(),host=normalizeHost(d.host);
  const port=typeof d.port==='string'&&/^[1-9][0-9]{0,4}$/.test(d.port)?Number(d.port):d.port;
  if(!text(name,120,false)||!text(remark,500,true)||!isProtocol(protocol)||!host||typeof port!=='number'||!Number.isInteger(port)||port<1||port>65535)return;
  return {name,protocol,host,port,remark};
}
export const sameDraft=(a:ProxyDraft,b:ProxyDraft)=>a.name===b.name&&a.protocol===b.protocol&&a.host===b.host&&a.port===b.port&&a.remark===b.remark;
export function parseProxy(x:unknown):ProxyRecord{
  if(!rec(x)||!validID(x.id)||!validRevision(x.revision)||typeof x.authenticated!=='boolean'||typeof x.name!=='string'||!isProtocol(x.protocol)||typeof x.host!=='string'||typeof x.port!=='number'||typeof x.remark!=='string'||!timestamp(x.createdAt)||!timestamp(x.updatedAt)||timeMillis(x.updatedAt)<timeMillis(x.createdAt))throw new Error('Invalid proxy metadata');
  const d=normalizeDraft({name:x.name,protocol:x.protocol,host:x.host,port:x.port,remark:x.remark});
  if(!d||d.name!==x.name||d.protocol!==x.protocol||d.host!==x.host||d.port!==x.port||d.remark!==x.remark)throw new Error('Invalid canonical metadata');
  // Project only the public metadata DTO; ignore every other field.
  return {...d,id:x.id,revision:x.revision,authenticated:x.authenticated,createdAt:x.createdAt,updatedAt:x.updatedAt};
}
export function parseProxyList(raw:unknown):ProxyRecord[]{
  if(raw===null)return [];
  if(!Array.isArray(raw)||raw.length>1000)throw new Error('Invalid proxy metadata list');
  const rows=raw.map(parseProxy);if(new Set(rows.map(r=>r.id)).size!==rows.length)throw new Error('Duplicate proxy record');return rows;
}
export function parseProxyResult(raw:unknown,draft:ProxyDraft,prior?:ProxyRecord):ProxyOutcome{
  if(!rec(raw)||typeof raw.conflict!=='boolean'||typeof raw.durabilityUncertain!=='boolean'||raw.conflict&&raw.durabilityUncertain)throw new Error('Invalid proxy mutation receipt');
  const p=parseProxy(raw.proxy);
  if(raw.conflict){
    if(!prior||p.id!==prior.id||p.createdAt!==prior.createdAt||p.revision===prior.revision)throw new Error('Unconfirmed conflict');
    return 'conflict';
  }
  if(!sameDraft(p,draft)||(!prior&&(p.authenticated||p.revision!==1||p.createdAt!==p.updatedAt))||(prior&&(p.id!==prior.id||p.revision!==prior.revision+1||p.authenticated!==prior.authenticated||p.createdAt!==prior.createdAt||timeMillis(p.updatedAt)<timeMillis(prior.updatedAt))))throw new Error('Unconfirmed mutation receipt');
  return raw.durabilityUncertain?'durability':'saved';
}
export function canWrite(binding:ProxyBinding|undefined,prior?:ProxyRecord):boolean{
  return typeof binding?.ListPreviewProxies==='function'&&typeof(prior?binding.UpdatePreviewProxy:binding.CreatePreviewProxy)==='function';
}
export function formatEndpoint(row:ProxyRecord):string{return (row.host.includes(':')?'['+row.host+']':row.host)+':'+row.port;}
