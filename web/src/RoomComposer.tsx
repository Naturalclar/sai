import { useEffect, useRef, useState } from 'react'
import type { RoomPostRequest } from '../../shared/room.ts'
import { ROOM_TEXT_MAX, ROOM_TITLE_MAX } from '../../shared/room.ts'

interface Props {
  /** 続けるスレッド。null は新しいスレッド（題名の欄を出す） */
  thread: string | null
  /** 書けたらスレッドの id を返す。断られたら投げる */
  onSend: (body: RoomPostRequest) => Promise<string>
  /** 打ちかけの置き場（スレッドの id → 本文。新しいスレッドの題名は `title`）。別のスレッドを見て戻っても消えないように、画面が開いている間だけ持つ */
  drafts: Map<string, string>
}

/** ルームに人として書く欄（#951）。⌘Enter / Ctrl+Enter でも送る。断られたら本文は残して理由を出す */
export function RoomComposer({ thread, onSend, drafts }: Props) {
  const draftKey = thread ?? ''
  const [title, setTitleState] = useState(() => drafts.get('title') ?? '')
  const setTitle = (v: string) => {
    drafts.set('title', v)
    setTitleState(v)
  }
  const [text, setTextState] = useState(() => drafts.get(draftKey) ?? '')
  const setText = (v: string) => {
    drafts.set(draftKey, v)
    setTextState(v)
  }
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const over = [...text.trim()].length > ROOM_TEXT_MAX
  const can = text.trim() !== '' && (thread !== null || title.trim() !== '') && !busy && !over

  // 送っている間に別の画面へ移ったら、終わっても引き戻さない
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
    }
  }, [])

  const submit = async () => {
    if (!can) return
    setBusy(true)
    setError('')
    // 送っている分は置き場から外す（行き来して戻ったときに、もう一度送れてしまわないように）。送っている間に打ち直すとまた入る
    const keys = thread === null ? [draftKey, 'title'] : [draftKey]
    for (const k of keys) drafts.delete(k)
    try {
      const at = await onSend(thread === null ? { title, text } : { thread, text })
      // 送っている間に打ち足した・直した分は残す
      if (!drafts.has(draftKey)) setTextState('')
      if (!drafts.has('title')) setTitleState('')
      if (thread === null && here.current) location.hash = `#/room/${at}`
    } catch (err) {
      // 断られた分は打ちかけに戻す
      if (!drafts.has(draftKey)) drafts.set(draftKey, text)
      if (thread === null && !drafts.has('title')) drafts.set('title', title)
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="room-composer">
      {thread === null && <input value={title} maxLength={ROOM_TITLE_MAX} placeholder="新しいスレッドの題名" aria-label="スレッドの題名" onChange={(e) => setTitle(e.target.value)} />}
      <div className="dots-input">
        <textarea
          value={text}
          rows={3}
          placeholder="ルームに書く（参加しているエージェントが読みます）"
          aria-label="ルームに書く本文"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void submit()
            }
          }}
        />
        <button type="button" className="primary" disabled={!can} onClick={() => void submit()}>
          {busy ? '書いています…' : '書く'}
        </button>
      </div>
      {over && <div className="dots-error">{ROOM_TEXT_MAX} 字までです</div>}
      {error && <div className="dots-error">書けませんでした: {error}</div>}
    </div>
  )
}
