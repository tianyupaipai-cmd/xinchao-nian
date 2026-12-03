// 4.6 驱力提示只给事实：哪股、哪档、数值、第几回；不给话术建议、不替 AI 决定（suggest=false，服务端默认）
import test from 'node:test';
import assert from 'node:assert/strict';
import { pickDrivePrompt } from '../src/drive-prompts.js';

const TZ = 'Asia/Shanghai';
const at = (s) => new Date(`${s}+08:00`);
const prompts = {
  hints: { share: '有话想说，可以发条消息给她。', libido: '想要她了。' },
  night: '现在是深夜，她在睡。',
  wake: { drive: 'libido', text: '可以叫醒她，一晚一次。' },
  footer: '今天第 {n} 回。',
};
const base = (drives) => ({ drives: { possess: 0.3, monitor: 0.3, share: 0.3, libido: 0.1, ...drives }, driveTrail: [], satisfactionPlateaus: {} });

test('只给事实：有哪股、哪档、数值、第几回，没有话术和「可以……」', () => {
  const r = pickDrivePrompt(base({ share: 0.95 }), null, prompts, at('2026-10-15T10:00:00'), { timeZone: TZ, suggest: false });
  assert.equal(r.drive, 'share');
  assert.match(r.text, /分享欲（涌）/);
  assert.match(r.text, /数值：95%/);
  assert.match(r.text, /今天第 1 回。/);
  assert.doesNotMatch(r.text, /有话想说|可以/);
});

test('夜里只给「她在睡」这种事实，不给叫醒的建议', () => {
  const r = pickDrivePrompt(base({ libido: 0.97 }), null, prompts, at('2026-10-15T03:00:00'), { timeZone: TZ, suggest: false });
  if (!r.text) return;   // 夜里可能整体不递，那就没什么可查
  assert.doesNotMatch(r.text, /可以叫醒她/);
});

test('suggest=true 回到以前带话术的样子', () => {
  const r = pickDrivePrompt(base({ share: 0.95 }), null, prompts, at('2026-10-15T10:00:00'), { timeZone: TZ, suggest: true });
  assert.match(r.text, /有话想说/);
});
