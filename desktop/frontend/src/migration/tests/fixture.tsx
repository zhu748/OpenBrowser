import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import {MigrationPage,type MigrationPageProps} from '../MigrationPage';
import css from '../migration.css?inline';
const host=document.getElementById('app')!,shadow=host.attachShadow({mode:'open'});
const style=document.createElement('style');style.textContent=css;const mount=document.createElement('div');shadow.append(style,mount);
const root=createRoot(mount);Object.assign(window,{renderMigrationFixture:(props:MigrationPageProps)=>root.render(<StrictMode><MigrationPage {...props}/></StrictMode>),unmountMigrationFixture:()=>root.unmount()});
