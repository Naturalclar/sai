import type { PrStateName, SessionPrStateInfo } from '../../shared/types.ts'

/** PR の状態の言葉（#937）。印は短く、title には repo#番号 も添える */
export const PR_STATE_LABEL: Record<PrStateName, string> = { open: 'open', merged: 'マージ済み', closed: 'クローズ' }

/** サイドバーの印の文言と title */
export function prStateTag(info: SessionPrStateInfo): { text: string; title: string } {
  const word = PR_STATE_LABEL[info.state]
  return { text: `#${info.number} ${word}`, title: `${info.repo}#${info.number} は${info.state === 'open' ? ' open です' : `${word}です`}` }
}

/** ブランチの PR の印（#548）と同じ PR なら重ねて出さない */
export function showPrStateTag(info: SessionPrStateInfo | undefined, branchPr: { number: number } | null): info is SessionPrStateInfo {
  return !!info && (!branchPr || branchPr.number !== info.number)
}
