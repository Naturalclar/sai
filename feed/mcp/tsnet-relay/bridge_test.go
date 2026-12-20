package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// 偽の /mcp。initialize はセッション ID を返し、通知は 202、tools/list は SSE、それ以外は 403（SAI と同じ { error }）
func fakeSAI(t *testing.T, seen *[]http.Header) *httptest.Server {
	var mu sync.Mutex
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		*seen = append(*seen, r.Header.Clone())
		mu.Unlock()
		raw, _ := io.ReadAll(r.Body)
		var body struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Errorf("中継が JSON でない本文を送った: %s", raw)
		}
		switch body.Method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Mcp-Session-Id", "sess-1")
			w.Write([]byte(`{"jsonrpc":"2.0","id":` + string(body.ID) + `,"result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}}}}`))
		case "notifications/initialized":
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			w.Header().Set("Content-Type", "text/event-stream")
			w.Write([]byte("event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":" + string(body.ID) + ",\"result\":{\"tools\":[{\"name\":\"sai_room_threads\"}]}}\n\n"))
		default:
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			w.Write([]byte(`{"error":"MCP を使う許可がありません"}`))
		}
	}))
}

func collect() (*[]string, func(json.RawMessage)) {
	var mu sync.Mutex
	out := []string{}
	return &out, func(m json.RawMessage) {
		mu.Lock()
		defer mu.Unlock()
		out = append(out, string(m))
	}
}

func TestBridgeRelaysAndCarriesSession(t *testing.T) {
	var seen []http.Header
	srv := fakeSAI(t, &seen)
	defer srv.Close()
	out, write := collect()
	b := &Bridge{Target: srv.URL + "/mcp", Client: srv.Client(), Write: write, Log: t.Logf}

	b.Forward([]byte(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`))
	b.Forward([]byte(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	b.Forward([]byte(`{"jsonrpc":"2.0","id":"a","method":"tools/list"}`))

	if len(*out) != 2 {
		t.Fatalf("返事は initialize と tools/list の 2 通（通知には返さない）: %v", *out)
	}
	if !strings.Contains((*out)[1], `"sai_room_threads"`) || !strings.Contains((*out)[1], `"id":"a"`) {
		t.Errorf("SSE の中身をそのまま 1 行で返す: %s", (*out)[1])
	}
	if strings.Contains((*out)[1], "\n") {
		t.Errorf("1 通は 1 行: %q", (*out)[1])
	}
	last := seen[len(seen)-1]
	if last.Get("Mcp-Session-Id") != "sess-1" || last.Get("MCP-Protocol-Version") != "2025-06-18" {
		t.Errorf("initialize のあとはセッション ID と版を付ける: %v", last)
	}
	if seen[0].Get("Mcp-Session-Id") != "" {
		t.Errorf("initialize の前はセッション ID を付けない")
	}
	if !strings.Contains(seen[0].Get("Accept"), "text/event-stream") {
		t.Errorf("Accept に SSE も入れる: %v", seen[0])
	}
}

func TestBridgeTurnsHTTPErrorIntoRPCError(t *testing.T) {
	var seen []http.Header
	srv := fakeSAI(t, &seen)
	defer srv.Close()
	out, write := collect()
	b := &Bridge{Target: srv.URL + "/mcp", Client: srv.Client(), Write: write, Log: t.Logf}

	b.Forward([]byte(`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"sai_room_post"}}`))
	if len(*out) != 1 || !strings.Contains((*out)[0], `"id":7`) || !strings.Contains((*out)[0], "HTTP 403 MCP を使う許可がありません") {
		t.Fatalf("403 は同じ id の JSON-RPC のエラーで返す: %v", *out)
	}
	*out = (*out)[:0]
	b.Forward([]byte(`{"jsonrpc":"2.0","method":"notifications/whatever"}`))
	if len(*out) != 0 {
		t.Errorf("id の無いものには失敗でも返さない: %v", *out)
	}
}

func TestBridgeUnreachable(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	url := srv.URL + "/mcp"
	srv.Close()
	out, write := collect()
	b := &Bridge{Target: url, Client: http.DefaultClient, Write: write, Log: t.Logf}
	b.Forward([]byte(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	if len(*out) != 1 || !strings.Contains((*out)[0], "SAI に届きません") {
		t.Fatalf("届かないときは理由つきのエラー: %v", *out)
	}
}

func TestBridgeIgnoresBrokenLine(t *testing.T) {
	out, write := collect()
	b := &Bridge{Target: "https://example.invalid/mcp", Client: http.DefaultClient, Write: write, Log: t.Logf}
	b.Forward([]byte(`not json`))
	if len(*out) != 0 {
		t.Errorf("壊れた行は送らず、何も返さない: %v", *out)
	}
}

func TestSSEMessages(t *testing.T) {
	got := SSEMessages("event: message\r\ndata: {\"a\":\r\ndata: 1}\r\n\r\n: comment\n\ndata: {\"b\":2}\n\n")
	if len(got) != 2 || got[0] != "{\"a\":\n1}" || got[1] != "{\"b\":2}" {
		t.Fatalf("got %q", got)
	}
}

func TestServeStdioSkipsBlankLinesAndWaits(t *testing.T) {
	var seen []http.Header
	srv := fakeSAI(t, &seen)
	defer srv.Close()
	out, write := collect()
	b := &Bridge{Target: srv.URL + "/mcp", Client: srv.Client(), Write: write, Log: t.Logf}
	serveStdio(strings.NewReader("\n{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n\n"), b)
	if len(*out) != 1 || len(seen) != 1 {
		t.Fatalf("空行は送らない・終わる前に返事を書き終える: out=%v seen=%d", *out, len(seen))
	}
}
