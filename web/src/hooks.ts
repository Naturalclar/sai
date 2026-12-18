import { useCallback, useEffect, useRef, useState } from 'react'
import { pollLoop } from './pollLoop.ts'
import { PR_REPO_NAME } from '../../shared/prs.ts'

export const POLL_MS = 3000

export type Route =
  | { name: 'list' }
  /**
   * `ts` は検索から飛んできたとき（#230）と、発言へのリンク（#503）。その発言まで送って光らせる。
   * `side` はどちら側か（1 本の行から自分の入力と返答が**同じ ts** で 2 つ出るので、どちらかを名指しする）。無ければどちらでも
   */
  | { name: 'session'; id: string; ts?: string; side?: MessageSide }
  | { name: 'feed' }
  | { name: 'todo' }
  /** 新しいセッションを始める（#314） */
  | { name: 'new' }
  /** GitHub に出ている PR の一覧（#524） */
  | { name: 'prs' }
  /** 使用量の画面（#602） */
  | { name: 'usage' }
  /** dots との会話ログ（#872） */
  | { name: 'dots' }
  /** エージェント同士のチャットルーム（#951）。`thread` が無ければスレッドの一覧だけ */
  | { name: 'room'; thread?: string }
  /** PR 1 本（#524）。`repo` は `owner/repo` */
  | { name: 'pr'; repo: string; number: number }
  /** PR の解説（#881 の `/brief-pr`）をペインで見る（#887）。`repo` は `owner/repo` */
  | { name: 'pr-explain'; repo: string; number: number }

/** 発言のどちら側か（#503）。`me` = 自分の入力、`agent` = エージェントの発言 */
export type MessageSide = 'me' | 'agent'

export function parseRoute(hash: string): Route {
  // id は encodeURIComponent 済みなので `?` は含まれない（%3F になる）。後ろが検索から来た ts
  const m = hash.match(/^#\/s\/([^?]+)(?:\?(.*))?$/)
  if (m?.[1]) {
    let id: string
    try {
      id = decodeURIComponent(m[1])
    } catch {
      id = m[1] // 壊れた %-エンコードでも「そのセッションが無い」に落とす（画面を白くしない）
    }
    const q = new URLSearchParams(m[2] ?? '')
    const ts = q.get('ts')
    if (!ts) return { name: 'session', id }
    // 知らない値は付けない（検索の飛び先と同じ「どちらでも最初に見つかった方」に落ちる）
    const side = q.get('side')
    return side === 'me' || side === 'agent' ? { name: 'session', id, ts, side } : { name: 'session', id, ts }
  }
  if (hash === '#/feed') return { name: 'feed' }
  // 要対応（#224）。いま自分を待っているものだけ
  if (hash === '#/todo') return { name: 'todo' }
  if (hash === '#/new') return { name: 'new' }
  if (hash === '#/usage') return { name: 'usage' }
  if (hash === '#/dots') return { name: 'dots' }
  // チャットルーム（#951）。スレッドの id はサーバが振る UUID だけ（違う形は一覧へ）
  if (hash === '#/room' || hash.startsWith('#/room/')) {
    const thread = hash.match(/^#\/room\/([0-9a-f-]{36})$/)?.[1]
    return thread ? { name: 'room', thread } : { name: 'room' }
  }
  // GitHub の PR（#524）。1 本は `#/pr/<owner>/<repo>/<番号>`（番号は数字だけ。壊れていれば一覧へ）
  if (hash === '#/prs') return { name: 'prs' }
  // PR の解説のペイン（#887）も同じ形（`#/pr-explain/<owner>/<repo>/<番号>`）
  for (const name of ['pr', 'pr-explain'] as const) {
    if (!hash.startsWith(`#/${name}/`)) continue
    const at = prPath(hash.slice(name.length + 3))
    return at ? { name, ...at } : { name: 'prs' }
  }
  return { name: 'list' }
}

/**
 * `<owner>/<repo>/<番号>` を読む。番号は数字だけ。壊れていれば null（呼ぶ側は PR の一覧へ）。
 * 名前は `PR_REPO_NAME`（GitHub の名前に使える文字）だけ受ける。解説のペインの並び（localStorage）の検査 `paneLayout.ts` の `itemOf()` と同じで、
 * `prExplainHash()` で組み直しても読み戻せる（受けると、再読み込みやフォーカスの移動でペインが消えて URL とずれる）
 */
function prPath(rest: string): { repo: string; number: number } | null {
  const m = rest.match(/^([^/?#]+)\/([^/?#]+)\/([1-9][0-9]{0,8})$/)
  if (!m) return null
  try {
    const [owner, name] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)]
    const repo = `${owner}/${name}`
    return PR_REPO_NAME.test(repo) ? { repo, number: Number(m[3]) } : null
  } catch {
    return null
  }
}

/**
 * 検索の当たり（#230）・発言へのリンク（#503）へ飛ぶ hash。`ts` が無ければ普通のセッションの hash。
 * `side` を省くと、その ts のどちらでも先に見つかった方に着く（`side` を持たない古いリンクの形。検索の当たりは
 * 本文と入力のどちらで当たったか（`who`）を持っているので、#503 からは渡している）
 */
export function sessionHash(id: string, ts = '', side?: MessageSide): string {
  const base = `#/s/${encodeURIComponent(id)}`
  if (!ts) return base
  return `${base}?ts=${encodeURIComponent(ts)}${side ? `&side=${side}` : ''}`
}

export function useHashRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash))
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(location.hash))
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return route
}

