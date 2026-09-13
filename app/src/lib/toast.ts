type Listener = (message: string) => void

let listener: Listener | null = null

export function registerToast(fn: Listener | null): void {
  listener = fn
}

export function toast(message: string): void {
  if (listener) listener(message)
  else console.log('[toast]', message)
}
