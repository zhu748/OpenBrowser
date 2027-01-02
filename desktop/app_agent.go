package main

import (
	"context"
	"path/filepath"
	"sync"
	"time"

	"github.com/zhu748/OpenBrowser/desktop/internal/aiagent"
)

type agentState struct {
	mu  sync.Mutex
	svc *aiagent.Service
}

func (a *App) agentService() (*aiagent.Service, error) {
	st := a.agent
	st.mu.Lock()
	if err := a.ctx.Err(); err != nil {
		st.mu.Unlock()
		return nil, err
	}
	if st.svc != nil {
		svc := st.svc
		st.mu.Unlock()
		return svc, nil
	}
	st.mu.Unlock()

	_, runner, err := a.automationService()
	if err != nil {
		return nil, err
	}
	root, err := previewDataRoot()
	if err != nil {
		return nil, err
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.svc != nil {
		return st.svc, nil
	}
	svc, err := aiagent.Open(filepath.Join(root, "aiagent"), runner)
	if err != nil {
		return nil, err
	}
	st.svc = svc
	return svc, nil
}

func (a *App) closeAgent() {
	st := a.agent
	st.mu.Lock()
	svc := st.svc
	st.svc = nil
	st.mu.Unlock()
	if svc != nil {
		_ = svc.Close()
	}
}

func (a *App) GetAgentConfig() (aiagent.ConfigView, error) {
	svc, err := a.agentService()
	if err != nil {
		return aiagent.ConfigView{}, err
	}
	return svc.GetConfig(), nil
}

func (a *App) SaveAgentConfig(mode, baseURL, model, apiKey string, clearKey, autoApprove bool) (aiagent.ConfigView, error) {
	svc, err := a.agentService()
	if err != nil {
		return aiagent.ConfigView{}, err
	}
	return svc.SaveConfig(mode, baseURL, model, apiKey, clearKey, autoApprove)
}

func (a *App) ListAgentConversations() ([]aiagent.Conversation, error) {
	svc, err := a.agentService()
	if err != nil {
		return nil, err
	}
	return svc.ListConversations()
}

func (a *App) CreateAgentConversation(title string) (aiagent.Conversation, error) {
	svc, err := a.agentService()
	if err != nil {
		return aiagent.Conversation{}, err
	}
	return svc.CreateConversation(title)
}

func (a *App) DeleteAgentConversation(id string) error {
	svc, err := a.agentService()
	if err != nil {
		return err
	}
	return svc.DeleteConversation(id)
}

func (a *App) ListAgentMessages(conversationID string) ([]aiagent.Message, error) {
	svc, err := a.agentService()
	if err != nil {
		return nil, err
	}
	return svc.ListMessages(conversationID)
}

func (a *App) SendAgentMessage(conversationID, prompt string, profileIDs, skillNames []string, attachmentNote string) (aiagent.SendResult, error) {
	svc, err := a.agentService()
	if err != nil {
		return aiagent.SendResult{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 60*time.Second)
	defer cancel()
	return svc.Send(ctx, conversationID, prompt, profileIDs, skillNames, attachmentNote)
}

func (a *App) ApproveAndRunAgentPlan(conversationID, messageID string, profileIDs []string) (aiagent.Message, error) {
	svc, err := a.agentService()
	if err != nil {
		return aiagent.Message{}, err
	}
	ctx, cancel := context.WithTimeout(a.ctx, 2*time.Minute)
	defer cancel()
	return svc.ApproveAndRun(ctx, conversationID, messageID, profileIDs)
}
