import {useCallback,useEffect,useRef,useState} from 'react';
import {hasAppearanceBinding,isLocale,isTheme,localeForLanguage,parsePreferences,parseSettingsMutation,resolveLocale,resolveTheme,type AppearanceBinding,type Preferences,type ThemePreference,type LocalePreference,type ResolvedTheme,type ResolvedLocale} from './model';
export type {AppearanceBinding} from './model';
type Phase='loading'|'ready'|'saving'|'error'|'unavailable';
type Warning='conflict'|'durability'|'load'|'save'|null;
type Model={binding:AppearanceBinding|undefined;phase:Phase;preferences?:Preferences;warning:Warning;durabilityUnconfirmed:boolean};
const initial=(binding:AppearanceBinding|undefined):Model=>({binding,phase:hasAppearanceBinding(binding)?'loading':'unavailable',warning:null,durabilityUnconfirmed:false});
function readSystemTheme():ResolvedTheme{
  try{return typeof window!=='undefined'&&window.matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light';}
  catch{return 'light';}
}
function readSystemLocale():ResolvedLocale{
  return localeForLanguage(typeof navigator==='undefined'?'':navigator.language);
}
export function useAppearance(binding:AppearanceBinding|undefined){
  const [systemTheme,setSystemTheme]=useState<ResolvedTheme>(readSystemTheme);
  const [systemLocale,setSystemLocale]=useState<ResolvedLocale>(readSystemLocale);
  // System observations affect rendering only, never the persisted preference.
  useEffect(()=>{
    if(typeof window==='undefined')return;
    const updateTheme=()=>setSystemTheme(readSystemTheme()),updateLocale=()=>setSystemLocale(readSystemLocale());
    let media:MediaQueryList|undefined;
    try{media=window.matchMedia('(prefers-color-scheme: dark)');media.addEventListener('change',updateTheme);}catch{/* Keep system fallback if media API is absent. */}
    window.addEventListener('languagechange',updateLocale);
    updateTheme();updateLocale();
    return()=>{media?.removeEventListener?.('change',updateTheme);window.removeEventListener('languagechange',updateLocale);};
  },[]);
  const [state,setState]=useState<Model>(()=>initial(binding));
  const current=useRef<Model>(state),mounted=useRef(false),serial=useRef(0),saving=useRef(false);
  const reading=useRef<{binding:AppearanceBinding;promise:Promise<Preferences>}|null>(null);
  const publish=useCallback((next:Model)=>{current.current=next;if(mounted.current)setState(next);},[]);
  const refresh=useCallback(async()=>{
    if(!mounted.current||saving.current)return;
    const id=++serial.current;
    if(!hasAppearanceBinding(binding)){publish(initial(binding));return;}
    const old=current.current.binding===binding?current.current:initial(binding);
    publish({...old,phase:'loading'});
    let flight=reading.current;
    if(flight?.binding!==binding){flight={binding,promise:Promise.resolve().then(async()=>parsePreferences(await binding.GetPreviewSettings()))};reading.current=flight;}
    try {
      const preferences=await flight.promise;
      if(mounted.current&&id===serial.current)publish({binding,preferences,phase:'ready',warning:old.durabilityUnconfirmed?'durability':null,durabilityUnconfirmed:old.durabilityUnconfirmed});
    }catch{
      // A missing/corrupt settings store remains visible. Do not save defaults
      // or attempt repair in the renderer.
      if(mounted.current&&id===serial.current)publish({...old,phase:'error',warning:'load'});
    }finally{if(reading.current===flight)reading.current=null;}
  },[binding,publish]);
  useEffect(()=>{
    mounted.current=true;saving.current=false;publish(initial(binding));void refresh();
    return()=>{mounted.current=false;++serial.current;};
  },[binding,publish,refresh]);
  const save=useCallback(async(theme:ThemePreference,locale:LocalePreference)=>{
    const old=current.current,previous=old.preferences;
    if(!hasAppearanceBinding(binding)||saving.current||old.binding!==binding||old.phase!=='ready'||!previous||!isTheme(theme)||!isLocale(locale)||
      (previous.theme===theme&&previous.locale===locale))return;
    const id=++serial.current;
    saving.current=true;publish({...old,phase:'saving',warning:null});
    try{
      const result=parseSettingsMutation(await binding.UpdatePreviewSettings(previous.revision,theme,locale),previous,{theme,locale});
      if(mounted.current&&id===serial.current)publish({binding,preferences:result.preferences,phase:'ready',warning:result.conflict?'conflict':result.durabilityUncertain?'durability':null,durabilityUnconfirmed:result.conflict?old.durabilityUnconfirmed:result.durabilityUncertain});
    }catch{
      // Save may have committed before transport failure. Require a successful
      // explicit read before another user-requested change.
      if(mounted.current&&id===serial.current)publish({...old,phase:'error',warning:'save'});
    }finally{if(id===serial.current)saving.current=false;}
  },[binding,publish]);
  // Never expose a previous binding's preferences while a new one loads.
  const view=state.binding===binding?state:initial(binding);
  return {...view,theme:resolveTheme(view.preferences?.theme,systemTheme),locale:resolveLocale(view.preferences?.locale,systemLocale),refresh,save};
}
export type AppearanceController=ReturnType<typeof useAppearance>;
