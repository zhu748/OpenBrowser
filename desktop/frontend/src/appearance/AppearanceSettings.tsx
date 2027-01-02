import {useEffect,useState,type FormEvent} from 'react';
import {isLocale,isTheme,locales,themes,type LocalePreference,type ThemePreference} from './model';
import {appearanceLabels} from './labels';
import type {AppearanceController} from './useAppearance';
export function AppearanceSettings({controller,onNavigate}:{controller:AppearanceController;onNavigate?:(section:'kernels'|'localapi'|'migration')=>void}){
  const t=appearanceLabels(controller.locale);
  const isEn=controller.locale==='en';
  const p=controller.preferences;
  const [theme,setTheme]=useState<ThemePreference|undefined>(p?.theme),[locale,setLocale]=useState<LocalePreference|undefined>(p?.locale);
  useEffect(()=>{setTheme(p?.theme);setLocale(p?.locale);},[p]);
  const editable=controller.phase==='ready'&&!!p;
  const changed=editable&&theme!==undefined&&locale!==undefined&&(theme!==p.theme||locale!==p.locale);
  const save=(e:FormEvent)=>{e.preventDefault();if(changed&&theme&&locale)void controller.save(theme,locale);};
  const warning=controller.warning==='save'?t.saveError:controller.warning?t[controller.warning]:null;
  const themeLabels={system:t.system,light:t.light,dark:t.dark},localeLabels={system:t.system,'zh-CN':'简体中文',en:'English',ru:'Русский'};
  return <section className="ob-appearance" aria-labelledby="ob-appearance-title">
    <header className="ob-ap-header"><h1 id="ob-appearance-title">{t.title}</h1><button className="ob-ap-btn" type="button" disabled={controller.phase==='loading'||controller.phase==='saving'||controller.phase==='unavailable'} onClick={()=>void controller.refresh()}>{t.refresh}</button></header>
    <p className="ob-ap-description">{t.scope}</p>
    {controller.phase==='loading'&&<p role="status" className="ob-ap-notice">{t.loading}</p>}
    {controller.phase==='unavailable'&&<p role="status" className="ob-ap-notice">{t.unavailable}</p>}
    {warning&&<p className="ob-ap-notice ob-ap-warning" role="alert">{warning}</p>}
    {controller.durabilityUnconfirmed&&controller.warning!=='durability'&&<p className="ob-ap-notice ob-ap-warning" role="alert">{t.durability}</p>}
    <form className="ob-ap-card" onSubmit={save}>
      <label htmlFor="ob-ap-theme">{t.theme}</label><select id="ob-ap-theme" value={theme??''} disabled={!editable} onChange={e=>{if(isTheme(e.target.value))setTheme(e.target.value);}}>
        {!theme&&<option value="">—</option>}{themes.map(x=><option value={x} key={x}>{themeLabels[x]}</option>)}
      </select>
      <label htmlFor="ob-ap-locale">{t.locale}</label><select id="ob-ap-locale" value={locale??''} disabled={!editable} onChange={e=>{if(isLocale(e.target.value))setLocale(e.target.value);}}>
        {!locale&&<option value="">—</option>}{locales.map(x=><option value={x} key={x}>{localeLabels[x]}</option>)}
      </select>
      <div className="ob-ap-actions"><button className="ob-ap-btn ob-ap-primary" disabled={!changed} type="submit">{controller.phase==='saving'?t.saving:t.save}</button></div>
    </form>
    {onNavigate&&<div className="ob-ap-card" style={{marginTop:16}}>
      <h2 style={{margin:'0 0 8px',fontSize:14}}>{isEn?'System & Data Shortcuts':'系统与数据快捷入口'}</h2>
      <p className="ob-ap-description" style={{margin:'0 0 10px'}}>{isEn?'Manage verified browser kernels, loopback Local API / MCP access, and legacy SQLite migration from their dedicated pages.':'前往对应页面管理已校验内核、本机回环 API / MCP 以及旧版 SQLite 数据迁移。'}</p>
      <div style={{display:'flex',gap:8,flexWrap:'wrap'}}>
        <button type="button" className="ob-ap-btn" onClick={()=>onNavigate('kernels')}>{isEn?'Kernel Management':'内核管理'}</button>
        <button type="button" className="ob-ap-btn" onClick={()=>onNavigate('localapi')}>{isEn?'Local API & MCP':'API 与 MCP'}</button>
        <button type="button" className="ob-ap-btn" onClick={()=>onNavigate('migration')}>{isEn?'Data Migration':'数据迁移'}</button>
      </div>
    </div>}
  </section>;
}
