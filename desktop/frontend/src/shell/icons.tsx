import type {ReactNode} from 'react';
export type IconName='profile'|'create'|'groups'|'proxy'|'accounts'|'extensions'|'kernel'|'sync'|'templates'|'tasks'|'myTemplates'|'api'|'skills'|'location'|'update'|'messages'|'refresh'|'settings'|'language'|'theme'|'down'|'up'|'left'|'right';
const drawing:Record<IconName,ReactNode>={
  profile:<><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18"/></>,
  create:<><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M12 12v5m-2.5-2.5h5"/></>,
  groups:<path d="m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5"/>,
  proxy:<><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18"/></>,
  accounts:<><rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="9" r="2.2"/><path d="M12 11.2v5m0-2h3"/></>,
  extensions:<><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M7 7h4v4H7zM15 7v4m-2-2h4M7 15h4m3-1 3 2-3 2"/></>,
  kernel:<><path d="M6 4h12l3 8H3l3-8Z"/><rect x="3" y="12" width="18" height="7" rx="2"/><path d="M6 15.5h2m8 0h2"/></>,
  sync:<><rect x="3" y="3" width="13" height="13" rx="2"/><rect x="8" y="8" width="13" height="13" rx="2"/></>,
  templates:<><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12v6m4-6v6m4-6v6"/></>,
  tasks:<><path d="M5 4h14l2 13H3L5 4Z"/><path d="M2 20h20M8 10l3 3 5-5"/></>,
  myTemplates:<><path d="M6 5h12M5 8h14M3 11h18l-2 9H5l-2-9Z"/></>,
  api:<><path d="M10 3h5l5 5v13H8V3h2Z"/><path d="M15 3v6h5M4 10l-2 2 2 2m10-4 2 2-2 2"/></>,
  skills:<path d="m9 3 4 4 2-2a2 2 0 0 1 3 3l-2 2 5 5-4 4-2-2a2 2 0 1 0-3 3l-3 1-6-6 3-3 2 2a2 2 0 1 0 3-3L7 9l2-6Z"/>,
  location:<><path d="M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0Z"/><circle cx="12" cy="10" r="2.5"/></>,
  update:<><path d="M12 3 4 11h5v6h6v-6h5l-8-8Z"/><path d="M7 20h10"/></>,
  messages:<><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 7 9-7"/></>,
  refresh:<><path d="M20 12a8 8 0 1 1-2.4-5.7M20 3v6h-6"/></>,
  settings:<><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2"/></>,
  language:<><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c4 4 4 14 0 18M12 3c-4 4-4 14 0 18"/></>,
  theme:<><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none"/></>,
  down:<path d="m7 10 5 5 5-5"/>,up:<path d="m7 14 5-5 5 5"/>,left:<path d="m14 6-6 6 6 6"/>,right:<path d="m10 6 6 6-6 6"/>,
};
/** Independently drawn, generic vector geometry; no archived UI assets. */
export function ShellIcon({name,size=18}:{name:IconName;size?:number}){
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="ob-shell-icon">{drawing[name]}</svg>;
}
