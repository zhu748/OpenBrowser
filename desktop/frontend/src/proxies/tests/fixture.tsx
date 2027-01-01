import {createRoot} from 'react-dom/client';
import {ProxyPage,type ProxyPageProps} from '../ProxyPage';
import css from '../proxies.css?inline';
const host=document.getElementById('app')!,shadow=host.attachShadow({mode:'open'});
const style=document.createElement('style');style.textContent=css;const mount=document.createElement('div');shadow.append(style,mount);
const root=createRoot(mount);
Object.assign(window,{renderProxyFixture:(props:ProxyPageProps)=>root.render(<ProxyPage {...props}/>),unmountProxyFixture:()=>root.unmount()});
