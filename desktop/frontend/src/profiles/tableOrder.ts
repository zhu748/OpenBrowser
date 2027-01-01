import {processTime} from './processData';
export type SortField='previewNumber'|'name'|'lastOpened';
export type TableOrder={field:SortField;direction:'ascending'|'descending'};
const key='openbrowser.preview.profile-table.order.v1';
export function readTableOrder():TableOrder|null{
  try{
    const text=window.localStorage.getItem(key);
    if(!text||text.length>32)return null;
    const match=/^(name|lastOpened|previewNumber):(ascending|descending)$/.exec(text);
    return match&&match[0]===text?{field:match[1] as SortField,direction:match[2] as TableOrder['direction']}:null;
  }catch{return null}
}
export function rememberTableOrder(order:TableOrder|null):void{
  // This is only a display preference. No names, search terms, identifiers,
  // process details or profile configuration enter WebView origin storage.
  try{if(order)window.localStorage.setItem(key,order.field+':'+order.direction);else window.localStorage.removeItem(key)}catch{/* View still works without optional storage. */}
}
export function nextOrder(order:TableOrder|null,field:SortField):TableOrder|null{
  return order?.field!==field?{field,direction:'ascending'}:order.direction==='ascending'?{field,direction:'descending'}:null;
}
export function knownOpening(recorded:string|undefined,observed:string|undefined){
  const s=processTime(recorded),o=processTime(observed);
  if(s&&recorded&&(!o||s.key>=o.key))return {source:'recorded' as const,time:recorded,...s};
  if(o&&observed)return {source:'observed' as const,time:observed,...o};
}
export function orderRows<T extends {id:string;name:string;previewNumber?:number}>(rows:readonly T[],order:TableOrder|null,locale:string,opening:(id:string)=>string|undefined):readonly T[]{
  if(!order)return rows;
  const dir=order.direction==='ascending'?1:-1;
  if(order.field==='previewNumber')return [...rows].sort((a,b)=>{
    const n=a.previewNumber,m=b.previewNumber;
    return n===m?0:n===undefined?1:m===undefined?-1:dir*(n<m?-1:1);
  });
  if(order.field==='name'){
    const compare=new Intl.Collator(locale,{usage:'sort',numeric:true,sensitivity:'base'}).compare;
    return [...rows].sort((a,b)=>dir*compare(a.name,b.name));
  }
  // Capture every observation once. Unknowns stay last in either direction;
  // stable ties use the source list order, not a fabricated sequential ID.
  return rows.map(row=>({row,key:opening(row.id)})).sort((a,b)=>a.key===b.key?0:a.key===undefined?1:b.key===undefined?-1:dir*(a.key<b.key?-1:1)).map(v=>v.row);
}
