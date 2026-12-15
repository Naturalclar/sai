// サーバが動いているマシンの名前（#114）。画面が「そのセッションは自分のマシンか」を判定する材料で、
// 応答の `host` として載せる。`AGENT_FEED_HOST` があればそれ、無ければ `os.hostname()`（record.py の `host_name()` と同じ順）。
import { hostname } from 'node:os'
import { shortHost } from '../shared/host.ts'

/**
 * 自分のホスト名（短い形）。取れなければ空で、そのときは**何もリモートにしない**（shared/host.ts の isRemoteHost）。
 *
 * 記録側の `host_name()` と同じ環境変数・短縮規則を使う。名前が食い違うと、
 * このマシンのセッションもリモートと判定され、画面から返信できなくなる。
 */
export function selfHost(env: NodeJS.ProcessEnv = process.env, machine: () => string = hostname): string {
  const raw = (env.AGENT_FEED_HOST ?? '').trim()
  if (raw) return shortHost(raw)
  try {
    return shortHost(machine())
  } catch {
    return ''
  }
}
