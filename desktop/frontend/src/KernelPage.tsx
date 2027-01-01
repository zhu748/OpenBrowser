import { useReducer, useRef } from 'react';
import { initial, kernelIDs, readCatalog, reducer, type CatalogBinding, type Kernel } from './catalog';
import type { Strings } from './strings';

export function KernelPage({binding,t}:{binding?:CatalogBinding;t:Strings}) {
  const [m,dispatch] = useReducer(reducer,initial);
  const ticket = useRef(0);
  const busy = m.state==='loading';
  const noHost = typeof binding?.ListKernelVersions !== 'function';
  const refresh = async () => {
    const serial = ++ticket.current;
    dispatch({type:'begin',serial});
    try { const rows = await readCatalog(m.family,binding); dispatch({type:'ok',serial,rows}); }
    catch(e) { dispatch({type:'error',serial,error:e instanceof Error ? e.message : String(e)}); }
  };
  const familyChange = (family:Kernel) => dispatch({type:'family',family,serial:++ticket.current});
  const hint = busy?t.loading:m.state==='ready'?(m.rows.length?t.select:t.none):t.initial;
  const disabled = {disabled:true, title:t.pending};
  return <section className="kernel-page" aria-labelledby="kernel-title">
    <header className="km-header"><div className="km-header-main">
      <div className="km-header-icon" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="4" width="16" height="16" rx="3"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 15h3M1 9h3M1 15h3"/></svg></div>
      <div className="km-header-copy"><h1 id="kernel-title">{t.title}</h1><p className="km-subtitle">{t.subtitle}</p></div></div>
      <div className="km-header-actions"><button className="km-btn km-btn-secondary" {...disabled}><svg className="km-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6"/></svg>{t.refresh}</button><button className="km-btn km-btn-primary" {...disabled}>{t.download}</button></div>
    </header>
    <section className="km-summary-grid" aria-label={t.overview}>
      <article className="km-summary-card km-summary-default"><div className="km-summary-label">{t.primary}</div><div className="km-summary-empty">—</div></article>
      {[t.chrome,t.firefox].map(label=><article className="km-summary-card" key={label}><div className="km-summary-label">{label}</div><div className="km-summary-stat-row"><strong className="km-summary-number">—</strong><span className="km-summary-unit">{t.units}</span></div></article>)}
    </section>
    <section className="km-card km-installed-section" aria-labelledby="installed-title"><div className="km-card-header"><div className="km-card-title-group"><h2 id="installed-title">{t.installed}</h2></div><div className="km-segmented">{[t.all,'Chrome','Firefox'].map((s,i)=><button key={s} className={'km-segment-btn'+(i===0?' is-active':'')} {...disabled}>{s}</button>)}</div></div><div className="km-empty-state km-empty-compact"><p>{t.pending}</p></div></section>
    <div className="km-acquire-grid"><section className="km-card" aria-labelledby="download-title"><div className="km-card-header km-card-header-stack"><h2 id="download-title">{t.download}</h2><p className="km-card-desc">{t.description}</p></div>
      <div className="km-form-body"><div className="km-field-row">
        <div className="km-field km-field-engine"><label className="km-field-label" htmlFor="km-family-select">{t.family}</label><div className="km-select-wrap"><select className="km-select" id="km-family-select" value={m.family} onChange={e=>familyChange(e.target.value as Kernel)}>{kernelIDs.map((id,i)=><option key={id} value={id}>{i===0?'Fingerprint Chromium':'Camoucat'}</option>)}</select></div></div>
        <div className="km-field-action-align"><button className="km-btn km-btn-secondary" disabled={busy||noHost} aria-busy={busy} onClick={refresh}>{busy && <span className="km-btn-spinner" aria-hidden="true"/>}{t.query}</button></div>
      </div><div className="km-field-row"><div className="km-field km-field-version"><label className="km-field-label" htmlFor="km-version-select">{t.target}</label><div className={'km-select-wrap'+(!m.rows.length?' is-empty':'')}>
        <select id="km-version-select" className="km-select" value={m.selected} disabled={!m.rows.length||busy} onChange={e=>dispatch({type:'select',tag:e.target.value})}><option value="" disabled>{m.rows.length?t.select:''}</option>{m.rows.map(v=><option value={v.tag} key={v.tag}>{v.tag} · {v.prerelease?t.pre:t.stable}</option>)}</select>
        {!m.rows.length&&<span className="km-select-placeholder" aria-hidden="true">{hint}</span>}</div></div>
        <div className="km-field-action-align"><button className="km-btn km-btn-primary" {...disabled}>{t.install}</button></div></div>
        {m.state==='ready'&&<p className="km-meta-hint" role="status">{m.rows.length ? t.count+': '+m.rows.length : t.none}</p>}
        {noHost&&<p className="km-inline-alert" role="status">{t.host}</p>}{m.state==='error'&&<p className="km-inline-alert" role="alert">{t.failed}: {m.error}</p>}
      </div></section>
      <section className="km-card" aria-labelledby="local-title"><div className="km-card-header km-card-header-stack"><h2 id="local-title">{t.local}</h2><p className="km-card-desc">{t.localDesc}</p></div><div className="km-form-body"><div className="km-field"><label className="km-field-label" htmlFor="km-custom-path">{t.path}</label><input id="km-custom-path" className="km-input" placeholder={t.placeholder} {...disabled}/></div><div className="km-local-actions"><button className="km-btn km-btn-secondary" {...disabled}>{t.choose}</button><button className="km-btn km-btn-primary" {...disabled}>{t.use}</button></div></div></section>
    </div>
  </section>;
}
