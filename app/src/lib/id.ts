/**
 * 生成一个不重复的 id。
 *
 * 单独一个文件是为了让**纯逻辑模块**（比如 `distill/merge.ts`）也能用，
 * 而不必去 import `store.ts` —— 那个文件会拖进 IndexedDB，
 * 于是这些纯逻辑就没法在 node 里跑单测了。
 */
export function uid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}
