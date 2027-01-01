import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import type {Group,ProfileBinding} from './data';
import {validName} from './data';
import type {Labels} from './labels';
import type {MutationLabels} from './mutationLabels';
import {listVerifiedGenerations,listVerifiedTemplateGeneration,saveDraft,type DraftKind,type Generation,type Outcome} from './mutation';
import type {TemplateBinding} from '../templates/data';
import {templateSeedStillCurrent} from '../templates/handoff';
export function DraftEditor({draft,binding,templateBinding,groups,t,m,onClose,onOutcome,onBusy}:{draft:DraftKind;binding?:ProfileBinding;templateBinding?:TemplateBinding;groups:Group[];t:Labels;m:MutationLabels;onClose:()=>void;onOutcome:(result:Outcome)=>void;onBusy:(busy:boolean)=>void}){
  const [name,setName]=useState(draft.row?.name??'');
  const [groupId,setGroupId]=useState(draft.kind==='profile'?(draft.row?.groupId??draft.initialGroup??''):'');
  const [generations,setGenerations]=useState<Generation[]|undefined>(),[generationKey,setGenerationKey]=useState('');
  const [loading,setLoading]=useState(false),[failed,setFailed]=useState(false),[busy,setBusy]=useState(false),[nameError,setNameError]=useState(false),[templateStale,setTemplateStale]=useState(false);
  const sending=useRef(false),active=useRef(false),request=useRef(0),field=useRef<HTMLInputElement>(null),dialog=useRef<HTMLDivElement>(null);
  const requiresGeneration=draft.kind==='profile'&&!draft.row;
  const templateSeed=draft.kind==='profile'&&!draft.row?draft.templateSeed:undefined;
  const loadGenerations=useCallback(async()=>{
    if(!requiresGeneration)return;
    const ticket=++request.current;setGenerations(undefined);setGenerationKey('');setFailed(false);setLoading(true);
    try{
      const rows=templateSeed?await listVerifiedTemplateGeneration(binding,templateSeed):await listVerifiedGenerations(binding);
      if(active.current&&ticket===request.current){setGenerations(rows);if(templateSeed&&rows.length===1)setGenerationKey(rows[0]?.key??'');}
    }
    catch{if(active.current&&ticket===request.current)setFailed(true);}
    finally{if(active.current&&ticket===request.current)setLoading(false);}
  },[binding,requiresGeneration,templateSeed]);
  useEffect(()=>{
    active.current=true;field.current?.focus();void loadGenerations();
    return()=>{active.current=false;++request.current;};
  },[loadGenerations]);
  const generation=generations?.find(g=>g.key===generationKey);
  const missingGroup=!!groupId&&!groups.some(g=>g.id===groupId);
  const unchanged=!!draft.row&&draft.row.name===name.trim()&&(draft.kind==='group'||draft.row.groupId===groupId);
  const submit=async(e:FormEvent)=>{
    e.preventDefault();
    if(sending.current||templateStale||missingGroup||unchanged||requiresGeneration&&!generation)return;
    if(!validName(name.trim())){setNameError(true);return;}
    sending.current=true;setBusy(true);onBusy(true);
    try{
      if(templateSeed){
        const ticket=request.current,stillCurrent=await templateSeedStillCurrent(templateBinding,templateSeed);
        if(!active.current||ticket!==request.current)return;
        if(!stillCurrent){setTemplateStale(true);return;}
      }
      const result=await saveDraft(binding,draft,{name,groupId,generation});
      if(active.current)onOutcome(result);
    }finally{sending.current=false;onBusy(false);if(active.current)setBusy(false);}
  };
  const title=draft.kind==='group'?(draft.row?m.renameGroup:t.groups+' · '+t.newGroup):(draft.row?m.rename:m.newProfile);
  return <div className="ob-rec-modal-backdrop">
    <div ref={dialog} className="ob-rec-draft" role="dialog" aria-modal="true" aria-labelledby="ob-draft-title" onKeyDown={e=>{
      if(e.key==='Escape'&&!sending.current){e.preventDefault();onClose();return;}
      if(e.key==='Tab'){
        const controls=Array.from(dialog.current?.querySelectorAll<HTMLElement>('input:not(:disabled),select:not(:disabled),button:not(:disabled)')??[]);
        const first=controls[0],last=controls.at(-1);
        if(e.shiftKey&&e.target===first&&last){e.preventDefault();last.focus();}
        else if(!e.shiftKey&&e.target===last&&first){e.preventDefault();first.focus();}
      }
    }}>
      <h2 id="ob-draft-title">{title}</h2><p className="ob-rec-draft-notice">{m.draft} · {m.localOnly}</p>
      {templateSeed&&<p className="ob-rec-draft-notice" role="note">{m.templateDraft}</p>}{templateStale&&<p role="alert">{m.templateStale}</p>}
      <form onSubmit={e=>void submit(e)}>
        <label htmlFor="ob-draft-name">{m.name}</label><input id="ob-draft-name" ref={field} value={name} onChange={e=>{setName(e.target.value);setNameError(false);}} disabled={busy} required aria-invalid={nameError||undefined}/>
        {nameError&&<p role="alert">{m.invalidName}</p>}
        {draft.kind==='profile'&&<>
          <label htmlFor="ob-draft-group">{m.group}</label><select id="ob-draft-group" value={groupId} onChange={e=>setGroupId(e.target.value)} disabled={busy}>
            <option value="">{t.unassigned}</option>{missingGroup&&<option value={groupId} disabled>{m.notFound}</option>}{groups.map(g=><option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          {requiresGeneration&&<>
            <label htmlFor="ob-draft-generation">{m.generation}</label><select id="ob-draft-generation" value={generationKey} onChange={e=>setGenerationKey(e.target.value)} disabled={busy||loading||!!templateSeed||!generations?.length} required>
              <option value="" disabled>{m.chooseGeneration}</option>{generations?.map(g=><option value={g.key} key={g.key}>{g.kernel==='fingerprint-chromium'?'Fingerprint Chromium':'Camoucat'} {g.tag} · {g.sha256.slice(0,12)}</option>)}
            </select>
            {loading&&<p role="status">{m.fetching}</p>}{failed&&<p role="alert">{m.inventoryError}<button type="button" className="ob-rec-btn" onClick={()=>void loadGenerations()}>{m.retry}</button></p>}
            {!loading&&generations?.length===0&&<p role={templateSeed?'alert':'status'}>{templateSeed?m.templateGenerationUnavailable:m.noGeneration}{templateSeed&&<button type="button" className="ob-rec-btn" onClick={()=>void loadGenerations()}>{m.retry}</button>}</p>}
          </>}
        </>}
        <div className="ob-rec-draft-actions"><button type="button" className="ob-rec-btn" disabled={busy} onClick={onClose}>{m.cancel}</button>
          <button type="submit" className="ob-rec-btn ob-rec-primary" disabled={busy||templateStale||missingGroup||unchanged||requiresGeneration&&!generation}>{busy?m.saving:m.save}</button>
        </div>
      </form>
    </div>
  </div>;
}
