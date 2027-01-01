import type {Kernel} from './catalog';
import type {InstalledKernel} from './kernelInstall';

// Exact logical content bytes from the native full-tree verification only.
// Unknown rows cannot be safely attributed to a family, so even a filtered
// subtotal reports their uncertainty rather than silently claiming completeness.
export function kernelFootprint(rows:readonly InstalledKernel[],filter:'all'|Kernel){
  let bytes=0n,measured=0,unknown=0;
  for(const row of rows){
    if(filter!=='all'&&row.kernel!==null&&row.kernel!==filter)continue;
    if(!row.kernel||row.state!=='verified'||row.payloadBytes===undefined||!Number.isSafeInteger(row.payloadBytes)||row.payloadBytes<0){unknown++;continue}
    bytes+=BigInt(row.payloadBytes);measured++;
  }
  return {bytes,measured,unknown};
}
export function formatMiB(bytes:bigint){
  // One decimal, rounded half up without unsafe integer totals.
  const tenths=(bytes*10n+524288n)/1048576n;
  return (tenths/10n).toString()+'.'+(tenths%10n).toString()+' MiB';
}
