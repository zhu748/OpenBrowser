import {StrictMode,useEffect} from 'react';
import {createRoot} from 'react-dom/client';
import {AppearanceSettings} from '../AppearanceSettings';
import {useAppearance,type AppearanceBinding} from '../useAppearance';
import css from '../appearance.css?inline';
const host=document.getElementById('app')!,shadow=host.attachShadow({mode:'open'});
const style=document.createElement('style');style.textContent=css;
const mount=document.createElement('div');shadow.append(style,mount);
const root=createRoot(mount);
function Fixture({binding}:{binding?:AppearanceBinding}){
  const controller=useAppearance(binding);
  useEffect(()=>{host.dataset.theme=controller.theme;document.documentElement.lang=controller.locale},[controller.theme,controller.locale]);
  return <AppearanceSettings controller={controller}/>;
}
Object.assign(window,{renderAppearanceFixture:(binding?:AppearanceBinding)=>root.render(<StrictMode><Fixture binding={binding}/></StrictMode>),unmountAppearanceFixture:()=>root.unmount()});
