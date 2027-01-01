export const metadataCountKeys=['activeProfiles','archivedProfiles','groups','retiredDirectories','groupImportBatches','groupImportRows','profileImports'] as const;
export type MetadataCounts=Record<typeof metadataCountKeys[number],number>;
export type MetadataCheckResult={status:'busy'|'changed'|'unavailable'}|{status:'verified';sourceSchema:2;targetSchema:1;counts:MetadataCounts};
export type MetadataCheckBinding={CheckPreviewMetadataSQLite?:()=>Promise<unknown>};
export function parseMetadataSQLiteCheck(raw:unknown):MetadataCheckResult{
 const fail=()=>{throw Error('Invalid metadata compatibility result')};
 const object=(x:unknown):Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x)?x as Record<string,unknown>:fail();
 const exact=(o:Record<string,unknown>,keys:readonly string[])=>{if(Object.keys(o).length!==keys.length||keys.some(k=>!Object.hasOwn(o,k)))fail()};
 const o=object(raw);
 if(o.status==='busy'||o.status==='changed'||o.status==='unavailable'){exact(o,['status']);return {status:o.status}}
 if(o.status!=='verified'||o.sourceSchema!==2||o.targetSchema!==1)return fail();
 exact(o,['status','sourceSchema','targetSchema','counts']);
 const counts=object(o.counts);exact(counts,metadataCountKeys);
 const c=Object.fromEntries(metadataCountKeys.map(k=>{const n=counts[k];if(typeof n!=='number'||!Number.isSafeInteger(n)||n<0||n>10000)return fail();return [k,n]})) as MetadataCounts;
 if(c.activeProfiles+c.archivedProfiles+c.retiredDirectories>10000||c.groupImportBatches>c.groupImportRows)return fail();
 return {status:'verified',sourceSchema:2,targetSchema:1,counts:c};
}
