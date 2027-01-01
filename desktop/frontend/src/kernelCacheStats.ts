export type CacheTotals={archiveCount:number;archiveBytes:number;partialCount:number;partialBytes:number;lockCount:number;unknownCount:number;unprovenCount:number};
export type CacheReport={status:'ready';totals:CacheTotals}|{status:'busy'|'unavailable'|'changed'|'limit'};
const integer=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0;
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
export function readCacheReport(raw:unknown):CacheReport{
  if(!record(raw))throw Error('Invalid cache observation');
  if(raw.status==='busy'||raw.status==='unavailable'||raw.status==='changed'||raw.status==='limit'){
    if(raw.totals!==undefined)throw Error('Unconfirmed cache observation carried totals');
    return {status:raw.status};
  }
  if(raw.status!=='ready'||!record(raw.totals))throw Error('Missing verified cache totals');
  const {archiveCount,archiveBytes,partialCount,partialBytes,lockCount,unknownCount,unprovenCount}=raw.totals;
  if(!integer(archiveCount)||!integer(archiveBytes)||!integer(partialCount)||!integer(partialBytes)||!integer(lockCount)||!integer(unknownCount)||!integer(unprovenCount)||
    archiveCount+partialCount+lockCount+unknownCount+unprovenCount>4096||archiveBytes<archiveCount||archiveBytes>archiveCount*4*1024**3||partialBytes>partialCount*4*1024**3)throw Error('Invalid cache totals');
  return {status:'ready',totals:{archiveCount,archiveBytes,partialCount,partialBytes,lockCount,unknownCount,unprovenCount}};
}
