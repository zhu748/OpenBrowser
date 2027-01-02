// Wails is the only transport. The panel never calls the HTTP endpoint itself.
export type LocalAPIBinding = {
  GetPreviewLocalAPIStatus: () => Promise<unknown>;
  EnablePreviewLocalAPI: () => Promise<unknown>;
  DisablePreviewLocalAPI: () => Promise<void>;
  ResetPreviewLocalAPIToken?: () => Promise<unknown>;
};
export type LocalAPIStatus = { enabled: false; readOnly: true } | { enabled: true; address: string; readOnly: boolean };
export function hasLocalAPIBinding(b:LocalAPIBinding|undefined):b is LocalAPIBinding {
  return typeof b?.GetPreviewLocalAPIStatus==='function' && typeof b.EnablePreviewLocalAPI==='function' && typeof b.DisablePreviewLocalAPI==='function';
}
const record=(value:unknown):Record<string,unknown>=>{
  if(value===null||typeof value!=='object'||Array.isArray(value))throw Error('invalid local API response');
  return value as Record<string,unknown>;
};
function loopbackAddress(value:unknown):value is string{
  if(typeof value!=='string')return false;
  const match=/^127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(value);
  return !!match && Number(match[1])<=65535 && match[0]===value;
}
export function parseStatus(value:unknown):LocalAPIStatus{
  const data=record(value);
  if(typeof data.readOnly!=='boolean')throw Error('invalid local API mode');
  if(data.enabled===true && loopbackAddress(data.address))return {enabled:true,address:data.address,readOnly:data.readOnly};
  if(data.enabled===false&&data.readOnly===true&&(data.address===undefined||data.address===''))return {enabled:false,readOnly:true};
  throw Error('invalid local API status');
}
export function parseEnabled(value:unknown):{status:Extract<LocalAPIStatus,{enabled:true}>;token:string}{
  const data=record(value),status=parseStatus(data.status);
  // 32 random bytes encoded as unpadded canonical base64url (43 chars).
  // Only the explicitly requested Enable response may contain a token.
  if(!status.enabled||typeof data.token!=='string'||data.token.length!==43||!/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(data.token))throw Error('invalid local API activation');
  return {status,token:data.token};
}
