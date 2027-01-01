export const kernelIDs = ['fingerprint-chromium', 'camoucat'] as const;
export type Kernel = (typeof kernelIDs)[number];
export type Asset = { id: number; name: string; url: string; size: number; sha256: string; format: string };
export type Version = { kernel: Kernel; tag: string; publishedAt: string; prerelease: boolean; asset: Asset };
export type CatalogBinding = { ListKernelVersions: (kernel: Kernel) => Promise<unknown> };

function object(x: unknown): x is Record<string,unknown> { return typeof x === 'object' && x !== null; }
function asset(x: unknown): x is Asset {
  return object(x) && typeof x.id === 'number' && Number.isSafeInteger(x.id) && x.id > 0
    && typeof x.size === 'number' && Number.isSafeInteger(x.size) && x.size > 0
    && typeof x.name === 'string' && x.name.length > 0 && typeof x.url === 'string'
    && typeof x.sha256 === 'string' && /^[a-f0-9]{64}$/.test(x.sha256)
    && typeof x.format === 'string' && x.format.length > 0;
}
function version(x: unknown, kernel: Kernel): x is Version {
  return object(x) && x.kernel === kernel && typeof x.tag === 'string' && x.tag.length > 0
    && typeof x.publishedAt === 'string' && Number.isFinite(Date.parse(x.publishedAt))
    && typeof x.prerelease === 'boolean' && asset(x.asset);
}
export function parseCatalog(raw: unknown, kernel: Kernel): Version[] {
  // Go slices may be nil on a successful empty result.
  if (raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 10 || !raw.every(x=>version(x,kernel))
      || new Set(raw.map(x => x.tag)).size !== raw.length) {
    throw new Error('Invalid desktop release catalog');
  }
  return raw;
}
export async function readCatalog(kernel: Kernel, binding: CatalogBinding | undefined): Promise<Version[]> {
  if (typeof binding?.ListKernelVersions !== 'function') throw new Error('Wails desktop host is unavailable');
  return parseCatalog(await binding.ListKernelVersions(kernel),kernel);
}
export type Model = { family:Kernel; serial:number; state:'idle'|'loading'|'ready'|'error'; rows:Version[]; selected:string; error:string };
export const initial:Model = { family:'fingerprint-chromium', serial:0, state:'idle', rows:[], selected:'', error:'' };
export type Action =
  | {type:'family';family:Kernel;serial:number}
  | {type:'begin';serial:number}
  | {type:'ok';serial:number;rows:Version[]}
  | {type:'error';serial:number;error:string}
  | {type:'select';tag:string};
export function reducer(m:Model, a:Action):Model {
  switch(a.type) {
    case 'family': return {...initial, family:a.family, serial:a.serial};
    case 'begin': return {...initial, family:m.family, state:'loading',serial:a.serial};
    case 'select': return m.rows.some(v=>v.tag===a.tag) ? {...m,selected:a.tag} : m;
    case 'error': return a.serial===m.serial ? {...m,state:'error',error:a.error} : m;
    case 'ok': return a.serial===m.serial ? {...m,state:'ready',rows:a.rows,selected:a.rows.find(v=>!v.prerelease)?.tag ?? ''} : m;
  }
}
