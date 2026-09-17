/**
 * 「有人要用某个原生开关」的通用记账。
 *
 * 解决的问题：单页应用在页面之间跳时，**旧页卸载 + 新页挂载是同一批渲染**。
 * 如果两边各写一句 `开()` / `关()`，两个都是异步的，
 * **卸载那边的「关」可能后到，把刚打开的东西又关掉**。
 * 所以这里用持有者集合 + **延后一拍结算**：同一批渲染里的「卸一个、挂一个」
 * 会被合并成「还有人在用」，不会误关。
 *
 * 另外顺手做幂等：状态没变就不重复下发给原生端
 * （一路跑会频繁重渲染，不判的话会反复调原生）。
 *
 * 两个使用方：`keepAwake.ts`（屏幕常亮）、`foregroundService.ts`（后台继续跑）。
 * 这条逻辑踩过坑（v0.3.15 反向验证过：改成天真的 on/off 会报 8 处 ✗），
 * 所以**只留一份**，两个功能共用。
 */

export interface NativeHolder {
  /**
   * 领一个凭据。返回值是**归还函数**，在 effect 的清理里调。
   *
   * 用法：`useEffect(() => (running ? holder.hold() : undefined), [running])`
   */
  hold(): () => void
  /** 现在有没有人持有（用来判断「是不是真的开着」，更新通知文案前要问它） */
  isOn(): boolean
  /** 测试用：把内部状态清干净，免得用例之间互相影响 */
  reset(): void
}

export function createHolder(apply: (on: boolean) => void): NativeHolder {
  const holders = new Set<symbol>()
  /** 上一次真下发给原生端的意图；null = 还没下发过 */
  let applied: boolean | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const flush = (): void => {
    timer = null
    const on = holders.size > 0
    if (applied === on) return
    applied = on
    apply(on)
  }

  /* 延后一拍：同一批渲染里的卸载 + 挂载会合并，不会误关 */
  const schedule = (): void => {
    if (timer !== null) return
    timer = setTimeout(flush, 0)
  }

  return {
    hold(): () => void {
      const token = Symbol('holder')
      holders.add(token)
      schedule()
      return () => {
        holders.delete(token)
        schedule()
      }
    },
    isOn(): boolean {
      return holders.size > 0
    },
    reset(): void {
      holders.clear()
      applied = null
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    },
  }
}
