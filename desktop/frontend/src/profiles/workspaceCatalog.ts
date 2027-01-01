import {processTime} from './processData';
import type {Profile,Snapshot} from './data';
export type CatalogRow={id:string;tags:string[];tagRevision:number;lastOpenedUTC:string};
export type WorkspaceCatalog={source:'workspace-sqlite';rows:Map<string,CatalogRow>};
export type CatalogOutcome='saved'|'conflict'|'unconfirmed'|'durability';
export const TAG_LIMIT=16;
export const sameTags=(a:readonly string[],b:readonly string[])=>a.length===b.length&&a.every((v,i)=>v===b[i]);
const id=/^[0-9a-f]{32}$/;
const fail=():never=>{throw Error('Unverified local workspace catalog')};
const record=(o:unknown):Record<string,unknown>=>typeof o==='object'&&o!==null&&!Array.isArray(o)?o as Record<string,unknown>:fail();
export function validTags(value:unknown):value is string[]{
  if(!Array.isArray(value)||value.length>TAG_LIMIT||Object.keys(value).length!==value.length)return false;
  const seen=new Set<string>();
  for(const s of value){
    // Reject bad UTF-16 and Unicode control chars. UTF-8 length without a
    // dependency on TextEncoder in older test WebViews.
    if(typeof s!=='string'||!s||s!==s.trim()||s.length>96||/(?:^[\u200c\u200d]|[\u200c\u200d]$|[\p{Cc}\p{Cs}])/u.test(s)||/\p{Cf}/u.test(s.replace(/[\u200c\u200d]/gu,''))||seen.has(s))return false;
    let points=0,bytes=0;for(const rune of s){const cp=rune.codePointAt(0)!;points++;bytes+=cp<=127?1:cp<=2047?2:cp<=65535?3:4}
    if(points>48||bytes>96)return false;seen.add(s);
  }
  return true;
}
// Mirror Go's normalized RFC3339Nano catalog bytes (no fractional zero
// padding, no zero time). A process DTO is a different, independent source.
function validStoredOpening(t:string){return t===''||t!=='0001-01-01T00:00:00Z'&&t.endsWith('Z')&&!/\.\d*0Z$/.test(t)&&!!processTime(t)}
export function readCatalogRow(raw:unknown):CatalogRow{
  const r=record(raw);
  if(typeof r.id!=='string'||r.id.length!==32||!id.test(r.id)||typeof r.tagRevision!=='number'||!Number.isSafeInteger(r.tagRevision)||r.tagRevision<0||!validTags(r.tags)||
    r.tagRevision===0&&r.tags.length!==0||typeof r.lastOpenedUTC!=='string'||!validStoredOpening(r.lastOpenedUTC))return fail();
  return {id:r.id,tags:[...r.tags],tagRevision:r.tagRevision,lastOpenedUTC:r.lastOpenedUTC};
}
export function readCatalog(raw:unknown,profileIDs:readonly string[]):WorkspaceCatalog{
  const data=record(raw),items=data.rows;
  if(data.source!=='workspace-sqlite'||!Array.isArray(items)||items.length!==profileIDs.length||items.length>10000||Object.keys(items).length!==items.length)return fail();
  const required=new Set(profileIDs),rows=new Map<string,CatalogRow>();
  for(const item of items){const row=readCatalogRow(item);if(!required.delete(row.id))return fail();rows.set(row.id,row)}
  if(required.size)fail();return {source:'workspace-sqlite',rows};
}
export function readTagResult(raw:unknown,prior:CatalogRow,wanted:string[]):{outcome:CatalogOutcome;row:CatalogRow}{
  const v=record(raw),row=readCatalogRow(v.row);
  if(row.id!==prior.id||typeof v.conflict!=='boolean'||typeof v.durabilityUncertain!=='boolean'||!validTags(wanted))return fail();
  if(v.conflict){if(v.durabilityUncertain||row.tagRevision===prior.tagRevision)return fail();return {outcome:'conflict',row}}
  if(!sameTags(row.tags,wanted)||row.tagRevision!==prior.tagRevision+(sameTags(wanted,prior.tags)?0:1))return fail();
  return {outcome:v.durabilityUncertain?'durability':'saved',row};
}
export function sameTagView(a:CatalogRow|undefined,b:CatalogRow|undefined){return !!a&&!!b&&a.id===b.id&&a.tagRevision===b.tagRevision&&sameTags(a.tags,b.tags)}
export function hasTagReadback(s:Snapshot|undefined,row:CatalogRow,profile:Profile){return s?.consistency==='atomic'&&s.profiles.some(p=>p.id===profile.id&&p.archived===false)&&sameTagView(s.catalog?.rows.get(row.id),row)}
export const tagQuery=(query:string)=>/^tag::/i.test(query.trim())?query.trim().slice(5).trim().toLocaleLowerCase():null;
