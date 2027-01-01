import type {Profile} from './data';
import type {ProcessController} from './usePreviewProcesses';
import type {ProcessLabels} from './processLabels';
export function ProcessActionCell({row,controller,t,locked,profileReady,refreshProfiles}:{row:Profile;controller:ProcessController;t:ProcessLabels;locked:boolean;profileReady:boolean;refreshProfiles:()=>void}){
  const observed=controller.rows.get(row.id),unknown=controller.uncertain.get(row.id);
  const pending=controller.pending?.id===row.id?controller.pending.action:null;
  const marker=controller.recoveries.get(row.id);
  const recovery=marker==='required'||observed?.cleanupUnconfirmed===true||unknown?.action==='recovery';
  const markerUnknown=marker==='unknown'||controller.recoveryPhase==='error'||controller.recoveryPhase==='loading';
  const state=observed?.state,stop=state==='running';
  const actionLocked=locked||Boolean(controller.pending)||!controller.enabled||controller.phase!=='ready'||!!unknown||recovery||markerUnknown||state==='stopping'||(!stop&&!profileReady);
  const stateLabel=state?t[state]:controller.enabled?controller.phase==='ready'?t.notObserved:controller.phase==='error'?t.readFailed:t.loading:t.unavailable;
  const uncertainty=recovery?t.recovery:markerUnknown?t.markerUnknown:unknown?(unknown.action==='start'?t.uncertainStart:unknown.action==='stop'?t.uncertainStop:t.uncertainObserve):null;
  const terminal=state==='failed'||state==='exited';
  return <div className="ob-rec-process">
    <button className="ob-rec-btn" disabled={actionLocked} title={uncertainty??(controller.phase==='error'?t.readFailed:undefined)}
      onClick={()=>void controller.act(row,stop?'stop':'start',refreshProfiles)}>{pending==='start'?t.starting:pending==='stop'?t.stopRequested:state==='stopping'?t.stopping:stop?t.stop:t.start}</button>
    {(controller.enabled||controller.recoveryPhase!=='unavailable')&&<small className={'ob-rec-process-status'+(uncertainty||state==='failed'?' ob-rec-process-warning':'')} aria-live="polite">
      {uncertainty??stateLabel}{!uncertainty&&observed&&(terminal?' · '+t.exit+': '+observed.exitCode:' · '+t.pid+': '+observed.pid)}
    </small>}
  </div>;
}
