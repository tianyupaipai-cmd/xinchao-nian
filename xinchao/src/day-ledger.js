// 【情绪】每日小账：一天一行，永久留着，给「年轮」这类按天回看的画面用。
// 代码地图见 src/README.md。
//
// 心潮平时只记「此刻」，按天的情绪摘要也只留 30 天；这里每天收一行，只有数字和类型名，不存原话。
// 只写不读：这本账不参与任何驱力、情绪、提示的计算。
//
// 一行：
//   date      当天日期（按 SETTLE_TIME_ZONE）
//   moods     醒着时显示过的情绪里最久的两种 [{ word, share }]，share 是占醒着时间的比例；整天没醒过就按全天算
//   valence / arousal   愉悦、激动的平均；low 最低愉悦，high 最高激动
//   drives    每股驱力当天的最高值
//   fights    新吵起来几场；conflicts 争执事件几次；makeups 和好几次
//   security  安全感：first 当天第一次、last 最后一次、min 最低
//   partial   从半天开始记的（刚升级、中途停过机的那天）
//   backfilled  升级时用旧记录补出来的，是大概：share 按采样次数算；drives 从变化日志倒推；
//             conflicts / makeups 会漏；fights、security 当时没留，是 null

import { createReadStream } from 'node:fs';
import { mkdir, open, readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { dirname } from 'node:path';
import { emotionSummary } from './emotion.js';

const MAX_GAP_MIN = 60;      // 两次记录隔得再久，也最多算这么多分钟（停机那段不算）
const KEEP_CLOSED = 7;       // 收好的行在 state 里多留几天：写文件失败时下次补上
const r4 = (n) => Number(Number(n).toFixed(4));
const num = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));

function localDay(now, timeZone) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) };
}

const tally = () => ({ min: 0, v: 0, a: 0, words: {} });

function openDay(date, hour) {
  return { date, partial: hour >= 3, lastAt: null, awake: tally(), all: tally(), low: null, high: null, drives: {}, fights: 0, conflicts: 0, makeups: 0, security: null };
}

export function closeRow(day) {
  const t = day.awake.min > 0 ? day.awake : day.all;
  const words = Object.entries(t.words).sort((x, y) => y[1] - x[1]).slice(0, 2);
  return {
    date: day.date,
    moods: words.map(([word, min]) => ({ word, share: r4(min / t.min) })),
    valence: t.min ? r4(t.v / t.min) : null,
    arousal: t.min ? r4(t.a / t.min) : null,
    low: day.low, high: day.high,
    drives: day.drives,
    fights: day.fights, conflicts: day.conflicts, makeups: day.makeups,
    security: day.security,
    ...(day.partial ? { partial: true } : {}),
  };
}

function addSpan(day, state, now, minutes) {
  const e = emotionSummary(state, now);
  const v = num(e.valence); const a = num(e.arousal);
  if (v === null || a === null || !(minutes > 0)) return;
  for (const t of state.consciousness === 'sleeping' ? [day.all] : [day.all, day.awake]) {
    t.min += minutes; t.v += v * minutes; t.a += a * minutes;
    const word = e.shown ?? e.label;
    t.words[word] = (t.words[word] ?? 0) + minutes;
  }
}

// 每次状态变化都过一遍；before / after 是这次变化的前后，直接改 after.dayLedger
export function observeDay(before, after, now = new Date(), { timeZone = 'Asia/Shanghai' } = {}) {
  const at = now.getTime();
  const { date, hour } = localDay(now, timeZone);
  const book = after.dayLedger && typeof after.dayLedger === 'object' ? after.dayLedger : (after.dayLedger = { open: null, closed: [] });
  if (!Array.isArray(book.closed)) book.closed = [];
  if (book.open && date < book.open.date) return after;             // 时间倒着来的事件不管
  const lastAt = Date.parse(book.open?.lastAt ?? '');
  const gap = Number.isFinite(lastAt) ? Math.max(0, (at - lastAt) / 60_000) : 0;
  if (book.open && book.open.date !== date) {
    book.closed = [...book.closed, closeRow(book.open)].slice(-KEEP_CLOSED);
    book.open = null;
  }
  const day = book.open ??= openDay(date, gap > 0 && gap <= MAX_GAP_MIN ? 0 : hour);
  // 这段时间里挂着的是变化之前的情绪
  addSpan(day, before ?? after, now, Math.min(gap, MAX_GAP_MIN));
  day.lastAt = now.toISOString();

  const v = num(after.emotion?.valence); const a = num(after.emotion?.arousal);
  if (v !== null) day.low = day.low === null ? r4(v) : Math.min(day.low, r4(v));
  if (a !== null) day.high = day.high === null ? r4(a) : Math.max(day.high, r4(a));
  for (const [key, value] of Object.entries(after.drives ?? {})) {
    const n = num(value);
    if (n !== null) day.drives[key] = Math.max(day.drives[key] ?? 0, r4(n));
  }
  const s = num(after.axes?.security);
  if (s !== null) day.security = day.security ? { first: day.security.first, last: r4(s), min: Math.min(day.security.min, r4(s)) } : { first: r4(s), last: r4(s), min: r4(s) };

  const was = before?.conflictEpisode ?? null; const is = after.conflictEpisode ?? null;
  if (is) {
    const fresh = !was || was.startedAt !== is.startedAt;
    if (fresh) day.fights += 1;
    day.conflicts += Math.max(0, Number(is.conflicts ?? 0) - (fresh ? 0 : Number(was.conflicts ?? 0)));
    if (is.reconciledAt && is.reconciledAt !== was?.reconciledAt) day.makeups += 1;
  } else if (after.emotion?.lastCauseAt && after.emotion.lastCauseAt !== before?.emotion?.lastCauseAt) {
    // 引擎没有「一场架」这个概念时，退回去数事件：一次争执算一次，不分场
    if (after.emotion.lastCause === 'conflict') day.conflicts += 1;
    if (after.emotion.lastCause === 'reconciliation') day.makeups += 1;
  }
  return after;
}

