import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import type {ResolvedLocale} from '../../appearance/model';
import {LocalAPISettings} from '../LocalAPISettings';
import {useLocalAPI,type LocalAPIBinding} from '../useLocalAPI';
import css from '../localapi.css?inline';
const host=document.getElementById('app')!,shadow=host.attachShadow({mode:'open'});
const style=document.createElement('style');style.textContent=css;
const mount=document.createElement('div');shadow.append(style,mount);
const root=createRoot(mount);
function Fixture({binding,visible,locale}:{binding?:LocalAPIBinding;visible:boolean;locale:ResolvedLocale}){
  const controller=useLocalAPI(binding,visible);
  return <div hidden={!visible}><LocalAPISettings controller={controller} locale={locale}/></div>;
}
Object.assign(window,{
  renderLocalAPIFixture:(binding?:LocalAPIBinding,visible=true,locale:ResolvedLocale='en')=>root.render(<StrictMode><Fixture binding={binding} visible={visible} locale={locale}/></StrictMode>),
  unmountLocalAPIFixture:()=>root.unmount()
});
