import type {ResolvedLocale} from '../appearance/model';
import type {LocalAPIController} from './useLocalAPI';
import {localAPILabels} from './labels';

export const redactedRequest='GET /preview/v1/status HTTP/1.1\nHost: 127.0.0.1:<port>\nAuthorization: Bearer <token>';
function DocIcon(){return <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M9 13h6M9 17h4"/></svg>}
function ResetIcon(){return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.3-5.7M20 3v6h-6"/></svg>}
function ChevronDownIcon(){return <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>}
export function LocalAPISettings({controller,locale}:{controller:LocalAPIController;locale:ResolvedLocale}){
  const t=localAPILabels(locale),phase=controller.phase,status=controller.status;
  const isReady=phase==='ready',enabled=isReady&&status?.enabled===true,off=isReady&&status?.enabled===false;
  const state=enabled?t.enabled:off?t.disabled:phase==='ready'?t.unknown:t[phase];
  const canRefresh=phase==='ready'||phase==='unknown';
  const warning=controller.warning?t[controller.warning]:null;
  const port=enabled&&status?.address?.includes(':')?status.address.split(':').pop():'—';
  const routes:[string,string][]=[
    ['GET /preview/v1/status',t.routeStatus],['GET /preview/v1/profiles',t.routeProfiles],
    ['GET /preview/v1/groups',t.routeGroups],['GET /preview/v1/processes',t.routeProcesses],
    ['POST/GET/PUT /preview/v1/profiles/{id}/…',t.routeActions],
    ['GET /preview/v1/automation/tasks · POST …/run',t.routeAutomation],
    ['GET /preview/v1/sync/status · POST /mcp',t.routeMCP]
  ];
  const mcpSnippet=enabled&&status?.address
    ? `{\n  "mcpServers": {\n    "openbrowser": {\n      "enabled": true,\n      "url": "http://${status.address}/mcp",\n      "headers": {\n        "Authorization": "Bearer <token>"\n      }\n    }\n  }\n}`
    : `{\n  "mcpServers": {\n    "openbrowser": {\n      "enabled": false,\n      "url": "http://127.0.0.1:<port>/mcp"\n    }\n  }\n}`;
  return <section className="ob-localapi" aria-labelledby="ob-localapi-title">
    <header className="ob-la-header"><h1 id="ob-localapi-title">{t.pageTitle}</h1>
      <button type="button" className="ob-la-btn" disabled={!canRefresh} onClick={()=>void controller.refresh()}>{t.refresh}</button>
    </header>
    <div className="ob-la-body">
      <div className="ob-la-section">
        <div className="ob-la-section-head">
          <h2>{t.settingsTitle}</h2>
          <p className="ob-la-description">{t.intro}</p>
        </div>
        <div className="ob-la-controls">
          <div className="ob-la-row">
            <div className="ob-la-row-top">
              <span className="ob-la-row-label">{t.state}<span role="status" data-localapi-phase={phase} className={'ob-la-state'+(enabled?' is-enabled':'')}>{state}</span></span>
              <div className="ob-la-switch-group">
                <button type="button" role="switch" aria-label={t.state} aria-checked={enabled} className={'ob-la-switch'+(enabled?' is-on':'')} disabled={!off&&!enabled} onClick={()=>{if(off)void controller.enable();else if(enabled)void controller.disable()}}><span className="ob-la-switch-thumb"/></button>
                <button type="button" className="ob-la-btn ob-la-primary" disabled={!off} onClick={()=>void controller.enable()}>{phase==='enabling'?t.enabling:t.enable}</button>
                <button type="button" className="ob-la-btn" disabled={!enabled&&phase!=='unknown'} onClick={()=>void controller.disable()}>{phase==='disabling'?t.disabling:phase==='unknown'?t.disableUnknown:t.disable}</button>
              </div>
            </div>
            {warning&&<p className="ob-la-warning" role="alert">{warning}</p>}
          </div>
          <div className="ob-la-row">
            <div className="ob-la-row-top">
              <span className="ob-la-row-label">{t.keyLabel}</span>
              <button type="button" className="ob-la-btn" disabled={!controller.canReset} title={controller.canReset?t.resetKey:t.limits} onClick={()=>void controller.resetToken()}><ResetIcon/>{t.resetKey}</button>
            </div>
            <div className="ob-la-keybox">
              {enabled&&controller.token?<>
                <code className="ob-la-secret" data-localapi-token>{controller.token}</code>
                <p>* {t.tokenNotice}</p>
                <div className="ob-la-key-actions"><button type="button" className="ob-la-btn" onClick={controller.dismissToken}>{t.hideToken}</button></div>
              </>:enabled?<>
                <p className="ob-la-no-token">{t.tokenUnavailable}</p>
                <p>* {t.tokenNotice}</p>
              </>:<>
                <p>* {t.tokenOffHint}</p>
              </>}
            </div>
          </div>
          <div className="ob-la-row">
            <div className="ob-la-row-top">
              <span className="ob-la-row-label">{t.address}</span>
              <div className="ob-la-port-pill"><span className="ob-la-port-host">{t.loopback}</span><span className="ob-la-port-sep">:</span><span>{enabled&&status?.address?status.address.replace(/^127\.0\.0\.1:/,''):port}</span></div>
            </div>
          </div>
          <div className="ob-la-row">
            <div className="ob-la-row-top">
              <span className="ob-la-row-label-stack"><span className="ob-la-row-label">{t.lanLabel}</span><small>{t.lanDesc}</small></span>
              <button type="button" role="switch" aria-label={t.lanLabel} aria-checked={false} className="ob-la-switch" disabled title={t.limits}><span className="ob-la-switch-thumb"/></button>
            </div>
          </div>
          <div className="ob-la-row">
            <span className="ob-la-row-label">{t.docLabel}</span>
            <details className="ob-la-disclosure">
              <summary><span className="ob-la-disclosure-title"><DocIcon/>{t.docLabel}</span><span aria-hidden="true">↗</span></summary>
              <div className="ob-la-disclosure-body">
                <dl className="ob-la-routes">{routes.map(([label,description])=><div key={label}><dt><code>{label}</code></dt><dd>{description}</dd></div>)}</dl>
                <p className="ob-la-pagination">{t.pagination}</p>
                <p className="ob-la-limits">{t.limits}</p>
              </div>
            </details>
          </div>
          <div className="ob-la-row">
            <span className="ob-la-row-label">{t.sampleTitle}</span>
            <details className="ob-la-disclosure">
              <summary><span>{t.sampleCard}</span><ChevronDownIcon/></summary>
              <div className="ob-la-disclosure-body">
                <p className="ob-la-description">{t.sampleNote}</p>
                <pre data-localapi-example><code>{redactedRequest}</code></pre>
              </div>
            </details>
          </div>
        </div>
      </div>
      <hr className="ob-la-divider"/>
      <div className="ob-la-section">
        <div className="ob-la-section-head">
          <h2>{t.mcpTitle}</h2>
          <p className="ob-la-description">{t.mcpDesc}</p>
          <p className="ob-la-mcp-note">{t.mcpHint}</p>
        </div>
        <div className="ob-la-mcp-block">
          <div><h3>{t.mcpEnvTitle}</h3><p className="ob-la-description">{t.mcpEnvDesc}</p></div>
          <div><h3>{t.mcpInstallTitle}</h3><p className="ob-la-description">{t.mcpInstallDesc}</p></div>
          <pre className="ob-la-mcp-json"><code>{mcpSnippet}</code></pre>
        </div>
      </div>
    </div>
  </section>;
}
