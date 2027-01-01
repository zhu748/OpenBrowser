import {useCallback,useEffect,useRef,useState} from 'react';
import type {Version} from './catalog';
import {hasInstall,isActive,parseInstallStatus,parseInventory,type KernelBinding,type InstalledKernel,type InstallStatus} from './kernelInstall';

type Inventory={rows?:InstalledKernel[];pending:boolean;failed:boolean};
type Job={status?:InstallStatus;version?:Version;beginning:boolean;cancelPending:boolean;warning:'begin'|'monitor'|'cancel'|null};
const emptyJob:Job={beginning:false,cancelPending:false,warning:null};
const generationKey=(version:Version)=>version.kernel+":"+version.asset.sha256;

export function useKernelInstall(binding:KernelBinding|undefined) {
  const [inventory,setInventory]=useState<Inventory>({pending:false,failed:false});
  const [job,setJob]=useState<Job>(emptyJob);
  const unresolved=useRef(new Set<string>());
  const inventoryFlight=useRef<{binding:KernelBinding;promise:Promise<InstalledKernel[]>}|null>(null);
  const jobRef=useRef<Job>(emptyJob),active=useRef(false),inventoryTicket=useRef(0),jobTicket=useRef(0),mounted=useRef(false);
  const publish=useCallback((next:Job)=>{jobRef.current=next;if(mounted.current)setJob(next)},[]);
  const inventoryAvailable=typeof binding?.ListInstalledKernels==='function';
  const installerAvailable=hasInstall(binding);
  const refreshInventory=useCallback(async(forceFresh=false)=>{
    if(!mounted.current)return;
    const ticket=++inventoryTicket.current;
    if(!binding?.ListInstalledKernels){setInventory({pending:false,failed:false});return;}
    setInventory(old=>({...old,pending:true,failed:false}));
    // React StrictMode remounts effects. Reuse its in-flight verification.
    // Terminal jobs instead force a fresh read of the newly published inventory.
    let flight=inventoryFlight.current;
    if(forceFresh||flight?.binding!==binding){
      const promise=Promise.resolve().then(async()=>parseInventory(await binding.ListInstalledKernels!()));
      flight={binding,promise};inventoryFlight.current=flight;
    }
    try {
      const rows=await flight.promise;
      if(mounted.current&&inventoryTicket.current===ticket)setInventory({rows,pending:false,failed:false});
    } catch {if(mounted.current&&inventoryTicket.current===ticket)setInventory(old=>({...old,pending:false,failed:true}));}
    finally {if(inventoryFlight.current===flight)inventoryFlight.current=null;}
  },[binding]);
  useEffect(()=>{
    mounted.current=true;
    setInventory({pending:false,failed:false});
    void refreshInventory();
    return()=>{mounted.current=false;++inventoryTicket.current;};
  },[refreshInventory]);

  const accept=useCallback((status:InstallStatus,version:Version)=>{
    if(status.state==='published_unconfirmed'||status.state==='publication_unconfirmed')unresolved.current.add(generationKey(version));
    publish({status,version,beginning:false,cancelPending:false,warning:null});
    if(!isActive(status)){active.current=false;void refreshInventory(true);}
  },[publish,refreshInventory]);
  const begin=useCallback(async(version:Version,acceptPrerelease:boolean)=>{
    if(!hasInstall(binding)||active.current||unresolved.current.has(generationKey(version))||unresolved.current.size>=64||version.prerelease&&!acceptPrerelease)return;
    active.current=true; const ticket=++jobTicket.current;
    publish({version,beginning:true,cancelPending:false,warning:null});
    try {
      const raw=await binding.BeginKernelInstall(version.kernel,version.tag,version.asset.sha256,acceptPrerelease);
      if(ticket!==jobTicket.current)return;
      accept(parseInstallStatus(raw,version),version);
    } catch {
      if(ticket!==jobTicket.current)return;
      // Do not retry transport errors. Begin may have been accepted but its response lost.
      unresolved.current.add(generationKey(version));
      active.current=false;publish({version,beginning:false,cancelPending:false,warning:'begin'});
      void refreshInventory(true);
    }
  },[binding,accept,publish,refreshInventory]);
  const cancel=useCallback(async()=>{
    const current=jobRef.current,status=current.status,version=current.version;
    if(!hasInstall(binding)||!status||!version||!isActive(status)||status.state==='cancelling'||current.cancelPending)return;
    const ticket=++jobTicket.current;
    publish({...current,cancelPending:true,warning:null});
    try {
      const raw=await binding.CancelKernelInstall(status.id);
      if(ticket===jobTicket.current)accept(parseInstallStatus(raw,status),version);
    } catch {
      if(ticket===jobTicket.current)publish({...jobRef.current,cancelPending:false,warning:'cancel'});
    }
  },[binding,accept,publish]);
  // No overlapping poll calls. Cancel invalidates any poll already in flight.
  useEffect(()=>{
    const current=jobRef.current;
    if(!hasInstall(binding)||!current.status||!current.version||!isActive(current.status)||current.cancelPending)return;
    const version=current.version,initial=current.status,id=initial.id;
    let stopped=false,timer:ReturnType<typeof setTimeout>|undefined;
    const poll=async()=>{
      if(stopped||jobRef.current.cancelPending||jobRef.current.status?.id!==id||!isActive(jobRef.current.status))return;
      const ticket=jobTicket.current;
      try {
        const raw=await binding.GetKernelInstallStatus(id);
        if(stopped||ticket!==jobTicket.current)return;
        const status=parseInstallStatus(raw,initial);
        accept(status,version);
        if(!isActive(status))return;
      } catch {
        if(stopped||ticket!==jobTicket.current)return;
        // Preserve the last known job ID; an unknown status is not a terminal failure.
        publish({...jobRef.current,warning:'monitor'});
      }
      if(!stopped&&ticket===jobTicket.current)timer=setTimeout(()=>void poll(),850);
    };
    timer=setTimeout(()=>void poll(),300);
    return()=>{stopped=true;clearTimeout(timer);};
    // Re-enter on a new task or cancel state, not on every progress increment.
  },[binding,job.status?.id,job.status?isActive(job.status):false,job.cancelPending,accept,publish]);
  return {inventory,inventoryAvailable,installerAvailable,refreshInventory,job,begin,cancel,
    occupied:job.beginning||isActive(job.status),isUnresolved:(v:Version|undefined)=>!!v&&(unresolved.current.has(generationKey(v))||unresolved.current.size>=64)};
}
