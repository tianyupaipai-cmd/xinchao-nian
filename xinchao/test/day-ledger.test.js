// 每日小账（年轮用）：一天一行，只有数字和类型名；只写不读
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, appendFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DayLedger, backfillRows, closeRow, observeDay } from '../src/day-ledger.js';
import { newState, settleState } from '../src/engine.js';

const at = (s) => new Date(`${s}+08:00`);
const step = (state, now, change = () => {}) => { const before = structuredClone(state); const after = structuredClone(state); change(after); return observeDay(before, after, now); };
const mood = (v, a, label) => (s) => { s.emotion = { ...s.emotion, valence: v, arousal: a, label, pendingLabel: null }; };

function fresh(now) {
  const s = newState(now);
  s.axes = { security: 0.62, confidence: 0.6 };
  mood(0.75, 0.2, '安心')(s);
  return s;
}

test('情绪按挂了多久算占比，取最久的两种；睡着的时间不算', () => {
  let s = step(fresh(at('2026-01-10T00:05:00')), at('2026-01-10T00:05:00'));
  s = step(s, at('2026-01-10T01:05:00'), mood(0.7, 0.5, '雀跃'));      // 安心 60 分
  s = step(s, at('2026-01-10T01:35:00'), (x) => { x.consciousness = 'sleeping'; mood(0.5, 0.2, '平静')(x); });   // 雀跃 30 分
  for (let h = 2; h < 9; h += 1) s = step(s, at(`2026-01-10T0${h}:35:00`));
  const row = closeRow(s.dayLedger.open);
  assert.deepEqual(row.moods.map((m) => m.word), ['安心', '雀跃']);
  assert.ok(Math.abs(row.moods[0].share - 2 / 3) < 0.001);
  assert.equal(row.partial, undefined);
});

test('停机很久只算 60 分钟，半路开始的那天标 partial', () => {
  let s = step(fresh(at('2026-01-10T15:00:00')), at('2026-01-10T15:00:00'));
  s = step(s, at('2026-01-10T23:00:00'));
  assert.equal(s.dayLedger.open.awake.min, 60);
  assert.equal(closeRow(s.dayLedger.open).partial, true);
});

test('驱力取当天最高，安全感记第一次、最后一次、最低', () => {
  let s = step(fresh(at('2026-01-10T00:01:00')), at('2026-01-10T00:01:00'), (x) => { x.drives.possess = 0.4; });
  s = step(s, at('2026-01-10T10:00:00'), (x) => { x.drives.possess = 0.82; x.axes.security = 0.51; });
  s = step(s, at('2026-01-10T20:00:00'), (x) => { x.drives.possess = 0.3; x.axes.security = 0.66; });
  const row = closeRow(s.dayLedger.open);
  assert.equal(row.drives.possess, 0.82);
  assert.deepEqual(row.security, { first: 0.62, last: 0.66, min: 0.51 });
});

test('一场架吵了三次、和好一次：1 场、3 次、1 次；别的变化不会重复数', () => {
  let s = step(fresh(at('2026-01-10T09:00:00')), at('2026-01-10T09:00:00'));
  const ep = { startedAt: at('2026-01-10T09:01:00').toISOString(), conflicts: 1, reconciled: false };
  s = step(s, at('2026-01-10T09:01:00'), (x) => { x.conflictEpisode = { ...ep }; });
  s = step(s, at('2026-01-10T09:20:00'), (x) => { x.conflictEpisode.conflicts = 3; });
  s = step(s, at('2026-01-10T10:00:00'), (x) => { Object.assign(x.conflictEpisode, { reconciled: true, reconciledAt: 'r1' }); });
  s = step(s, at('2026-01-10T11:00:00'));
  const row = closeRow(s.dayLedger.open);
  assert.deepEqual([row.fights, row.conflicts, row.makeups], [1, 3, 1]);
});

test('隔天收成一行写进文件：不写重、坏行不影响、再读得回来', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'ledger-')), 'day-ledger.jsonl');
  let s = step(fresh(at('2026-01-10T00:10:00')), at('2026-01-10T00:10:00'));
  s = step(s, at('2026-01-11T00:05:00'));
  const ledger = new DayLedger(path);
  await ledger.flush(s); await ledger.flush(s);
  await new DayLedger(path).flush(s);
  assert.equal((await readFile(path, 'utf8')).trim().split('\n').length, 1);
  await appendFile(path, '{"date":"2026-0');                          // 写到一半断电
  s = step(s, at('2026-01-12T00:05:00'));
  await new DayLedger(path).flush(s);
  const { days, today } = await new DayLedger(path).list(s);
  assert.deepEqual(days.map((d) => d.date), ['2026-01-10', '2026-01-11']);
  assert.equal(today.date, '2026-01-12');
  assert.equal((await new DayLedger(path).list(s, { since: '2026-01-11' })).days.length, 1);
});

