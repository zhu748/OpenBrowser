/** OpenBrowser-owned high-fidelity empty-state table preview matching the
 * legacy workbench proportions in both light and dark themes (no vendor copy). */
export function EmptyProfileIllustration({title,description,createLabel,canCreate,onCreate}:{
  title:string;description:string;createLabel:string;canCreate:boolean;onCreate:()=>void;
}){
  const rows=[
    {id:'UID-16',os:'win',b1:'#ef4444',b2:'#3b82f6',action:'View',open:false},
    {id:'UID-15',os:'win',b1:'#22c55e',b2:'#3b82f6',action:'Open',open:true},
    {id:'UID-14',os:'win',b1:'#ef4444',b2:'#22c55e',action:'Open',open:true},
    {id:'UID-13',os:'mac',b1:'#f59e0b',b2:'#6366f1',action:'View',open:false},
    {id:'UID-12',os:'apple',b1:'#94a3b8',b2:'',action:'Open',open:true},
  ];
  return <div className="ob-rec-profile-empty">
    <div className="ob-rec-empty-card">
      <div className="ob-rec-empty-copy">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18m-14-2h.1m3 0h.1"/></svg>
        <h2>{title}</h2><p>{description}</p>
        <button className="ob-rec-btn ob-rec-empty-create" type="button" disabled={!canCreate} onClick={onCreate}>
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 9v6m-3-3h6"/></svg>{createLabel}
        </button>
      </div>
      <div className="ob-rec-empty-diagram" aria-hidden="true">
        <div className="ob-art-frame">
          <div className="ob-art-tabs">
            <span className="is-active">All Profiles</span><span>Faved</span><span>Opened</span><span>Transferring</span><span>Trash</span>
          </div>
          <div className="ob-art-toolbar">
            <span className="ob-art-search">Search ...</span>
            <span className="ob-art-filter">≡ Add filter</span>
          </div>
          <div className="ob-art-head">
            <i/><span>ID ↕</span><span className="ob-art-col-name">Profile Name ↕</span><span>Open/View</span>
          </div>
          {rows.map(r=><div className="ob-art-row" key={r.id}>
            <i/>
            <span className="ob-art-uid">{r.id}</span>
            <span className="ob-art-badges">
              <b className={'ob-art-os is-'+r.os}>{r.os==='mac'?'mac':r.os==='apple'?'':'⊞'}</b>
              <u style={{background:r.b1}}/>
              {r.b2?<u style={{background:r.b2}}/>:<span className="ob-art-plus">+</span>}
            </span>
            <span className="ob-art-name">Untitled Profile</span>
            <span className={'ob-art-btn'+(r.open?' is-open':'')}>{r.action}</span>
          </div>)}
        </div>
      </div>
    </div>
  </div>;
}
