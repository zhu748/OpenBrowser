import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {AccountPage,type AccountPageProps} from '../AccountPage';
import css from '../accounts.css?inline';
const host=document.getElementById('app')!,shadow=host.attachShadow({mode:'open'});
const style=document.createElement('style');style.textContent=css;const mount=document.createElement('div');shadow.append(style,mount);
const root=createRoot(mount);Object.assign(window,{renderAccountFixture:(props:AccountPageProps)=>root.render(<StrictMode><AccountPage {...props}/></StrictMode>),unmountAccountFixture:()=>root.unmount()});
