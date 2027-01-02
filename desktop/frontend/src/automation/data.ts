export type StepAction =
  | 'open_tab'
  | 'navigate'
  | 'reload'
  | 'close_tab'
  | 'list_tabs'
  | 'wait'
  | 'click_selector'
  | 'type_text'
  | 'eval_read'
  | 'export_cookies';

export type AutomationStep = {
  action: StepAction;
  url?: string;
  target?: string;
  selector?: string;
  text?: string;
  expression?: string;
  waitMs?: number;
  label?: string;
};

export type AutomationTemplate = {
  id: string;
  name: string;
  description: string;
  category: string;
  source: string;
  version: string;
  steps: AutomationStep[];
  createdAt: string;
  updatedAt: string;
};

export type HubItem = {
  id: string;
  name: string;
  description: string;
  category: string;
  badge: string;
  version: string;
  steps: AutomationStep[];
  skillName?: string;
};

export type AutomationTask = {
  id: string;
  name: string;
  templateId?: string;
  profileIds: string[];
  steps: AutomationStep[];
  intervalSeconds: number;
  enabled: boolean;
  status: string;
  lastRunAt?: string;
  nextRunAt?: string;
  createdAt: string;
  updatedAt: string;
};

export type StepLog = {
  index: number;
  action: string;
  status: string;
  detail?: string;
  output?: string;
  durationMs: number;
};

export type AutomationRun = {
  id: string;
  taskId: string;
  taskName: string;
  profileId: string;
  status: string;
  startedAt: string;
  endedAt?: string;
  currentStep: number;
  totalSteps: number;
  error?: string;
  logs: StepLog[];
};

export type AutomationSkill = {
  id: string;
  name: string;
  content: string;
  enabled: boolean;
  builtin: boolean;
  source: string;
  version: string;
  createdAt: string;
  updatedAt: string;
};

export type AgentConfigView = {
  mode: string;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyPreview?: string;
  autoApprove: boolean;
};

export type AgentConversation = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export type AgentMessage = {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  plan?: AutomationStep[];
  profileIds?: string[];
  runStatus?: string;
  createdAt: string;
};

export type AgentSendResult = {
  conversation: AgentConversation;
  userMessage: AgentMessage;
  assistantMessage: AgentMessage;
};

export type AutomationBinding = {
  ListHubTemplates: () => Promise<HubItem[]>;
  InstallHubTemplate: (hubId: string) => Promise<AutomationTemplate>;
  ListAutomationTemplates: () => Promise<AutomationTemplate[]>;
  SaveAutomationTemplate: (tpl: AutomationTemplate) => Promise<AutomationTemplate>;
  DuplicateAutomationTemplate: (id: string) => Promise<AutomationTemplate>;
  DeleteAutomationTemplate: (id: string) => Promise<void>;
  ExportAutomationTemplateJSON: (id: string) => Promise<string>;
  ImportAutomationTemplateJSON: (raw: string) => Promise<AutomationTemplate>;
  ListAutomationTasks: () => Promise<AutomationTask[]>;
  SaveAutomationTask: (task: AutomationTask) => Promise<AutomationTask>;
  DeleteAutomationTask: (id: string) => Promise<void>;
  RunAutomationTask: (id: string) => Promise<AutomationRun[]>;
  CancelAutomationTask: (id: string) => Promise<boolean>;
  ListAutomationRuns: (limit: number) => Promise<AutomationRun[]>;
  ListAutomationSkills: () => Promise<AutomationSkill[]>;
  SaveAutomationSkill: (name: string, content: string) => Promise<AutomationSkill>;
  SetAutomationSkillEnabled: (id: string, enabled: boolean) => Promise<AutomationSkill>;
  DeleteAutomationSkill: (id: string) => Promise<void>;
  ImportAutomationSkillZip: (name: string, base64Zip: string) => Promise<AutomationSkill>;
  GetAgentConfig: () => Promise<AgentConfigView>;
  SaveAgentConfig: (mode: string, baseUrl: string, model: string, apiKey: string, clearKey: boolean, autoApprove: boolean) => Promise<AgentConfigView>;
  ListAgentConversations: () => Promise<AgentConversation[]>;
  CreateAgentConversation: (title: string) => Promise<AgentConversation>;
  DeleteAgentConversation: (id: string) => Promise<void>;
  ListAgentMessages: (conversationId: string) => Promise<AgentMessage[]>;
  SendAgentMessage: (conversationId: string, prompt: string, profileIds: string[], skillNames: string[], attachmentNote: string) => Promise<AgentSendResult>;
  ApproveAndRunAgentPlan: (conversationId: string, messageId: string, profileIds: string[]) => Promise<AgentMessage>;
  ListProfiles?: () => Promise<Array<{ id: string; name: string; family: string; version: string }>>;
  ListPreviewProcesses?: () => Promise<Array<{ profileId: string; state: string }>>;
};

export type AutomationSubRoute = 'agent' | 'templates' | 'tasks' | 'myTemplates' | 'skills';

export function stepLabelSummary(steps: AutomationStep[]): string {
  return steps.map(s => s.label || s.action).join(' → ');
}
