import type { SessionPrStateInfo } from '../../shared/types.ts'
import { prStateTag } from './prStateLabels.ts'

/** サイドバーの項目に付ける、担当の PR の状態の印（#937。いまは `/brief-pr` のセッション）。項目がリンクなのでリンクにしない */
export function SessionPrStateTag({ info }: { info: SessionPrStateInfo }) {
  const tag = prStateTag(info)
  return (
    <span className={`tag pr-state ${info.state}`} title={tag.title}>
      {tag.text}
    </span>
  )
}
