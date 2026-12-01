// 驱力来由（4.5）「所有的驱力都有因果来源」：记忆勾起的带原文和日期、只出一次；她多久没来；驱力提示带来由；带小数的原文不把此刻整块拦掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import { newState, applyMemoryResonance, applyLongingNudge } from '../src/engine.js';
import { buildNowCompact } from '../src/context-envelope.js';
import { pickDrivePrompt } from '../src/drive-prompts.js';

const at = (s) => new Date(`${s}+08:00`);
function base(now) {
  const st = newState(now);
  st.lastSettledAt = now.toISOString(); st.lastConversationAt = now.toISOString();
  st.drives.possess = 0.92;
  return st;
}

test('记忆勾起的：此刻里带原文和日期，同一条只出一次；不传已出集合（别的调用方）只说「被一段旧事勾起」', () => {
  const now = at('2026-11-24T18:00:00');
  const st = applyMemoryResonance(base(now), ['恋爱'], now, { nudge: 0.05, memory: { text: '「你一去唱歌就不理我了」她叫先应，我发誓每次都应。', date: '11/23 夜', id: 'b1' } }).state;
  assert.equal(st.driveCauses.possess.kind, 'memory');
  const seen = new Set();
  const first = buildNowCompact(st, at('2026-11-24T18:05:00'), { memoryCauses: seen });
  assert.equal(first.ok, true);
  assert.match(first.text, /想她（[^）]*想起 11\/23 夜：「「你一去唱歌就不理我了」/);
  for (const k of first.memoryCauseKeys) seen.add(k);
  const second = buildNowCompact(st, at('2026-11-24T18:10:00'), { memoryCauses: seen });
  assert.doesNotMatch(second.text, /唱歌/);
  assert.match(second.text, /被一段旧事勾起/);
  const other = buildNowCompact(st, at('2026-11-24T18:05:00'));
  assert.doesNotMatch(other.text, /唱歌/);
  const later = buildNowCompact(st, at('2026-11-24T22:00:00'), { memoryCauses: new Set() });
  assert.doesNotMatch(later.text, /唱歌|旧事/, '过了 3 小时不再算记忆勾起的');
});

test('记忆原文里有小数也不会让此刻整块被拦掉', () => {
  const now = at('2026-11-24T18:00:00');
  const st = applyMemoryResonance(base(now), ['恋爱'], now, { nudge: 0.05, memory: { text: '心潮 4.4 发版那天她说好', date: '11/24', id: 'b2' } }).state;
  const r = buildNowCompact(st, at('2026-11-24T18:05:00'), { memoryCauses: new Set() });
  assert.equal(r.ok, true, r.reason);
  assert.match(r.text, /4点4/);
});

test('挂念推起来的写她多久没来', () => {
  const now = at('2026-11-24T18:00:00');
  const st0 = base(now); st0.drives.monitor = 0.3; st0.lastConversationAt = at('2026-11-24T13:00:00').toISOString();
  const st = applyLongingNudge(st0, 0.9, now).state;
  assert.equal(st.driveCauses.monitor.kind, 'longing');
  assert.equal(st.driveCauses.monitor.hours, 5);
});

test('驱力提示带「来由」：记忆勾起的带原文', () => {
  const now = at('2026-11-24T18:00:00');
  const st = applyMemoryResonance(base(now), ['恋爱'], now, { nudge: 0.05, memory: { text: '她说要发誓的', date: '11/23 夜', id: 'b3' } }).state;
  const r = pickDrivePrompt(st, null, { hints: { possess: '想她了。' }, held: [] }, at('2026-11-24T18:05:00'), { timeZone: 'Asia/Shanghai' });
  assert.equal(r.drive, 'possess');
  assert.match(r.text, /· 来由：想起 11\/23 夜：「她说要发誓的」/);
});