// 升级那天补一次旧日子：情绪来自还没过期的按天摘要，驱力从变化日志倒着减回去。不用模型，不猜没有的。
export async function backfillRows(state, journalPath, { timeZone = 'Asia/Shanghai', now = new Date() } = {}) {
  const today = localDay(now, timeZone).date;
  const summaries = Object.entries(state?.emotionDays ?? {}).filter(([date, d]) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date < today && Number(d?.samples) > 0);
  if (!summaries.length) return [];
  const drives = await pastDriveMax(state, journalPath, summaries.map(([date]) => date).sort()[0], timeZone);
  return summaries.sort(([a], [b]) => a.localeCompare(b)).map(([date, d]) => {
    const labels = Object.entries(d.labels ?? {}).filter(([, n]) => Number(n) > 0).sort((x, y) => y[1] - x[1]);
    const total = labels.reduce((sum, [, n]) => sum + Number(n), 0);
    return {
      date,
      moods: labels.slice(0, 2).map(([word, n]) => ({ word, share: r4(n / total) })),
      valence: num(d.meanValence), arousal: num(d.meanArousal), low: num(d.minValence), high: num(d.maxArousal),
      drives: drives[date] ?? {},
      fights: null, conflicts: Number(d.causes?.conflict ?? 0), makeups: Number(d.causes?.reconciliation ?? 0),
      security: null,
      backfilled: true,
    };
  });
}

async function pastDriveMax(state, path, since, timeZone) {
  const steps = [];
  try {
    for await (const line of createInterface({ input: createReadStream(path, 'utf8'), crlfDelay: Infinity })) {
      let r; try { r = JSON.parse(line); } catch { continue; }
      if (!Number.isFinite(r?.revisionAfter) || !Number.isFinite(r?.revisionBefore)) continue;
      const at = new Date(r.at);
      if (Number.isNaN(at.getTime())) continue;
      const date = localDay(at, timeZone).date;
      if (date >= since) steps.push({ date, from: r.revisionBefore, to: r.revisionAfter, deltas: r.delta?.driveDeltas ?? {} });
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const value = Object.fromEntries(Object.entries(state.drives ?? {}).map(([k, v]) => [k, Number(v) || 0]));
  const out = {};
  let expected = Number(state.revision);
  for (const step of steps.reverse()) {
    if (step.to > expected) continue;                 // 读状态之后才写进来的
    if (step.to !== expected) { delete out[step.date]; break; }   // 日志断过，再往前就对不上了，不硬算；断开的那天不完整也不要
    const day = out[step.date] ??= {};
    for (const [k, v] of Object.entries(value)) day[k] = Math.max(day[k] ?? 0, r4(v));
    for (const [k, delta] of Object.entries(step.deltas)) if (k in value) value[k] = Math.min(1, Math.max(0, value[k] - Number(delta)));
    expected = step.from;
  }
  return out;
}

export class DayLedger {
  #queue = Promise.resolve();
  #dates = null;

  constructor(path) { this.path = path; }

  async #read() {
    let text = '';
    try { text = await readFile(this.path, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const rows = new Map();
    for (const line of text.split('\n')) {
      if (!line) continue;
      try { const row = JSON.parse(line); if (row?.date) rows.set(row.date, row); } catch { /* 坏行跳过 */ }
    }
    return { rows, tornTail: Boolean(text) && !text.endsWith('\n') };
  }

  // 把 state 里收好、文件里还没有的行补进文件；重复调用不会写重
  flush(state) {
    return this.add(state?.dayLedger?.closed ?? []);
  }

  // 只补文件里没有的日期，已经有的那天不改
  add(closed) {
    if (!closed.length || (this.#dates && closed.every((row) => this.#dates.has(row.date)))) return Promise.resolve(0);
    const job = this.#queue.then(async () => {
      const { rows, tornTail } = await this.#read();
      const missing = closed.filter((row) => !rows.has(row.date));
      if (missing.length) {
        await mkdir(dirname(this.path), { recursive: true });
        const handle = await open(this.path, 'a', 0o600);
        try {
          await handle.appendFile(`${tornTail ? '\n' : ''}${missing.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
          await handle.sync();
        } finally { await handle.close(); }
      }
      this.#dates = new Set([...rows.keys(), ...missing.map((row) => row.date)]);
      return missing.length;
    });
    this.#queue = job.catch(() => {});
    return job;
  }

  // 从旧到新；今天这行还没收，单独放在 today
  async list(state, { since = '', limit = 400 } = {}) {
    const { rows } = await this.#read();
    for (const row of state?.dayLedger?.closed ?? []) if (!rows.has(row.date)) rows.set(row.date, row);
    const from = /^\d{4}-\d{2}-\d{2}$/.test(String(since)) ? String(since) : '';
    const n = Math.max(1, Math.min(4000, Math.floor(Number(limit)) || 400));
    return {
      days: [...rows.values()].filter((row) => row.date >= from).sort((x, y) => x.date.localeCompare(y.date)).slice(-n),
      today: state?.dayLedger?.open ? closeRow(state.dayLedger.open) : null,
    };
  }
}
