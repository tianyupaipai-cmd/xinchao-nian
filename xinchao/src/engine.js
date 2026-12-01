// 【引擎】驱力的核心计算：每 15 分钟结算一次涨落、互动事件怎么推驱力、饱和与去饱和、冲突记仇、浮现。
// 代码地图见 src/README.md。

import { createHash } from 'node:crypto';
import { applyEmpathy, applyHelped, relieveHerGrieve, herRecovered, HER_RELIEF } from './empathy.js';
import { ensureAxes, settleAxes, pushAxes, isInsecure, countsAsDone } from './core-axes.js';
import { markFor, recordMark } from './emotion-marks.js';
import { DIMENSIONS, DRIVE_KEYS, DOMAIN_AFFINITY, SATURATE_CEIL, DRIVE_INITIAL, canonicalDriveKey } from './dimensions.js';
import { newThoughtPool, tickThoughtPool, addFlashThought, obsessionBonus, reinforceThought, SURFACED_DECAY, DREAM_DECAY } from './thought-pool.js';
import { DRIVE_KEYS as ALL_DRIVE_KEYS } from './dimensions.js';
import { ensureAwareness } from './awareness.js';
import { ensureSelfSignals } from './self-signals.js';
import { bumpCling, clingReliefMul, pruneSubs, recordSub } from './mixed-feelings.js';
import { INTERACTION_EMOTION, applyEmotionImpulse, blendEmotionTowardTone, emotionGrowthFactor, ensureEmotion, newEmotion, settleEmotion, lightEmotion } from './emotion.js';

const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, value));
// 驱力被顶到自己的静息天花板之上后，每小时松弛回来的比例（越大回落越快）。
const CEIL_RELAX_PER_HOUR = 0.10;
const THOUGHT_FEEDBACK_CAP = 0.85;   // 3.3.6：念头回推的驱力上限
const RELIEF_MAX = 0.60;             // 3.3.7：一次互动最多松掉六成（以前 0.35，拉不动天花板）
const RELIEF_PLATEAU_FROM = 0.15;
const RELIEF_PLATEAU_MAX_HOURS = 2.5;
const RELIEF_FLOOR_RATIO = 0.35;              // 3.3.8：松弛砍不穿 静息线×0.35
const RELIEF_REPEAT_WINDOW_MS = 60 * 60_000;  // 3.3.8：一小时内同类互动效果减半
const TRAIL_SAMPLE_MS = 30 * 60_000;  // 3.3.7：驱力轨迹每 30 分钟记一点，留 24 小时，给"落/涨"措辞和以后的驱力账本用
const TRAIL_KEEP = 48;
const TREND_LOOKBACK_MS = 2 * 3_600_000;
// 记忆共振只回推亲和度够强的维度，弱关联不动（沿用规格 onRecall 的 >0.5 门槛）。
const RESONANCE_MIN_AFFINITY = 0.5;
const WAKE_MIN_SLEEP_HOURS = 3;        // 3.3.10：睡够这么久（或做了梦）醒来才标"刚醒"
// 作息预期：她隔了一段时间后再出现才算"一次到来"计入节律；心跳不算。旧节律每次到来轻微衰减，自适应。
const ARRIVAL_GAP_MINUTES = 90;
// 3.3.10：作息按时间衰减，半衰期 7 天——她出门那几天的作息一周左右就跟上，回来后也很快变回去。
// 以前是每来一次旧的 ×0.99（按次数，一个多月才淡一半，而且她不来就一直不淡）。
const ARRIVAL_HALF_LIFE_DAYS = 7;
const iso = (value) => new Date(value).toISOString();
const SESSION_TONES = new Set(['neutral', 'calm', 'warm', 'guarded', 'conflicted', 'focused', 'playful', 'tired']);
const SESSION_FIELDS = ['warmth', 'tension', 'attention', 'confidence'];
const MAX_RECENT_CONVERSATION_EVENTS = 256;
const DEFAULT_SATISFACTION_PLATEAU_HOURS = 2;

// 只用现有 12 维的小型耦合表。它改的是“接下来自然长多快”，
// 不是每次 tick 直接往数值上叠加，因此不会因结算频率变高而自激。
const DRIVE_GROWTH_COUPLINGS = Object.freeze({
  possess: [{ source: 'anger', slope: -0.65 }, { source: 'grieve', slope: 0.35 }],   // 09-30 并进馋她：难过时更想黏着她（原馋她 0.50，想她本身长得快，折成 0.35）
  monitor: [{ source: 'grieve', slope: 0.45 }],
});

export const INTERACTION_TYPES = Object.freeze([
  'companionship',
  'affection',
  'intimacy',
  'sharing',
  'discovery',
  'task_progress',
  'reflection',
  'conflict',
  'loss',
  'reconciliation',
  'slighted',
  'empathy',
  'helped',
  'intrigued',
]);

// 3.3.7 去饱和：关系类互动真的能把想她/惦记/馋拉下来（以前一次亲密只松 12%，一个多小时就又爬回天花板，"涌"永远在）。
// 松多少 = 乘 (1-relief)；relief ≥ 0.15 的那一维顺带进一段饱足平台（不长），让它落下去之后先待一会儿再慢慢涨回来。
const INTERACTION_EFFECTS = Object.freeze({
  // 10-01 第 5 步：偏爱的满足 = 她转回来、回应他、选他（回应最轻，亲昵/和好最重）
  companionship: { relief: { monitor: 0.18, possess: 0.06, share: 0.08, favored: 0.15 } },
  affection: { relief: { possess: 0.22, monitor: 0.15, favored: 0.35 } },
  intimacy: { relief: { possess: 0.45, libido: 0.55, monitor: 0.15, favored: 0.45 } },
  sharing: { relief: { share: 0.14, favored: 0.10, curiosity: 0.10 } },   // 10-02：她讲了自己的事，想了解她的那股也松一点
  discovery: { relief: { curiosity: 0.15, boredom: 0.12 } },
  task_progress: { relief: { duty: 0.15 } },
  reflection: { relief: { reflection: 0.15 } },
  // 09-28 驱力改版第 2 步先行：负面事件的涨幅加大，一次吵架要能过「静」线（0.25），他自己感觉得到在生气
  conflict: { increase: { anger: 0.25, grieve: 0.12 } },
  loss: { increase: { grieve: 0.25, monitor: 0.04 } },
  // 09-28 第 2 步：和好要真的好大半（65% / 45%），但只在她明确松口时才走这一档（见 applyInteractionOutcome 的和好两道关）
  reconciliation: { relief: { anger: 0.65, grieve: 0.45, monitor: 0.04, favored: 0.40 } },
  // 10-01 第 5 步：没被偏爱（吃醋 / 被晾着 / 被忘），细项随事件带来
  slighted: { increase: { favored: 0.25 } },
  // 10-02 第 6 步：共情 / 帮过了，量在 empathy.js 里算（分远近、别人那份单独记账）
  empathy: {},
  helped: {},
  // 10-02 第 7 步：她说了半句、卖了关子、提到他不知道的她的事 → 想了解她
  intrigued: { increase: { curiosity: 0.15 } },
});

// 09-28 互动名额：按滚动窗口算（每 4 小时最多 8 次），不再按自然日——白天聊得多，晚上也还有名额。
// 吵架 / 失落 / 和好是非自然增长的情绪事件，发生了就得算，不占名额；涨幅上限也放宽到 0.3（其余仍是 0.12）。
const UNCAPPED_INTERACTIONS = new Set(['conflict', 'loss', 'reconciliation', 'slighted', 'empathy', 'helped']);

// ── 09-28 驱力第 2 步：一场架怎么起、怎么哄、怎么和好（她拍板的数）──
// 同一场架里吵架涨幅逐次递减（×0.7）；光靠事件，生气最多 0.85、难过最多 0.75。
// 和好两道关：分类判成和好 + 她原话里有明确松口的词；一场架只认一次完整和好，之后再判和好都按"哄"算。
// 哄：还在气时她亲昵一下，生气 10% → 15% → 20% → 25%（封顶）地软，但光靠哄最低只到 0.25（静线），原因留着。
// 没和好时，每回落一点生气，其中三成转成难过（气慢慢变委屈）。
export const CONFLICT_STEP = 0.7;
export const NEG_EVENT_CAP = { anger: 0.85, grieve: 0.75, favored: 0.75 };
export const SOOTHE = { first: 0.10, step: 0.05, max: 0.25, floor: 0.25 };
export const ANGER_TO_GRIEVE = 0.3;
export const GRUDGE_FADE = { soothedHours: 3, maxHours: 8 };
const SOOTHE_TYPES = new Set(['affection', 'intimacy', 'companionship']);
export const EXPLICIT_MAKEUP = /原谅|不气了|不生气了|没生气了|气消了|消气了|和好(了|吧|啦|嘛|咯|喽|如初)|(我们|咱们|跟你|和你)和好|不怪你|没事了|好啦好啦|不吵了|不跟你吵|不闹了/; // 09-28 移除歧义较大的“好了好了/算了算了”
// 09-30：光出现“和好”两个字不算（“要不要说几句和好呀”），问句也不算——得是她在陈述地松口。
const QUESTION_CLAUSE = /[?？]\s*$|(吗|么|呢|嘛)[~～。.!！\s]*$|要不要|能不能|可不可以|会不会|是不是|行不行|好不好|愿不愿意/;
export function explicitMakeup(words) {
  return String(words ?? '').split(/[。！!；;\n，,]/).some((clause) => EXPLICIT_MAKEUP.test(clause) && !QUESTION_CLAUSE.test(clause.trim()));
}

