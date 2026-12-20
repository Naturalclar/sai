import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import { ICON_ACCEPT, ICON_MIME, ICON_SOURCE_MAX_BYTES } from '../../shared/icon.ts'
import { ROOM_AUTHORS } from '../../shared/room.ts'
import type { RoomAuthor, RoomResponse } from '../../shared/room.ts'
import { api } from './api'
import { IconCropper } from './IconCropper'
import { IconHistoryPicker } from './IconHistoryPicker'
import { RoomIconRow } from './RoomIconRow'

const ICON_TYPES = new Set<string>(Object.values(ICON_MIME))

interface Props {
  icons: RoomResponse['icons']
  /** 変えたあと。呼び出し側が取り直して、新しい `icons` を渡す */
  onChanged: () => void
  onClose: () => void
}

/**
 * ルームの投稿者のアイコンを変えるモーダル（#951）。選ぶ・加工・履歴はセッションと自分のアイコンと同じ部品。
 * 人の行は自分のアイコン（`/api/profile/icon`）そのもので、変えるとほかの画面の自分も変わる
 */
export function RoomIconsEditor({ icons, onChanged, onClose }: Props) {
  // いま変えている相手。ファイルを選ぶ窓は 1 つを使い回す
  const [who, setWho] = useState<RoomAuthor>('human')
  const [cropping, setCropping] = useState<File | null>(null)
  const [picking, setPicking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    dialogRef.current?.focus()
  }, [])

  const change = async (run: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true)
    setError('')
    try {
      await run()
      onChanged()
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      return false
    } finally {
      setBusy(false)
      // 押したボタンが消える・押せなくなるとフォーカスが body に落ち、次の Esc がこのモーダルに届かない
      // 履歴を開いている間は触らない（後ろへ移すと Esc が履歴に届かない。失敗のあとは履歴が自分に戻す）
      if (!picking) dialogRef.current?.focus()
    }
  }
  const choose = (author: RoomAuthor) => {
    setWho(author)
    setError('')
    fileRef.current?.click()
  }
  const onFile = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    if (file.type && !ICON_TYPES.has(file.type)) return setError('画像ファイル（PNG / JPEG / GIF / WebP）を選んでください')
    if (file.size > ICON_SOURCE_MAX_BYTES) return setError(`画像は ${ICON_SOURCE_MAX_BYTES / 1024 / 1024}MB までです`)
    setCropping(file)
  }
  const closeCropper = () => {
    setCropping(null)
    dialogRef.current?.focus()
  }
  const closeHistory = () => {
    setPicking(false)
    dialogRef.current?.focus()
  }
  const put = (blob: Blob) => {
    closeCropper()
    void change(() => (who === 'human' ? api.setProfileIcon(blob) : api.setRoomIcon(who, blob)))
  }
  const pickHistory = async (key: string) => {
    if (await change(() => (who === 'human' ? api.setProfileIconFromHistory(key) : api.setRoomIconFromHistory(who, key)))) closeHistory()
  }

  return (
    <>
      <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !cropping && !picking && onClose()}>
        <div
          className="modal room-icons"
          role="dialog"
          aria-modal="true"
          aria-label="ルームのアイコン"
          tabIndex={-1}
          ref={dialogRef}
          onKeyDown={(e) => {
            // App の「Esc でフィードへ」「↑↓ で移る」まで動かさない
            e.stopPropagation()
            if (e.key === 'Escape' && !cropping && !picking) onClose()
          }}
        >
          <div className="title">ルームのアイコン</div>
          <input ref={fileRef} className="file" type="file" accept={ICON_ACCEPT} onChange={onFile} disabled={busy} aria-label="アイコン画像" />
          {['human' as const, ...ROOM_AUTHORS.filter((a) => a !== 'human')].map((author) => (
            <RoomIconRow
              key={`icon:${author}`}
              author={author}
              icon={icons[author]}
              busy={busy}
              onChoose={() => choose(author)}
              onHistory={() => {
                setWho(author)
                setError('')
                setPicking(true)
              }}
              onClear={() => void change(() => (author === 'human' ? api.clearProfileIcon() : api.clearRoomIcon(author)))}
            />
          ))}
          <div className="hint">「あなた」は SAI の自分のアイコンと同じものです。変えると、ほかの画面の自分も変わります</div>
          {error && <div className="err">{error}</div>}
          <div className="actions">
            <button type="button" className="linkish" onClick={onClose}>閉じる</button>
          </div>
        </div>
      </div>
      {cropping && <IconCropper key={`${cropping.name}:${cropping.lastModified}`} file={cropping} onDone={put} onCancel={closeCropper} />}
      {picking && <IconHistoryPicker target={who === 'human' ? { kind: 'profile' } : { kind: 'room', agent: who }} onPick={(key) => void pickHistory(key)} onClose={closeHistory} busy={busy} error={error} />}
    </>
  )
}
