import logo from '../../../../Browserapp/assets/logo-pixel.png';
import { ShellIcon } from '../shell/icons';
import { autoLabels, type AutoLocale } from './labels';
import type { AgentConversation, AutomationSubRoute } from './data';

export function AgentRail({
  locale,
  active,
  conversations,
  activeConvId,
  onNavigate,
  onBackToProfiles,
  onNewChat,
  onSelectConv,
  onDeleteConv,
  onOpenSettings,
}: {
  locale: AutoLocale;
  active: AutomationSubRoute;
  conversations: AgentConversation[];
  activeConvId: string;
  onNavigate: (sub: AutomationSubRoute) => void;
  onBackToProfiles: () => void;
  onNewChat: () => void;
  onSelectConv: (id: string) => void;
  onDeleteConv: (id: string) => void;
  onOpenSettings: () => void;
}) {
  const t = autoLabels(locale);
  return (
    <aside className="ob-auto-rail" aria-label={t.brandTitle}>
      <div className="ob-auto-brand">
        <img src={logo} alt="" />
        <span>{t.brandTitle}</span>
      </div>
      <button type="button" className={'ob-auto-rail-btn' + (active === 'agent' && !activeConvId ? ' is-active' : '')} onClick={() => { onNewChat(); onNavigate('agent'); }}>
        <ShellIcon name="messages" size={16} />
        <span>{t.newChat}</span>
      </button>
      <button type="button" className={'ob-auto-rail-btn' + (active === 'templates' ? ' is-active' : '')} onClick={() => onNavigate('templates')}>
        <ShellIcon name="templates" size={16} />
        <span>{t.templateHub}</span>
      </button>
      <button type="button" className={'ob-auto-rail-btn' + (active === 'tasks' ? ' is-active' : '')} onClick={() => onNavigate('tasks')}>
        <ShellIcon name="tasks" size={16} />
        <span>{t.taskManager}</span>
      </button>
      <button type="button" className={'ob-auto-rail-btn' + (active === 'myTemplates' ? ' is-active' : '')} onClick={() => onNavigate('myTemplates')}>
        <ShellIcon name="myTemplates" size={16} />
        <span>{t.myTemplates}</span>
      </button>

      <div className="ob-auto-rail-section">{t.conversations}</div>
      <div className="ob-auto-conv-list">
        {conversations.map(c => (
          <div key={c.id} className={'ob-auto-conv-item' + (active === 'agent' && activeConvId === c.id ? ' is-active' : '')}>
            <span className="ob-auto-conv-title" role="button" tabIndex={0} onClick={() => { onSelectConv(c.id); onNavigate('agent'); }} onKeyDown={e => { if (e.key === 'Enter') { onSelectConv(c.id); onNavigate('agent'); } }}>
              {c.title}
            </span>
            <button type="button" className="ob-auto-conv-del" aria-label={t.delete} title={t.delete} onClick={() => onDeleteConv(c.id)}>×</button>
          </div>
        ))}
      </div>

      <div className="ob-auto-rail-foot">
        <button type="button" className="ob-auto-rail-btn" onClick={onBackToProfiles}>
          <ShellIcon name="profile" size={16} />
          <span>{t.backToProfiles}</span>
        </button>
        <button type="button" className="ob-auto-rail-btn" onClick={onOpenSettings}>
          <ShellIcon name="settings" size={16} />
          <span>{t.settings}</span>
        </button>
      </div>
    </aside>
  );
}
