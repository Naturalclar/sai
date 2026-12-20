package main

// 受けた JSON-RPC を 1 通ずつ SAI の `/mcp` に POST して、返ってきたものを書き出す（feed/mcp/sai-mcp.mjs と同じ決まり）。
// ツールの一覧も認可も SAI 側が決める。ここは中継だけで、何も足さない・削らない。
// tsnet に依存しない部分だけをここに置き、偽の /mcp（httptest）で確かめる。

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
)

// 応答の本文の上限。SAI の応答（sai_room_read の 50 件など）より十分大きく取る
const maxResponseBytes = 16 << 20

// Bridge は中継 1 本ぶんの状態。initialize の応答で決まった版と、サーバが返したセッション ID を以後のリクエストに付ける
type Bridge struct {
	Target string
	Client *http.Client
	// Write は 1 通を 1 行で書き出す（stdout）。並べて呼ばれるので、呼ぶ側で混ざらないようにしてある
	Write func(msg json.RawMessage)
	// Log は stderr に書く（stdout は MCP の配線そのもの）
	Log func(format string, a ...any)

	mu              sync.Mutex
	protocolVersion string
	sessionID       string
}

type rpcHead struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
}

// hasID は id があるか（通知には無い。null も「返事の要らないもの」とみなす）
func hasID(id json.RawMessage) bool {
	s := strings.TrimSpace(string(id))
	return s != "" && s != "null"
}

func (b *Bridge) errorFor(id json.RawMessage, message string) {
	if !hasID(id) {
		return
	}
	out, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(id),
		"error":   map[string]any{"code": -32000, "message": message},
	})
	b.Write(out)
}

// SSEMessages は SSE の本文から `data:` の中身を取り出す。イベントは空行で区切られ、`data:` が複数行ならつなぐ
func SSEMessages(text string) []string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	var out []string
	for _, block := range strings.Split(text, "\n\n") {
		var data []string
		for _, line := range strings.Split(block, "\n") {
			if rest, ok := strings.CutPrefix(line, "data:"); ok {
				data = append(data, strings.TrimPrefix(rest, " "))
			}
		}
		joined := strings.Join(data, "\n")
		if strings.TrimSpace(joined) != "" {
			out = append(out, joined)
		}
	}
	return out
}

// Forward は stdin の 1 行を中継する
func (b *Bridge) Forward(line []byte) {
	var head rpcHead
	if err := json.Unmarshal(line, &head); err != nil {
		b.Log("壊れた行: %.80s", line)
		return
	}
	req, err := http.NewRequest(http.MethodPost, b.Target, bytes.NewReader(line))
	if err != nil {
		b.errorFor(head.ID, fmt.Sprintf("中継の設定が壊れています: %v", err))
		return
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	b.mu.Lock()
	if b.protocolVersion != "" {
		req.Header.Set("MCP-Protocol-Version", b.protocolVersion)
	}
	if b.sessionID != "" {
		req.Header.Set("Mcp-Session-Id", b.sessionID)
	}
	b.mu.Unlock()

	res, err := b.Client.Do(req)
	if err != nil {
		b.errorFor(head.ID, fmt.Sprintf("SAI に届きません（%s）: %v", b.Target, err))
		return
	}
	defer res.Body.Close()
	if s := res.Header.Get("Mcp-Session-Id"); s != "" {
		b.mu.Lock()
		b.sessionID = s
		b.mu.Unlock()
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes+1))
	if err != nil {
		b.errorFor(head.ID, fmt.Sprintf("SAI の応答を読めません: %v", err))
		return
	}
	if len(body) > maxResponseBytes {
		b.errorFor(head.ID, "SAI の応答が大きすぎます")
		return
	}
	ok := res.StatusCode >= 200 && res.StatusCode < 300
	if res.StatusCode == http.StatusAccepted || strings.TrimSpace(string(body)) == "" {
		if !ok {
			b.errorFor(head.ID, fmt.Sprintf("SAI が受け付けませんでした: HTTP %d", res.StatusCode))
		}
		return
	}
	payloads := []string{string(body)}
	if strings.Contains(res.Header.Get("Content-Type"), "text/event-stream") {
		payloads = SSEMessages(string(body))
	}
	for _, p := range payloads {
		var msg struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Result  *struct {
				ProtocolVersion string `json:"protocolVersion"`
			} `json:"result"`
		}
		if json.Unmarshal([]byte(p), &msg) == nil && msg.JSONRPC == "2.0" {
			if head.Method == "initialize" && msg.Result != nil && msg.Result.ProtocolVersion != "" && bytes.Equal(bytes.TrimSpace(msg.ID), bytes.TrimSpace(head.ID)) {
				b.mu.Lock()
				b.protocolVersion = msg.Result.ProtocolVersion
				b.mu.Unlock()
			}
			var compact bytes.Buffer
			if json.Compact(&compact, []byte(p)) == nil {
				b.Write(compact.Bytes())
			}
			continue
		}
		// JSON-RPC ではない失敗（401 / 403 / 405 など。SAI は { error } を返す）
		reason := strings.TrimSpace(p)
		if len(reason) > 300 {
			reason = reason[:300]
		}
		var e struct {
			Error string `json:"error"`
		}
		if json.Unmarshal([]byte(p), &e) == nil && e.Error != "" {
			reason = e.Error
		}
		b.errorFor(head.ID, fmt.Sprintf("SAI が受け付けませんでした: HTTP %d %s", res.StatusCode, reason))
	}
}
