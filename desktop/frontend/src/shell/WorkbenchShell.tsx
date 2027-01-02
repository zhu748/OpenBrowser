import {useEffect,useRef,useState,type ReactNode} from 'react';
import logo from '../../../../Browserapp/assets/logo-pixel.png';
import wordmarkLight from '../../../../Browserapp/frontend/workbench/images/openbrowser-wordmark-light.svg';
import wordmarkDark from '../../../../Browserapp/frontend/workbench/images/openbrowser-wordmark-dark.svg';
import {shellLabels,type ShellLocale} from './labels';
import {ShellIcon,type IconName} from './icons';
export type ShellSection='kernels'|'profiles'|'groups'|'appearance'|'localapi'|'proxies'|'extensions'|'migration'|'accounts'|'windowtemplates'|'sync'|'agent'|'templates'|'tasks'|'myTemplates'|'skills';
export type ShellStats={profileCount?:number;runningCount?:number};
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
  children:ReactNode;
};
type Item={title:string;icon:IconName;route?:ShellSection;agent?:boolean};
const count=(value:number|undefined)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value>999?'999+':String(value):'—';
export function WorkbenchShell({section,locale,theme,onNavigate,navigationDisabled=false,stats,onCreateProfile,onShowRunning,onRefresh,children}:WorkbenchShellProps){
  const t=shellLabels(locale);
  const [collapsed,setCollapsed]=useState(false),[automationExpanded,setAutomationExpanded]=useState(true),[menuOpen,setMenuOpen]=useState(false);
  const menu=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if(!menuOpen)return;
    menu.current?.querySelector<HTMLButtonElement>('.ob-shell-menu-popover button:not(:disabled)')?.focus();
    const outside=(e:PointerEvent)=>{if(menu.current&&!e.composedPath().includes(menu.current))setMenuOpen(false);};
    const escape=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();setMenuOpen(false);trigger.current?.focus();}};
    document.addEventListener('pointerdown',outside);document.addEventListener('keydown',escape);
    return()=>{document.removeEventListener('pointerdown',outside);document.removeEventListener('keydown',escape);};
  },[menuOpen]);
  useEffect(()=>{if(navigationDisabled)setMenuOpen(false);},[navigationDisabled]);
  const navigate=(next:ShellSection)=>{if(navigationDisabled)return;setMenuOpen(false);onNavigate(next);};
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
      <div className="ob-shell-header-items">
        <div className="ob-shell-location"><button type="button" className="ob-shell-header-btn" title={t.location} aria-label={t.location} disabled><ShellIcon name="location" size={16}/></button><span>{t.location}</span></div>
        <span className="ob-shell-divider" aria-hidden="true"/>
        <button className="ob-shell-header-btn" type="button" disabled title={t.update+' · '+t.notReady} aria-label={t.update}><ShellIcon name="update" size={16}/></button>
        <button className="ob-shell-header-btn" type="button" disabled title={t.messages+' · '+t.notReady} aria-label={t.messages}><ShellIcon name="messages" size={16}/></button>
        <button className="ob-shell-header-btn" type="button" disabled={navigationDisabled||!onRefresh} title={t.refresh} aria-label={t.refresh} onClick={onRefresh}><ShellIcon name="refresh" size={16}/></button>
        <span className="ob-shell-divider" aria-hidden="true"/>
        <div className="ob-shell-workspace-menu" ref={menu}>
          <button ref={trigger} type="button" className="ob-shell-menu-trigger" aria-label={t.menu} aria-current={(section==='appearance'||section==='migration'||section==='windowtemplates')?'page':undefined} aria-expanded={menuOpen} aria-haspopup="menu" disabled={navigationDisabled}
            onClick={()=>setMenuOpen(x=>!x)}><span className="ob-shell-avatar" aria-hidden="true">OP</span><span className="ob-shell-account-name">OpenBrowser</span><ShellIcon name="down" size={12}/></button>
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