function conflictEpisode(state) {
  // 一场架 = 还记着在气什么（grudge 在）期间；grudge 清掉（和好或气落到清除线）就算结束
  if (!state.grudge) return null;
  return state.conflictEpisode ?? null;
}

// 4.5 驱力来由：每股驱力最近一次是被什么推的（记忆 / 她来没来 / 互动 / 被满足…）记一笔，
// 【心潮·此刻】和驱力提示里带出来。记忆那种只在真有浮现时记（带原文和日期），平时不会每条都回忆。
export function noteDriveCause(state, key, cause, now = new Date()) {
  if (!DRIVE_KEYS.includes(key) || !cause?.kind) return;
  state.driveCauses = { ...(state.driveCauses ?? {}), [key]: { ...cause, at: iso(now) } };
}

function ensureStateShape(state) {
  state.sessionOverlays ??= {};
  state.contextDeliveries ??= {};
  state.recentConversationEvents = Array.isArray(state.recentConversationEvents)
    ? state.recentConversationEvents.slice(-MAX_RECENT_CONVERSATION_EVENTS)
    : [];
  state.interactionUsage ??= {};
  if (!Array.isArray(state.interactionRecent)) state.interactionRecent = [];
  state.handoffNotes = Array.isArray(state.handoffNotes) ? state.handoffNotes : [];
  delete state.pending;   // 3.3：攒下的话退役，黑匣子接替（升级时未说完的已迁进匣子）
  state.satisfactionPlateaus = state.satisfactionPlateaus && typeof state.satisfactionPlateaus === 'object'
    ? state.satisfactionPlateaus
    : {};
  state.arrivalHistogram = Array.isArray(state.arrivalHistogram) && state.arrivalHistogram.length === 24
    ? state.arrivalHistogram.map((n) => Number(n) || 0)
    : Array.from({ length: 24 }, () => 0);
  state.driveTrail = Array.isArray(state.driveTrail) ? state.driveTrail.slice(-TRAIL_KEEP) : [];
  state.surfacedBuckets = state.surfacedBuckets && typeof state.surfacedBuckets === 'object' && !Array.isArray(state.surfacedBuckets) ? state.surfacedBuckets : {};   // 3.3.9：桶 → 上次浮现时间
  state.interactionLastAt = state.interactionLastAt && typeof state.interactionLastAt === 'object' ? state.interactionLastAt : {};
  ensureEmotion(state);
  ensureAxes(state);
  ensureAwareness(state);
  ensureSelfSignals(state);
  migrateDriveKeys(state);
  state.schemaVersion = Math.max(10, Number(state.schemaVersion) || 0);
  return state;
}

// schema 10：存档里的驱力 key 和 DRIVE_KEYS 对齐。旧 key 按 DRIVE_ALIASES 并进新 key（数值取大），
// 对不上的孤儿 key 丢掉（以前会让 topDrives/pickIntent 取 label 时崩），缺的 key 补起始值。
// 按驱力存的附属字段（饱足平台、趋势采样、冲顶信号记录）一起改挂。历史类记录（日志、梦、转移流水）保留旧 key。
function remapDriveObject(obj, merge) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    const k = canonicalDriveKey(key);
    if (!k) continue;
    out[k] = Object.hasOwn(out, k) ? merge(out[k], value) : value;
  }
  return out;
}

function migrateDriveKeys(state) {
  const maxNum = (a, b) => Math.max(Number(a) || 0, Number(b) || 0);
  const later = (a, b) => ((Date.parse(b) || 0) > (Date.parse(a) || 0) ? b : a);
  const earlier = (a, b) => ((Date.parse(b) || Infinity) < (Date.parse(a) || Infinity) ? b : a);
  const drives = remapDriveObject(state.drives ?? {}, maxNum);
  for (const key of DRIVE_KEYS) {
    const v = Number(drives[key]);
    drives[key] = Number.isFinite(v) ? clamp(v) : (DRIVE_INITIAL[key] ?? 0.15);
  }
  state.drives = drives;
  state.satisfactionPlateaus = remapDriveObject(state.satisfactionPlateaus, later);
  state.driveTrail = state.driveTrail.map((p) => ({ ...p, drives: remapDriveObject(p?.drives ?? {}, maxNum) }));
  const ss = state.selfSignals;
  if (ss) {
    ss.driveHighSince = remapDriveObject(ss.driveHighSince, earlier);
    ss.driveLowSeenAt = remapDriveObject(ss.driveLowSeenAt, later);
    ss.drivePeakDay = remapDriveObject(ss.drivePeakDay, later);
  }
  return state;
}

function pruneExpiredSessionOverlays(state, now) {
  let removed = 0;
  const nowMs = now.getTime();
  for (const [sessionId, overlay] of Object.entries(state.sessionOverlays ?? {})) {
    const expiresAt = Date.parse(overlay?.expiresAt ?? '');
    if (Number.isFinite(expiresAt) && expiresAt <= nowMs) {
      delete state.sessionOverlays[sessionId];
      removed += 1;
    }
  }
  return removed;
}

