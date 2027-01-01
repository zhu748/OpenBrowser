import { createRoot } from 'react-dom/client';
import { StrictMode, useEffect, useState } from 'react';
import css from '../../../Browserapp/frontend/src/kernels/kernels.css?inline';
import type { CatalogBinding } from './catalog';
import { ListKernelVersions, ListInstalledKernels, BeginKernelInstall, GetKernelInstallStatus, CancelKernelInstall, ListProfiles, ListGroups, CreatePreviewGroup, RenamePreviewGroup, CreatePreviewProfile, RenamePreviewProfile, StartPreviewProfile, StopPreviewProfile, ListPreviewProcesses, GetPreviewSettings, UpdatePreviewSettings } from '../wailsjs/go/main/App';
import { strings } from './strings';
import { KernelPage } from './KernelPage';
import { ProfileGroupPage } from './profiles/ProfileGroupPage';
import type { ProfileBinding } from './profiles/data';
import profileCss from './profiles/profiles.css?inline';
import appearanceCss from './appearance/appearance.css?inline';
import { useAppearance, type AppearanceBinding } from './appearance/useAppearance';
import { AppearanceSettings } from './appearance/AppearanceSettings';
import shellCss from './shell/shell.css?inline';
import { WorkbenchShell, type ShellSection, type ShellStats } from './shell/WorkbenchShell';

declare global { interface Window { go?:{main?:{App?:Partial<CatalogBinding & ProfileBinding & AppearanceBinding & { ListInstalledKernels:typeof ListInstalledKernels; BeginKernelInstall:typeof BeginKernelInstall; GetKernelInstallStatus:typeof GetKernelInstallStatus; CancelKernelInstall:typeof CancelKernelInstall; }>}} } }
const host = document.getElementById('app')!;
const shadow = host.shadowRoot ?? host.attachShadow({mode:'open'});
const style = document.createElement('style');
// WebKitGTK does not implement :host-context consistently; the desktop host itself carries data-theme.
style.textContent = css.replaceAll(':host-context([data-theme="dark"])',':host([data-theme="dark"])') + profileCss + appearanceCss + shellCss + `
.preview-root{width:100%;height:100%;min-width:0;min-height:0;overflow:hidden}.preview-panel{min-height:0;flex:1;overflow:auto}.preview-panel[hidden]{display:none!important}
`;

const mount = document.createElement('div');
mount.className = 'preview-root';
shadow.append(style,mount);
// Paint the OS fallback synchronously while the asynchronous persisted settings
// load; the root controller below replaces it with an explicit saved choice.
const [initialLang]=strings(navigator.language);
const initialTheme=typeof matchMedia==='function'&&matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';
host.dataset.theme=initialTheme;document.documentElement.dataset.theme=initialTheme;document.documentElement.classList.toggle('app-dark',initialTheme==='dark');document.documentElement.lang=initialLang;
const root=createRoot(mount);
const native=window.go?.main?.App;
const binding = typeof native?.ListKernelVersions === 'function' ? {
  ListKernelVersions,
  ...(typeof native.ListInstalledKernels==='function'&&typeof native.BeginKernelInstall==='function'&&typeof native.GetKernelInstallStatus==='function'&&typeof native.CancelKernelInstall==='function' ? {ListInstalledKernels,BeginKernelInstall,GetKernelInstallStatus,CancelKernelInstall}:{}),
} : undefined;
const profileBinding:ProfileBinding|undefined=typeof native?.ListProfiles==='function'&&typeof native?.ListGroups==='function'?{ListProfiles,ListGroups,
  ...(typeof native.CreatePreviewGroup==='function'?{CreatePreviewGroup}:{}),
  ...(typeof native.RenamePreviewGroup==='function'?{RenamePreviewGroup}:{}),
  ...(typeof native.CreatePreviewProfile==='function'?{CreatePreviewProfile}:{}),
  ...(typeof native.RenamePreviewProfile==='function'?{RenamePreviewProfile}:{}),
  ...(typeof native.ListInstalledKernels==='function'?{ListInstalledKernels}:{}),
  ...(typeof native.StartPreviewProfile==='function'?{StartPreviewProfile}:{}),
  ...(typeof native.StopPreviewProfile==='function'?{StopPreviewProfile}:{}),
  ...(typeof native.ListPreviewProcesses==='function'?{ListPreviewProcesses}:{}),
}:undefined;
const appearanceBinding:AppearanceBinding|undefined=typeof native?.GetPreviewSettings==='function'&&typeof native?.UpdatePreviewSettings==='function'?{GetPreviewSettings,UpdatePreviewSettings}:undefined;
type Section=ShellSection;
function Preview(){
  const appearance=useAppearance(appearanceBinding);
  const [lang,t]=strings(appearance.locale);
  useEffect(()=>{host.dataset.theme=appearance.theme;document.documentElement.dataset.theme=appearance.theme;document.documentElement.classList.toggle('app-dark',appearance.theme==='dark');document.documentElement.lang=lang;},[appearance.theme,lang]);
  const [section,setSection]=useState<Section>('kernels');
  const [mutationBusy,setMutationBusy]=useState(false);
  const [lastRecordsSection,setLastRecordsSection]=useState<'profiles'|'groups'>('profiles');
  const [visitedRecords,setVisitedRecords]=useState(true);
  const [createProfileRequest,setCreateProfileRequest]=useState(0);
  const [stats,setStats]=useState<ShellStats>({});
  const navigate=(next:Section)=>{if(next==='profiles'||next==='groups'){setVisitedRecords(true);setLastRecordsSection(next)};setSection(next)};
  const createProfile=profileBinding?.CreatePreviewProfile&&profileBinding.ListInstalledKernels?()=>{navigate('profiles');setCreateProfileRequest(n=>n+1)}:undefined;
  return <WorkbenchShell section={section} locale={appearance.locale} theme={appearance.theme} onNavigate={navigate} navigationDisabled={mutationBusy||appearance.phase==='saving'} stats={stats} onCreateProfile={createProfile}>
    <div className="source-page-root preview-panel" hidden={section!=='kernels'}><KernelPage binding={binding} t={t}/></div>
    {visitedRecords&&<div className="preview-panel" hidden={section!=='profiles'&&section!=='groups'}><ProfileGroupPage section={lastRecordsSection} binding={profileBinding} locale={lang} onMutationBusyChange={setMutationBusy} createProfileRequest={createProfileRequest} onStats={setStats}/></div>}
    <div className="preview-panel" hidden={section!=='appearance'}><AppearanceSettings controller={appearance}/></div>
  </WorkbenchShell>;
}
root.render(<StrictMode><Preview/></StrictMode>);
if(import.meta.hot) import.meta.hot.dispose(()=>{root.unmount();shadow.replaceChildren();});
