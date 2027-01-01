export const themes=['system','light','dark'] as const;
export const locales=['system','zh-CN','en','ru'] as const;
export type ThemePreference=(typeof themes)[number];
export type LocalePreference=(typeof locales)[number];
export type ResolvedTheme=Exclude<ThemePreference,'system'>;
export type ResolvedLocale=Exclude<LocalePreference,'system'>;
export type Preferences={theme:ThemePreference;locale:LocalePreference;revision:number};
export type SettingsMutation={preferences:Preferences;conflict:boolean;durabilityUncertain:boolean};
export type AppearanceBinding={
  GetPreviewSettings():Promise<unknown>;
  UpdatePreviewSettings(revision:number,theme:string,locale:string):Promise<unknown>;
};
const record=(x:unknown):x is Record<string,unknown>=>typeof x==='object'&&x!==null;
export const isTheme=(x:unknown):x is ThemePreference=>themes.some(t=>t===x);
export const isLocale=(x:unknown):x is LocalePreference=>locales.some(l=>l===x);
const validRevision=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>0;
export function parsePreferences(raw:unknown):Preferences{
  if(!record(raw)||!isTheme(raw.theme)||!isLocale(raw.locale)||!validRevision(raw.revision))throw new Error('Invalid appearance preferences');
  return {theme:raw.theme,locale:raw.locale,revision:raw.revision};
}
export function parseSettingsMutation(raw:unknown,previous:Preferences,requested:{theme:ThemePreference;locale:LocalePreference}):SettingsMutation{
  if(!record(raw)||typeof raw.conflict!=='boolean'||typeof raw.durabilityUncertain!=='boolean'||raw.conflict&&raw.durabilityUncertain)throw new Error('Invalid save result');
  const p=parsePreferences(raw.preferences);
  if(raw.conflict){
    if(p.revision===previous.revision)throw new Error('Unconfirmed conflict');
  }else if(p.theme!==requested.theme||p.locale!==requested.locale||p.revision!==previous.revision+1)throw new Error('Unconfirmed save');
  return {preferences:p,conflict:raw.conflict,durabilityUncertain:raw.durabilityUncertain};
}
export function localeForLanguage(language:string):ResolvedLocale{
  const short=language.trim().toLowerCase().split(/[-_]/)[0];
  return short==='en'?'en':short==='ru'?'ru':'zh-CN';
}
export function resolveTheme(pref:ThemePreference|undefined,system:ResolvedTheme):ResolvedTheme{return !pref||pref==='system'?system:pref;}
export function resolveLocale(pref:LocalePreference|undefined,system:ResolvedLocale):ResolvedLocale{return !pref||pref==='system'?system:pref;}
export function hasAppearanceBinding(b:AppearanceBinding|undefined):b is AppearanceBinding{
  return typeof b?.GetPreviewSettings==='function'&&typeof b.UpdatePreviewSettings==='function';
}
