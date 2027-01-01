import { createRoot } from 'react-dom/client';
import { StrictMode } from 'react';
import css from '../../../Browserapp/frontend/src/kernels/kernels.css?inline';
import type { CatalogBinding } from './catalog';
import { ListKernelVersions } from '../wailsjs/go/main/App';
import { strings } from './strings';
import { KernelPage } from './KernelPage';

declare global { interface Window { go?:{main?:{App?:CatalogBinding}} } }
const host = document.getElementById('app')!;
const shadow = host.shadowRoot ?? host.attachShadow({mode:'open'});
const style = document.createElement('style');
// WebKitGTK does not implement :host-context consistently; the desktop host itself carries data-theme.
style.textContent = css.replaceAll(':host-context([data-theme="dark"])',':host([data-theme="dark"])');
const mount = document.createElement('div');
mount.className = 'source-page-root';
shadow.append(style,mount);
const media = matchMedia('(prefers-color-scheme: dark)');
const setTheme = () => { host.dataset.theme=media.matches?'dark':'light'; };
setTheme();
media.addEventListener('change',setTheme);
const [lang,t] = strings(navigator.language);
document.documentElement.lang=lang;
const root=createRoot(mount);
const binding: CatalogBinding | undefined = typeof window.go?.main?.App?.ListKernelVersions === 'function' ? { ListKernelVersions } : undefined;
root.render(<StrictMode><KernelPage binding={binding} t={t}/></StrictMode>);
if(import.meta.hot) import.meta.hot.dispose(()=>{media.removeEventListener('change',setTheme);root.unmount();shadow.replaceChildren();});
