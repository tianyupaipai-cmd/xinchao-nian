// 4.7 冲着用户的那几股（herKeys）：她刚说过话 / 在通话里不提；走开够久才提；不进攒着
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDrivePrompt } from '../src/drive-prompts.js';

const TZ = 'Asia/Shanghai';
const at = (s) => new Date(`${s}+08:00`);
const prompts = { hints: { share: '有话想说。', libido: '想要她了。' }, footer: '今天第 {n} 回。', stash: ['libido', 'share'], held: [] };
const state = (lastTalk) => ({ drives: { possess: 0.3, monitor: 0.3, share: 0.2, libido: 0.95 }, driveTrail: [], satisfactionPlateaus: {}, lastConversationAt: lastTalk });
const opts = { timeZone: TZ, suggest: false, herKeys: ['libido'], herAwayMinutes: 40 };

test('她 10 分钟前刚说过话：冲着她的那股不提，也不攒', () => {
  const r = pickDrivePrompt(state('2026-10-15T09:50:00+08:00'), null, prompts, at('2026-10-15T10:00:00'), opts);
  assert.notEqual(r.drive, 'libido');
  assert.ok(!(r.record.stash ?? []).some((h) => h.key === 'libido'));
});

test('她走开超过 40 分钟：照常提', () => {
  const r = pickDrivePrompt(state('2026-10-15T09:00:00+08:00'), null, prompts, at('2026-10-15T10:00:00'), opts);
  assert.equal(r.drive, 'libido');
});

test('通话里不提，挂断不到 40 分钟也不提', () => {
  const inCall = pickDrivePrompt(state('2026-10-15T08:00:00+08:00'), null, prompts, at('2026-10-15T10:00:00'),
    { ...opts, call: { active: true, since: '2026-10-15T09:30:00+08:00', refreshedAt: '2026-10-15T09:59:50+08:00' } });
  assert.notEqual(inCall.drive, 'libido');
  const afterCall = pickDrivePrompt(state('2026-10-15T08:00:00+08:00'), null, prompts, at('2026-10-15T10:00:00'),
    { ...opts, call: { active: false, endedAt: '2026-10-15T09:45:00+08:00' } });
  assert.notEqual(afterCall.drive, 'libido');
});

test('herKeys 空：和以前一样不区分', () => {
  const r = pickDrivePrompt(state('2026-10-15T09:55:00+08:00'), null, prompts, at('2026-10-15T10:00:00'), { timeZone: TZ, suggest: false });
  assert.equal(r.drive, 'libido');
});
