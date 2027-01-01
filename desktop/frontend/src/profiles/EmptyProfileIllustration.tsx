/** Decorative, original geometric artwork: no live browser rows, accounts,
 * identity details or third-party logos. The only action opens a local draft. */
export function EmptyProfileIllustration({title,description,createLabel,canCreate,onCreate}:{
  title:string;description:string;createLabel:string;canCreate:boolean;onCreate:()=>void;
}){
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
        <svg width="354" height="318" viewBox="0 0 354 318" fill="none" xmlns="http://www.w3.org/2000/svg">
          <rect x="1" y="1" width="352" height="316" rx="9" className="ob-rec-art-bg" stroke="currentColor" strokeOpacity=".2"/>
          <path d="M1 39H353M1 75H353" stroke="currentColor" strokeOpacity=".15"/>
          <rect x="21" y="16" width="60" height="8" rx="3" fill="currentColor" opacity=".36"/>
          {[103,173,241].map(x=><rect key={x} x={x} y="17" width="44" height="6" rx="3" fill="currentColor" opacity=".19"/>)}
          <rect x="21" y="48" width="125" height="17" rx="5" fill="currentColor" opacity=".12"/>
          <path d="M21 74h60" stroke="#11a3fd" strokeWidth="2"/>
          {Array.from({length:6},(_,index)=>{
            const y=85+index*39;return <g key={index} opacity={index===5?.66:1}>
              <rect x="13" y={y} width="328" height="36" rx="4" fill="currentColor" opacity=".045"/>
              <rect x="22" y={y+11} width="12" height="12" rx="2" stroke="currentColor" opacity=".28"/>
              <circle cx="55" cy={y+17} r="7" fill="#11a3fd" opacity={index%2===0?.48:.25}/>
              <rect x="75" y={y+12} width={index%2===0?84:64} height="7" rx="3" fill="currentColor" opacity=".33"/>
              <rect x="179" y={y+12} width="56" height="7" rx="3" fill="currentColor" opacity=".17"/>
              <rect x="279" y={y+8} width="45" height="20" rx="4" stroke="currentColor" opacity=".2"/>
            </g>;
          })}
        </svg>
      </div>
    </div>
  </div>;
}
