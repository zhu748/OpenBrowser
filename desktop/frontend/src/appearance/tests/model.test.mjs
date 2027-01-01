import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parsePreferences,parseSettingsMutation,resolveTheme,resolveLocale,localeForLanguage} from '../model.ts';
const previous={theme:'system',locale:'system',revision:1};
test('Only explicit preference tokens and safe revision values cross the bridge',()=>{
  assert.deepEqual(parsePreferences(previous),previous);
  for(const raw of [null,{}, {...previous,theme:'auto'}, {...previous,locale:'fr'}, {...previous,revision:0}, {...previous,revision:2**53}, {...previous,revision:1.2}])assert.throws(()=>parsePreferences(raw));
});
test('OS resolution never changes the raw preference',()=>{
  assert.equal(resolveTheme(previous.theme,'dark'),'dark');assert.equal(resolveTheme('light','dark'),'light');
  assert.equal(resolveLocale(previous.locale,'ru'),'ru');assert.equal(resolveLocale('en','zh-CN'),'en');
  assert.equal(localeForLanguage('en-US'),'en');assert.equal(localeForLanguage('ru-RU'),'ru');assert.equal(localeForLanguage('de-DE'),'zh-CN');
  assert.deepEqual(previous,{theme:'system',locale:'system',revision:1});
});
test('Save result checks exact requested preference and revision; conflict/durability remain distinct',()=>{
  const wanted={theme:'dark',locale:'ru'},prefs={...wanted,revision:2};
  assert.deepEqual(parseSettingsMutation({preferences:prefs,conflict:false,durabilityUncertain:true},previous,wanted),{preferences:prefs,conflict:false,durabilityUncertain:true});
  const changed={theme:'light',locale:'en',revision:4};assert.deepEqual(parseSettingsMutation({preferences:changed,conflict:true,durabilityUncertain:false},previous,wanted).preferences,changed);
  for(const bad of [{preferences:prefs,conflict:true,durabilityUncertain:true},{preferences:previous,conflict:true,durabilityUncertain:false},{preferences:{...prefs,revision:3},conflict:false,durabilityUncertain:false},{preferences:{...prefs,theme:'light'},conflict:false,durabilityUncertain:false}])assert.throws(()=>parseSettingsMutation(bad,previous,wanted));
});