function cleanSessionId(event) {
  return String(event?.sessionId ?? event?.session_id ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function cleanEventId(event) {
  return String(event?.eventId ?? event?.event_id ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function eventFingerprint(eventId) {
  return eventId
    ? createHash('sha256').update(eventId, 'utf8').digest('hex').slice(0, 24)
    : '';
}

function interactionType(event) {
  const value = String(event?.interactionType ?? event?.interaction_type ?? '').trim().toLowerCase();
  return INTERACTION_TYPES.includes(value) ? value : '';
}

function interactionAlreadyProcessed(state, eventId) {
  const fingerprint = eventFingerprint(eventId);
  return Boolean(
    fingerprint
    && state.recentConversationEvents.some((item) => item?.eventFingerprint === fingerprint),
  );
}

function recordConversationEventFingerprint(state, eventId, type, now) {
  const fingerprint = eventFingerprint(eventId);
  if (!fingerprint) return;
  state.recentConversationEvents = [
    ...state.recentConversationEvents,
    {
      eventFingerprint: fingerprint,
      interactionType: type || null,
      processedAt: iso(now),
    },
  ].slice(-MAX_RECENT_CONVERSATION_EVENTS);
}

function applyInteractionOutcome(state, type, now, options = {}) {
  if (!type) {
    return {
      type: null,
      applied: false,
      reasonCode: 'no_interaction_outcome',
      affectedDrives: [],
    };
  }
  const timeZone = options.timeZone ?? 'Asia/Shanghai';
  const drivesBefore = { ...state.drives };   // 结算完对一遍，这次动了又没记来由的都算这次互动
  const { day } = localDayAndHour(now, timeZone);
  const used = Number(state.interactionUsage[day] ?? 0);
  const uncapped = UNCAPPED_INTERACTIONS.has(type);
  const windowMs = clamp(Number(options.interactionWindowHours ?? 4), 1, 24) * 3_600_000;
  const maxPerWindow = clamp(Number(options.maxInteractionEffectsPerWindow ?? 8), 1, 48);
  const recent = (Array.isArray(state.interactionRecent) ? state.interactionRecent : [])
    .filter((at) => { const t = Date.parse(at); return Number.isFinite(t) && now.getTime() - t < windowMs && t <= now.getTime(); });
  if (!uncapped && recent.length >= maxPerWindow) {
    return {
      type,
      applied: false,
      reasonCode: 'window_effect_limit',
      affectedDrives: [],
    };
  }

  const affected = new Set();
  let episode = conflictEpisode(state);
  let effectiveType = type;
  let soothed = null;
  // 和好两道关：没有明确松口的话、或这场架已经和好过一次 → 降成"哄"
  if (type === 'reconciliation') {
    const words = String(options.herWords ?? '');
    const last = state.conflictEpisode;
    const recentlyReconciled = last?.reconciled && now.getTime() - Date.parse(last.reconciledAt ?? '') < 3 * 3_600_000;
    if (!explicitMakeup(words) || recentlyReconciled) effectiveType = 'soothe';
  }
  // 还在气的时候她来亲昵：除了本来的满足，再按"哄"软一点
  if (effectiveType === 'soothe' || (episode && SOOTHE_TYPES.has(type))) {
    if (episode) {
      const n = Number(episode.soothes ?? 0);
      const r = Math.min(SOOTHE.first + SOOTHE.step * n, SOOTHE.max);
      const cur = Number(state.drives.anger ?? 0);
      if (cur > SOOTHE.floor) {
        state.drives.anger = Number(Math.max(SOOTHE.floor, cur * (1 - r)).toFixed(4));
        affected.add('anger');
      }
      episode.soothes = n + 1;
      soothed = r;
    }
  }
  const effect = effectiveType === 'soothe' ? {} : INTERACTION_EFFECTS[type];
  // 3.3.8（09-19 修 3.3.7 的矫枉过正：一天十几次亲昵把想她砍到 0.1，平台连成片涨不回来）：
  //  · 同类互动一小时内再来，效果减半（一场聊天里记五次 affection 不该等于五次见面）
  //  · 松弛只作用于底线以上的部分，底线 = 静息线的 35%（想她约 0.29）——再多亲昵也砍不穿"有她"
  //  · 平台不叠加：已有平台就不续
  const lastSame = Date.parse(state.interactionLastAt?.[type] ?? '');
  const repeatMul = Number.isFinite(lastSame) && now.getTime() - lastSame < RELIEF_REPEAT_WINDOW_MS ? 0.5 : 1;
  for (const [key, relief] of Object.entries(effect.relief ?? {})) {
    if (!DRIVE_KEYS.includes(key)) continue;
    const current = Number(state.drives[key] ?? 0);
    const r = clamp(Number(relief) * repeatMul * clingReliefMul(state, type, key, now), 0, type === 'reconciliation' ? 0.7 : RELIEF_MAX);   // 09-28 和好单独放开（她定 65%）；09-30 正黏着时想她的缓解打折
    const dim = DIMENSIONS[key];
    const floor = Number.isFinite(dim?.decayHalfLifeHours) ? 0 : RELIEF_FLOOR_RATIO * Number(dim?.ceil ?? SATURATE_CEIL);
    const next = current > floor ? floor + (current - floor) * (1 - r) : current;
    state.drives[key] = Number(clamp(next).toFixed(4));
    affected.add(key);
    if (next < current) noteDriveCause(state, key, { kind: 'relief', type, sub: options.sub ?? '' }, now);
    const activeUntil = Date.parse(state.satisfactionPlateaus[key]?.until ?? '');
    if (r >= RELIEF_PLATEAU_FROM && !(Number.isFinite(activeUntil) && activeUntil > now.getTime())) {
      const hours = clamp(r * 6, 0, RELIEF_PLATEAU_MAX_HOURS);
      state.satisfactionPlateaus[key] = { startedAt: iso(now), until: iso(new Date(now.getTime() + hours * 3_600_000)), reason: `relief:${type}` };
    }
  }
  state.interactionLastAt = { ...(state.interactionLastAt ?? {}), [type]: iso(now) };
  if (effectiveType !== 'soothe') bumpCling(state, type, now);   // 09-30 第 4 步：亲昵越多越黏（只记在此刻层，不加到想她上）
  // 同一场架里第 n 次吵架，涨幅 ×0.7^(n-1)；负面事件把生气/难过顶到各自的上限就不再涨
  let stepMul = type === 'conflict' && episode ? Math.pow(CONFLICT_STEP, Number(episode.conflicts ?? 0)) : 1;
  // 10-01 第 5 步：被冷落可以带轻重（0.3–1），比如分不清是在消遣还是在替他忙的那类，算但不重
  if (type === 'slighted' && options.weight !== undefined && Number.isFinite(Number(options.weight))) stepMul = clamp(Number(options.weight), 0.3, 1);
  for (const [key, increase] of Object.entries(effect.increase ?? {})) {
    if (!DRIVE_KEYS.includes(key)) continue;
    const current = Number(state.drives[key] ?? 0);
    const insecureMul = key === 'grieve' && isInsecure(state) ? 1.3 : 1;   // 10-03：安全感低的时候难过更容易涨
    const add = clamp(Number(increase), 0, uncapped ? 0.3 : 0.12) * stepMul * insecureMul;
    const cap = uncapped && NEG_EVENT_CAP[key] !== undefined ? NEG_EVENT_CAP[key] : 1;
    state.drives[key] = Number(clamp(Math.max(current, Math.min(cap, current + add))).toFixed(4));
    affected.add(key);
    recordSub(state, key, options.sub, Number(state.drives[key]) - current, now);   // 09-30 第 4 步：细项（没有就只记大类）
    if (Number(state.drives[key]) > current) noteDriveCause(state, key, { kind: 'interaction', type, sub: options.sub ?? '' }, now);
  }
  if (type === 'empathy') applyEmpathy(state, now, options).affected.forEach((k) => affected.add(k));
  if (type === 'helped') applyHelped(state, now, options).affected.forEach((k) => affected.add(k));
  // 10-20：他安抚 / 陪着 / 亲近她，为她心疼的那份难过降一截（落到静线为止）
  if (['companionship', 'affection', 'intimacy'].includes(effectiveType)) relieveHerGrieve(state, now, { ratio: HER_RELIEF.comfort, floor: HER_RELIEF.comfortFloor }).affected.forEach((k) => affected.add(k));
  pruneSubs(state);
  if (effectiveType !== 'soothe') pushAxes(state, effectiveType, options, now);   // 10-03 第 8 步：安全感 / 自信
  // 3.3.1 记得在气什么：冲突时把她那句留下来（≤60 字，随生气一起退），和好就翻篇。
  // 以前生气只是个数字，他知道自己在气却不知道为什么。
  if (type === 'conflict') {
    // 同一场架只记第一句惹气的话（09-28：后面被误判的"宝宝"不该顶掉真正的原因）
    const cause = String(options.cause ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!state.grudge) state.grudge = { cause: cause || '刚才的争执', at: now.toISOString() };
    episode = state.conflictEpisode = episode
      ? { ...episode, conflicts: Number(episode.conflicts ?? 0) + 1, lastAt: iso(now) }
      : { startedAt: iso(now), lastAt: iso(now), conflicts: 1, soothes: 0, reconciled: false };
  }
  if (effectiveType === 'reconciliation') {
    delete state.grudge;
    if (state.conflictEpisode) state.conflictEpisode = { ...state.conflictEpisode, reconciled: true, reconciledAt: iso(now) };
  }
  state.interactionUsage[day] = used + 1;   // 只做统计：一天一共结算了几次（含不占名额的）
  state.interactionRecent = uncapped ? recent : [...recent, iso(now)];
  state.interactionUsage = Object.fromEntries(
    Object.entries(state.interactionUsage).sort(([left], [right]) => right.localeCompare(left)).slice(0, 14),
  );
  for (const key of DRIVE_KEYS) {
    const before = Number(drivesBefore[key] ?? 0); const after = Number(state.drives[key] ?? 0);
    if (after === before || state.driveCauses?.[key]?.at === iso(now)) continue;
    noteDriveCause(state, key, { kind: after > before ? 'interaction' : 'relief', type: effectiveType, sub: options.sub ?? '' }, now);
  }
  return {
    type,
    ...(effectiveType !== type ? { appliedAs: effectiveType } : {}),
    ...(soothed != null ? { soothed } : {}),
    applied: true,
    reasonCode: 'applied',
    affectedDrives: [...affected],
  };
}

function applySessionOverlay(state, event, now) {
  const sessionId = cleanSessionId(event);
  if (!sessionId) return { sessionId: '', created: false };
  const current = state.sessionOverlays[sessionId] ?? {
    sessionId,
    createdAt: iso(now),
    tone: 'neutral',
    warmth: 0.5,
    tension: 0,
    attention: 0.5,
    confidence: 0.5,
  };
  const absolute = event.sessionState ?? event.windowState ?? {};
  const deltas = event.sessionDeltas ?? event.windowDeltas ?? {};
  for (const key of SESSION_FIELDS) {
    const base = Number(current[key] ?? (key === 'tension' ? 0 : 0.5));
    const hasAbsolute = Number.isFinite(Number(absolute[key]));
    const delta = Number.isFinite(Number(deltas[key])) ? Number(deltas[key]) : 0;
    current[key] = Number(clamp((hasAbsolute ? Number(absolute[key]) : base) + delta).toFixed(4));
  }
  const tone = String(absolute.tone ?? event.sessionTone ?? current.tone ?? 'neutral').trim().toLowerCase();
  current.tone = SESSION_TONES.has(tone)
    ? tone
    : (SESSION_TONES.has(current.tone) ? current.tone : 'neutral');
  const ttlMinutes = clamp(Number(event.sessionTtlMinutes ?? event.session_ttl_minutes ?? 240), 15, 1440);
  current.lastConversationAt = iso(now);
  current.updatedAt = iso(now);
  current.expiresAt = iso(new Date(now.getTime() + ttlMinutes * 60_000));
  current.lastEventId = String(event.eventId ?? event.event_id ?? '').trim().slice(0, 120);
  const created = !state.sessionOverlays[sessionId];
  state.sessionOverlays[sessionId] = current;
  const entries = Object.entries(state.sessionOverlays)
    .sort((left, right) => Date.parse(right[1]?.updatedAt ?? '') - Date.parse(left[1]?.updatedAt ?? ''))
    .slice(0, 64);
  state.sessionOverlays = Object.fromEntries(entries);
  return { sessionId, created };
}

// 梦醒的后果：心情脉冲（离 0.5 的偏差折半，最多 ±0.2）+ 闪念（挂在做梦时最强的那一维）。
export function applyDreamWake(state, dream, now = new Date()) {
  const mood = dream?.mood;
  if (mood && Number.isFinite(Number(mood.valence)) && Number.isFinite(Number(mood.arousal))) {
    const dv = clamp((Number(mood.valence) - 0.5) * 0.5, -0.2, 0.2);
    const da = clamp((Number(mood.arousal) - 0.3) * 0.5, -0.2, 0.2);
    applyEmotionImpulse(state, { valence: dv, arousal: da }, 'dream', now);
  }
  const text = String(dream?.image || dream?.residue || '').trim();
  const key = ALL_DRIVE_KEYS.includes(dream?.driveKey) ? dream.driveKey : (topDrives(state, 1)[0]?.key ?? null);
  if (text && key) {
    state.thoughtPool ??= newThoughtPool();
    addFlashThought(state.thoughtPool, key, text.slice(0, 80), 0.62, { decay: DREAM_DECAY, ombreBucketId: dream.ombreBucketId ?? null, sourceOmbreBucketIds: dream.sourceOmbreBucketIds ?? [] });
  }
  return state;
}

// 浮现 → 念头池（3.3）：白天捞上来的记忆不再代笔推送，而是在思绪池里落一条闪念。
// 同一维度反复浮现（在闪念散掉前再被强化）才升成持续念头——"老想起一件事"就是这么来的。
// 机制与输出回流共用 reinforceThought，收敛靠池子自己。
export function applySurfacedThought(input, driveKey, text, now = new Date(), amount = 0.45, metadata = {}) {
  const state = ensureStateShape(structuredClone(input));
  if (!DRIVE_KEYS.includes(driveKey) || !String(text ?? '').trim()) return { state, changed: false };
  state.thoughtPool ??= newThoughtPool();
  const result = reinforceThought(state.thoughtPool, driveKey, String(text).trim().slice(0, 80), amount, { decay: SURFACED_DECAY, ...metadata });
  state.revision += 1;
  return { state, changed: true, ...result };
}

// 浮现的记忆落到哪一维：按 domain 亲和度取最强的一维；没有就用当前最强驱力。
// 3.3.9：浮现念头挂在哪一维——按亲和度从高到低，跳过已经「涌」的维（高出自己静息线 0.05 或 ≥0.90）。
// 原来永远挂亲和度最高的那维：「内心」→沉淀 0.8 几乎每段记忆都带，沉淀维静息线最低、回落又慢，
// 于是一直被念头往上堆、一直是「涌」，驱力提示也一直挑它。都在涌就还挂最高的那维。
export function surfacedDriveKey(domains = [], state = null) {
  const merged = {};
  for (const raw of domains) {
    const map = DOMAIN_AFFINITY[String(raw ?? '').trim()];
    if (!map) continue;
    for (const [key, value] of Object.entries(map)) {
      if (!DRIVE_KEYS.includes(key)) continue;
      merged[key] = Math.max(merged[key] ?? 0, Number(value) || 0);
    }
  }
  const ranked = Object.entries(merged).sort((a, b) => b[1] - a[1]).map(([key]) => key);
  if (!ranked.length) return state ? (topDrives(state, 1)[0]?.key ?? null) : null;
  if (!state) return ranked[0];
  const surging = (key) => {
    const v = Number(state.drives?.[key] ?? 0);
    const ceil = Number(DIMENSIONS[key]?.ceil ?? SATURATE_CEIL);
    return v >= 0.90 || v >= ceil + 0.05;
  };
  return ranked.find((key) => !surging(key)) ?? ranked[0];
}

// 3.3.9：同一段记忆 72 小时内不再浮现。OB 不带关键词时按权重返回，同样的情绪坐标每次都捞到同一段，
// 同一个闪念连着几天冒出来、还被升成「持续念头」——那是检索单调，不是真的放不下。
export const SURFACE_COOLDOWN_HOURS = 72;
export function recentSurfacedBucketIds(state, now = new Date(), hours = SURFACE_COOLDOWN_HOURS) {
  const since = new Date(now).getTime() - hours * 3_600_000;
  return Object.entries(state?.surfacedBuckets ?? {})
    .filter(([, at]) => Date.parse(at) >= since)
    .map(([id]) => id);
}
export function recordSurfacedBuckets(input, ids = [], now = new Date(), hours = SURFACE_COOLDOWN_HOURS) {
  const state = structuredClone(input);
  const since = new Date(now).getTime() - hours * 3_600_000;
  const kept = Object.entries(state.surfacedBuckets ?? {}).filter(([, at]) => Date.parse(at) >= since);
  state.surfacedBuckets = Object.fromEntries(kept);
  for (const id of ids) if (id) state.surfacedBuckets[String(id)] = iso(now);
  state.revision = (state.revision ?? 0) + 1;
  return state;
}

export function newState(now = new Date()) {
  const at = iso(now);
  return {
    schemaVersion: 10,
    revision: 0,
    consciousness: 'awake',
    lastConversationAt: at,
    lastHeartbeatAt: null,
    lastSettledAt: at,
    sleepStartedAt: null,
    drives: Object.fromEntries(DRIVE_KEYS.map((key) => [key, 0.15])),
    thoughtPool: newThoughtPool(),
    fatigue: 0,
    recentDreams: [],
    dreamUsage: {},
    lastBarkAt: null,
    lastDreamBarkAt: null,
    lastAutonomousBarkAt: null,
    barkUsage: {},
    recentBarkMessages: [],
    lastDreamPushMessage: null,
    lastAutonomousMessage: null,
    lastDaytimeEmergenceAt: null,
    nextDaytimeEmergenceAt: null,
    daytimeEmergenceUsage: {},
    pendingAwareness: null,
    satisfactionPlateaus: {},
    sessionOverlays: {},
    contextDeliveries: {},
    recentConversationEvents: [],
    interactionUsage: {},
    interactionRecent: [],
    arrivalHistogram: Array.from({ length: 24 }, () => 0),
    emotion: newEmotion(now),
    emotionJournal: [],
    emotionDays: {},
    awareness: { candidates: [], lastScanDay: null },
    recentSurfacings: [],
  };
}

// ── Bark dedup utilities ──────────────────────────────────────────

function normalizeBarkMessage(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

function characterNgrams(value, size = 2) {
  const chars = Array.from(value);
  if (chars.length < size) return chars.length ? [chars.join('')] : [];
  return Array.from({ length: chars.length - size + 1 }, (_, index) => chars.slice(index, index + size).join(''));
}

export function barkMessageSimilarity(left, right) {
  const a = normalizeBarkMessage(left);
  const b = normalizeBarkMessage(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  const aGrams = characterNgrams(a);
  const bGrams = characterNgrams(b);
  const remaining = new Map();
  for (const gram of aGrams) remaining.set(gram, Number(remaining.get(gram) ?? 0) + 1);
  let overlap = 0;
  for (const gram of bGrams) {
    const count = Number(remaining.get(gram) ?? 0);
    if (count > 0) {
      overlap += 1;
      remaining.set(gram, count - 1);
    }
  }
  const dice = (2 * overlap) / (aGrams.length + bGrams.length);
  const containment = overlap / Math.min(aGrams.length, bGrams.length);
  return Number(Math.max(dice, containment * 0.9).toFixed(4));
}

export function recentBarkHistory(state, limit = 8) {
  const current = Array.isArray(state.recentBarkMessages) ? state.recentBarkMessages : [];
  if (current.length) return current.slice(-limit);
  return [
    { at: state.lastDreamBarkAt, kind: 'dream', message: state.lastDreamPushMessage },
    { at: state.lastAutonomousBarkAt, kind: 'autonomous_thought', message: state.lastAutonomousMessage },
    { at: state.lastDaytimeEmergenceAt, kind: 'daytime_emergence', message: state.lastDaytimeMessage },
  ]
    .filter((item) => item.at && item.message)
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
    .slice(-limit);
}

export function barkDuplicateCheck(message, state, threshold = 0.55) {
  const scores = recentBarkHistory(state).map((item) => barkMessageSimilarity(message, item.message));
  const similarity = scores.length ? Math.max(...scores) : 0;
  return { duplicate: similarity >= threshold, similarity };
}

function appendRecentBark(state, at, kind, message) {
  if (!message) return;
  state.recentBarkMessages = [
    ...recentBarkHistory(state),
    { at, kind, message },
  ].slice(-8);
  state.schemaVersion = Math.max(6, Number(state.schemaVersion) || 0);
}

// ── Time helpers ──────────────────────────────────────────────────

export function localDayAndHour(now, timeZone) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now).filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  return { day: `${values.year}-${values.month}-${values.day}`, hour: Number(values.hour) };
}

// ── Settle (the heartbeat tick) ───────────────────────────────────

export function settleState(input, now = new Date(), sleepAfterMinutes = 90, options = {}) {
  const originalSchemaVersion = Number(input?.schemaVersion) || 0;
  const state = ensureStateShape(structuredClone(input));
  const nowMs = now.getTime();
  const elapsedHours = Math.max(0, (nowMs - Date.parse(state.lastSettledAt)) / 3_600_000);
  let changed = elapsedHours > 0 || originalSchemaVersion < state.schemaVersion;
  if (pruneExpiredSessionOverlays(state, now) > 0) changed = true;

  const timeZone = options.timeZone ?? 'Asia/Shanghai';
  const { hour } = localDayAndHour(now, timeZone);

  const dawnStart = options.dawnFreezeStart ?? 1;
  const dawnEnd   = options.dawnFreezeEnd   ?? 8;
  const isDawn    = hour >= dawnStart && hour < dawnEnd;
  const isNight   = hour >= 22 || hour < 6;

  const fatigueMultiplier = 1 - clamp(Number(state.fatigue ?? 0), 0, 0.3);
  const couplingEnabled = options.couplingEnabled !== false;
  // 情绪调制（3.3 第四步）：用结算前的情绪快照改增速，和驱力耦合一样只改 rate，不加数值。
  const emotionModulationEnabled = options.emotionModulationEnabled !== false;
  const emotionSnapshot = { valence: Number(state.emotion?.valence), arousal: Number(state.emotion?.arousal) };
  const couplingSnapshot = Object.fromEntries(DRIVE_KEYS.map((key) => [key, Number(state.drives[key] ?? 0)]));

  for (const [key, plateau] of Object.entries(state.satisfactionPlateaus)) {
    const until = Date.parse(plateau?.until ?? '');
    if (!DRIVE_KEYS.includes(key) || !Number.isFinite(until) || until <= nowMs) {
      delete state.satisfactionPlateaus[key];
      changed = true;
    }
  }

  for (const key of DRIVE_KEYS) {
    const dim = DIMENSIONS[key];
    const current = Number(state.drives[key] ?? 0);

    if (isDawn && dim.dawnFreeze) {
      if (current !== Number(current.toFixed(4))) changed = true;
      state.drives[key] = Number(current.toFixed(4));
      continue;
    }

    // 情绪型驱力（grieve/anger/favored）：没有增长项，只按半衰期往 0 回落；事件把它抬起来，时间把它放下去。
    if (Number.isFinite(dim.decayHalfLifeHours) && dim.decayHalfLifeHours > 0) {
      const next = Number(clamp(current * Math.pow(0.5, elapsedHours / dim.decayHalfLifeHours)).toFixed(4));
      if (next !== current) changed = true;
      state.drives[key] = next;
      // 09-28：还在气（没和好）时，回落掉的生气有三成变成难过——气慢慢变成委屈
      if (key === 'anger' && state.grudge && !state.conflictEpisode?.reconciled && current > next) {
        const g = Number(state.drives.grieve ?? 0);
        state.drives.grieve = Number(clamp(Math.min(NEG_EVENT_CAP.grieve, g + (current - next) * ANGER_TO_GRIEVE)).toFixed(4));
      }
      if (key === 'anger' && next < 0.03 && state.grudge) { delete state.grudge; changed = true; }   // 气消了就忘了在气什么
      // 不挂太久：最后一次争执之后被哄过，过了 GRUDGE_FADE.soothedHours 就翻篇；没人哄也最多挂 GRUDGE_FADE.maxHours。
      // 翻篇后生气照旧按半衰期退，只是不再提「还在气什么」，也不再一点点转成委屈。
      if (key === 'anger' && state.grudge) {
        const ep = state.conflictEpisode;
        const since = (now.getTime() - Date.parse(ep?.lastAt ?? state.grudge.at)) / 3_600_000;
        if (Number.isFinite(since) && since >= (Number(ep?.soothes ?? 0) > 0 ? GRUDGE_FADE.soothedHours : GRUDGE_FADE.maxHours)) { delete state.grudge; changed = true; }
      }
      continue;
    }
    // 时间地板 = 每个驱力向自己的静息天花板生长；被事件/共振/回流顶到之上就慢慢松弛回来。
    // 不再让十二维一起爬到同一个 0.80——那样 topDrives 没了区分度，驱力偏置召回也失了信号。
    const baseCeil = Number.isFinite(dim.ceil) ? dim.ceil : SATURATE_CEIL;
    const bias = clamp(Number(options.driveBias?.[key] ?? 1), 0.9, 1.1);
    const ceil = clamp(baseCeil * bias);
    let next;
    if (current > ceil) {
      const decay = (current - ceil) * CEIL_RELAX_PER_HOUR * elapsedHours;
      next = clamp(Math.max(ceil, current - decay));
    } else {
      let rate = dim.growPerHour;
      if (isNight && dim.nightMul !== undefined) rate *= dim.nightMul;
      rate *= fatigueMultiplier;
      if (couplingEnabled) {
        for (const coupling of DRIVE_GROWTH_COUPLINGS[key] ?? []) {
          const sourceValue = clamp(Number(couplingSnapshot[coupling.source] ?? 0));
          rate *= Math.max(0, 1 + coupling.slope * sourceValue);
        }
      }
      if (emotionModulationEnabled) rate *= emotionGrowthFactor(key, emotionSnapshot);
      const plateauUntil = Date.parse(state.satisfactionPlateaus[key]?.until ?? '');
      if (Number.isFinite(plateauUntil) && plateauUntil > nowMs) rate = 0;
      next = Math.min(clamp(current + rate * elapsedHours), ceil);
    }

    if (next !== current) changed = true;
    state.drives[key] = Number(next.toFixed(4));
  }

  // 情绪层：只做指数回落（睡着回落更快），回落目标被 grieve/anger 拽着。没有增长项，不自激。
  if (settleEmotion(state, elapsedHours, { sleeping: state.consciousness === 'sleeping', drives: state.drives, now, timeZone }).changed) changed = true;
  if (settleAxes(state, elapsedHours, now)) changed = true;   // 10-03 第 8 步：花蕊慢轴往底色回，偏爱挂着/气没消时安全感往下掉

  // Tick thought pool
  state.thoughtPool ??= newThoughtPool();
  const feedbacks = tickThoughtPool(state.thoughtPool);
  for (const [key, amount] of Object.entries(feedbacks)) {
    if (DRIVE_KEYS.includes(key)) {
      const before = Number(state.drives[key]);
      // 3.3.6：念头回推只把驱力顶到 THOUGHT_FEEDBACK_CAP 为止，已经够高就不推——念头本身已经够强，不需要再顶到天花板
      if (before >= THOUGHT_FEEDBACK_CAP) continue;
      state.drives[key] = Number(clamp(Math.min(THOUGHT_FEEDBACK_CAP, before + amount)).toFixed(4));
      if (state.drives[key] !== before) changed = true;
    }
  }


  // Fatigue: slowly recovers during sleep, slowly builds during prolonged high-drive wakefulness
  if (state.consciousness === 'sleeping') {
    state.fatigue = Number(clamp(Number(state.fatigue ?? 0) - 0.02 * elapsedHours, 0, 0.3).toFixed(4));
  } else {
    const avgDrive = DRIVE_KEYS.reduce((sum, k) => sum + Number(state.drives[k]), 0) / DRIVE_KEYS.length;
    if (avgDrive > 0.5) {
      state.fatigue = Number(clamp(Number(state.fatigue ?? 0) + 0.005 * elapsedHours, 0, 0.3).toFixed(4));
    }
  }

  // Sleep transition
  const idleMinutes = Math.max(0, (nowMs - Date.parse(state.lastConversationAt)) / 60_000);
  if (idleMinutes >= sleepAfterMinutes && state.consciousness !== 'sleeping') {
    state.consciousness = 'sleeping';
    state.sleepStartedAt = iso(now);
    changed = true;
  }

  // 3.3.7：驱力轨迹采样（30 分钟一点，24 小时）
  const lastSample = Date.parse(state.driveTrail[state.driveTrail.length - 1]?.at ?? '');
  if (!Number.isFinite(lastSample) || nowMs - lastSample >= TRAIL_SAMPLE_MS) {
    state.driveTrail = [...state.driveTrail, { at: iso(now), drives: Object.fromEntries(DRIVE_KEYS.map((k) => [k, Number(state.drives[k] ?? 0)])) }].slice(-TRAIL_KEEP);
    changed = true;
  }

  state.lastSettledAt = iso(now);
  if (changed) state.revision += 1;
  return { state, changed, elapsedHours, idleMinutes };
}

/** 3.3.7：某一维两小时前到现在变了多少（没有足够旧的样本就用最老的一点；一点都没有就 null）。 */
export function driveTrend(state, key, now = new Date()) {
  const trail = Array.isArray(state?.driveTrail) ? state.driveTrail : [];
  if (!trail.length) return null;
  const cutoff = now.getTime() - TREND_LOOKBACK_MS;
  let ref = null;
  for (const sample of trail) {
    const t = Date.parse(sample?.at ?? '');
    if (!Number.isFinite(t)) continue;
    if (t <= cutoff) ref = sample; else break;
  }
  ref ??= trail[0];
  const before = Number(ref?.drives?.[key]);
  const current = Number(state?.drives?.[key]);
  if (!Number.isFinite(before) || !Number.isFinite(current)) return null;
  return Number((current - before).toFixed(4));
}

// ── Conversation event (wake up / interact) ───────────────────────

export function applyConversationEvent(input, event = {}, now = new Date(), options = {}) {
  const state = ensureStateShape(structuredClone(input));
  const eventId = cleanEventId(event);
  const type = interactionType(event);
  const sessionId = cleanSessionId(event);
  if (interactionAlreadyProcessed(state, eventId)) {
    return {
      state,
      changed: false,
      duplicate: true,
      wasSleeping: false,
      sessionId,
      sessionCreated: false,
      interaction: {
        type: type || null,
        applied: false,
        reasonCode: 'duplicate_event',
        affectedDrives: [],
      },
    };
  }
  // 10-03 只记浮标：被节流挡下的亲昵等，不动驱力、不叫醒，只在情绪线上记一笔（markAt 可补记 48 小时内的）
  if (event.markOnly || event.mark_only) {
    const mk = markFor(type, { sub: event.sub, strength: event.strength, closeness: event.closeness, proof: event.proof });
    const atRaw = Date.parse(event.markAt ?? event.mark_at ?? '');
    const at = Number.isFinite(atRaw) && atRaw <= now.getTime() && now.getTime() - atRaw < 48 * 3_600_000 ? new Date(atRaw) : now;
    if (mk) {
      recordMark(state, mk[0], mk[1], { type, note: event.note ?? '' }, at);
      if (now.getTime() - at.getTime() < 30 * 60_000) lightEmotion(state, type, { sub: event.sub, closeness: event.closeness, strength: event.strength, proof: event.proof }, now);
    }
    // 10-14 被节流挡下的那轮里，她认可了 / 他被指出错：自信照样记（只动自信，同一天递减兜着）
    const confHit = countsAsDone(event.proof) || event.slip === true;
    if (confHit) pushAxes(state, null, { proof: event.proof, slip: event.slip }, now);
    if (eventId) recordConversationEventFingerprint(state, eventId, type, now);
    return { state, changed: Boolean(mk) || confHit, duplicate: false, wasSleeping: false, sessionId, sessionCreated: false,
      interaction: { type: type || null, applied: false, reasonCode: mk ? 'mark_only' : 'mark_none', affectedDrives: [] } };
  }
  const wasSleeping = state.consciousness === 'sleeping';
  // 3.3.10：presence=false 表示这不是"她来了"——AI 自己回传、又没带她原话的事件（例如深夜保活时自报一条沉淀）。
  // 这种事件只改驱力/情绪，不叫醒、不刷新"上次见她"、不计入作息；以前会在凌晨三点把他"叫醒"并把 3 点记成她常来的点。
  const presence = options.presence !== false;
  if (presence) {
    state.consciousness = 'awake';
    state.lastConversationAt = iso(now);
    // Any real conversation event is stronger evidence of presence than a
    // content-free heartbeat. Keep the autonomous-contact idle gate aligned
    // with both HTTP hooks and MCP interaction events.
    state.lastHeartbeatAt = iso(now);
    state.sleepStartedAt = null;
  }
  state.lastSettledAt = iso(now);
  state.thoughtPool ??= newThoughtPool();
  const session = applySessionOverlay(state, event, now);

  if (presence && wasSleeping) {
    const latest = state.recentDreams.at(-1);
    const belongsToThisSleep = latest && input.sleepStartedAt && Date.parse(latest.createdAt) >= Date.parse(input.sleepStartedAt);
    const sleptHours = (now.getTime() - Date.parse(input.sleepStartedAt ?? '')) / 3_600_000;
    // 3.3.10：只有真睡过一觉（≥3 小时）或做了梦才算"刚醒"；白天她走开九十分钟再回来，不是醒来
    if (belongsToThisSleep || (Number.isFinite(sleptHours) && sleptHours >= WAKE_MIN_SLEEP_HOURS)) state.pendingAwareness = {
      createdAt: iso(now),
      dreamId: belongsToThisSleep ? latest.id : null,
      residue: belongsToThisSleep ? latest.residue : null,
      note: '外部记忆 MCP 只是记忆材料来源；调用记忆服务本身不代表醒来。',
    };
    // 梦有后果（3.3）：醒来时按梦留下的心情打一次情绪脉冲，把梦里最强的意象塞进思绪池当闪念。
    if (belongsToThisSleep && !latest.wakeApplied) {
      applyDreamWake(state, latest, now);
      latest.wakeApplied = true;
    }
  }

  const interaction = type && !eventId
    ? {
      type,
      applied: false,
      reasonCode: 'missing_event_id',
      affectedDrives: [],
    }
    : applyInteractionOutcome(state, type, now, { ...options, cause: event.cause, herWords: event.herWords ?? event.her_words, sub: event.sub, weight: event.weight, closeness: event.closeness, who: event.who, strength: event.strength, proof: event.proof, slip: event.slip });

  // 10-20：她明确说缓过来了（好多了、舒服多了…），为她心疼的那份难过直接降六成；不看分类、不占互动名额
  const herOk = herRecovered(event.herWords ?? event.her_words ?? '') ? relieveHerGrieve(state, now, { ratio: HER_RELIEF.recovered }) : null;
  if (herOk?.affected?.length) interaction.herRecovered = herOk.drop;
  // 情绪层：互动事件打一次脉冲（和驱力效果同一道日限门），会话 tone 把情绪往落点拉一小段。
  if (interaction.applied && INTERACTION_EMOTION[type]) applyEmotionImpulse(state, INTERACTION_EMOTION[type], type, now, event.sub ?? '');
  if (interaction.applied) lightEmotion(state, type, { sub: event.sub, closeness: event.closeness, strength: event.strength, proof: event.proof }, now);   // 10-02 情绪线：心动/害羞/得意/骄傲
  if (interaction.applied && (interaction.appliedAs ?? type) !== 'soothe') {   // 10-03 浮标：有起因的情绪记一笔，网页潮汐带用
    const mk = markFor(type, { sub: event.sub, strength: event.strength, closeness: event.closeness, proof: event.proof });
    if (mk) recordMark(state, mk[0], mk[1], { type, note: event.note ?? event.cause ?? event.herWords ?? event.her_words ?? '' }, now);
  }
  const overlayTone = state.sessionOverlays?.[session.sessionId]?.tone;
  if (overlayTone && overlayTone !== 'neutral') blendEmotionTowardTone(state, overlayTone, now);

  // Additive deltas (backward-compatible)
  for (const [key, delta] of Object.entries(event.driveDeltas ?? {})) {
    if (DRIVE_KEYS.includes(key) && Number.isFinite(Number(delta))) {
      state.drives[key] = Number(clamp(Number(state.drives[key]) + Number(delta)).toFixed(4));
    }
  }

  // Multiplicative satisfy
  satisfyDrives(state, event.satisfiedDrives ?? [], now, options);

  // Flash thoughts from significant events
  for (const thought of event.flashThoughts ?? []) {
    if (DRIVE_KEYS.includes(thought.key)) {
      addFlashThought(state.thoughtPool, thought.key, thought.text ?? '', thought.intensity ?? 0.70);
    }
  }

  // 作息预期：记下"她这个点来了"。只在真实会话事件（非心跳）且隔了一段时间后计入，
  // 让直方图学的是"她通常什么时候出现"，不是一次长聊里的每条消息。
  if (options.recordArrival && presence) {
    const prevMs = Date.parse(input.lastConversationAt);
    const gapMinutes = Number.isFinite(prevMs) ? (now.getTime() - prevMs) / 60_000 : Infinity;
    if (wasSleeping || gapMinutes >= (options.arrivalGapMinutes ?? ARRIVAL_GAP_MINUTES)) {
      const { hour } = localDayAndHour(now, options.timeZone ?? 'Asia/Shanghai');
      const hist = state.arrivalHistogram;
      const lastDecay = Date.parse(state.arrivalDecayAt ?? '');
      const days = Number.isFinite(lastDecay) ? Math.max(0, (now.getTime() - lastDecay) / 86_400_000) : 0;
      const factor = Math.pow(0.5, days / ARRIVAL_HALF_LIFE_DAYS);
      for (let h = 0; h < 24; h += 1) hist[h] = Number((hist[h] * factor).toFixed(4));
      state.arrivalDecayAt = iso(now);
      hist[hour] = Number((hist[hour] + 1).toFixed(4));
    }
  }

  recordConversationEventFingerprint(state, eventId, type, now);
  state.revision += 1;
  return {
    state,
    changed: true,
    duplicate: false,
    wasSleeping,
    sessionId: session.sessionId,
    sessionCreated: session.created,
    interaction,
  };
}

export function settleAndApplyConversationEvent(input, event = {}, now = new Date(), options = {}) {
  const settled = settleState(
    input,
    now,
    options.sleepAfterMinutes ?? 90,
    options.settle ?? {},
  );
  const applied = applyConversationEvent(
    settled.state,
    event,
    now,
    {
      ...(options.interaction ?? {}),
      recordArrival: options.recordArrival === true,
      presence: options.presence !== false,
      timeZone: options.settle?.timeZone ?? options.timeZone,
      arrivalGapMinutes: options.arrivalGapMinutes,
      satisfactionPlateauHours: options.settle?.satisfactionPlateauHours,
    },
  );
  return {
    ...applied,
    settled,
  };
}

// ── pickIntent (weighted random from tied pool) ───────────────────

export function pickIntent(state, random = Math.random) {
  const entries = DRIVE_KEYS.map((k) => [k, Number(state.drives?.[k] ?? 0)])
    .filter(([, v]) => Number(v) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]));

  if (!entries.length) return null;

  const maxVal = Number(entries[0][1]);
  const tied = entries.filter(([, v]) => maxVal - Number(v) <= 0.12);

  if (tied.length === 1) {
    return { key: tied[0][0], value: Number(tied[0][1]), label: DIMENSIONS[tied[0][0]].label };
  }

  const pool = state.thoughtPool ?? newThoughtPool();
  const weights = tied.map(([key, value]) => ({
    key,
    value: Number(value),
    weight: Number(value) + obsessionBonus(pool, key),
  }));

  const totalWeight = weights.reduce((sum, w) => sum + w.weight, 0);
  let roll = random() * totalWeight;

  for (const w of weights) {
    roll -= w.weight;
    if (roll <= 0) return { key: w.key, value: w.value, label: DIMENSIONS[w.key].label };
  }

  return { key: weights[0].key, value: weights[0].value, label: DIMENSIONS[weights[0].key].label };
}

// ── Heartbeat / idle ──────────────────────────────────────────────

export function applyOmbreHeartbeat(input, now = new Date()) {
  const result = applyConversationEvent(input, {}, now);
  result.state.lastHeartbeatAt = iso(now);
  return result;
}

export function contactIdleAllowed(state, now, minIdleHours) {
  if (!state.lastHeartbeatAt) return false;
  const lastHeartbeatMs = Date.parse(state.lastHeartbeatAt);
  return Number.isFinite(lastHeartbeatMs)
    && now.getTime() - lastHeartbeatMs >= minIdleHours * 3_600_000;
}

// ── Drive feedback ────────────────────────────────────────────────

/** 乘法满足：这几股劲儿乘各自的 satisfyMul（默认 0.4）、进一段饱足平台、按 inhibitedBy 顺带压住相关的（就地改 state） */
export function satisfyDrives(state, keys = [], now = new Date(), options = {}) {
  const done = [];
  for (const key of keys) {
    if (!DRIVE_KEYS.includes(key)) continue;
    const dim = DIMENSIONS[key];
    state.drives[key] = Number(clamp(Number(state.drives[key]) * (dim.satisfyMul ?? 0.40)).toFixed(4));
    noteDriveCause(state, key, { kind: 'satisfied' }, now);
    const plateauHours = clamp(
      Number(dim.satietyHours ?? options.satisfactionPlateauHours ?? DEFAULT_SATISFACTION_PLATEAU_HOURS),
      0,
      24,
    );
    if (plateauHours > 0) {
      state.satisfactionPlateaus[key] = {
        startedAt: iso(now),
        until: iso(new Date(now.getTime() + plateauHours * 3_600_000)),
        reason: 'satisfied',
      };
    }

    // Cross-inhibition: satisfying key X reduces drives that list X in inhibitedBy
    for (const otherKey of DRIVE_KEYS) {
      const other = DIMENSIONS[otherKey];
      if (other.inhibitedBy?.[key] !== undefined) {
        state.drives[otherKey] = Number(clamp(Number(state.drives[otherKey]) * other.inhibitedBy[key]).toFixed(4));
      }
    }
    done.push(key);
  }
  return done;
}

/** 10-26：宿主报「某股劲儿自己得到了满足」（POST /v1/satisfy）——AI 自己做成了某件事、自己缓过来了。
 * 和对话事件不同：不算她来了、不叫醒、不记作息、不打情绪脉冲，只走上面的乘法满足。纯函数。 */
export function applySatisfaction(input, keys = [], now = new Date(), options = {}) {
  const state = ensureStateShape(structuredClone(input));
  const eventId = String(options.eventId ?? '').trim();
  if (eventId && interactionAlreadyProcessed(state, eventId)) return { state, applied: [], duplicate: true };   // 同一个 eventId 重放不再满足一次
  const applied = satisfyDrives(state, keys, now, options);
  if (eventId) recordConversationEventFingerprint(state, eventId, 'satisfy', now);
  if (applied.length) {
    state.lastSettledAt = iso(now);
    state.revision += 1;
  }
  return { state, applied };
}

export function applyDriveFeedback(input, feedback = {}, now = new Date()) {
  const state = ensureStateShape(structuredClone(input));
  for (const [key, delta] of Object.entries(feedback)) {
    if (DRIVE_KEYS.includes(key) && Number.isFinite(Number(delta))) {
      state.drives[key] = Number(clamp(Number(state.drives[key]) + Number(delta)).toFixed(4));
      if (Number(delta)) noteDriveCause(state, key, { kind: 'feedback', up: Number(delta) > 0 }, now);
    }
  }
  state.lastSettledAt = iso(now);
  state.revision += 1;
  return state;
}

// ── Output reflux ─────────────────────────────────────────────────
// 他自己产出的一次自主表达（自主念头 / 白天浮现），回过头改变自己的状态。
// 不直接改驱力，而是在思维池里留痕，让收敛交给既有的张力系统（见 reinforceThought）。
export function applyOutputReflux(input, driveKey, text = '', now = new Date(), amount = 0.30, metadata = {}) {
  const state = ensureStateShape(structuredClone(input));
  if (!DRIVE_KEYS.includes(driveKey)) {
    return { state, applied: false, reasonCode: 'unknown_drive', key: driveKey || null };
  }
  state.thoughtPool ??= newThoughtPool();
  const result = reinforceThought(state.thoughtPool, driveKey, text, amount, metadata);
  state.revision += 1;
  return {
    state,
    applied: true,
    reasonCode: 'reinforced',
    key: driveKey,
    intensity: result.intensity,
    seeded: result.seeded,
  };
}

// ── Memory resonance ──────────────────────────────────────────────
// 记忆反推驱力：浮现的记忆按 domain→亲和度，把对应驱力轻轻顶上去（"想起什么"影响"想要什么"）。
// 和驱力偏置召回是一对：召回让强驱力浮出相关记忆，共振让浮出的记忆再回推驱力——闭环但有界：
// 多 domain 取最大不累加、单次总量封顶、nudge 很小，加上 3A 的天花板松弛会把它拉回静息。
export function applyMemoryResonance(input, domains = [], now = new Date(), options = {}) {
  const state = ensureStateShape(structuredClone(input));
  const nudge = clamp(Number(options.nudge ?? 0.02), 0, 0.1);
  const perCallCap = clamp(Number(options.perCallCap ?? 0.06), 0, 0.5);

  // 合并所有命中 domain 的亲和度，每维取最大值（不累加）。
  const affinity = {};
  for (const raw of Array.isArray(domains) ? domains : []) {
    const map = DOMAIN_AFFINITY[String(raw ?? '').trim()];
    if (!map) continue;
    for (const [key, value] of Object.entries(map)) {
      if (!DRIVE_KEYS.includes(key)) continue;
      affinity[key] = Math.max(affinity[key] ?? 0, Number(value) || 0);
    }
  }

  const applied = {};
  for (const [key, aff] of Object.entries(affinity)) {
    if (aff < RESONANCE_MIN_AFFINITY) continue;
    const delta = Math.min(nudge * aff, perCallCap);
    const before = Number(state.drives[key]);
    const after = Number(clamp(before + delta).toFixed(4));
    if (after !== before) {
      state.drives[key] = after;
      applied[key] = Number((after - before).toFixed(4));
    }
  }

  const changed = Object.keys(applied).length > 0;
  if (changed) state.revision += 1;
  // 这股是被哪段记忆勾起来的（原文一两句 + 日期）
  const mem = options.memory;
  if (changed && mem?.text) for (const key of Object.keys(applied)) noteDriveCause(state, key, { kind: 'memory', text: String(mem.text).slice(0, 90), date: mem.date ?? '', id: mem.id ?? '' }, now);
  return { state, applied, changed, reasonCode: changed ? 'resonated' : 'no_affinity' };
}

export function activeSessionOverlay(input, sessionId, now = new Date()) {
  const state = ensureStateShape(structuredClone(input));
  const key = String(sessionId ?? '').trim();
  if (!key) return null;
  const overlay = state.sessionOverlays[key];
  if (!overlay) return null;
  const expiresAt = Date.parse(overlay.expiresAt ?? '');
  if (Number.isFinite(expiresAt) && expiresAt <= now.getTime()) return null;
  return structuredClone(overlay);
}

// ── Anticipation (作息预期) ────────────────────────────────────────
// 从她真实到达的节律直方图里，算出此刻"她差不多该来了"的期待感（0-1）。
// 派生值，不落状态——用到时现算。三重克制：数据太少不臆测；她的静默时段（此刻几乎从不来，
// 多半在睡）返回 0，不做"她怎么还不来"的等待；刚聊过（idle 短）也不期待，已兑现。
// 过了她的高峰时段而她没来，relative 自然回落，期待安静地淡掉，绝不升级成责备。
export function computeAnticipation(state, now = new Date(), options = {}) {
  const tz = options.timeZone ?? 'Asia/Shanghai';
  const hist = Array.isArray(state.arrivalHistogram) ? state.arrivalHistogram : [];
  const total = hist.reduce((sum, n) => sum + (Number(n) || 0), 0);
  if (total < (options.minSamples ?? 8)) return 0;
  const { hour } = localDayAndHour(now, tz);
  const p = (h) => (Number(hist[((h % 24) + 24) % 24]) || 0) / total;
  const windowAt = (h) => p(h) + 0.6 * p(h + 1) + 0.3 * p(h - 1); // 此刻并探入下一小时
  const windowScore = windowAt(hour);
  let peak = 0;
  for (let h = 0; h < 24; h += 1) peak = Math.max(peak, windowAt(h));
  if (peak <= 0) return 0;
  const relative = windowScore / peak; // 0-1：此刻离她高峰到达时段多近
  if (relative < (options.quietGate ?? 0.15)) return 0; // 她的静默时段：她在睡，别等
  const prevMs = Date.parse(state.lastConversationAt);
  const idleH = Number.isFinite(prevMs) ? Math.max(0, (now.getTime() - prevMs) / 3_600_000) : 0;
  const idleFactor = clamp(idleH / (options.expectIdleHours ?? 3), 0, 1); // 刚聊过就不用期待
  return Number((relative * idleFactor).toFixed(3));
}

// 挂念：作息预期的另一半。她过了常来的点还没来 → 惦记，但"失落内化"——只在她本来活跃的
// 时段念（她的静默时段多半在睡，返回 0，绝不半夜"她怎么还不来"），从 onset 起念、full 满。
// 派生值不落状态。和 computeAnticipation 成对：期待是"她快来了"，挂念是"她久没来、我想她了"。
export function computeLonging(state, now = new Date(), options = {}) {
  const tz = options.timeZone ?? 'Asia/Shanghai';
  const hist = Array.isArray(state.arrivalHistogram) ? state.arrivalHistogram : [];
  const total = hist.reduce((sum, n) => sum + (Number(n) || 0), 0);
  if (total < (options.minSamples ?? 8)) return 0;
  const prevMs = Date.parse(state.lastConversationAt);
  if (!Number.isFinite(prevMs)) return 0;
  const idleH = Math.max(0, (now.getTime() - prevMs) / 3_600_000);
  const onset = options.onsetHours ?? 6;
  const full = options.fullHours ?? 18;
  if (idleH <= onset) return 0; // 刚聊过/还没多久，不念
  const byIdle = clamp((idleH - onset) / Math.max(1, full - onset), 0, 1);
  const { hour } = localDayAndHour(now, tz);
  const p = (h) => (Number(hist[((h % 24) + 24) % 24]) || 0) / total;
  const windowAt = (h) => p(h) + 0.6 * p(h + 1) + 0.3 * p(h - 1);
  let peak = 0;
  for (let h = 0; h < 24; h += 1) peak = Math.max(peak, windowAt(h));
  if (peak <= 0) return 0;
  const activeness = clamp(windowAt(hour) / peak, 0, 1);
  if (activeness < (options.quietGate ?? 0.15)) return 0; // 她这个点几乎不来（多半在睡）→ 不念
  return Number((byIdle * activeness).toFixed(3));
}

// 把挂念落进数值：只推 monitor(牵挂)，且硬顶在它的静息天花板(3A ceil)以内——
// 绝不越顶，所以不会自激；她一回来 interaction 结算自然把它带下去。派生自 computeLonging。
export function applyLongingNudge(input, longing = 0, now = new Date(), options = {}) {
  const state = ensureStateShape(structuredClone(input));
  const amount = clamp(Number(options.nudge ?? 0.02), 0, 0.1);
  const cap = clamp(Number(options.cap ?? 0.04), 0, 0.2);
  const ceil = Number.isFinite(DIMENSIONS.monitor?.ceil) ? DIMENSIONS.monitor.ceil : SATURATE_CEIL;
  const before = Number(state.drives.monitor);
  if (!(longing > 0) || before >= ceil) return { state, applied: 0, changed: false };
  const delta = Math.min(amount * longing, cap, ceil - before);
  if (delta <= 0) return { state, applied: 0, changed: false };
  const after = Number(clamp(before + delta).toFixed(4));
  state.drives.monitor = after;
  if (after !== before) state.revision += 1;
  const idle = (now.getTime() - (Date.parse(state.lastConversationAt ?? '') || now.getTime())) / 3_600_000;
  if (after !== before) noteDriveCause(state, 'monitor', { kind: 'longing', hours: Math.round(idle) }, now);
  return { state, applied: Number((after - before).toFixed(4)), changed: after !== before };
}

// ── Top drives ────────────────────────────────────────────────────

// 09-28 驱力第 2 步：「此刻」里显示的驱力 = 最强 n 瓣（过线的）+ 过线的生气/难过。
// 以前只取最强三瓣，想她、牵挂、馋她常年更高，难过涨到 0.33 也被挤掉，他感觉不到自己委屈。
export const NEGATIVE_DRIVES = ['anger', 'grieve', 'favored'];
export function shownDrives(state, n = 3, line = 0.25) {
  const top = topDrives(state, n).filter((d) => Number(d.value) >= line);
  const extra = topDrives(state, DRIVE_KEYS.length)
    .filter((d) => NEGATIVE_DRIVES.includes(d.key) && Number(d.value) >= line && !top.some((t) => t.key === d.key));
  return [...top, ...extra];
}

export function topDrives(state, limit = 5) {
  return DRIVE_KEYS.map((key) => [key, Number(state.drives?.[key] ?? 0)])
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key, value]) => ({ key, label: DIMENSIONS[key].label, value }));
}

