package main

import (
	"strings"
	"testing"
)

func TestParseOptions(t *testing.T) {
	ok := []string{"-hostname", "agent-duet", "-require-tag", "tag:agent-duet", "-state-dir", "/tmp/x", "-target", "https://mini.example.ts.net/mcp"}
	if _, err := parseOptions(ok); err != nil {
		t.Fatalf("正しい指定を断った: %v", err)
	}
	bad := map[string][]string{
		"足りない":        {"-hostname", "agent-duet"},
		"tag: で始まらない": {"-hostname", "a", "-require-tag", "agent-duet", "-state-dir", "/tmp/x", "-target", "https://mini.example.ts.net/mcp"},
		"http":        {"-hostname", "a", "-require-tag", "tag:a", "-state-dir", "/tmp/x", "-target", "http://mini.example.ts.net/mcp"},
		"/mcp でない":    {"-hostname", "a", "-require-tag", "tag:a", "-state-dir", "/tmp/x", "-target", "https://mini.example.ts.net/api/room"},
		"クエリ付き":       {"-hostname", "a", "-require-tag", "tag:a", "-state-dir", "/tmp/x", "-target", "https://mini.example.ts.net/mcp?x=1"},
		"ユーザー付き":      {"-hostname", "a", "-require-tag", "tag:a", "-state-dir", "/tmp/x", "-target", "https://u@mini.example.ts.net/mcp"},
	}
	for name, args := range bad {
		if _, err := parseOptions(args); err == nil {
			t.Errorf("%s: 断るべき指定を通した", name)
		}
	}
}

func TestHasTag(t *testing.T) {
	if !hasTag([]string{"tag:x", "tag:agent-duet"}, "tag:agent-duet") {
		t.Error("付いているタグを見落とした")
	}
	if hasTag(nil, "tag:agent-duet") || hasTag([]string{"tag:agent-dots"}, "tag:agent-duet") {
		t.Error("タグの無いノード・別のタグのノードを通した")
	}
}

func TestLockDirRefusesSecondHolder(t *testing.T) {
	dir := t.TempDir()
	unlock, err := lockDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lockDir(dir); err == nil || !strings.Contains(err.Error(), "別の中継") {
		t.Fatalf("2 つ目はロックを取れない: %v", err)
	}
	unlock()
	again, err := lockDir(dir)
	if err != nil {
		t.Fatalf("外したあとは取れる: %v", err)
	}
	again()
}
