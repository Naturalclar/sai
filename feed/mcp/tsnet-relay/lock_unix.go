//go:build unix

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// lockDir は state dir を 1 つのプロセスだけが使うようにする。取れなければ（別の中継が使っている）断る
func lockDir(dir string) (func(), error) {
	f, err := os.OpenFile(filepath.Join(dir, ".relay.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("ロックのファイルを開けません: %w", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("%s は別の中継が使っています（同じノードを 2 つ立てない）", dir)
	}
	return func() {
		syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		f.Close()
	}, nil
}
