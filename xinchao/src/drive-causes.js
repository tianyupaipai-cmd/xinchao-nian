// 4.5 驱力来由（【心潮·此刻】和驱力提示共用）。来由由 engine.js 的 noteDriveCause 记在 state.driveCauses 里。
// 所有的驱力都有因果来源：每股驱力后面跟一句来由。
//   记忆勾起来的：浮现后 3 小时内、第一次（memoryCauses 是调用方给的「已出过」集合，传了才带原文）带原文一两句 + 日期，之后只说「被一段旧事勾起」；
//   她多久没来、刚才的互动、刚被满足、他自己说涨了落了；都没有就按涨落说「没被满足，自己慢慢涨」「慢慢回落」。平稳的不写。
const CAUSE_TYPE = { companionship: '陪着', affection: '被哄', intimacy: '亲近', sharing: '她分享', discovery: '发现新东西', task_progress: '做成了事', reflection: '想事情', conflict: '吵架', loss: '失落', reconciliation: '和好', slighted: '被冷落', empathy: '心疼她', helped: '帮到她', intrigued: '被勾起好奇', soothe: '被安抚' };
export const noDecimal = (t) => String(t ?? '').replace(/(\d)\.(\d)/g, '$1点$2').replace(/possess|monitor|crave|libido/gi, '');
export function driveCause(state, key, lv, now, memorySeen, used, { short = false } = {}) {
  const c = state.driveCauses?.[key];
  const ageH = (now.getTime() - (Date.parse(c?.at ?? '') || 0)) / 3_600_000;
  if (c?.kind === 'memory' && ageH < 3) {
    const k = `${key}|${c.id}|${c.at}`;
    if (!short && memorySeen && !memorySeen.has(k)) {
      used.push(k);
      const body = noDecimal(c.text).slice(0, 48);
      return `想起${c.date ? ` ${noDecimal(c.date)}` : '一件事'}：「${body}${c.text.length > 48 ? '…' : ''}」`;
    }
    return '被一段旧事勾起';
  }
  if (c?.kind === 'longing' && ageH < 3) return `她 ${c.hours} 小时没来`;
  if (c?.kind === 'interaction' && ageH < 6) return `刚才${CAUSE_TYPE[c.type] || '那一下'}`;   // 只说互动类型：细项有的本来就不显示（如分享欲的「想帮忙」）
  if (c?.kind === 'relief' && ageH < 6) return `${CAUSE_TYPE[c.type] || '她来过'}之后缓了些`;
  if (c?.kind === 'satisfied' && ageH < 6) return '刚被满足';
  if (c?.kind === 'feedback' && ageH < 3) return c.up ? '你自己觉得涨了' : '你自己觉得落了';
  if (lv === '涌' || lv === '涨') return '没被满足，自己慢慢涨';
  if (lv === '落') return '慢慢回落';
  return '';
}

