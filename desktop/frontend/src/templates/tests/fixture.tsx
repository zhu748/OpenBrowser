import {createRoot,type Root} from 'react-dom/client';
import {StrictMode} from 'react';
import {TemplatePage,type TemplatePageProps} from '../TemplatePage';
import css from '../templates.css?inline';
declare global {interface Window{renderTemplateFixture:(p:TemplatePageProps)=>void;unmountTemplateFixture:()=>void;setTemplateFixtureTheme:(x:string)=>void}}
const host=document.getElementById('app')!;
const shadow=host.shadowRoot??host.attachShadow({mode:'open'}),style=document.createElement('style'),mount=document.createElement('div');
style.textContent=css;shadow.append(style,mount);mount.style.height='800px';
let root:Root|null=null;
window.renderTemplateFixture=(props)=>{if(!root)root=createRoot(mount);root.render(<StrictMode><TemplatePage {...props}/></StrictMode>);};
window.unmountTemplateFixture=()=>{root?.unmount();root=null;};
window.setTemplateFixtureTheme=(theme)=>{host.dataset.theme=theme;};