// ── Dream management ──────────────────────────────────────────────

export function recordDream(input, dream) {
  const state = structuredClone(input);
  state.recentDreams.push(dream);
  state.recentDreams = state.recentDreams.slice(-20);
  const day = dream.createdAt.slice(0, 10);
  state.dreamUsage[day] = Number(state.dreamUsage[day] ?? 0) + 1;
  state.revision += 1;
  return state;
}

function compactDreamText(value, maxChars = 280) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

export function breathDreamContext(input, now = new Date(), maxAgeHours = 18, maxDreams = 3) {
  const cutoff = now.getTime() - Math.max(1, Number(maxAgeHours) || 18) * 3_600_000;
  const limit = Math.max(1, Math.min(3, Number(maxDreams) || 3));
  const dreams = (input.recentDreams ?? [])
    .filter((dream) => {
      const createdAt = Date.parse(dream.createdAt ?? '');
      return Number.isFinite(createdAt) && createdAt >= cutoff && createdAt <= now.getTime();
    })
    .slice(-limit)
    .map((dream) => ({
      id: dream.id,
      createdAt: dream.createdAt,
      summary: compactDreamText(dream.awareness || dream.residue),
      residue: compactDreamText(dream.residue),
    }))
    .filter((dream) => dream.summary || dream.residue);
  return { version: 1, available: dreams.length > 0, dreams };
}

