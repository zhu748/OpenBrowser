import type {ResolvedLocale} from '../appearance/model';
import type {LocalAPIController} from './useLocalAPI';
import {localAPILabels} from './labels';

export const redactedRequest='GET /preview/v1/status HTTP/1.1\nHost: 127.0.0.1:<port>\nAuthorization: Bearer <token>';
export function LocalAPISettings({controller,locale}:{controller:LocalAPIController;locale:ResolvedLocale}){
  const t=localAPILabels(locale),phase=controller.phase,status=controller.status;
  const isReady=phase==='ready',enabled=isReady&&status?.enabled===true,off=isReady&&status?.enabled===false;
  const state=enabled?t.enabled:off?t.disabled:phase==='ready'?t.unknown:t[phase];
  const canRefresh=phase==='ready'||phase==='unknown';
  const warning=controller.warning?t[controller.warning]:null;
  const routes:[string,string][]=[
    ['GET /preview/v1/status',t.routeStatus],['GET /preview/v1/profiles',t.routeProfiles],
    ['GET /preview/v1/groups',t.routeGroups],['GET /preview/v1/processes',t.routeProcesses],
    ['POST/GET/PUT /preview/v1/profiles/{id}/…',t.routeActions]
  ];
  return <section className="ob-localapi" aria-labelledby="ob-localapi-title">
    <header className="ob-la-header"><h1 id="ob-localapi-title">{t.title}</h1>
      <button type="button" className="ob-la-btn" disabled={!canRefresh} onClick={()=>void controller.refresh()}>{t.refresh}</button>
    </header>
    <p className="ob-la-description">{t.intro}</p>
    <div className="ob-la-card">
      <dl className="ob-la-facts">
        <dt>{t.state}</dt><dd role="status" data-localapi-phase={phase} className={'ob-la-state'+(enabled?' is-enabled':'')}>{state}</dd>
        <dt>{t.address}</dt><dd>{enabled&&status?.enabled?<code>{status.address}</code>:'—'}</dd>
        <dt>{t.access}</dt><dd>{t.loopback}</dd>
      </dl>
      {warning&&<p className="ob-la-warning" role="alert">{warning}</p>}
      <div className="ob-la-actions">
        <button type="button" className="ob-la-btn ob-la-primary" disabled={!off} onClick={()=>void controller.enable()}>{phase==='enabling'?t.enabling:t.enable}</button>
        <button type="button" className="ob-la-btn" disabled={!enabled&&phase!=='unknown'} onClick={()=>void controller.disable()}>{phase==='disabling'?t.disabling:phase==='unknown'?t.disableUnknown:t.disable}</button>
      </div>
      {enabled&&controller.token?<div className="ob-la-token" aria-labelledby="ob-la-token-title">
        <h2 id="ob-la-token-title">{t.tokenTitle}</h2>
        {/* Deliberately absent from URLs, attributes, live regions, and request examples. */}
        <code className="ob-la-secret" data-localapi-token>{controller.token}</code>
        <p>{t.tokenNotice}</p><button type="button" className="ob-la-btn" onClick={controller.dismissToken}>{t.hideToken}</button>
      </div>:enabled&&<p className="ob-la-description ob-la-no-token">{t.tokenUnavailable}</p>}
    </div>
    <div className="ob-la-card">
      <h2>{t.sampleTitle}</h2><p className="ob-la-description">{t.sampleNote}</p>
      <pre data-localapi-example><code>{redactedRequest}</code></pre>
    </div>
    <div className="ob-la-card">
      <h2>{t.routesTitle}</h2>
      <dl className="ob-la-routes">{routes.map(([label,description])=><div key={label}><dt><code>{label}</code></dt><dd>{description}</dd></div>)}</dl>
      <p className="ob-la-description ob-la-pagination">{t.pagination}</p>
    </div>
    <div className="ob-la-card">
      <h2>{t.limitsTitle}</h2><p className="ob-la-description ob-la-limits">{t.limits}</p>
    </div>
  </section>;
}
