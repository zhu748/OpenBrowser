import { createRoot } from 'react-dom/client';
import { StrictMode, useEffect, useRef, useState } from 'react';
import css from '../../../Browserapp/frontend/src/kernels/kernels.css?inline';
import kernelPreviewCss from './kernel-preview.css?inline';
import type { CatalogBinding } from './catalog';
import { ListKernelVersions, ListInstalledKernels, GetKernelCacheStats, GetPreviewKernelCapabilities, GetPreviewKernelReferences, CheckKernelUpdates, ClearPreviewKernelCache, RemovePreviewKernel, SelectLocalKernelExecutable, CheckClientUpdate, ClearPreviewProfileCache, ListProfiles, ListGroups, GetPreviewProfileSnapshot, ListArchivedPreviewProfiles, ArchivePreviewProfile, RestoreArchivedPreviewProfile, PurgeArchivedPreviewProfile, CreatePreviewGroup, RenamePreviewGroup, DeleteEmptyPreviewGroup, CreatePreviewProfile, CreatePreviewProfilesBatch, DuplicatePreviewProfile, ExportPreviewProfileConfig, ImportPreviewProfileConfig, RenamePreviewProfile, SetPreviewProfileFavorite, SetPreviewProfileTags, SetPreviewProfileRemark, SetPreviewProfileOpenBlankPage, GetKernelFingerprintCapabilities, RandomizePreviewProfileFingerprint, SetPreviewProfileFingerprint, SetPreviewProfileProxy, SetPreviewProfileExtensions, ExportPreviewProfileCookies, ImportPreviewProfileCookies, ListPreviewProfileTabs, OpenPreviewProfileTab, ClosePreviewProfileTab, StartPreviewProfile, StopPreviewProfile, ListPreviewProcesses, ListPreviewRecoveries, GetPreviewSettings, UpdatePreviewSettings, ListPreviewBackups, CreatePreviewProfileBackup, VerifyPreviewProfileBackup, UpdatePreviewProfileKernel, StagePreviewProfileRollback, ApplyPreviewProfileRollback, EnablePreviewLocalAPI, GetPreviewLocalAPIStatus, DisablePreviewLocalAPI, ResetPreviewLocalAPIToken, ListPreviewProxies, CreatePreviewProxy, UpdatePreviewProxy, DeletePreviewProxy, CheckPreviewProxy, ListPreviewExtensions, SelectPreviewExtension, CommitPreviewExtensionImport, CancelPreviewExtensionImport, VerifyPreviewExtension, RemovePreviewExtension, CheckPreviewMetadataSQLite, SelectPreviewMigrationPlan, SelectPreviewMigrationGroupStage, ApplyPreviewMigrationGroupStage, CancelPreviewMigrationGroupStage, InspectPreviewMigrationProfile, ReviewPreviewMigrationProfile, ApplyPreviewMigrationProfile, CancelPreviewMigrationProfile, ListPreviewAccounts, CreatePreviewAccount, UpdatePreviewAccount, DeletePreviewAccount, ListPreviewTemplates, GetPreviewTemplate, CreatePreviewTemplate, UpdatePreviewTemplate, DeletePreviewTemplate, ExportPreviewTemplateJSON, ImportPreviewTemplateJSON } from '../wailsjs/go/main/App';
import { strings } from './strings';
import { KernelPage } from './KernelPage';
import { ProfileGroupPage } from './profiles/ProfileGroupPage';
import type { ProfileBinding } from './profiles/data';
import profileCss from './profiles/profiles.css?inline';
import appearanceCss from './appearance/appearance.css?inline';
import { useAppearance, type AppearanceBinding } from './appearance/useAppearance';
import { AppearanceSettings } from './appearance/AppearanceSettings';
import shellCss from './shell/shell.css?inline';
import { WorkbenchShell, type ShellNotification, type ShellSection, type ShellStats } from './shell/WorkbenchShell';
import localAPICss from './localapi/localapi.css?inline';
import { useLocalAPI, type LocalAPIBinding } from './localapi/useLocalAPI';
import { LocalAPISettings } from './localapi/LocalAPISettings';
import { ProxyPage } from './proxies/ProxyPage';
import type { ProxyBinding } from './proxies/data';
import proxyCss from './proxies/proxies.css?inline';
import { ExtensionPage, type ExtensionProfileAssignBinding } from './extensions/ExtensionPage';
import type { ExtensionBinding } from './extensions/data';
import extensionCss from './extensions/extensions.css?inline';
import { MigrationPage } from './migration/MigrationPage';
import type { MigrationBinding } from './migration/model';
import migrationCss from './migration/migration.css?inline';
import { AccountPage } from './accounts/AccountPage';
import type { AccountBinding } from './accounts/data';
import accountCss from './accounts/accounts.css?inline';
import { TemplatePage } from './templates/TemplatePage';
import type { TemplateBinding } from './templates/data';
import type {TemplateWindowDraft,TemplateWindowRequest} from './templates/handoff';
import templateCss from './templates/templates.css?inline';
import { SyncPage } from './sync/SyncPage';
import type { SyncBinding } from './sync/data';
import syncCss from './sync/sync.css?inline';
import { AgentConsole } from './automation/AgentConsole';
import type { AutomationBinding, AutomationSubRoute } from './automation/data';
import automationCss from './automation/automation.css?inline';
import type { TransferBinding } from './profiles/TransferPanel';

