import React from 'react';
import {createRoot,type Root} from 'react-dom/client';
import {TabsDialog} from '../TabsDialog';
import {BatchCreateDialog} from '../BatchCreateDialog';
import {ExtensionsDialog} from '../ExtensionsDialog';
import {FingerprintEditor} from '../FingerprintEditor';
import {ProfileConfigImportDialog} from '../ProfileConfigImportDialog';
import {tabsLabels} from '../tabsLabels';
import {batchCreateLabels} from '../batchCreate';
import {extensionAssignLabels} from '../extensionAssign';
import {fingerprintLabels} from '../fingerprintLabels';

let root:Root|null=null;
const mount=(el:React.ReactElement)=>{
  const host=document.getElementById('app')!;
  if(!root)root=createRoot(host);
  root.render(el);
};
(window as unknown as Record<string,unknown>).unmountRound4=()=>{root?.unmount();root=null;};
(window as unknown as Record<string,unknown>).renderTabs=(binding:any,row:any,locale='en')=>{
  mount(<TabsDialog binding={binding} row={row} t={tabsLabels(locale)} safe={true} busy={false} onClose={()=>{}}/>);
};
(window as unknown as Record<string,unknown>).renderBatch=(binding:any,groups:any[],groupId='',locale='en')=>{
  mount(<BatchCreateDialog binding={binding} groups={groups} groupId={groupId} t={batchCreateLabels(locale)} safe={true} busy={false} onClose={()=>{}} onDone={async()=>{}}/>);
};
(window as unknown as Record<string,unknown>).renderExtensions=(binding:any,row:any,locale='en')=>{
  mount(<ExtensionsDialog binding={binding} row={row} t={extensionAssignLabels(locale)} safe={true} busy={false} onClose={()=>{}} onSaved={async()=>{}}/>);
};
(window as unknown as Record<string,unknown>).renderFingerprint=(binding:any,row:any,locale='en')=>{
  mount(<FingerprintEditor binding={binding} row={row} t={fingerprintLabels(locale)} safe={true} busy={false} onClose={()=>{}} onReconcile={async()=>{}}/>);
};
(window as unknown as Record<string,unknown>).renderImportConfig=(binding:any,groups:any[],groupId='',locale='en')=>{
  mount(<ProfileConfigImportDialog binding={binding} groups={groups} initialGroupId={groupId} t={fingerprintLabels(locale)} safe={true} busy={false} onClose={()=>{}} onDone={async()=>{}}/>);
};
