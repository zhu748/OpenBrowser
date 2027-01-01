import {createRoot,type Root} from 'react-dom/client';
import {StrictMode} from 'react';
import {ExtensionPage,type ExtensionPageProps} from '../ExtensionPage';
import css from '../extensions.css?inline';
declare global {interface Window{renderExtensionFixture:(p:ExtensionPageProps)=>void;unmountExtensionFixture:()=>void;setExtensionFixtureTheme:(x:string)=>void}}
const host=document.getElementById('app')!;
const shadow=host.shadowRoot??host.attachShadow({mode:'open'}),style=document.createElement('style'),mount=document.createElement('div');
style.textContent=css;shadow.append(style,mount);mount.style.height='800px';
let root:Root|null=null;
window.renderExtensionFixture=(props)=>{if(!root)root=createRoot(mount);root.render(<StrictMode><ExtensionPage {...props}/></StrictMode>);};
window.unmountExtensionFixture=()=>{root?.unmount();root=null;};
window.setExtensionFixtureTheme=(theme)=>{host.dataset.theme=theme;};
