import {useState} from 'react';
import {createRoot} from 'react-dom/client';
import {WorkbenchShell,type WorkbenchShellProps,type ShellSection} from '../WorkbenchShell';
import css from '../shell.css?inline';
const host=document.getElementById('app')!,shadow=host.attachShadow({mode:'open'});
const style=document.createElement('style');style.textContent=css;
const mount=document.createElement('div');mount.style.height='100%';shadow.append(style,mount);
const root=createRoot(mount);
type Props=Omit<WorkbenchShellProps,'children'|'section'|'onNavigate'>&{onNavigate?:(section:ShellSection)=>void};
function Fixture({onNavigate,...props}:Props){
 const [section,setSection]=useState<ShellSection>('kernels'),[clicks,setClicks]=useState(0);
 return <WorkbenchShell {...props} section={section} onNavigate={next=>{onNavigate?.(next);setSection(next)}}>
   <div className="preview-panel" hidden={section!=='kernels'}><button onClick={()=>setClicks(c=>c+1)}>fixture progress {clicks}</button></div>
   <div className="preview-panel" hidden={section!=='profiles'}>fixture profiles</div>
   <div className="preview-panel" hidden={section!=='groups'}>fixture groups</div>
   <div className="preview-panel" hidden={section!=='appearance'}>fixture appearance</div>
 </WorkbenchShell>;
}
Object.assign(window,{renderShellFixture:(props:Props)=>root.render(<Fixture {...props}/>),unmountShellFixture:()=>root.unmount()});
