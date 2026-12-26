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

	member := store.Agent{ID: "gpt-pro", Name: "gpt-pro", DisplayName: "砚砚Pro", Adapter: "gpt-pro",
		Aliases: []string{"gpt-pro"}, Available: true, CustomName: true}
	t.Setenv("CLOWDER_PRO_AGENT_ID", member.ID)
	t.Setenv("CLOWDER_PRO_CONVERSATION_ID", "fixture-pro-review")
	t.Setenv("CLOWDER_PRO_PAIRING_FILE", ready.Text())
	srv, st, eng, db := newTestServer(t, member)
	pm := plugins.NewManager(filepath.Join(t.TempDir(), "plugins"), srv.runners)
	pm.SetBundledDirs()
	installed, err := pm.Install(ctx, plugins.InstallRequest{Source: plugin})
	if err != nil || len(installed.Installed) != 1 || installed.Installed[0].ID != member.Adapter {
		t.Fatalf("install fixture plugin: %+v, %v", installed, err)
	}
	emptyDir := t.TempDir()
	t.Cleanup(func() {
		empty := plugins.NewManager(emptyDir, srv.runners)
		empty.SetBundledDirs()
		empty.Reload()
	})
	if _, err := srv.runners.Get(member.Adapter); err != nil {
		t.Fatal(err)
	}

	testHTTP := httptest.NewServer(srv.Handler())
	t.Cleanup(testHTTP.Close)
	eng.SetCLIEnv(testHTTP.URL, "clowder", db)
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
		"content": "@gpt-pro /pro-review\nconversation: fixture-pro-review\npackage-sha256: " + hash + "\n\n" + body,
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
		"content": "@gpt-pro 普通点名不发审",
	}, http.StatusCreated, nil)
	eng.Wait()
	rows = read()
	if last := rows[len(rows)-1]; last.Status != store.StatusError || !strings.Contains(last.ErrorText, "票面") {
		t.Fatalf("ordinary prompt should fail before sending: %+v", last)
	}
	after, err := os.ReadFile(filepath.Join(mockDir, "submissions.jsonl"))
	if err != nil || string(after) != string(trace) {
		t.Fatalf("ordinary prompt changed the outbound fixture trace: %v", err)
	}
	t.Logf("Air verified one final with trigger %s, package %s, one browser submission, and durable ACK", posted.Message.ID, hash)
}
