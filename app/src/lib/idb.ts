/**
 * 极简 IndexedDB 封装。不引第三方库，只暴露项目真正用到的那几个动作。
 */

export type StoreName =
  | 'books'
  | 'volumes'
  | 'chapters'
  | 'cards'
  | 'jobs'
  | 'projects'
  | 'plans'
  | 'meta'
  /* ★ v0.6.0 蒸馏参照库三张表 —— 见 types.ts 的 DistillJob / DistillChunk / DistillRef。
     ⚠️ 参照库**不属于任何一本书**（没有 bookId），它是独立的一份资料。 */
  | 'distills'
  | 'distillChunks'
  | 'distillRefs'
  | 'distillAliases'

const DB_NAME = 'moxia-db'
/**
 * ★ 改这个数字之前先看这里（v0.6.0 从 3 升到 4）。
 *
 * 加表**只要**在 `upgrade()` 里多写一个 `if (!contains) createObjectStore(...)` 就够了 ——
 * 老用户打开时版本号变大 → 触发 upgrade → 只补缺的那张表，**已有数据一条都不会动**。
 *
 * ⚠️ 但**备份导入导出那边必须同步改**（`store.ts` 的 `exportBackup` / `importBackup`），
 * 漏了的话：新表里的数据不会被备份，而且老备份导入时因为缺字段会报错。
 */
const DB_VERSION = 4

let dbPromise: Promise<IDBDatabase> | null = null

function upgrade(db: IDBDatabase): void {
  if (!db.objectStoreNames.contains('books')) {
    const store = db.createObjectStore('books', { keyPath: 'id' })
    store.createIndex('updatedAt', 'updatedAt')
  }
  if (!db.objectStoreNames.contains('volumes')) {
    const store = db.createObjectStore('volumes', { keyPath: 'id' })
    store.createIndex('bookId', 'bookId')
  }
  if (!db.objectStoreNames.contains('chapters')) {
    const store = db.createObjectStore('chapters', { keyPath: 'id' })
    store.createIndex('bookId', 'bookId')
  }
  if (!db.objectStoreNames.contains('cards')) {
    const store = db.createObjectStore('cards', { keyPath: 'id' })
    store.createIndex('bookId', 'bookId')
  }
  if (!db.objectStoreNames.contains('jobs')) {
    const store = db.createObjectStore('jobs', { keyPath: 'id' })
    store.createIndex('bookId', 'bookId')
  }
  if (!db.objectStoreNames.contains('projects')) {
    db.createObjectStore('projects', { keyPath: 'bookId' })
  }
  if (!db.objectStoreNames.contains('plans')) {
    const store = db.createObjectStore('plans', { keyPath: 'id' })
    store.createIndex('bookId', 'bookId')
  }
  if (!db.objectStoreNames.contains('meta')) {
    db.createObjectStore('meta', { keyPath: 'key' })
  }
  if (!db.objectStoreNames.contains('distills')) {
    const store = db.createObjectStore('distills', { keyPath: 'id' })
    store.createIndex('updatedAt', 'updatedAt')
  }
  if (!db.objectStoreNames.contains('distillChunks')) {
    const store = db.createObjectStore('distillChunks', { keyPath: 'id' })
    store.createIndex('distillId', 'distillId')
  }
  if (!db.objectStoreNames.contains('distillRefs')) {
    const store = db.createObjectStore('distillRefs', { keyPath: 'id' })
    store.createIndex('distillId', 'distillId')
    /* 按「场景类型」查 —— 主笔要参考时就是靠它把相关的几条挑出来 */
    store.createIndex('sceneType', 'sceneType')
  }
  if (!db.objectStoreNames.contains('distillAliases')) {
    const store = db.createObjectStore('distillAliases', { keyPath: 'id' })
    store.createIndex('distillId', 'distillId')
  }
}

export function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION)
    } catch (error) {
      reject(error)
      return
    }
    request.onupgradeneeded = () => upgrade(request.result)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
    request.onblocked = () => reject(new Error('数据库被占用，请关掉其他墨匣页面后重试'))
  })
  return dbPromise
}

function wrap<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error ?? new Error('数据库事务被中止'))
  })
}

export async function getAll<T>(store: StoreName): Promise<T[]> {
  const db = await openDB()
  const request = db.transaction(store, 'readonly').objectStore(store).getAll() as IDBRequest<T[]>
  return wrap(request)
}

export async function getAllBy<T>(
  store: StoreName,
  index: string,
  key: IDBValidKey
): Promise<T[]> {
  const db = await openDB()
  const request = db
    .transaction(store, 'readonly')
    .objectStore(store)
    .index(index)
    .getAll(key) as IDBRequest<T[]>
  return wrap(request)
}

export async function getOne<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
  const db = await openDB()
  const request = db.transaction(store, 'readonly').objectStore(store).get(key) as IDBRequest<
    T | undefined
  >
  return wrap(request)
}

export async function putOne<T>(store: StoreName, value: T): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(store, 'readwrite')
  tx.objectStore(store).put(value)
  return done(tx)
}

export async function putMany<T>(store: StoreName, values: T[]): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(store, 'readwrite')
  const objectStore = tx.objectStore(store)
  for (const value of values) objectStore.put(value)
  return done(tx)
}

export async function delOne(store: StoreName, key: IDBValidKey): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(store, 'readwrite')
  tx.objectStore(store).delete(key)
  return done(tx)
}

export async function delMany(store: StoreName, keys: IDBValidKey[]): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(store, 'readwrite')
  const objectStore = tx.objectStore(store)
  for (const key of keys) objectStore.delete(key)
  return done(tx)
}

export async function wipe(stores: StoreName[]): Promise<void> {
  const db = await openDB()
  const tx = db.transaction(stores, 'readwrite')
  for (const store of stores) tx.objectStore(store).clear()
  return done(tx)
}