declare global { interface Window { go?:{main?:{App?:Partial<CatalogBinding & ProfileBinding & AppearanceBinding & LocalAPIBinding & ProxyBinding & ExtensionBinding & MigrationBinding & AccountBinding & TemplateBinding & SyncBinding & AutomationBinding & TransferBinding & { CheckClientUpdate:typeof CheckClientUpdate; ListInstalledKernels:typeof ListInstalledKernels; GetPreviewKernelCapabilities:typeof GetPreviewKernelCapabilities; GetKernelCacheStats:typeof GetKernelCacheStats; GetPreviewKernelReferences:typeof GetPreviewKernelReferences; CheckKernelUpdates:typeof CheckKernelUpdates; ClearPreviewKernelCache:typeof ClearPreviewKernelCache; RemovePreviewKernel:typeof RemovePreviewKernel; SelectLocalKernelExecutable:typeof SelectLocalKernelExecutable; BeginKernelInstall:typeof BeginKernelInstall; GetKernelInstallStatus:typeof GetKernelInstallStatus; CancelKernelInstall:typeof CancelKernelInstall; }>}} } }
import { BeginKernelInstall, GetKernelInstallStatus, CancelKernelInstall } from '../wailsjs/go/main/App';
const host = document.getElementById('app')!;
const shadow = host.shadowRoot ?? host.attachShadow({mode:'open'});
const style = document.createElement('style');
// WebKitGTK does not implement :host-context consistently; the desktop host itself carries data-theme.
style.textContent = css.replaceAll(':host-context([data-theme="dark"])',':host([data-theme="dark"])') + kernelPreviewCss + profileCss + appearanceCss + shellCss + localAPICss + proxyCss + extensionCss + migrationCss + accountCss + templateCss + syncCss + automationCss + `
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
  ...(typeof native.GetPreviewKernelCapabilities==='function'?{GetPreviewKernelCapabilities}:{}),
  ...(typeof native.GetPreviewKernelReferences==='function'&&typeof native.ListInstalledKernels==='function'?{GetPreviewKernelReferences}:{}),
  ...(typeof native.GetKernelCacheStats==='function'&&typeof native.ListInstalledKernels==='function'?{GetKernelCacheStats}:{}),
  ...(typeof native.CheckKernelUpdates==='function'?{CheckKernelUpdates}:{}),
  ...(typeof native.ClearPreviewKernelCache==='function'?{ClearPreviewKernelCache}:{}),
  ...(typeof native.RemovePreviewKernel==='function'?{RemovePreviewKernel}:{}),
  ...(typeof native.SelectLocalKernelExecutable==='function'?{SelectLocalKernelExecutable}:{}),
  ...(typeof native.ListInstalledKernels==='function'?{ListInstalledKernels}:{}),
  ...(typeof native.ListInstalledKernels==='function'&&typeof native.BeginKernelInstall==='function'&&typeof native.GetKernelInstallStatus==='function'&&typeof native.CancelKernelInstall==='function' ? {BeginKernelInstall,GetKernelInstallStatus,CancelKernelInstall}:{}),
} : undefined;
const profileBinding:ProfileBinding|undefined=typeof native?.GetPreviewProfileSnapshot==='function'||(typeof native?.ListProfiles==='function'&&typeof native?.ListGroups==='function')?{
  ...(typeof native?.GetPreviewProfileSnapshot==='function'?{GetPreviewProfileSnapshot}:{}),
  ...(typeof native?.ListProfiles==='function'?{ListProfiles}:{}),
  ...(typeof native?.ListGroups==='function'?{ListGroups}:{}),
  ...(typeof native.CreatePreviewGroup==='function'?{CreatePreviewGroup}:{}),
  ...(typeof native.RenamePreviewGroup==='function'?{RenamePreviewGroup}:{}),
  ...(typeof native.DeleteEmptyPreviewGroup==='function'?{DeleteEmptyPreviewGroup}:{}),
  ...(typeof native.CreatePreviewProfile==='function'?{CreatePreviewProfile}:{}),
  ...(typeof native.CreatePreviewProfilesBatch==='function'?{CreatePreviewProfilesBatch}:{}),
  ...(typeof native.DuplicatePreviewProfile==='function'?{DuplicatePreviewProfile}:{}),
  ...(typeof native.ExportPreviewProfileConfig==='function'?{ExportPreviewProfileConfig}:{}),
  ...(typeof native.ImportPreviewProfileConfig==='function'?{ImportPreviewProfileConfig}:{}),
  ...(typeof native.RenamePreviewProfile==='function'?{RenamePreviewProfile}:{}),
  ...(typeof native.SetPreviewProfileFavorite==='function'?{SetPreviewProfileFavorite}:{}),
  ...(typeof native.SetPreviewProfileTags==='function'&&typeof native.GetPreviewProfileSnapshot==='function'?{SetPreviewProfileTags}:{}),
  ...(typeof native.SetPreviewProfileRemark==='function'?{SetPreviewProfileRemark}:{}),
  ...(typeof native.SetPreviewProfileOpenBlankPage==='function'?{SetPreviewProfileOpenBlankPage}:{}),
  ...(typeof native.GetKernelFingerprintCapabilities==='function'?{GetKernelFingerprintCapabilities}:{}),
  ...(typeof native.RandomizePreviewProfileFingerprint==='function'?{RandomizePreviewProfileFingerprint}:{}),
  ...(typeof native.SetPreviewProfileFingerprint==='function'?{SetPreviewProfileFingerprint}:{}),
  ...(typeof native.SetPreviewProfileProxy==='function'?{SetPreviewProfileProxy}:{}),
  ...(typeof native.SetPreviewProfileExtensions==='function'?{SetPreviewProfileExtensions}:{}),
  ...(typeof native.CheckPreviewProxy==='function'?{CheckPreviewProxy}:{}),
  ...(typeof native.ClearPreviewProfileCache==='function'?{ClearPreviewProfileCache}:{}),
  ...(typeof native.ExportPreviewProfileCookies==='function'?{ExportPreviewProfileCookies}:{}),
  ...(typeof native.ImportPreviewProfileCookies==='function'?{ImportPreviewProfileCookies}:{}),
  ...(typeof native.ListPreviewProfileTabs==='function'?{ListPreviewProfileTabs}:{}),
  ...(typeof native.OpenPreviewProfileTab==='function'?{OpenPreviewProfileTab}:{}),
  ...(typeof native.ClosePreviewProfileTab==='function'?{ClosePreviewProfileTab}:{}),
  ...(typeof native.ListPreviewProxies==='function'?{ListPreviewProxies}:{}),
  ...(typeof native.ListPreviewExtensions==='function'?{ListPreviewExtensions}:{}),
  ...(typeof native.ListArchivedPreviewProfiles==='function'?{ListArchivedPreviewProfiles}:{}),
  ...(typeof native.ArchivePreviewProfile==='function'?{ArchivePreviewProfile}:{}),
  ...(typeof native.RestoreArchivedPreviewProfile==='function'?{RestoreArchivedPreviewProfile}:{}),
  ...(typeof native.PurgeArchivedPreviewProfile==='function'?{PurgeArchivedPreviewProfile}:{}),
  ...(typeof native.ListInstalledKernels==='function'?{ListInstalledKernels}:{}),
  ...(typeof native.StartPreviewProfile==='function'?{StartPreviewProfile}:{}),
  ...(typeof native.StopPreviewProfile==='function'?{StopPreviewProfile}:{}),
  ...(typeof native.ListPreviewProcesses==='function'?{ListPreviewProcesses}:{}),
  ...(typeof native.ListPreviewRecoveries==='function'?{ListPreviewRecoveries}:{}),
  ...(typeof native.ListPreviewBackups==='function'?{ListPreviewBackups}:{}),
  ...(typeof native.CreatePreviewProfileBackup==='function'?{CreatePreviewProfileBackup}:{}),
  ...(typeof native.VerifyPreviewProfileBackup==='function'?{VerifyPreviewProfileBackup}:{}),
  ...(typeof native.UpdatePreviewProfileKernel==='function'?{UpdatePreviewProfileKernel}:{}),
  ...(typeof native.StagePreviewProfileRollback==='function'?{StagePreviewProfileRollback}:{}),
  ...(typeof native.ApplyPreviewProfileRollback==='function'?{ApplyPreviewProfileRollback}:{}),
}:undefined;
const appearanceBinding:AppearanceBinding|undefined=typeof native?.GetPreviewSettings==='function'&&typeof native?.UpdatePreviewSettings==='function'?{GetPreviewSettings,UpdatePreviewSettings}:undefined;
const localAPIBinding:LocalAPIBinding|undefined=typeof native?.EnablePreviewLocalAPI==='function'&&typeof native?.GetPreviewLocalAPIStatus==='function'&&typeof native?.DisablePreviewLocalAPI==='function'?{
  EnablePreviewLocalAPI,
  GetPreviewLocalAPIStatus,
  DisablePreviewLocalAPI,
  ...(typeof native.ResetPreviewLocalAPIToken==='function'?{ResetPreviewLocalAPIToken}:{}),
}:undefined;
const proxyBinding:ProxyBinding|undefined=typeof native?.ListPreviewProxies==='function'?{
  ListPreviewProxies,
  ...(typeof native.CreatePreviewProxy==='function'?{CreatePreviewProxy}:{}),
  ...(typeof native.UpdatePreviewProxy==='function'?{UpdatePreviewProxy}:{}),
  ...(typeof native.DeletePreviewProxy==='function'?{DeletePreviewProxy}:{}),
  ...(typeof native.CheckPreviewProxy==='function'?{CheckPreviewProxy}:{}),
}:undefined;
const extensionBinding:ExtensionBinding|undefined=typeof native?.ListPreviewExtensions==='function'?{
  ListPreviewExtensions,
  ...(typeof native.SelectPreviewExtension==='function'&&typeof native.CommitPreviewExtensionImport==='function'&&typeof native.CancelPreviewExtensionImport==='function'?{SelectPreviewExtension,CommitPreviewExtensionImport,CancelPreviewExtensionImport}:{}),
  ...(typeof native.VerifyPreviewExtension==='function'?{VerifyPreviewExtension}:{}),
  ...(typeof native.RemovePreviewExtension==='function'?{RemovePreviewExtension}:{}),
}:undefined;
const extProfileAssignBinding:ExtensionProfileAssignBinding|undefined=typeof native?.ListProfiles==='function'&&typeof native?.SetPreviewProfileExtensions==='function'?{ListProfiles,SetPreviewProfileExtensions}:undefined;
const migrationBinding:MigrationBinding|undefined=typeof native?.SelectPreviewMigrationPlan==='function'?{
  SelectPreviewMigrationPlan,
  ...(typeof native.CheckPreviewMetadataSQLite==='function'?{CheckPreviewMetadataSQLite}:{}),
  ...(typeof native.SelectPreviewMigrationGroupStage==='function'&&typeof native.ApplyPreviewMigrationGroupStage==='function'&&typeof native.ListGroups==='function'
    ?{SelectPreviewMigrationGroupStage,ApplyPreviewMigrationGroupStage,ListGroups,...(typeof native.CancelPreviewMigrationGroupStage==='function'?{CancelPreviewMigrationGroupStage}:{})}:{}),
  ...(typeof native.InspectPreviewMigrationProfile==='function'&&typeof native.ReviewPreviewMigrationProfile==='function'&&typeof native.ApplyPreviewMigrationProfile==='function'&&typeof native.CancelPreviewMigrationProfile==='function'&&typeof native.ListProfiles==='function'&&typeof native.ListArchivedPreviewProfiles==='function'&&typeof native.ListGroups==='function'&&typeof native.ListInstalledKernels==='function'
    ?{InspectPreviewMigrationProfile,ReviewPreviewMigrationProfile,ApplyPreviewMigrationProfile,CancelPreviewMigrationProfile,ListProfiles,ListArchivedPreviewProfiles,ListGroups,ListInstalledKernels}:{}),
}:undefined;
const accountBinding:AccountBinding|undefined=typeof native?.ListPreviewAccounts==='function'?{
  ListPreviewAccounts,
  ...(typeof native.CreatePreviewAccount==='function'?{CreatePreviewAccount}:{}),
  ...(typeof native.UpdatePreviewAccount==='function'?{UpdatePreviewAccount}:{}),
  ...(typeof native.DeletePreviewAccount==='function'?{DeletePreviewAccount}:{}),
}:undefined;
const templateBinding:TemplateBinding|undefined=typeof native?.ListPreviewTemplates==='function'?{
  ListPreviewTemplates,
  ...(typeof native.GetPreviewTemplate==='function'?{GetPreviewTemplate}:{}),
  ...(typeof native.ListInstalledKernels==='function'?{ListInstalledKernels}:{}),
  ...(typeof native.CreatePreviewTemplate==='function'?{CreatePreviewTemplate}:{}),
  ...(typeof native.UpdatePreviewTemplate==='function'?{UpdatePreviewTemplate}:{}),
  ...(typeof native.DeletePreviewTemplate==='function'&&typeof native.GetPreviewTemplate==='function'?{DeletePreviewTemplate}:{}),
  ...(typeof native.ExportPreviewTemplateJSON==='function'?{ExportPreviewTemplateJSON}:{}),
  ...(typeof native.ImportPreviewTemplateJSON==='function'?{ImportPreviewTemplateJSON}:{}),
}:undefined;
const syncBinding:SyncBinding|undefined=typeof native?.GetWindowSyncStatus==='function'&&typeof native?.StartWindowSync==='function'&&typeof native?.StopWindowSync==='function'?{
  GetWindowSyncStatus:(...args)=>native.GetWindowSyncStatus!(...args),
  SaveWindowSyncPrefs:(...args)=>native.SaveWindowSyncPrefs!(...args),
  StartWindowSync:(...args)=>native.StartWindowSync!(...args),
  StopWindowSync:(...args)=>native.StopWindowSync!(...args),
  WindowSyncOpenSites:(...args)=>native.WindowSyncOpenSites!(...args),
  WindowSyncSendText:(...args)=>native.WindowSyncSendText!(...args),
  WindowSyncReloadAll:(...args)=>native.WindowSyncReloadAll!(...args),
  WindowSyncCloseExtraTabs:(...args)=>native.WindowSyncCloseExtraTabs!(...args),
  ...(typeof native.WindowSyncApplyLayout==='function'?{WindowSyncApplyLayout:(...args)=>native.WindowSyncApplyLayout!(...args)}:{}),
  ...(typeof native.ListProfiles==='function'?{ListProfiles}:{}),
  ...(typeof native.ListPreviewProcesses==='function'?{ListPreviewProcesses}:{}),
}:undefined;
const automationBinding:AutomationBinding|undefined=typeof native?.ListHubTemplates==='function'&&typeof native?.ListAutomationTasks==='function'&&typeof native?.SendAgentMessage==='function'?{
  ListHubTemplates:()=>native.ListHubTemplates!(),
  InstallHubTemplate:(id)=>native.InstallHubTemplate!(id),
  ListAutomationTemplates:()=>native.ListAutomationTemplates!(),
  SaveAutomationTemplate:(tpl)=>native.SaveAutomationTemplate!(tpl),
  DuplicateAutomationTemplate:(id)=>native.DuplicateAutomationTemplate!(id),
  DeleteAutomationTemplate:(id)=>native.DeleteAutomationTemplate!(id),
  ExportAutomationTemplateJSON:(id)=>native.ExportAutomationTemplateJSON!(id),
  ImportAutomationTemplateJSON:(raw)=>native.ImportAutomationTemplateJSON!(raw),
  ListAutomationTasks:()=>native.ListAutomationTasks!(),
  SaveAutomationTask:(task)=>native.SaveAutomationTask!(task),
  DeleteAutomationTask:(id)=>native.DeleteAutomationTask!(id),
  RunAutomationTask:(id)=>native.RunAutomationTask!(id),
  CancelAutomationTask:(id)=>native.CancelAutomationTask!(id),
  ListAutomationRuns:(limit)=>native.ListAutomationRuns!(limit),
  ListAutomationSkills:()=>native.ListAutomationSkills!(),
  SaveAutomationSkill:(name,content)=>native.SaveAutomationSkill!(name,content),
  SetAutomationSkillEnabled:(id,enabled)=>native.SetAutomationSkillEnabled!(id,enabled),
  DeleteAutomationSkill:(id)=>native.DeleteAutomationSkill!(id),
  ImportAutomationSkillZip:(name,base64Zip)=>native.ImportAutomationSkillZip!(name,base64Zip),
  GetAgentConfig:()=>native.GetAgentConfig!(),
  SaveAgentConfig:(mode,baseUrl,model,apiKey,clearKey,autoApprove)=>native.SaveAgentConfig!(mode,baseUrl,model,apiKey,clearKey,autoApprove),
  ListAgentConversations:()=>native.ListAgentConversations!(),
  CreateAgentConversation:(title)=>native.CreateAgentConversation!(title),
  DeleteAgentConversation:(id)=>native.DeleteAgentConversation!(id),
  ListAgentMessages:(cid)=>native.ListAgentMessages!(cid),
  SendAgentMessage:(cid,prompt,pids,skills,note)=>native.SendAgentMessage!(cid,prompt,pids,skills,note),
  ApproveAndRunAgentPlan:(cid,mid,pids)=>native.ApproveAndRunAgentPlan!(cid,mid,pids),
  ...(typeof native.ListProfiles==='function'?{ListProfiles}:{}),
  ...(typeof native.ListPreviewProcesses==='function'?{ListPreviewProcesses}:{}),
}:undefined;
const transferBinding:TransferBinding|undefined=typeof native?.ListTransferJobs==='function'&&typeof native?.ExportProfileTransfer==='function'?{
  ListTransferJobs:()=>native.ListTransferJobs!(),
  ListTransferPackages:()=>native.ListTransferPackages!(),
  ExportProfileTransfer:(pid,pass,inc)=>native.ExportProfileTransfer!(pid,pass,inc),
  InspectTransferPackage:(file,pass)=>native.InspectTransferPackage!(file,pass),
  ImportTransferPackage:(file,pass,name,gid)=>native.ImportTransferPackage!(file,pass,name,gid),
  UploadTransferPackage:(file,b64)=>native.UploadTransferPackage!(file,b64),
  DownloadTransferPackage:(file)=>native.DownloadTransferPackage!(file),
  DeleteTransferJob:(id)=>native.DeleteTransferJob!(id),
}:undefined;
const checkClientUpdate=typeof native?.CheckClientUpdate==='function'?()=>CheckClientUpdate():undefined;
const automationSubRoutes=new Set<string>(['agent','templates','tasks','myTemplates','skills']);
type Section=ShellSection;
function Preview(){
  const appearance=useAppearance(appearanceBinding);
  const [lang,t]=strings(appearance.locale);
  useEffect(()=>{host.dataset.theme=appearance.theme;document.documentElement.dataset.theme=appearance.theme;document.documentElement.classList.toggle('app-dark',appearance.theme==='dark');document.documentElement.lang=lang;},[appearance.theme,lang]);
  const [section,setSection]=useState<Section>('kernels');
  const [refreshTick,setRefreshTick]=useState(0);
  const [notifications,setNotifications]=useState<ShellNotification[]>([]);
  const api=useLocalAPI(localAPIBinding,section==='localapi');
  const [mutationBusy,setMutationBusy]=useState(false);
  const [proxyBusy,setProxyBusy]=useState(false),[extensionBusy,setExtensionBusy]=useState(false),[migrationBusy,setMigrationBusy]=useState(false),[accountBusy,setAccountBusy]=useState(false),[templateBusy,setTemplateBusy]=useState(false);
  const [lastRecordsSection,setLastRecordsSection]=useState<'profiles'|'groups'>('profiles');
  const [visitedAppearance,setVisitedAppearance]=useState(false);
  const [createProfileRequest,setCreateProfileRequest]=useState(0),[showOpenedRequest,setShowOpenedRequest]=useState(0);
  const [templateWindowRequest,setTemplateWindowRequest]=useState<TemplateWindowRequest>(),templateWindowSequence=useRef(0);
  const [stats,setStats]=useState<ShellStats>({});
  useEffect(()=>{
    let cancelled=false;
    const loadAlerts=async()=>{
      const items:ShellNotification[]=[];
      try{
        if(typeof native?.ListPreviewRecoveries==='function'){
          const recs=await ListPreviewRecoveries();
          if(Array.isArray(recs)&&recs.length>0)items.push({id:'rec',level:'warning',text:lang==='en'?`${recs.length} profile recovery marker(s) detected.`:`检测到 ${recs.length} 条窗口异常恢复标记。`});
        }
      }catch{}
      try{
        if(typeof native?.GetWindowSyncStatus==='function'){
          const st=await native.GetWindowSyncStatus();
          if(st?.lastError)items.push({id:'sync-err',level:'error',text:`Sync: ${st.lastError}`});
        }
      }catch{}
      try{
        if(typeof native?.ListAutomationRuns==='function'){
          const runs=await native.ListAutomationRuns(10);
          const failed=Array.isArray(runs)?runs.filter(r=>r.status==='failed').length:0;
          if(failed>0)items.push({id:'rpa-fail',level:'warning',text:lang==='en'?`${failed} recent automation run(s) failed.`:`最近有 ${failed} 次自动化任务失败。`});
        }
      }catch{}
      if(!cancelled)setNotifications(items);
    };
    void loadAlerts();
    const timer=window.setInterval(()=>void loadAlerts(),15000);
    return()=>{cancelled=true;window.clearInterval(timer);};
  },[refreshTick,lang]);
  const recordsActive=section==='profiles'||section==='groups';
  const automationActive=automationSubRoutes.has(section);
  const navigate=(next:Section)=>{if(next!=='profiles')setTemplateWindowRequest(undefined);if(next==='profiles'||next==='groups')setLastRecordsSection(next);if(next==='appearance')setVisitedAppearance(true);setSection(next)};
  const createProfile=profileBinding?.CreatePreviewProfile&&profileBinding.ListInstalledKernels?()=>{navigate('profiles');setCreateProfileRequest(n=>n+1)}:undefined;
  const openTemplateDraft=profileBinding?.CreatePreviewProfile&&profileBinding.ListInstalledKernels&&templateBinding?.GetPreviewTemplate&&templateBinding.ListInstalledKernels?(seed:TemplateWindowDraft)=>{navigate('profiles');setTemplateWindowRequest({sequence:++templateWindowSequence.current,seed});}:undefined;
  const showRunning=profileBinding?.ListPreviewProcesses&&profileBinding.StartPreviewProfile&&profileBinding.StopPreviewProfile?()=>{navigate('profiles');setShowOpenedRequest(n=>n+1)}:undefined;
  return <WorkbenchShell section={section} locale={appearance.locale} theme={appearance.theme} onNavigate={navigate} navigationDisabled={mutationBusy||proxyBusy||extensionBusy||migrationBusy||accountBusy||templateBusy||appearance.phase==='saving'||api.busy} stats={stats} onCreateProfile={createProfile} onShowRunning={showRunning} onRefresh={()=>setRefreshTick(n=>n+1)} onCheckUpdate={checkClientUpdate} notifications={notifications}>
    <div className="source-page-root preview-panel" hidden={section!=='kernels'}><KernelPage key={`k-${refreshTick}`} binding={binding} t={t} pageVisible={section==='kernels'}/></div>
    <div className="preview-panel" hidden={!recordsActive}><ProfileGroupPage active={recordsActive} section={lastRecordsSection} binding={profileBinding} transferBinding={transferBinding} onOpenAutomation={()=>navigate('agent')} locale={lang} onMutationBusyChange={setMutationBusy} createProfileRequest={createProfileRequest} templateWindowRequest={templateWindowRequest} templateBinding={templateBinding} showOpenedRequest={showOpenedRequest} onStats={setStats}/></div>
    {visitedAppearance&&<div className="preview-panel" hidden={section!=='appearance'}><AppearanceSettings controller={appearance} onNavigate={navigate}/></div>}
    {section==='localapi'&&<div className="preview-panel"><LocalAPISettings controller={api} locale={appearance.locale}/></div>}
    {section==='proxies'&&<div className="preview-panel"><ProxyPage key={`p-${refreshTick}`} binding={proxyBinding} locale={lang} onMutationBusyChange={setProxyBusy}/></div>}
    {section==='extensions'&&<div className="preview-panel"><ExtensionPage key={`e-${refreshTick}`} binding={extensionBinding} profileAssignBinding={extProfileAssignBinding} locale={lang} onMutationBusyChange={setExtensionBusy}/></div>}
    {section==='migration'&&<div className="preview-panel"><MigrationPage binding={migrationBinding} locale={lang} onBusyChange={setMigrationBusy}/></div>}
    {section==='accounts'&&<div className="preview-panel"><AccountPage key={`a-${refreshTick}`} binding={accountBinding} locale={lang} onMutationBusyChange={setAccountBusy}/></div>}
    {section==='windowtemplates'&&<div className="preview-panel"><TemplatePage key={`t-${refreshTick}`} binding={templateBinding} locale={lang} onMutationBusyChange={setTemplateBusy} onOpenWindowDraft={openTemplateDraft}/></div>}
    {section==='sync'&&<div className="preview-panel"><SyncPage binding={syncBinding} locale={appearance.locale} active={section==='sync'}/></div>}
    {automationActive&&<div className="preview-panel"><AgentConsole binding={automationBinding} locale={appearance.locale} subRoute={section as AutomationSubRoute} active={automationActive} onNavigateSub={sub=>navigate(sub)} onBackToProfiles={()=>navigate('profiles')}/></div>}
  </WorkbenchShell>;
}
root.render(<StrictMode><Preview/></StrictMode>);
if(import.meta.hot) import.meta.hot.dispose(()=>{root.unmount();shadow.replaceChildren();});
