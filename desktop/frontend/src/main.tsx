import { createRoot } from 'react-dom/client';
import { StrictMode, useState } from 'react';
import css from '../../../Browserapp/frontend/src/kernels/kernels.css?inline';
import type { CatalogBinding } from './catalog';
import { ListKernelVersions, ListInstalledKernels, BeginKernelInstall, GetKernelInstallStatus, CancelKernelInstall, ListProfiles, ListGroups } from '../wailsjs/go/main/App';
import { strings } from './strings';
import { KernelPage } from './KernelPage';
import { ProfileGroupPage } from './profiles/ProfileGroupPage';
import type { ProfileBinding } from './profiles/data';
import profileCss from './profiles/profiles.css?inline';

declare global { interface Window { go?:{main?:{App?:Partial<CatalogBinding & ProfileBinding & { ListInstalledKernels:typeof ListInstalledKernels; BeginKernelInstall:typeof BeginKernelInstall; GetKernelInstallStatus:typeof GetKernelInstallStatus; CancelKernelInstall:typeof CancelKernelInstall; }>}} } }
const host = document.getElementById('app')!;
const shadow = host.shadowRoot ?? host.attachShadow({mode:'open'});
const style = document.createElement('style');
// WebKitGTK does not implement :host-context consistently; the desktop host itself carries data-theme.
style.textContent = css.replaceAll(':host-context([data-theme="dark"])',':host([data-theme="dark"])') + profileCss + `
.preview-root{display:flex;flex-direction:column;width:100%;height:100%;min-width:0;overflow:auto}.preview-nav{display:flex;align-items:center;gap:8px;padding:8px 16px;border-bottom:1px solid #dce6ee;background:#f5f8fa;font:13px system-ui;color:#334155}.preview-nav button{padding:6px 12px;border:1px solid #dce6ee;border-radius:6px;background:white;color:#334155;cursor:pointer}.preview-nav button[aria-pressed=true]{border-color:#11a3fd;color:#0879ba}.preview-panel{min-height:0;flex:1;overflow:auto}.preview-panel[hidden]{display:none!important}:host([data-theme=dark]) .preview-nav{background:#262b30;color:#ddd;border-color:#424950}:host([data-theme=dark]) .preview-nav button{background:#31363d;color:#ddd;border-color:#424950}:host([data-theme=dark]) .preview-nav button[aria-pressed=true]{border-color:#11a3fd}
`; 
const mount = document.createElement('div');
mount.className = 'preview-root';
shadow.append(style,mount);
const media = matchMedia('(prefers-color-scheme: dark)');
const setTheme = () => { host.dataset.theme=media.matches?'dark':'light'; };
setTheme();
media.addEventListener('change',setTheme);
const [lang,t] = strings(navigator.language);
document.documentElement.lang=lang;
const root=createRoot(mount);
const native=window.go?.main?.App;
const binding = typeof native?.ListKernelVersions === 'function' ? {
  ListKernelVersions,
  ...(typeof native.ListInstalledKernels==='function'&&typeof native.BeginKernelInstall==='function'&&typeof native.GetKernelInstallStatus==='function'&&typeof native.CancelKernelInstall==='function' ? {ListInstalledKernels,BeginKernelInstall,GetKernelInstallStatus,CancelKernelInstall}:{}),
} : undefined;
const profileBinding:ProfileBinding|undefined=typeof native?.ListProfiles==='function'&&typeof native?.ListGroups==='function'?{ListProfiles,ListGroups}:undefined;
const navText=lang==='en'?['Migration preview','Kernels','Profiles','Groups']:lang==='ru'?['Предпросмотр миграции','Ядра','Профили','Группы']:['迁移预览','内核管理','环境管理','分组管理'];
function Preview(){
  const [section,setSection]=useState<'kernels'|'profiles'|'groups'>('kernels');
  return <><nav className="preview-nav" aria-label={navText[0]}><span>{navText[0]}</span>{(['kernels','profiles','groups'] as const).map((x,i)=><button key={x} aria-pressed={section===x} onClick={()=>setSection(x)}>{navText[i+1]}</button>)}</nav>
    <div className="source-page-root preview-panel" hidden={section!=='kernels'}><KernelPage binding={binding} t={t}/></div>
    {section!=='kernels'&&<div className="preview-panel"><ProfileGroupPage section={section} binding={profileBinding} locale={lang}/></div>}
  </>;
}
root.render(<StrictMode><Preview/></StrictMode>);
if(import.meta.hot) import.meta.hot.dispose(()=>{media.removeEventListener('change',setTheme);root.unmount();shadow.replaceChildren();});
