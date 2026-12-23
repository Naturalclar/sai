// feed/mcp/sai-mcp.mjs の型（sai-mcp-tsnet.ts とテストが TypeScript から使う分だけ）
export interface BridgeResponse {
  status: number
  ok: boolean
  headers: { get(name: string): string | null }
  text(): Promise<string>
}
export type BridgeFetch = (target: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<BridgeResponse>
export function sseMessages(text: string): string[]
export function createBridge(target: string, write: (msg: unknown) => void, fetchFn?: BridgeFetch): (line: string) => Promise<void>
