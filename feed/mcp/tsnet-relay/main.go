// sai-tsnet-relay: 同じマシンで動くエージェントを、tailnet の**別の端末（タグ付き）**として SAI の `/mcp` に繋ぐ stdio の MCP サーバ。
//
// SAI のルーム（#951）は、名前（room_as）を端末ごとの grant で決め、ループバックからは使わせない。
// SAI と同じ Mac mini で動くエージェント（Claude Duet を動かす Claude Code など）は、そのままだと
// 人（Jesse）のログインの端末から出るか、ループバックになってしまう。この中継は tsnet で専用のノード
// （例: agent-duet、tag:agent-duet）を立て、そのノードの身元で Serve の URL に POST する。
// SAI は whois でタグ付きの端末と見て、そのタグの grant（tools: ["room"], room_as: "duet"）だけを渡す。
//
// - stdio だけで話す。**ポートを開けない**（ほかのプロセス・ブラウザから叩かれる口を作らない）
// - 起動したノードに -require-tag のタグが付いていなければ、何も中継せずに終わる（人のログインで繋がったノードを使わない）
// - 鍵は最初の 1 回だけ環境変数 TS_AUTHKEY で渡す（tsnet が読む）。この中継は鍵を引数・ファイルで受けない
// - ログイン用の URL は出さない（押すと人のログインでノードが入るため）
// - 同じ state dir を 2 つのプロセスで使わない（ロックを取れなければ終わる）
//
// 使い方（Claude Code の例。詳しくは docs/tailnet.md の「同じマシンのエージェントを別の端末として入れる」）:
//
//	claude mcp add sai-duet -- /path/to/sai-tsnet-relay \
//	  -hostname agent-duet -require-tag tag:agent-duet \
//	  -state-dir "$HOME/Library/Application Support/sai-tsnet-relay/agent-duet" \
//	  -target https://<SAI のマシン>.<tailnet>.ts.net/mcp
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"tailscale.com/tsnet"
)

var logger = log.New(os.Stderr, "[sai-tsnet-relay] ", 0)

func logf(format string, a ...any) { logger.Printf(format, a...) }

type options struct {
	hostname   string
	requireTag string
	stateDir   string
	target     string
	upTimeout  time.Duration
	verbose    bool
}