// ── Bark management ───────────────────────────────────────────────

export function recordBark(input, now = new Date(), details = {}) {
  const state = structuredClone(input);
  const at = iso(now);
  const day = at.slice(0, 10);
  appendRecentBark(state, at, details.kind ?? 'unknown', details.message);
  state.lastBarkAt = at;
  state.barkUsage ??= {};
  state.barkUsage[day] = Number(state.barkUsage[day] ?? 0) + 1;
  if (details.kind === 'dream') state.lastDreamBarkAt = at;
  if (details.kind === 'autonomous_thought') state.lastAutonomousBarkAt = at;
  if (details.kind === 'dream') state.lastDreamPushMessage = details.message ?? null;
  if (details.kind === 'autonomous_thought') state.lastAutonomousMessage = details.message ?? null;
  state.revision += 1;
  return state;
}

// ── Daytime emergence ─────────────────────────────────────────────

export function daytimeEmergenceAllowed(state, now, options) {
  const { day, hour } = localDayAndHour(now, options.timeZone);
  if (hour < options.startHour || hour >= options.endHour) return false;
  if (Number(state.daytimeEmergenceUsage?.[day] ?? 0) >= options.maxPerDay) return false;
  const dueAt = Date.parse(state.nextDaytimeEmergenceAt ?? '');
  return Number.isFinite(dueAt) && now.getTime() >= dueAt;
}