test('只写不读：带不带账，结算出来的驱力和情绪一样；行里没有原话', () => {
  const now = at('2026-01-10T12:00:00');
  const s = fresh(now); s.grudge = { cause: '不该出现的原话', at: now.toISOString() };
  const withBook = observeDay(s, structuredClone(s), now);
  const later = at('2026-01-10T14:00:00');
  const a = settleState(s, later).state; const b = settleState(withBook, later).state;
  assert.deepEqual(a.drives, b.drives); assert.deepEqual(a.emotion, b.emotion);
  assert.ok(b.dayLedger.open);
  assert.ok(!JSON.stringify(b.dayLedger).includes('不该出现的原话'));
});

test('没有「一场架」记录的引擎：按争执、和好事件数', () => {
  let s = step(fresh(at('2026-01-10T09:00:00')), at('2026-01-10T09:00:00'));
  const cause = (type, t) => (x) => { x.emotion.lastCause = type; x.emotion.lastCauseAt = t; };
  s = step(s, at('2026-01-10T09:01:00'), cause('conflict', 'a'));
  s = step(s, at('2026-01-10T09:02:00'));
  s = step(s, at('2026-01-10T10:00:00'), cause('reconciliation', 'b'));
  const row = closeRow(s.dayLedger.open);
  assert.deepEqual([row.fights, row.conflicts, row.makeups], [0, 1, 1]);
});

test('补旧日子：情绪取按天摘要，驱力从日志倒推；日志断了就停，已有的那天不覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-')); const log = join(dir, 't.jsonl');
  const now = at('2026-01-13T12:00:00');
  const s = fresh(now); s.revision = 40; s.drives.possess = 0.5;
  const sum = (labels, causes) => ({ samples: 10, meanValence: 0.6, meanArousal: 0.3, minValence: 0.4, maxArousal: 0.6, labels, causes });
  s.emotionDays = { '2026-01-10': sum({ 平静: 9 }, {}), '2026-01-11': sum({ 平静: 6, 雀跃: 3, 难过: 1 }, { conflict: 2, reconciliation: 1 }), '2026-01-12': sum({ 安心: 4 }, {}), '2026-01-13': sum({ 安心: 4 }, {}) };
  const line = (t, from, to, d) => JSON.stringify({ at: at(t).toISOString(), revisionBefore: from, revisionAfter: to, delta: { driveDeltas: { possess: d } } });
  await writeFile(log, ['坏行', line('2026-01-10T10:00:00', 10, 11, 0.1), line('2026-01-11T09:00:00', 20, 21, 0.1),   // 11→20 断开
    line('2026-01-11T20:00:00', 21, 30, 0.2), line('2026-01-12T10:00:00', 30, 40, -0.3), line('2026-01-13T12:00:01', 40, 41, 0.4)].join('\n'));
  const rows = await backfillRows(s, log, { now });
  assert.deepEqual(rows.map((r) => r.date), ['2026-01-10', '2026-01-11', '2026-01-12']);                 // 今天不补
  assert.deepEqual(rows[1].moods, [{ word: '平静', share: 0.6 }, { word: '雀跃', share: 0.3 }]);
  assert.deepEqual([rows[1].fights, rows[1].conflicts, rows[1].makeups, rows[1].security], [null, 2, 1, null]);
  assert.equal(rows[2].drives.possess, 0.5); assert.equal(rows[1].drives.possess, 0.8); assert.deepEqual(rows[0].drives, {});
  assert.ok(rows.every((r) => r.backfilled));
  const path = join(dir, 'd.jsonl'); await writeFile(path, '{"date":"2026-01-12","real":true}\n');
  const ledger = new DayLedger(path);
  assert.equal(await ledger.add(rows), 2); assert.equal(await ledger.add(rows), 0);
  assert.equal((await ledger.list({})).days.at(-1).real, true);
  assert.deepEqual(await backfillRows(s, join(dir, '没有日志.jsonl'), { now }).then((r) => r[2].drives), {});
});
