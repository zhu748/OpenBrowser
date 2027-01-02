import React from 'react';
import { createRoot } from 'react-dom/client';
import { SyncPage } from '../../sync/SyncPage';
import { AgentConsole } from '../AgentConsole';
import { TransferPanel } from '../../profiles/TransferPanel';

let root: ReturnType<typeof createRoot> | null = null;
window.renderPhase4Fixture = (el: React.ReactElement) => {
  const host = document.getElementById('app')!;
  if (!root) root = createRoot(host);
  root.render(el);
};
window.unmountPhase4Fixture = () => {
  root?.unmount();
  root = null;
};
window.Phase4 = { React, SyncPage, AgentConsole, TransferPanel };
declare global {
  interface Window {
    renderPhase4Fixture: (el: React.ReactElement) => void;
    unmountPhase4Fixture: () => void;
    Phase4: { React: typeof React; SyncPage: typeof SyncPage; AgentConsole: typeof AgentConsole; TransferPanel: typeof TransferPanel };
  }
}