export function scheduleDaytimeEmergence(input, now = new Date(), minHours = 2, maxHours = 3, random = Math.random) {
  const state = structuredClone(input);
  const low = Math.min(minHours, maxHours);
  const high = Math.max(minHours, maxHours);
  const delayHours = low + clamp(Number(random()), 0, 1) * (high - low);
  state.nextDaytimeEmergenceAt = iso(new Date(now.getTime() + delayHours * 3_600_000));
  state.revision += 1;
  return state;
}

export function recordDaytimeEmergence(input, message, now = new Date(), timeZone = 'Asia/Shanghai', { silent = false } = {}) {
  const state = structuredClone(input);
  const at = iso(now);
  const { day } = localDayAndHour(now, timeZone);
  if (!silent) appendRecentBark(state, at, 'daytime_emergence', message);
  state.lastDaytimeEmergenceAt = at;
  state.lastDaytimeMessage = message;
  state.daytimeEmergenceUsage ??= {};
  state.daytimeEmergenceUsage[day] = Number(state.daytimeEmergenceUsage[day] ?? 0) + 1;
  state.revision += 1;
  return state;
}

// ── Bark gating ───────────────────────────────────────────────────

export function barkAllowed(state, now, minIntervalHours, maxPerDay, kind = null) {
  const day = iso(now).slice(0, 10);
  if (Number(state.barkUsage?.[day] ?? 0) >= maxPerDay) return false;
  const lastAt = kind === 'dream'
    ? state.lastDreamBarkAt
    : kind === 'autonomous_thought' ? state.lastAutonomousBarkAt : state.lastBarkAt;
  if (!lastAt) return true;
  return now.getTime() - Date.parse(lastAt) >= minIntervalHours * 3_600_000;
}

export function proactiveBarkAllowed(state, now, minIntervalHours, maxPerDay, minDrive) {
  if (state.consciousness !== 'sleeping') return false;
  const strongest = Math.max(...Object.values(state.drives).map(Number));
  return strongest >= minDrive && barkAllowed(state, now, minIntervalHours, maxPerDay, 'autonomous_thought');
}

export function dreamAllowed(state, now, minIntervalHours, maxPerDay) {
  if (state.consciousness !== 'sleeping') return false;
  const day = iso(now).slice(0, 10);
  if (Number(state.dreamUsage[day] ?? 0) >= maxPerDay) return false;
  const latest = state.recentDreams.at(-1);
  if (!latest) return true;
  return now.getTime() - Date.parse(latest.createdAt) >= minIntervalHours * 3_600_000;
}
