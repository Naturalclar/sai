import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { pollLoop } from './pollLoop.ts'
import type { PrRepo, PrsResponse } from '../../shared/types.ts'

/** 一覧の PR を取り直す間隔（#548）。サーバも `gh pr list` を 60 秒覚えるので、これより短くしても `gh` は増えない */
export const SESSION_PRS_MS = 60_000

const NO_REPOS: PrRepo[] = []

/**
 * サイドバーのセッションに付ける PR の材料（#548。`GET /api/prs` の open な PR）。
 * **一覧の 3 秒のポーリングには載せない**（リポジトリの数だけ `gh` が走る）。開いたときと、見えている間は応答から 60 秒後、
 * 前回の取得開始から 60 秒以上たってタブに戻ったときに取る。通信失敗時は前の一覧を保つ。
 */
export function useSessionPrs(): PrRepo[] {
  const [repos, setRepos] = useState<PrRepo[]>(NO_REPOS)
  useEffect(() => pollSessionPrs(document, api.prs, setRepos), [])
  return repos
}

/** サイドバーの取得を始め、アンマウント時に呼ぶ停止処理を返す */
export function pollSessionPrs(
  tab: EventTarget & { readonly hidden: boolean },
  fetchPrs: () => Promise<PrsResponse>,
  setRepos: (repos: PrRepo[]) => void,
) {
  let alive = true
  let lastStart = -Infinity
  /** 取得ごとの番号と、画面に出した一番新しい番号。見切ったあとに返った古い応答で巻き戻さない（#941） */
  let started = 0
  let shown = 0
  const load = async () => {
    if (tab.hidden) return
    lastStart = Date.now()
    const mine = ++started
    const data = await fetchPrs()
    if (!alive || mine < shown) return
    shown = mine
    setRepos(data.available ? data.repos : NO_REPOS)
  }
  // 見切り（既定の 60 秒）は残す。返らない 1 本で二度と取り直さなくならないように（#765）。巻き戻りは番号で防ぐ
  const loop = pollLoop(load, () => SESSION_PRS_MS)
  const onVisible = () => {
    if (!tab.hidden && Date.now() - lastStart >= SESSION_PRS_MS) loop.kick()
  }
  tab.addEventListener('visibilitychange', onVisible)
  return () => {
    alive = false
    loop.stop()
    tab.removeEventListener('visibilitychange', onVisible)
  }
}
