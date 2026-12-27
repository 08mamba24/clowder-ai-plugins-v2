// Run in Air's internal/server test package using the command in README.md.
package server

import (
	"bufio"
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/meow-club/clowder-ai-air/internal/engine"
	"github.com/meow-club/clowder-ai-air/internal/plugins"
	"github.com/meow-club/clowder-ai-air/internal/store"
)

func TestGptProExternalACP(t *testing.T) {
	ctx := context.Background()
	plugin := os.Getenv("CLOWDER_PRO_PLUGIN_SOURCE")
	legacy := os.Getenv("CLOWDER_PRO_LEGACY_SOURCE")
	if !filepath.IsAbs(plugin) || !filepath.IsAbs(legacy) {
		t.Fatal("CLOWDER_PRO_PLUGIN_SOURCE and CLOWDER_PRO_LEGACY_SOURCE must be absolute source directories")
	}
	mockDir := t.TempDir()
	// Native Messaging uses a Unix socket. Resolve the temporary root to keep its name short.
	mockDir, err := filepath.EvalSymlinks(mockDir)
	if err != nil {
		t.Fatal(err)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	chrome := exec.Command(node, filepath.Join(plugin, "tests", "chrome-fixture.mjs"), legacy, mockDir)
	chrome.Env = []string{"HOME=" + mockDir}
	stdin, err := chrome.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := chrome.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	chrome.Stderr = os.Stderr
	if err := chrome.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = stdin.Close()
		if err := chrome.Wait(); err != nil {
			t.Errorf("Chrome fixture: %v", err)
		}
	})
	ready := bufio.NewScanner(stdout)
	if !ready.Scan() {
		t.Fatalf("Chrome fixture not ready: %v", ready.Err())
	}

	t.Setenv("CLOWDER_PRO_AGENT_ID", "")
	t.Setenv("CLOWDER_PRO_CONVERSATION_ID", "")
	t.Setenv("CLOWDER_PRO_PAIRING_FILE", "")
	srv, st, eng, db := newTestServer(t)
	pm := plugins.NewManager(filepath.Join(t.TempDir(), "plugins"), srv.runners)
	pm.SetBundledDirs()
	srv.SetPluginsManager(pm)
	emptyDir := t.TempDir()
	t.Cleanup(func() {
		empty := plugins.NewManager(emptyDir, srv.runners)
		empty.SetBundledDirs()
		empty.Reload()
	})
	testHTTP := httptest.NewServer(srv.Handler())
	t.Cleanup(testHTTP.Close)
	eng.SetCLIEnv(testHTTP.URL, "clowder", db)
	var installed plugins.InstallResult
	postJSON(t, srv.Handler(), "/api/v1/plugins/install", plugins.InstallRequest{Source: plugin}, http.StatusOK, &installed, withLocal)
	if len(installed.Installed) != 1 || installed.Installed[0].ID != "gpt-pro" {
		t.Fatalf("install fixture plugin: %+v", installed)
	}
	settingsRoute := "/api/v1/plugins/gpt-pro/settings"
	settings := plugins.SaveSettingsRequest{Values: map[string]any{
		"conversationUrl": "https://example.invalid/c/fixture-pro-review", "pairingFile": ready.Text(),
	}}
	doJSON(t, srv.Handler(), http.MethodPut, settingsRoute, settings, http.StatusBadRequest, nil, withLocal)
	settings.Values["conversationUrl"] = "https://chatgpt.com/c/fixture-pro-review"
	doJSON(t, srv.Handler(), http.MethodPut, settingsRoute, settings, http.StatusOK, nil, withLocal)
	postJSON(t, srv.Handler(), "/api/v1/plugins/install", plugins.InstallRequest{Source: plugin}, http.StatusOK, nil, withLocal)
	var snapshot plugins.SettingsSnapshot
	getJSON(t, srv.Handler(), settingsRoute, &snapshot, withLocal)
	if !snapshot.Configured || snapshot.Values["conversationUrl"] != settings.Values["conversationUrl"] {
		t.Fatalf("plugin reinstall did not retain settings: %+v", snapshot)
	}
	var member store.Agent
	postJSON(t, srv.Handler(), "/api/v1/agents", store.Agent{
		Name: "砚砚Pro", DisplayName: "砚砚Pro", Adapter: "gpt-pro", Available: true,
	}, http.StatusCreated, &member, withLocal)
	if member.ID == "" || member.ID == "gpt-pro" || member.Adapter != "gpt-pro" {
		t.Fatalf("expected a UI-style generated member ID: %+v", member)
	}
	tp, err := st.CreateTopic(ctx, store.Topic{Title: "模拟终审", PreferredAgentIDs: []string{member.ID}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.CreateMessage(ctx, store.Message{TopicID: tp.ID, SenderType: store.SenderUser,
		Channel: store.ChannelPublic, Status: store.StatusComplete, Content: "模拟历史负控 HISTORY_MUST_STAY_LOCAL"})
	if err != nil {
		t.Fatal(err)
	}

	path := "/api/v1/topics/" + tp.ID
	const body = "离线模拟票：核对 2 + 2 = 4。"
	const hash = "75c3a34103b5e3a9acfa128bb969ce53bd72590c880144ca151a39050bdec6ad"
	var posted engine.PostResult
	postJSON(t, srv.Handler(), path+"/messages", map[string]string{
		"content": "@砚砚Pro /pro-review\nconversation: fixture-pro-review\npackage-sha256: " + hash + "\n\n" + body,
	}, http.StatusCreated, &posted)
	eng.Wait()

	read := func() []store.Message {
		t.Helper()
		var response struct{ Messages []store.Message }
		getJSON(t, srv.Handler(), path+"/messages?compact=1&limit=50", &response)
		return response.Messages
	}
	receipt := func(rows []store.Message) store.Message {
		t.Helper()
		var result store.Message
		for _, row := range rows {
			if strings.HasPrefix(row.Content, "砚砚Pro 回执") {
				if result.ID != "" {
					t.Fatal("duplicated final verdict in Air")
				}
				result = row
			}
		}
		if result.ID == "" {
			t.Fatalf("no verdict: %+v", rows)
		}
		return result
	}
	first := receipt(read())
	if first.Status != store.StatusComplete || first.AgentID != member.ID || first.TriggerMessageID != posted.Message.ID ||
		!strings.Contains(first.Content, fmt.Sprintf("%s %s fixture-pro-review fixture-user-1 fixture-assistant-fixture-user-1", posted.Message.ID, hash)) {
		t.Fatalf("unbound verdict: %+v", first)
	}
	// A normal Air retry reuses the original human source and ACKs only after the verdict is stored.
	if err := eng.RetryAgent(ctx, tp.ID, member.ID); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	rows := read()
	if receipt(rows).ID != first.ID || !strings.Contains(rows[len(rows)-1].Content, "已确认收件") {
		t.Fatalf("retry should only acknowledge the stored verdict: %+v", rows[len(rows)-1])
	}

	trace, err := os.ReadFile(filepath.Join(mockDir, "submissions.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(string(trace), "\n") != 1 || !strings.Contains(string(trace), body) ||
		strings.Contains(string(trace), "HISTORY_MUST_STAY_LOCAL") {
		t.Fatalf("outbound fixture trace mismatch: %q", trace)
	}
	ledger, err := os.ReadFile(filepath.Join(mockDir, "delivery-ledger.json"))
	if err != nil || !strings.Contains(string(ledger), "assistantReturnAckedAt") ||
		strings.Contains(string(ledger), `"assistantReturn":`) {
		t.Fatalf("post-commit ACK not recorded in fixture ledger: %v %s", err, ledger)
	}
	postJSON(t, srv.Handler(), path+"/messages", map[string]string{
		"content": "只在 Air 说，未显式点名",
	}, http.StatusCreated, nil)
	eng.Wait()
	rows = read()
	if last := rows[len(rows)-1]; last.Status != store.StatusError || !strings.Contains(last.ErrorText, "开头点名") {
		t.Fatalf("implicit routing should stop before sending: %+v", last)
	}
	var chat engine.PostResult
	postJSON(t, srv.Handler(), path+"/messages", map[string]string{
		"content": "@砚砚Pro hi",
	}, http.StatusCreated, &chat)
	eng.Wait()
	rows = read()
	chatReply := rows[len(rows)-1]
	if chatReply.Status != store.StatusComplete || chatReply.TriggerMessageID != chat.Message.ID || !strings.Contains(chatReply.Content, "你好，收到：hi") {
		t.Fatalf("explicit chat did not return to its Air message: %+v", chatReply)
	}
	postJSON(t, srv.Handler(), path+"/messages", map[string]string{
		"content": "@砚砚Pro 继续聊",
	}, http.StatusCreated, nil)
	eng.Wait()
	rows = read()
	if last := rows[len(rows)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "你好，收到：继续聊") {
		t.Fatalf("follow-up chat did not complete: %+v", last)
	}
	if err := eng.RetryAgent(ctx, tp.ID, member.ID); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	rows = read()
	if last := rows[len(rows)-1]; last.Status != store.StatusComplete || !strings.Contains(last.Content, "原聊天回复已归档") {
		t.Fatalf("retry should recover the stored chat reply: %+v", last)
	}
	after, err := os.ReadFile(filepath.Join(mockDir, "submissions.jsonl"))
	if err != nil || string(after) != string(trace)+"\"hi\"\n\"继续聊\"\n" {
		t.Fatalf("chat should send each explicit human body once without other Air context: %v %q", err, after)
	}
	ledger, err = os.ReadFile(filepath.Join(mockDir, "delivery-ledger.json"))
	if err != nil || strings.Count(string(ledger), "assistantReturnAckedAt") != 3 || strings.Contains(string(ledger), `"assistantReturn":`) {
		t.Fatalf("expected post-commit ACKs for the review and both chat replies: %v %s", err, ledger)
	}
	peerHandoff, err := st.CreateMessage(ctx, store.Message{
		TopicID:    tp.ID,
		SenderType: store.SenderAgent,
		SenderName: "斑斑",
		AgentID:    "antigravity",
		Channel:    store.ChannelPublic,
		Status:     store.StatusComplete,
		Content:    "只给人类看的过渡说明 HANDOFF_PROSE_MUST_STAY_LOCAL",
		Action: &store.ActionIntent{
			Action:  "handoff",
			Targets: []string{member.ID},
			Goal:    "@砚砚Pro 来自同伴的传球",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.CreateMessage(ctx, store.Message{
		TopicID:          tp.ID,
		SenderType:       store.SenderAgent,
		SenderName:       member.DisplayName,
		AgentID:          member.ID,
		Channel:          store.ChannelPublic,
		Status:           store.StatusError,
		TriggerMessageID: peerHandoff.ID,
	}); err != nil {
		t.Fatal(err)
	}
	if err := eng.RetryAgent(ctx, tp.ID, member.ID); err != nil {
		t.Fatal(err)
	}
	eng.Wait()
	rows = read()
	handoffReply := rows[len(rows)-1]
	if handoffReply.Status != store.StatusComplete || handoffReply.TriggerMessageID != peerHandoff.ID || !strings.Contains(handoffReply.Content, "你好，收到：来自同伴的传球") {
		t.Fatalf("agent handoff did not return to its source message: %+v", handoffReply)
	}
	finalTrace, err := os.ReadFile(filepath.Join(mockDir, "submissions.jsonl"))
	if err != nil || string(finalTrace) != string(after)+"\"来自同伴的传球\"\n" || strings.Contains(string(finalTrace), "HANDOFF_PROSE_MUST_STAY_LOCAL") {
		t.Fatalf("handoff should send only the explicit handoff goal: %v %q", err, finalTrace)
	}
	// v0.5.0: reinstall keeps the global binding, and per-topic bindings route
	// through the installed plugin without touching Chrome-side state.
	settings.Values["unboundPolicy"] = "global"
	doJSON(t, srv.Handler(), http.MethodPut, settingsRoute, settings, http.StatusOK, nil, withLocal)
	postJSON(t, srv.Handler(), "/api/v1/plugins/install", plugins.InstallRequest{Source: plugin}, http.StatusOK, nil, withLocal)
	getJSON(t, srv.Handler(), settingsRoute, &snapshot, withLocal)
	if !snapshot.Configured || snapshot.Values["conversationUrl"] != settings.Values["conversationUrl"] ||
		snapshot.Values["pairingFile"] != settings.Values["pairingFile"] || snapshot.Values["unboundPolicy"] != "global" {
		t.Fatalf("reinstall did not retain the global binding and unbound policy: %+v", snapshot)
	}

	readTopic := func(topicID string) []store.Message {
		t.Helper()
		var response struct {
			Messages []store.Message
		}
		getJSON(t, srv.Handler(), "/api/v1/topics/"+topicID+"/messages?compact=1&limit=50", &response)
		return response.Messages
	}
	lastReply := func(topicID string, triggerID string) store.Message {
		t.Helper()
		rows := readTopic(topicID)
		if len(rows) == 0 || rows[len(rows)-1].TriggerMessageID != triggerID {
			t.Fatalf("expected the latest reply to answer the trigger: %+v", rows)
		}
		return rows[len(rows)-1]
	}

	topicB, err := st.CreateTopic(ctx, store.Topic{Title: "逐话题绑定", PreferredAgentIDs: []string{member.ID}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	pathB := "/api/v1/topics/" + topicB.ID
	var statusPost engine.PostResult
	postJSON(t, srv.Handler(), pathB+"/messages", map[string]string{
		"content": "@砚砚Pro /pro-status",
	}, http.StatusCreated, &statusPost)
	eng.Wait()
	statusReply := lastReply(topicB.ID, statusPost.Message.ID)
	if statusReply.Status != store.StatusComplete || !strings.Contains(statusReply.Content, "未绑定") ||
		!strings.Contains(statusReply.Content, "fixture-topic-chat") {
		t.Fatalf("/pro-status should list the unbound topic and the authorized chats: %+v", statusReply)
	}
	var bindPost engine.PostResult
	postJSON(t, srv.Handler(), pathB+"/messages", map[string]string{
		"content": "@砚砚Pro /pro-bind https://chatgpt.com/c/fixture-topic-chat",
	}, http.StatusCreated, &bindPost)
	eng.Wait()
	bindReply := lastReply(topicB.ID, bindPost.Message.ID)
	if bindReply.Status != store.StatusComplete || !strings.Contains(bindReply.Content, "已绑定本话题到 fixture-topic-chat") {
		t.Fatalf("/pro-bind should confirm the topic binding: %+v", bindReply)
	}
	var chatB engine.PostResult
	postJSON(t, srv.Handler(), pathB+"/messages", map[string]string{
		"content": "@砚砚Pro hi",
	}, http.StatusCreated, &chatB)
	eng.Wait()
	chatBReply := lastReply(topicB.ID, chatB.Message.ID)
	if chatBReply.Status != store.StatusComplete ||
		!strings.HasPrefix(chatBReply.Content, "<!-- air-pro-chat/1 "+chatB.Message.ID) ||
		!strings.Contains(chatBReply.Content, " fixture-topic-chat ") {
		t.Fatalf("topic B chat should return through its own conversation: %+v", chatBReply)
	}

	// The original topic stays on the global default conversation.
	var chatA2 engine.PostResult
	postJSON(t, srv.Handler(), path+"/messages", map[string]string{
		"content": "@砚砚Pro hi",
	}, http.StatusCreated, &chatA2)
	eng.Wait()
	chatA2Reply := lastReply(tp.ID, chatA2.Message.ID)
	if chatA2Reply.Status != store.StatusComplete ||
		!strings.HasPrefix(chatA2Reply.Content, "<!-- air-pro-chat/1 "+chatA2.Message.ID) ||
		!strings.Contains(chatA2Reply.Content, " fixture-pro-review ") {
		t.Fatalf("unbound topic A chat should keep the global conversation: %+v", chatA2Reply)
	}
	perTopic, err := os.ReadFile(filepath.Join(mockDir, "submissions.jsonl"))
	if err != nil || string(perTopic) != string(finalTrace)+"\"hi\"\n\"hi\"\n" {
		t.Fatalf("per-topic chat trace mismatch: %v %q", err, perTopic)
	}
	ledger, err = os.ReadFile(filepath.Join(mockDir, "delivery-ledger.json"))
	if err != nil || strings.Count(string(ledger), "assistantReturnAckedAt") != 4 {
		t.Fatalf("expected the follow-up chat to acknowledge its predecessor: %v %s", err, ledger)
	}

	// The block policy refuses unbound chats in Air before any submission.
	settings.Values["unboundPolicy"] = "block"
	doJSON(t, srv.Handler(), http.MethodPut, settingsRoute, settings, http.StatusOK, nil, withLocal)
	topicC, err := st.CreateTopic(ctx, store.Topic{Title: "停发策略", PreferredAgentIDs: []string{member.ID}}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var chatC engine.PostResult
	postJSON(t, srv.Handler(), "/api/v1/topics/"+topicC.ID+"/messages", map[string]string{
		"content": "@砚砚Pro hi",
	}, http.StatusCreated, &chatC)
	eng.Wait()
	chatCReply := lastReply(topicC.ID, chatC.Message.ID)
	if chatCReply.Status != store.StatusError || !strings.Contains(chatCReply.ErrorText, "尚未绑定") {
		t.Fatalf("block policy should stop the unbound chat with guidance: %+v", chatCReply)
	}
	blocked, err := os.ReadFile(filepath.Join(mockDir, "submissions.jsonl"))
	if err != nil || string(blocked) != string(perTopic) {
		t.Fatalf("block policy must not submit anything: %v %q", err, blocked)
	}
	settings.Values["unboundPolicy"] = "global"
	doJSON(t, srv.Handler(), http.MethodPut, settingsRoute, settings, http.StatusOK, nil, withLocal)
	t.Logf("Air verified per-topic bindings, the block policy, and the retained global default")
	t.Logf("Air verified a review, two ordinary chat turns, a deduplicated retry, and an agent handoff through the installed plugin")
}