func parseOptions(args []string) (options, error) {
	var o options
	fs := flag.NewFlagSet("sai-tsnet-relay", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.StringVar(&o.hostname, "hostname", "", "tailnet 上のノード名（例: agent-duet）")
	fs.StringVar(&o.requireTag, "require-tag", "", "このノードに付いているべきタグ（例: tag:agent-duet）。付いていなければ中継しない")
	fs.StringVar(&o.stateDir, "state-dir", "", "ノードの状態を置くディレクトリ（エージェントごとに分ける。0700 にする）")
	fs.StringVar(&o.target, "target", "", "SAI の /mcp（https://<SAI のマシン>.<tailnet>.ts.net/mcp）")
	fs.DurationVar(&o.upTimeout, "up-timeout", 60*time.Second, "tailnet に繋がるまで待つ時間")
	fs.BoolVar(&o.verbose, "verbose", false, "tsnet の内部ログも stderr に出す")
	if err := fs.Parse(args); err != nil {
		return o, err
	}
	if o.hostname == "" || o.requireTag == "" || o.stateDir == "" || o.target == "" {
		return o, errors.New("-hostname / -require-tag / -state-dir / -target はどれも要ります")
	}
	if !strings.HasPrefix(o.requireTag, "tag:") {
		return o, fmt.Errorf("-require-tag は tag: で始めます（%q）", o.requireTag)
	}
	u, err := url.Parse(o.target)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.Path != "/mcp" || u.RawQuery != "" || u.User != nil {
		return o, fmt.Errorf("-target は https://<SAI のマシン>.<tailnet>.ts.net/mcp の形にします（%q）", o.target)
	}
	return o, nil
}

// hasTag は起動したノードに、求めたタグが付いているか
func hasTag(tags []string, want string) bool { return slices.Contains(tags, want) }

// userLogf は tsnet の利用者向けのログ。ログイン用の URL だけは出さない（押すと人のログインでノードが入る）
func userLogf(format string, a ...any) {
	line := fmt.Sprintf(format, a...)
	if strings.Contains(line, "login.tailscale.com") || strings.Contains(line, "go to:") {
		logf("まだ tailnet に入っていません。タグ付きの鍵を TS_AUTHKEY に入れて 1 回だけ起動してください（人のログインでは入れません）")
		return
	}
	logf("%s", line)
}

func run() int {
	o, err := parseOptions(os.Args[1:])
	if err != nil {
		logf("%v", err)
		logf("使い方: sai-tsnet-relay -hostname agent-duet -require-tag tag:agent-duet -state-dir <dir> -target https://<SAI のマシン>.<tailnet>.ts.net/mcp")
		return 2
	}
	if err := os.MkdirAll(o.stateDir, 0o700); err != nil {
		logf("state dir を作れません: %v", err)
		return 1
	}
	if err := os.Chmod(o.stateDir, 0o700); err != nil {
		logf("state dir を 0700 にできません: %v", err)
		return 1
	}
	unlock, err := lockDir(o.stateDir)
	if err != nil {
		logf("%v", err)
		return 1
	}
	defer unlock()

	srv := &tsnet.Server{
		Hostname:      o.hostname,
		Dir:           o.stateDir,
		AdvertiseTags: []string{o.requireTag},
		UserLogf:      userLogf,
		Logf:          func(string, ...any) {},
	}
	if o.verbose {
		srv.Logf = logf
	} else {
		// tsnet の中の部品（プロキシの判定など）は標準の log に直接書くので、それも黙らせる。stdout には元から出ない
		log.SetOutput(io.Discard)
	}
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), o.upTimeout)
	st, err := srv.Up(ctx)
	cancel()
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) {
			logf("%s のあいだに tailnet に繋がりませんでした。初回ならタグ付きの鍵を TS_AUTHKEY に入れて起動してください", o.upTimeout)
		} else {
			logf("tailnet に繋がりません: %v", err)
		}
		return 1
	}
	var tags []string
	if st.Self != nil && st.Self.Tags != nil {
		tags = st.Self.Tags.AsSlice()
	}
	if !hasTag(tags, o.requireTag) {
		logf("このノードに %s が付いていません（付いているタグ: %v）。人のログインで繋がった可能性があるので中継しません。state dir を消して、タグ付きの鍵で入れ直してください", o.requireTag, tags)
		return 1
	}
	logf("%s（%s）として繋がりました。中継先: %s（stdin が閉じたら終わります）", o.hostname, o.requireTag, o.target)

	var outMu sync.Mutex
	out := bufio.NewWriter(os.Stdout)
	b := &Bridge{
		Target: o.target,
		Client: srv.HTTPClient(),
		Write: func(msg json.RawMessage) {
			outMu.Lock()
			defer outMu.Unlock()
			out.Write(msg)
			out.WriteByte('\n')
			out.Flush()
		},
		Log: logf,
	}
	serveStdio(os.Stdin, b)
	return 0
}

// serveStdio は stdin を 1 行 = 1 通で読み、並べて中継する（待つツールが長くかかっても他を止めない）。
// stdin が閉じたら、走っているものを待って戻る
func serveStdio(in io.Reader, b *Bridge) {
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 0, 64*1024), maxResponseBytes)
	var wg sync.WaitGroup
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		wg.Add(1)
		go func(l []byte) {
			defer wg.Done()
			b.Forward(l)
		}([]byte(line))
	}
	if err := sc.Err(); err != nil {
		logf("stdin を読めません: %v", err)
	}
	wg.Wait()
}

func main() { os.Exit(run()) }
