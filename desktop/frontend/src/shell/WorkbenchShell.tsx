import {useEffect,useRef,useState,type ReactNode} from 'react';
import logo from '../../../../Browserapp/assets/logo-pixel.png';
import wordmarkLight from '../../../../Browserapp/frontend/workbench/images/openbrowser-wordmark-light.svg';
import wordmarkDark from '../../../../Browserapp/frontend/workbench/images/openbrowser-wordmark-dark.svg';
import {shellLabels,type ShellLocale} from './labels';
import {ShellIcon,type IconName} from './icons';
export type ShellSection='kernels'|'profiles'|'groups'|'appearance'|'localapi'|'proxies'|'extensions'|'migration'|'accounts'|'windowtemplates'|'sync'|'agent'|'templates'|'tasks'|'myTemplates'|'skills';
export type ShellStats={profileCount?:number;runningCount?:number};
export type ShellNotification={id:string;level:'info'|'warning'|'error';text:string};
export type ShellUpdateInfo={current:string;latest?:string;available?:boolean;url?:string;note:string};
export type WorkbenchShellProps={
  section:ShellSection;
  locale:ShellLocale;
  theme:'light'|'dark';
  onNavigate:(section:ShellSection)=>void;
  navigationDisabled?:boolean;
  stats?:ShellStats;
  onCreateProfile?:()=>void;
  onShowRunning?:()=>void;
  onRefresh?:()=>void;
  onCheckUpdate?:()=>Promise<ShellUpdateInfo>;
  notifications?:ShellNotification[];
  children:ReactNode;
};
type Item={title:string;icon:IconName;route?:ShellSection;agent?:boolean};
const count=(value:number|undefined)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value>999?'999+':String(value):'—';
export function WorkbenchShell({section,locale,theme,onNavigate,navigationDisabled=false,stats,onCreateProfile,onShowRunning,onRefresh,onCheckUpdate,notifications=[],children}:WorkbenchShellProps){
  const t=shellLabels(locale);
  const [collapsed,setCollapsed]=useState(false),[automationExpanded,setAutomationExpanded]=useState(true),[menuOpen,setMenuOpen]=useState(false);
  const [headerPanel,setHeaderPanel]=useState<'none'|'location'|'update'|'messages'>('none');
  const [updateState,setUpdateState]=useState<{loading:boolean;info?:ShellUpdateInfo}>({loading:false});
  const menu=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),headerTools=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if(!menuOpen&&headerPanel==='none')return;
    if(menuOpen)menu.current?.querySelector<HTMLButtonElement>('.ob-shell-menu-popover button:not(:disabled)')?.focus();
    const outside=(e:PointerEvent)=>{
      if(menuOpen&&menu.current&&!e.composedPath().includes(menu.current))setMenuOpen(false);
      if(headerPanel!=='none'&&headerTools.current&&!e.composedPath().includes(headerTools.current))setHeaderPanel('none');
    };
    const escape=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();setMenuOpen(false);setHeaderPanel('none');trigger.current?.focus();}};
    document.addEventListener('pointerdown',outside);document.addEventListener('keydown',escape);
    return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',escape);};
  },[menuOpen,headerPanel]);
  useEffect(()=>{if(navigationDisabled){setMenuOpen(false);setHeaderPanel('none');}},[navigationDisabled]);
  const openUpdatePanel=async()=>{
    if(headerPanel==='update'){setHeaderPanel('none');return;}
    setHeaderPanel('update');
    if(!onCheckUpdate){setUpdateState({loading:false,info:{current:'0.1.0-wails-preview',note:t.notReady}});return;}
    setUpdateState({loading:true});
    try{setUpdateState({loading:false,info:await onCheckUpdate()});}
    catch{setUpdateState({loading:false,info:{current:'0.1.0-wails-preview',note:'Offline or unavailable.'}});}
  };
  const navigate=(next:ShellSection)=>{if(navigationDisabled)return;setMenuOpen(false);setHeaderPanel('none');onNavigate(next);};
  const primary:Item[]=[
    {title:t.profiles,icon:'profile',route:'profiles'},{title:t.groups,icon:'groups',route:'groups'},
    {title:t.proxies,icon:'proxy',route:'proxies'},{title:t.accounts,icon:'accounts',route:'accounts'},{title:t.extensions,icon:'extensions',route:'extensions'},{title:t.kernels,icon:'kernel',route:'kernels'}
  ];
  const automation:Item[]=[
    {title:t.sync,icon:'sync',route:'sync'},{title:'AI Agent',icon:'profile',route:'agent',agent:true},{title:t.templates,icon:'templates',route:'templates'},
    {title:t.tasks,icon:'tasks',route:'tasks'},{title:t.myTemplates,icon:'myTemplates',route:'myTemplates'},{title:'API & AI MCP',icon:'api',route:'localapi'},{title:t.skills,icon:'skills',route:'skills'}
  ];
  const row=(item:Item)=><button key={item.title} className={'ob-shell-navitem'+(item.route===section?' is-current':'')+(item.agent?' ob-shell-agent':'')} type="button"
      data-shell-route={item.route} aria-current={item.route===section?'page':undefined} aria-label={item.route?item.title:item.title+' · '+t.notReady}
      title={item.route?item.title:item.title+' · '+t.notReady} disabled={navigationDisabled||!item.route}
      onClick={()=>{if(item.route)navigate(item.route);}}>
      {item.agent?<img src={logo} alt="" className="ob-shell-agent-logo"/>:<ShellIcon name={item.icon}/>}
      <span className="ob-shell-navlabel">{item.title}</span>{item.agent&&<span className="ob-shell-agent-badge">{t.automationBadge}</span>}
    </button>;
  const profileCount=count(stats?.profileCount),running=count(stats?.runningCount);
  const settingsEntry=(id:string,label:string,icon:IconName)=> <button type="button" role="menuitem" data-shell-route={id} disabled={navigationDisabled} onClick={()=>navigate('appearance')}><ShellIcon name={icon} size={16}/><span>{label}</span></button>;
  return <div className={'ob-shell'+(collapsed?' ob-shell-collapsed':'')} data-theme={theme}>
    <aside className="ob-shell-sidebar" aria-label={t.navigation}>
      <div className="ob-shell-brand"><img className="ob-shell-logo" src={logo} alt="OpenBrowser"/><img className="ob-shell-wordmark" src={theme==='dark'?wordmarkDark:wordmarkLight} alt=""/></div>
      <button className="ob-shell-collapse" type="button" aria-label={collapsed?t.expand:t.collapse} title={collapsed?t.expand:t.collapse} onClick={()=>setCollapsed(x=>!x)}><ShellIcon name={collapsed?'right':'left'} size={14}/></button>
      <button className="ob-shell-create" type="button" disabled={navigationDisabled||!onCreateProfile} aria-label={t.create} title={!onCreateProfile?t.create+' · '+t.notReady:t.create} onClick={onCreateProfile}><ShellIcon name="create" size={17}/><span>{t.create}</span></button>
      <nav className="ob-shell-nav" aria-label={t.navigation}>
        <div className="ob-shell-primary">{primary.map(row)}</div>
        <button className="ob-shell-automation-title" aria-expanded={automationExpanded} title={t.automation} onClick={()=>setAutomationExpanded(x=>!x)} type="button"><span>{t.automation}</span><ShellIcon name={automationExpanded?'up':'down'} size={14}/></button>
        <div className="ob-shell-automation" hidden={!automationExpanded}>{automation.map(row)}</div>
      </nav>
      <div className="ob-shell-footer">
        <div className="ob-shell-usage-header"><span className="ob-shell-workspace"><span className="ob-shell-workspace-dot"/>{t.workspace}</span><span className="ob-shell-preview-badge">{t.preview}</span></div>
        <div className="ob-shell-metrics">
          <button className="ob-shell-metric" type="button" aria-label={t.profileCount+' '+profileCount} data-stat="profiles" title={t.profileCount+' '+profileCount} disabled={navigationDisabled} onClick={()=>navigate('profiles')}><strong>{profileCount}</strong><span>{t.profileCount}</span></button>
          <button className="ob-shell-metric" type="button" aria-label={t.running+' '+running} data-stat="running" title={t.running+' '+running} disabled={navigationDisabled||!onShowRunning} onClick={onShowRunning}><strong><span className={'ob-shell-live-dot'+(running!=='—'&&running!=='0'?' is-live':'')}/>{running}</strong><span>{t.running}</span></button>
        </div>
      </div>
    </aside>
    <header className="ob-shell-header" aria-label={t.workspace}>
      <div className="ob-shell-header-items" ref={headerTools}>
        <div className="ob-shell-location ob-shell-pop-anchor">
          <button type="button" className="ob-shell-header-btn" title={t.location} aria-label={t.location} disabled={navigationDisabled} onClick={()=>setHeaderPanel(p=>p==='location'?'none':'location')}><ShellIcon name="location" size={16}/></button>
          <span>{t.location}</span>
          {headerPanel==='location'&&<div className="ob-shell-info-popover" role="dialog" aria-label={t.location}>
            <strong>{t.location}</strong>
            <p>{locale==='en'?'OpenBrowser does not ping third-party IP services automatically. Check proxy outbound status manually from Proxies.':locale==='ru'?'OpenBrowser не отправляет фоновые запросы определения IP. Проверьте прокси вручную на странице прокси.':'出于隐私保护，不会自动请求第三方 IP 定位接口；如需检测代理连通性，请前往「代理 IP」页面手动检测。'}</p>
            <button type="button" className="ob-shell-pop-btn" onClick={()=>navigate('proxies')}>{t.proxies}</button>
          </div>}
        </div>
        <span className="ob-shell-divider" aria-hidden="true"/>
        <div className="ob-shell-pop-anchor">
          <button className="ob-shell-header-btn" type="button" disabled={navigationDisabled} title={t.update} aria-label={t.update} onClick={()=>void openUpdatePanel()}><ShellIcon name="update" size={16}/></button>
          {headerPanel==='update'&&<div className="ob-shell-info-popover" role="dialog" aria-label={t.update}>
            <strong>{t.update}</strong>
            <p>{updateState.loading?'Checking…':`${updateState.info?.current??''}${updateState.info?.latest&&updateState.info.latest!==updateState.info.current?` → ${updateState.info.latest}`:''}`}</p>
            {updateState.info?.note&&<p>{updateState.info.note}</p>}
          </div>}
        </div>
        <div className="ob-shell-pop-anchor">
          <button className="ob-shell-header-btn" type="button" disabled={navigationDisabled} title={t.messages} aria-label={t.messages} onClick={()=>setHeaderPanel(p=>p==='messages'?'none':'messages')}><ShellIcon name="messages" size={16}/>{notifications.length>0&&<span className="ob-shell-notif-dot" aria-hidden="true"/>}</button>
          {headerPanel==='messages'&&<div className="ob-shell-info-popover" role="dialog" aria-label={t.messages}>
            <strong>{t.messages}</strong>
            {notifications.length===0?<p>{locale==='en'?'No new notices.':locale==='ru'?'Новых уведомлений нет.':'暂无新通知。'}</p>:
              <ul className="ob-shell-notif-list">{notifications.map(n=><li key={n.id} className={'is-'+n.level}>{n.text}</li>)}</ul>}
          </div>}
        </div>
        <button className="ob-shell-header-btn" type="button" disabled={navigationDisabled||!onRefresh} title={t.refresh} aria-label={t.refresh} onClick={onRefresh}><ShellIcon name="refresh" size={16}/></button>
        <span className="ob-shell-divider" aria-hidden="true"/>
        <div className="ob-shell-workspace-menu" ref={menu}>
          <button ref={trigger} type="button" className="ob-shell-menu-trigger" aria-label={t.menu} aria-current={(section==='appearance'||section==='migration'||section==='windowtemplates')?'page':undefined} aria-expanded={menuOpen} aria-haspopup="menu" disabled={navigationDisabled}
            onClick={()=>{setHeaderPanel('none');setMenuOpen(x=>!x);}}><span className="ob-shell-avatar" aria-hidden="true">OP</span><span className="ob-shell-account-name">OpenBrowser</span><ShellIcon name="down" size={12}/></button>
          {menuOpen&&<div className="ob-shell-menu-popover" role="menu" aria-label={t.workspace} onKeyDown={e=>{
            const choices=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
            const index=choices.indexOf(e.target as HTMLButtonElement);
            if(e.key==='ArrowDown'||e.key==='ArrowUp'||e.key==='Home'||e.key==='End'){
              e.preventDefault();const next=e.key==='Home'?0:e.key==='End'?choices.length-1:(index+(e.key==='ArrowDown'?1:-1)+choices.length)%choices.length;
              choices[next]?.focus();
            }
          }}>
            <div className="ob-shell-menu-heading">{t.workspace}</div><hr/>
            {settingsEntry('appearance',t.settings,'settings')}
            <button type="button" role="menuitem" data-shell-route="localapi-menu" disabled={navigationDisabled} onClick={()=>navigate('localapi')}><ShellIcon name="api" size={16}/><span>API & AI MCP</span></button>
            <hr/>{settingsEntry('appearance-language',t.language,'language')}{settingsEntry('appearance-theme',t.theme,'theme')}
            <button type="button" role="menuitem" data-shell-route="migration" disabled={navigationDisabled} onClick={()=>navigate('migration')}><ShellIcon name="settings" size={16}/><span>{t.migration}</span></button>
            <button type="button" role="menuitem" data-shell-route="windowtemplates" disabled={navigationDisabled} onClick={()=>navigate('windowtemplates')}><ShellIcon name="myTemplates" size={16}/><span>{t.windowTemplates}</span></button>
          </div>}
        </div>
      </div>
    </header>
    <main className="ob-shell-content" data-shell-content>{children}</main>
  </div>;
}
