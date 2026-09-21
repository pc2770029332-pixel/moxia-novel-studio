/**
 * 手动挂靠：领导自己指定「**这一章**参考这几条」。
 *
 * ## 为什么要有它
 *
 * 自动匹配（`inject.ts` 的 `pickRefs`）是按细纲里的关键词打分挑的，
 * 它挑得对不对，领导只能看着结果猜。有些场面他**明明知道**该参考哪一段
 * （「这场谈判就是要学《XX》第 12 章那一段的写法」），但细纲里没写「谈判」两个字，
 * 自动匹配就挑不到。这时候得让他自己点。
 *
 * ## 两条设计决定
 *
 * 1. **存在 `meta` 表里，不新建表。** 新建表要升 `DB_VERSION`、要写迁移，
 *    而这份数据只是「哪一章参考哪几条」的一张对照表，丢了也不伤正文。
 *    为一个便利功能去动数据库版本，不值当。
 *
 * 2. **有手动挂靠就**完全**按他挑的来，不再掺自动匹配的结果。**
 *    他既然亲手挑了，再悄悄加两条进去，他就没法通过「我挑了什么」预测
 *    「主笔看到了什么」—— 那这个功能就失去意义了。
 */

import * as store from '../store'

/** meta 表里的键。⚠️ 别改 —— 改了等于把已有的挂靠全丢掉 */
const PIN_KEY = 'distill-pins'

/** `{ "<bookId>#<章号>": ["<参照条目 id>", …] }` */
export interface PinMap {
  [key: string]: string[]
}

export function pinKey(bookId: string, chapterNo: number): string {
  return `${bookId}#${chapterNo}`
}

async function loadPins(): Promise<PinMap> {
  const raw = await store.getMeta<PinMap>(PIN_KEY, {})
  return raw && typeof raw === 'object' ? raw : {}
}

/**
 * 这一章挂靠了哪几条。
 *
 * ★ 返回的**可能是已经不存在的条目 id**（那一条被删了 / 参照库被删了）。
 *   这是故意的：不在这里偷偷过滤，让界面能看见「你挑的这条现在用不了了」，
 *   而不是让参考列表莫名其妙少一条。
 */
export async function pinsOf(bookId: string, chapterNo: number): Promise<string[]> {
  const all = await loadPins()
  return all[pinKey(bookId, chapterNo)] ?? []
}

/** 存这一章的挂靠。传空数组 = 改回自动匹配 */
export async function savePins(
  bookId: string,
  chapterNo: number,
  ids: string[]
): Promise<void> {
  const all = await loadPins()
  const key = pinKey(bookId, chapterNo)
  if (ids.length === 0) delete all[key]
  else all[key] = [...ids]
  await store.setMeta(PIN_KEY, all)
}

/*
 * ⚠️ 这里**故意没有**「参照库被删了顺手清掉挂靠」这种清理。
 *
 * 挂靠里存的是条目 id，参照库被删（或者点「重新整理」重建）之后它们就失效了。
 * 但那不要紧：`resolveRefs` 会把失效的挑出来、报成「你挑的里面 N 条这次没用上」，
 * 领导看得见、重新挑一次就行。反过来「主动清理」要挂在每一个删条目的地方
 * （删参照库、重建、取消收下…），漏一处就是不一致 —— 不值得。
 */