/**
 * `useLocalState` の次の値。`next` は足す分か、前の値から足す分を作る関数。**関数が前の値をそのまま返したら前の値を返す**
 * （呼ぶ側は同じ値で描き直さず、localStorage にも書かない。#897）
 */
export function mergeLocal<T extends object>(prev: T, next: Partial<T> | ((prev: T) => Partial<T>)): T {
  const add = typeof next === 'function' ? next(prev) : next
  return add === prev ? prev : { ...prev, ...add }
}

/** `next` は足す分か、前の値から足す分を作る関数（非同期の結果で直すとき、前の値の上で組む。#897）。関数が前の値をそのまま返したら何もしない */
export function useLocalState<T extends object>(key: string, fallback: T): [T, (next: Partial<T> | ((prev: T) => Partial<T>)) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key)
      return raw ? { ...fallback, ...(JSON.parse(raw) as Partial<T>) } : fallback
    } catch {
      return fallback
    }
  })
  const update = useCallback(
    (next: Partial<T> | ((prev: T) => Partial<T>)) => {
      setValue((prev) => {
        const merged = mergeLocal(prev, next)
        if (merged === prev) return prev
        try {
          localStorage.setItem(key, JSON.stringify(merged))
        } catch {
          // 保存できなくても動く
        }
        return merged
      })
    },
    [key],
  )
  return [value, update]
}

export interface Polled<T> {
  data: T | null
  error: string | null
  updatedAt: Date | null
}

/** タブが裏にある間の間隔（#231）。表の 3 秒より大きく空ける */
export const HIDDEN_POLL_MS = 20000

export interface PollOptions {
  /**
   * タブが隠れている間も、この間隔で叩き続ける（省略すると隠れている間は止まる）。
   * **一覧だけに付ける。** 裏に回っている間に「あなたを待っています」が増えたことを、
   * タブの題名と通知で伝えるため（#231）。チャットやフィードは見ていないので止めたままでよい
   */
  hiddenMs?: number
  /**
   * これが変わったときだけ、取り直す前に data を空にする（省略すると deps が変わるたびに空にする）。
   * セッション画面は「前の 7 日を表示」（#477）で取り直すが、そこで空にするとチャットが作り直されて読んでいた場所を失う
   */
  resetKey?: string
}

/**
 * 3秒ごとに fetcher を叩く。レスポンスの rev が前と同じなら state を更新しない（= 再描画しない）。
 * タブが隠れている間は止まり、戻ったら即1回叩く。
 * **`hiddenMs` を渡したときだけ**、隠れている間もその間隔で叩き続ける。
 * 間隔は「前の要求が返ってから 3 秒」（`pollLoop`。#765。走っている要求は 1 本まで）
 */
export function usePolling<T extends { rev: string }>(fetcher: () => Promise<T>, deps: unknown[], options: PollOptions = {}): Polled<T> {
  const [state, setState] = useState<Polled<T>>({ data: null, error: null, updatedAt: null })
  const lastRev = useRef<string | null>(null)
  const { hiddenMs, resetKey } = options
  const lastReset = useRef<string | undefined>(undefined)

  // deps は呼び出し側が「この値が変わったら取り直す」と決めたもの
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const load = useCallback(fetcher, deps)

  useEffect(() => {
    let alive = true
    lastRev.current = null
    if (resetKey === undefined || resetKey !== lastReset.current) setState({ data: null, error: null, updatedAt: null })
    lastReset.current = resetKey

    const tick = async () => {
      if (document.hidden && !hiddenMs) return
      try {
        const next = await load()
        if (!alive) return
        if (next.rev === lastRev.current) {
          setState((s) => ({ ...s, error: null, updatedAt: new Date() }))
          return
        }
        lastRev.current = next.rev
        setState({ data: next, error: null, updatedAt: new Date() })
      } catch (err) {
        if (alive) setState((s) => ({ ...s, error: err instanceof Error ? err.message : String(err), updatedAt: new Date() }))
      }
    }

    // 表と裏で間隔が違う（裏は hiddenMs。渡されていなければ張らない）。切り替わるたびに取り直す
    const loop = pollLoop(tick, () => (document.hidden ? (hiddenMs ?? 0) : POLL_MS))
    const onVisible = () => {
      loop.rearm()
      // 表に戻ったら待たずに 1 回。裏へ回ったときは次の周期でよい
      if (!document.hidden) loop.kick()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      loop.stop()
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load, hiddenMs, resetKey])

  return state
}

/**
 * メディアクエリが当たるか。最初の描画では false で、effect で本当の値に更新し、以後は変化に追従する
 * （描画中に matchMedia を呼ばない）
 */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false)
  useEffect(() => {
    const mq = window.matchMedia(query)
    const update = () => setMatches(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [query])
  return matches
}
