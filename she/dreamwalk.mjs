// P2 彩蛋：梦游。她**清醒**的时候才可能出现 —— 不是睡觉，不接 sleep 链。
//
// 触发条件（用户 11/12 定）：精力低 / 困，或者很久没干活、在发呆里待久了。
// 命中后再过一次骰子 + 全局冷却，保证是「偶尔来一下」而不是抽搐。
//
// 这是身体层面的走神，不是意识决策：她不会因此「想做什么」，也不会产生意图或记忆。
// 纯函数，冷却由调用方传入 lastAt。

/**
 * @param {object} room  RoomMind.snapshot()（要有 state / sinceMs / quietMs）
 * @param {object} ctx   { model, linked, energy:{level}, now, lastAt, random }
 * @returns {{fire:boolean, reason:string, energy:number|null, sinceMs:number, quietMs:number}}
 */
export function shouldDreamwalk(room, ctx = {}) {
  const conf = ctx.model?.dreamwalk || {};
  const now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const state = String(room?.state || '');
  const sinceMs = Number(room?.sinceMs) || 0;
  const quietMs = Number(room?.quietMs) || 0;
  const level = Number.isFinite(Number(ctx.energy?.level)) ? Number(ctx.energy.level) : null;
  const base = { fire: false, energy: level, sinceMs, quietMs };

  if (conf.enabled === false) return { ...base, reason: '彩蛋关着' };
  if (conf.requireLinked !== false && !ctx.linked) return { ...base, reason: '意识没连上（睡着不做梦游）' };
  const blocked = Array.isArray(conf.blockedStates) ? conf.blockedStates : ['sleep', 'dreamwalk'];
  if (!state || blocked.includes(state)) return { ...base, reason: '这个状态不适合梦游' };
  if (state !== 'idle' && state !== 'phone') return { ...base, reason: '她正忙着做事' };

  const cooldown = Number(conf.cooldownMs ?? 7_200_000);
  // lastAt=0 表示「从来没梦游过」，别把它当成刚触发过（否则开局两小时内永远不触发）。
  if (Number.isFinite(ctx.lastAt) && ctx.lastAt > 0 && now - ctx.lastAt < cooldown) {
    return { ...base, reason: '冷却中，刚梦游过' };
  }

  const tired = level !== null && level < Number(conf.energyBelow ?? 38) &&
    quietMs >= Number(conf.quietMs ?? 1_800_000);
  const idleLong = state === 'idle' && sinceMs >= Number(conf.idleOnlyAfterMs ?? 900_000);
  if (!tired && !idleLong) return { ...base, reason: '还不够困 / 没待够久' };

  const probability = Number(conf.probability ?? 0.35);
  const roll = typeof ctx.random === 'function' ? ctx.random() : Math.random();
  if (roll >= probability) return { ...base, reason: '这次没走神' };

  return {
    fire: true,
    reason: tired ? '有点困，晃了一下' : '躺太久了，晃了一下',
    energy: level, sinceMs, quietMs
  };
}
