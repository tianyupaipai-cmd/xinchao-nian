// 【服务底座】HTTP 服务入口：所有接口的路由、定时结算、把上面各块接到一起。
// 代码地图见 src/README.md。

import { createServer } from 'node:http';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { loadConfig, validateConfig } from './config.js';
import { emotionCoords, emotionSummary, stampEmotionArgs } from './emotion.js';
import { recordSurfacing, resolveAwareness, scanAwareness, awarenessSummary } from './awareness.js';
import { detectSelfSignals, renderNowLine, SELF_REPORT_TYPES } from './self-signals.js';
import { BlackBox, renderBoxList } from './black-box.js';
import { INTERACTION_TYPES, driveTrend, applyDriveFeedback, applySatisfaction, applyMemoryResonance, applyOmbreHeartbeat, applyOutputReflux, applyLongingNudge, barkAllowed, breathDreamContext, contactIdleAllowed, computeLonging, daytimeEmergenceAllowed, dreamAllowed, newState, pickIntent, proactiveBarkAllowed, recordBark, recordDaytimeEmergence, recordDream, scheduleDaytimeEmergence, settleAndApplyConversationEvent, settleState, topDrives, computeAnticipation, localDayAndHour, applySurfacedThought, surfacedDriveKey, recentSurfacedBucketIds, recordSurfacedBuckets } from './engine.js';
import { buildInteractionBridgeMessage } from './interaction-messages.js';
import { selectUniqueBark } from './bark-dedupe.js';
import { StateStore } from './state-store.js';
import { ModelClient } from './model-client.js';
import { OmbreClient, parseSurfacedDomains } from './ombre-client.js';
import { BarkClient } from './bark-client.js';
import { readOmbreHeartbeat } from './heartbeat-store.js';
import { buildContextEnvelope, contextDeliveryState, recordContextDelivery, buildNowCompact } from './context-envelope.js';
import { TransitionJournal } from './transition-journal.js';
import { DayLedger, backfillRows, observeDay } from './day-ledger.js';
import { handleMcpMessage } from './mcp-protocol.js';
import { OAuthProvider } from './oauth-provider.js';
import { recordHandoffNote } from './handoff-notes.js';
import { DashboardAuth } from './dashboard-auth.js';
import { buildConnectionManifest, buildDashboardSnapshot } from './dashboard-projection.js';
import { BRIDGE_SERVER_PROTOCOL, BRIDGE_STREAM_PROTOCOL, BridgeQueue, bridgeDeliveryFromDashboard } from './bridge-queue.js';
import { CabinStore } from './cabin-store.js';
import { createRelevanceShadow, noteRecentTurn } from './relevance-shadow.js';
import { guardTag, loadInteractionRules, splitExchange } from './interaction-rules.js';
import { createAttentionWatch } from './attention-watch.js';
import { dirname as pathDirname, join as pathJoin } from 'node:path';
import { boardEnabled, postBoardMessage, readBoardMessages } from './board-client.js';
import { SYSTEM_VERSION } from './version.js';
import { memoryConnectionState } from './connection-diagnostics.js';
import { PersonalityStore, computePersonalityStats } from './personality-store.js';
import { CallStateStore, DrivePromptStore, loadDrivePrompts, pickDrivePrompt, readMutes, inCallNow } from './drive-prompts.js';
import { DrivePool, moodOf, slotOf, splitHint, POOL_LOW } from './drive-pool.js';
import { DRIVE_KEYS as DRIVE_KEY_LIST, DRIVE_SHORT, driveLevel } from './dimensions.js';
import { bodyLine, computeVitals, normalizeOffset } from './pulse.js';
import { NowLines } from './now-lines.js';
import { STREAM_MAX_CLIENTS, diffEvents } from './state-stream.js';

// 情绪 → 记忆：只在开关打开时把此刻情绪坐标交给 OB 做共振排序。
function emotionForOmbre(state) {
  return config.ombre.emotionStamp ? emotionCoords(state) : null;
}

const config = validateConfig(loadConfig());
if (!config.serviceToken) throw new Error('SERVICE_TOKEN is required');
// 拒绝占位值和弱 token —— 忘了换示例值就启动，等于把钥匙印在说明书上。
if (/^replace-with/i.test(config.serviceToken)) {
  throw new Error('SERVICE_TOKEN is still the placeholder from .env.example — generate a real one: openssl rand -hex 32');
}
if (config.serviceToken.length < 32) {
  throw new Error('SERVICE_TOKEN must be at least 32 characters — generate one: openssl rand -hex 32');
}

const store = new StateStore(config.statePath, () => newState());
const model = new ModelClient(config.model);
// 4.3 做梦可以单独换模型：DREAM_MODEL_* 没配的项沿用 MODEL_*
const dreamModel = new ModelClient({
  ...config.model,
  baseUrl: config.dreamModel.baseUrl || config.model.baseUrl,
  apiKey: config.dreamModel.apiKey || config.model.apiKey,
  name: config.dreamModel.name || config.model.name,
});
const ombre = new OmbreClient(config.ombre);
const blackBox = new BlackBox(config.box.statePath);
const drivePromptStore = new DrivePromptStore(config.bridge.drivePromptsStatePath);
const drivePool = new DrivePool(config.bridge.drivePoolPath);
// 10-26 脉：宿主报来的临时身体偏移（运动、紧张、发烧……），只在内存里，过期自动不算；不进状态、不进记忆
const bodyOffsets = new Map();
// 10-26 外接一行：只活在内存里，只给 GET /v1/now 用（见 src/now-lines.js 开头）
const nowLines = new NowLines();
// 10-26 订阅推送（src/state-stream.js）：连着的 SSE 客户端、每股劲儿上次推的时刻
const stateStreams = new Set();
const streamLastSent = new Map();
function vitalsNow(state, now = new Date()) {
  const nowMs = now.getTime();
  for (const [k, o] of bodyOffsets) if (!(o.until > nowMs)) bodyOffsets.delete(k);
  return computeVitals(state, now, { timeZone: config.settle.timeZone, offsets: [...bodyOffsets.values()] });
}
const callStateStore = new CallStateStore(config.bridge.callStatePath);
const bark = new BarkClient(config.bark);
const journal = new TransitionJournal(config.journalPath);
const dayLedger = new DayLedger(config.dayLedgerPath);
const oauth = new OAuthProvider(config.oauth, (event, fields = {}) => log(event, fields));
const dashboardAuth = new DashboardAuth({
  ...config.dashboard,
  ttlSeconds: config.dashboard.sessionTtlSeconds,
  secureCookies: config.dashboard.publicBaseUrl.startsWith('https://'),
});
const bridgeQueue = new BridgeQueue(config.bridge.statePath, config.bridge);
const cabin = new CabinStore(config.cabin.statePath, config.cabin);
const personality = new PersonalityStore(config.personalityPath);
const bridgeStreams = new Set();
await oauth.init();
let cyclePromise = null;

function log(event, fields = {}) {
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
}

// 【实验】Jev 相关性陪跑：只记日志，不改结果（见 relevance-shadow.js）
const relevance = createRelevanceShadow({
  apiKey: process.env.JEV_API_KEY ?? '',
  enabled: process.env.JEV_SHADOW_ENABLED === 'true',
  statePath: config.statePath,
  nowText: async () => buildNowCompact(await store.read(), new Date(), { timeZone: config.settle.timeZone }).text,
  log,
});

// 4.0 注意力监测（默认关闭，ATTENTION_ENABLED=true 才开）：手机上报 + 她说跟谁在一起 → 偏爱·吃醋。规则是参考值，见 attention-watch.js
const attention = createAttentionWatch({
  enabled: process.env.ATTENTION_ENABLED === 'true',
  rulesPath: process.env.ATTENTION_RULES_PATH ?? '/app/configs/attention-rules.json',
  statePath: pathJoin(pathDirname(config.statePath), 'attention.json'),
  readState: () => store.read(),
  record: async (event) => { const why = config.emotionLabelBasis ? await slightedExempt() : ''; if (why) { log('attention_slighted_skipped', { why }); return null; } return recordConversationEvent(event, 'attention'); },
  log,
});

async function updateState(meta, mutate) {
  let before;
  const after = await store.update(async (current) => {
    before = structuredClone(current);
    const next = await mutate(current);
    // 每日小账：只写不读，记账出错不能拦住状态本身
    try { observeDay(before, next, new Date(), { timeZone: config.settle.timeZone }); } catch (error) { log('day_ledger_failed', { message: error.message }); }
    return next;
  });
  dayLedger.flush(after).catch((error) => log('day_ledger_write_failed', { message: error.message }));
  try {
    await journal.recordTransition({
      before,
      after,
      type: meta.type,
      source: meta.source,
      sessionId: meta.sessionId,
      eventId: meta.eventId,
      details: meta.details,
      force: meta.force,
      at: meta.at,
    });
  } catch (error) {
    log('transition_journal_failed', { type: meta.type, message: error.message });
  }
  if (stateStreams.size) {
    try {
      for (const ev of diffEvents(before, after, new Date(), { meta, lastSent: streamLastSent })) {
        for (const res of stateStreams) { res.write(`event: ${ev.type}\n`); res.write(`data: ${JSON.stringify(ev)}\n\n`); }
      }
    } catch (error) { log('state_stream_failed', { message: error.message }); }
  }
  return after;
}

async function synchronizeOmbreHeartbeat() {
  let recordedAt;
  try {
    recordedAt = await readOmbreHeartbeat(config.heartbeat.filePath);
  } catch (error) {
    log('ombre_heartbeat_read_failed', { message: error.message });
    return null;
  }
  if (!recordedAt) return null;

  let observed = false;
  const state = await updateState({
    type: 'ombre_heartbeat',
    source: 'ombre-file',
    at: new Date(recordedAt),
  }, (current) => {
    const previous = Date.parse(current.lastHeartbeatAt ?? '');
    if (Number.isFinite(previous) && previous >= recordedAt.getTime()) return current;
    observed = true;
    return applyOmbreHeartbeat(current, recordedAt).state;
  });
  if (observed) log('ombre_heartbeat_observed', { revision: state.revision });
  return state;
}


async function materialFromReferencedBuckets(recalled, maxLines = 7) {
  const ids = recalled?.bucketIds ?? [];
  if (!ids.length) return recalled?.text ?? '';
  try {
    const previews = await ombre.memoryBucketPreviews(ids, maxLines);
    const domains = [...new Set(recalled?.domains ?? [])];
    const domainMeta = domains.length ? `[domain:${domains.join(',')}]\n` : '';
    const text = previews.map((item) => `${domainMeta}[bucket_id:${item.id}]\n${item.preview}`).join('\n\n');
    return text || recalled?.text || '';
  } catch (error) {
    log('ombre_preview_failed', { count: ids.length, message: error.message });
    return recalled?.text ?? '';
  }
}

// 4.5 驱力来由：浮现材料里取第一句原文 + 开头写的日期（「11/23 夜」「11月23日」这种），给驱力来由用
function memoryCauseOf(material) {
  const raw = String(material ?? '');
  const id = raw.match(/\[bucket_id:([^\]]+)\]/)?.[1] ?? '';
  const line = raw.split('\n').map((l) => l.trim()).find((l) => l && !/^\[/.test(l)) || '';
  if (!line) return null;
  const m = line.match(/^((?:20\d\d[-/.])?\d{1,2}[/.月-]\d{1,2}日?(?:\s*[早中午晚夜上下凌晨半]{1,3})?)\s*[：:，,]?\s*/);
  const date = m ? m[1].trim() : '';
  const text = (m ? line.slice(m[0].length) : line).trim();
  return text ? { text, date, id } : null;
}
const memoryCauseShown = new Set();   // 记忆原文在此刻里出过的（按 驱力|记忆|时间），只出一次；只在内存，重启了多出一次无妨

// 梦的推送（从 runCycle 里搬出来，3.3 改成早上发）：生成一句、去重、发 Bark、回流。
async function sendDreamPush(state, dream, now) {
  try {
    let modelFailed = false;
    const selected = await selectUniqueBark({
      state,
      onRejected: ({ attempt, similarity }) => log('bark_duplicate_rejected', { kind: 'dream', attempt, similarity }),
      generate: async ({ recentMessages, rejectedMessage }) => {
        if (modelFailed) return dream.residue;
        try {
          try { return await dreamModel.generateDreamPush({ dream, recentMessages, rejectedMessage }); }
          catch (error) { if (!config.dreamModel.baseUrl) throw error; log('dream_push_model_fallback', { message: error.message }); return await model.generateDreamPush({ dream, recentMessages, rejectedMessage }); }   // 10-29 同上：Gemini 忙就用平常那个
        } catch (error) {
          modelFailed = true;
          log('dream_push_model_failed', { message: error.message });
          return dream.residue;
        }
      },
    });
    if (selected.reason === 'duplicate') log('bark_duplicate_skipped', { kind: 'dream', attempts: selected.attempts });
    if (!selected.message) return state;
    const result = await bark.send(selected.message);
    if (!result.sent) return state;
    state = await updateState({ type: 'bark_sent', source: 'bark', details: { barkSent: true, kind: 'dream' }, at: now },
      (latest) => recordBark(latest, now, { kind: 'dream', message: selected.message }));
    log('bark_sent', { kind: 'dream', revision: state.revision });
    if (config.reflux.enabled) {
      const expressed = topDrives(state)[0];
      if (expressed) {
        state = await updateState({ type: 'output_reflux', source: 'reflux', details: { kind: 'dream', drive: expressed.key }, at: now },
          (latest) => applyOutputReflux(latest, expressed.key, selected.message, now, config.reflux.amount).state);
        log('output_reflux', { kind: 'dream', drive: expressed.key, revision: state.revision });
      }
    }
  } catch (error) { log('bark_failed', { kind: 'dream', message: error.message }); }
  return state;
}

async function runCycle() {
  if (cyclePromise) return cyclePromise;
  cyclePromise = (async () => {
    const now = new Date();
    await synchronizeOmbreHeartbeat();
    const driveBias = await personality.getDriveBias(now);
    let settled;
    await updateState({
      type: 'settle',
      source: 'timer',
      at: now,
    }, (state) => {
      settled = settleState(state, now, config.sleepAfterMinutes, { ...config.settle, driveBias });
      return settled.state;
    });

    let state = settled.state;
    // 自我觉察：每天扫一次（上海日期变了才扫），从轨迹里挑候选。只加候选，不动别的。
    if (config.awareness.enabled) {
      const preview = scanAwareness(state, now, { timeZone: config.settle.timeZone });
      if (preview.changed) {
        state = await updateState({
          type: 'awareness_scan',
          source: 'timer',
          details: { added: preview.added.length, kinds: preview.added.map((c) => c.kind) },
          at: now,
        }, (latest) => scanAwareness(latest, now, { timeZone: config.settle.timeZone }).state);
        if (preview.added.length) log('awareness_candidates', { added: preview.added.map((c) => `${c.kind}:${c.subject}`) });
      }
    }
    // 黑匣子到点提醒：到时自动露头；桥开着就再递一句到窗口（只说标题，不说正文）。
    try {
      const due = await blackBox.dueReminders(now);
      if (due.length) log('box_reminders_due', { count: due.length });
      if (due.length && config.bridge.enabled && config.bridge.selfSignals) {
        for (const item of due) {
          const title = item.title || `${item.text.slice(0, 20)}${item.text.length > 20 ? '…' : ''}`;
          try {
            await bridgeQueue.enqueue({ eventId: `box-remind-${item.id}`, reason: 'self_signal', message: `匣子里有一条到点了：${title}${item.when ? `（事在 ${item.when.slice(5, 10).replace('-', '/')}）` : ''}。xinchao_box read ${item.id}`, ttlHours: 12 }, now);
          } catch (error) { log('box_reminder_enqueue_failed', { id: item.id, message: error.message }); }
        }
        await publishReadyBridgeDeliveries();
      }
    } catch (error) { log('box_reminders_failed', { message: error.message }); }
    // 心潮自身信号（3.3）：检测"发生了什么"，经桥递到窗口。先入队再记状态，入队失败不记（下轮再试）。
    if (config.bridge.enabled && config.bridge.selfSignals) {
      const preview = detectSelfSignals(state, now, { timeZone: config.settle.timeZone, dawnFreezeStart: config.settle.dawnFreezeStart, dawnFreezeEnd: config.settle.dawnFreezeEnd, awarenessReviewWeekday: config.awareness.reviewWeekday, longing: { timeZone: config.settle.timeZone, ...config.longing } });
      if (preview.signals.length) {
        let queued = 0;
        for (const signal of preview.signals) {
          try {
            await bridgeQueue.enqueue({ eventId: signal.eventId, reason: 'self_signal', message: signal.text, ttlHours: preview.ttlHours }, now);
            queued += 1;
          } catch (error) { log('self_signal_enqueue_failed', { kind: signal.kind, message: error.message }); }
        }
        if (queued) await publishReadyBridgeDeliveries();
      }
      if (preview.changed) {
        state = await updateState({
          type: 'self_signals',
          source: 'timer',
          details: { signals: preview.signals.map((s) => `${s.kind}:${s.subject}`) },
          at: now,
        }, (latest) => detectSelfSignals(latest, now, { timeZone: config.settle.timeZone, dawnFreezeStart: config.settle.dawnFreezeStart, dawnFreezeEnd: config.settle.dawnFreezeEnd, awarenessReviewWeekday: config.awareness.reviewWeekday, longing: { timeZone: config.settle.timeZone, ...config.longing } }).state);
        if (preview.signals.length) log('self_signals', { kinds: preview.signals.map((s) => `${s.kind}:${s.subject}`) });
      }
      // 驱力提示（10-15）：不靠窗口里的保活闹钟，心潮自己按节奏递。先入队再记，入队失败不记（下轮再试）
      try {
        const prompts = await loadDrivePrompts(config.bridge.drivePromptsPath, { toolCheck: config.bridge.drivePromptToolCheck });
        if (prompts) {
          const before = await drivePromptStore.read();
          const pick = pickDrivePrompt(state, before, prompts, now, { suggest: config.bridge.drivePromptSuggest, timeZone: config.settle.timeZone, dayMax: config.bridge.drivePromptDayMax, nightMax: config.bridge.drivePromptNightMax, nightSkipChatMinutes: config.bridge.drivePromptNightSkipChatMinutes, minGapMinutes: config.bridge.drivePromptMinGapMinutes, presentSkipMinutes: config.bridge.drivePromptPresentSkipMinutes, call: await callStateStore.read(), busy: await attention.busyNow(now.getTime()), totalMax: config.bridge.drivePromptTotalMax, nightStart: config.bridge.drivePromptNightStart, nightEnd: config.bridge.drivePromptNightEnd, nightSkipKinds: config.bridge.drivePromptNightSkipKinds, stashKeep: config.bridge.drivePromptStashKeep, callHoldAll: config.bridge.drivePromptCallHoldAll, slots: config.bridge.drivePromptSlots, escalateHours: config.bridge.drivePromptEscalateHours, sleepCallHold: new Set(config.bridge.drivePromptSleepCallHold), sleepCallIsNight: config.bridge.drivePromptSleepCallIsNight, herKeys: config.bridge.drivePromptHerKeys, herAwayMinutes: config.bridge.drivePromptHerAwayMinutes });
          // 10-26 念头罐：开头那句从「这股劲儿 × 这个时段」那罐里抽（同心情优先），抽不到就用话术原句；快见底就后台续罐
          if (pick.text && pick.drive && !pick.summary && config.bridge.drivePoolEnabled && !prompts.actions?.[pick.drive]) {   // 4.4：有行动池的股开头只报哪股多满，不再从念头罐抽感觉句
            const { head } = splitHint(prompts.hints[pick.drive]);
            if (head) {
              const slot = slotOf(localDayAndHour(now, config.settle.timeZone).hour);
              const mood = moodOf(state);
              const short = DRIVE_SHORT[pick.drive] ?? pick.drive;
              try {
                const got = await drivePool.take(pick.drive, slot, mood);
                if (got.text) pick.text = pick.text.replace(`）：${head}`, `）：${got.text}`);
                if (got.left < POOL_LOW) drivePool.refill({ model, key: pick.drive, short, head, slot, mood, emotionLabel: state?.emotion?.label ?? '', log });
              } catch (error) { log('drive_pool_failed', { message: error.message }); }
            }
          }
          if (pick.text) {
            await bridgeQueue.enqueue({ eventId: `drive-prompt-${pick.drive}-${Math.floor(now.getTime() / 60_000)}`, reason: 'self_signal', message: `${pick.text}\n${renderNowLine(state, now)}`, ttlHours: 1 }, now);
            await publishReadyBridgeDeliveries();
            log('drive_prompt', { drive: pick.drive, count: pick.record.count, ...(pick.summary ? { summary: true, released: pick.released, dropped: pick.dropped } : {}) });
          } else if (pick.held) log('drive_prompt_stashed', { drive: pick.held, reason: pick.reason });   // 10-29 攒着（通话中/她在忙/刚说过）
          else if (pick.dropped?.length) log('drive_prompt_stash_dropped', { dropped: pick.dropped });   // 放之前核过，都落下去了
          if (JSON.stringify(pick.record) !== JSON.stringify(before)) await drivePromptStore.write(pick.record);
        }
      } catch (error) { log('drive_prompt_failed', { message: error.message }); }
    }
    let dreamCreated = false;
    let barkSent = false;
    let daytimeSent = false;

    // 挂念：她过了常来的点还没来 → 轻推 monitor(惦记) 进数值（不只在上下文）。
    // applyLongingNudge 硬顶在 3A 天花板内、不自激；她的静默时段 computeLonging 返回 0，不念。
    if (config.longing.enabled) {
      const longing = computeLonging(state, now, { timeZone: config.settle.timeZone, ...config.longing });
      const preview = longing > 0 ? applyLongingNudge(state, longing, now, config.longing) : { changed: false };
      if (preview.changed) {
        state = await updateState({
          type: 'longing_nudge',
          source: 'longing',
          details: { longing: Number(longing.toFixed(3)), applied: preview.applied },
          at: now,
        }, (latest) => applyLongingNudge(latest, longing, now, config.longing).state);
        log('longing_nudge', { longing: Number(longing.toFixed(3)), applied: preview.applied, revision: state.revision });
      }
    }
    // Dream residue follows a short quiet period; autonomous contact remains
    // reserved for a genuine long absence.
    const dreamContactIsIdle = contactIdleAllowed(state, now, config.heartbeat.dreamMinIdleHours);
    const proactiveContactIsIdle = contactIdleAllowed(state, now, config.heartbeat.proactiveMinIdleHours);

    if (config.dreamEnabled && dreamAllowed(state, now, config.dreamMinIntervalHours, config.dreamMaxPerDay)) {
      let material = '';
      let sourceOmbreBucketIds = [];
      if (!config.shadowMode && config.ombre.readEnabled) {
        try {
          // 3.3：原料换成"记忆正在消化的东西"（OB dream 全量，去技术类），消化里没东西再退回按驱力捞
          const digest = await ombre.digestMaterial(48);
          if (digest.text) { material = digest.text; sourceOmbreBucketIds = digest.bucketIds; relevance.judge('做梦·消化', digest.text); }
          else {
            const recalled = await ombre.recentMaterialWithRefs(topDrives(state), emotionForOmbre(state));
            sourceOmbreBucketIds = recalled.bucketIds;
            material = await materialFromReferencedBuckets(recalled);
            relevance.judge('做梦', material);
          }
          log('dream_material', { digestTotal: digest.total, kept: digest.kept, domains: digest.domains.slice(0, 8).join(',') });
        }
        catch (error) { log('ombre_read_failed', { message: error.message }); }
      }
      let farMaterial = '';
      if (!config.shadowMode && config.ombre.readEnabled) {
        try { const far = await ombre.farMaterial(now); farMaterial = far.text; relevance.judge('做梦·远期', far.text); sourceOmbreBucketIds = [...new Set([...sourceOmbreBucketIds, ...far.bucketIds])]; }
        catch (error) { log('ombre_far_failed', { message: error.message }); }
      }
      const avoid = state.recentDreams.slice(-3).map((d) => d.image || String(d.residue || '').slice(0, 30)).filter(Boolean);
      const sleepHours = state.sleepStartedAt ? (now.getTime() - Date.parse(state.sleepStartedAt)) / 3_600_000 : null;

      let generated;
      if (config.shadowMode) {
        generated = new ModelClient({ ...config.model, enabled: false }).fallback(topDrives(state));
      } else {
        const args = { state, material, farMaterial, topDrives: topDrives(state), avoid, emotion: emotionSummary(state, now), sleepHours };
        try {
          generated = await dreamModel.generateDream(args);
        } catch (error) {
          log('dream_model_failed', { message: error.message });
          // 10-29：做梦单独配了模型（Gemini 偶尔 503 太忙）时，先退回平常那个模型写，再不行才用规则拼
          try {
            if (dreamModel === model || !config.dreamModel.baseUrl) throw error;
            generated = await model.generateDream(args);
            log('dream_model_fallback', { to: config.model.name });
          } catch (again) {
            if (again !== error) log('dream_model_failed', { message: again.message, fallback: true });
            generated = new ModelClient({ ...config.model, enabled: false }).fallback(topDrives(state));
          }
        }
      }

      const dream = {
        id: randomUUID(),
        createdAt: now.toISOString(),
        ...generated,
        // ombreBucketId 保持旧语义：这场梦写入 OB 后自己的桶。
        ombreBucketId: null,
        // 新字段只记梦由哪些真实记忆长出，老状态没有它也完全可读。
        sourceOmbreBucketIds,
        driveKey: topDrives(state)[0]?.key ?? null,
        sleepHours: sleepHours == null ? null : Number(sleepHours.toFixed(2)),
      };
      if (!config.shadowMode && config.ombre.writeEnabled) {
        try { dream.ombreBucketId = await ombre.storeDream(dream); }
        catch (error) { log('ombre_write_failed', { message: error.message }); }
      }

      state = await updateState({
        type: 'dream_recorded',
        source: config.shadowMode ? 'rule-seed' : 'model',
        details: { dreamCreated: true },
        at: now,
      }, (latest) => {
        if (!dreamAllowed(latest, now, config.dreamMinIntervalHours, config.dreamMaxPerDay)) return latest;
        return recordDream(latest, dream);
      });
      dreamCreated = true;
      log('dream_settled', { source: dream.source, shadow: config.shadowMode, usedBreath: Boolean(material), revision: state.revision });

      // 3.3：梦做完不在凌晨推。攒着，到她常来的点前后再推"昨晚梦到……"（见下面 pendingDreamPush）。
      if (!config.shadowMode && config.bark.enabled) {
        state = await updateState({ type: 'dream_push_pending', source: 'dream', details: { dreamId: dream.id }, at: now },
          (latest) => ({ ...latest, pendingDreamPush: { dreamId: dream.id, createdAt: now.toISOString() } }));
      }
    }

    // 早上推梦：她常来的点前后（期待 ≥0.3）或 9 点之后；14 小时没推出去就作废；仍受 Bark 总闸和 3 小时空档。
    if (!config.shadowMode && config.bark.enabled && state.pendingDreamPush) {
      const pending = state.pendingDreamPush;
      const ageH = (now.getTime() - Date.parse(pending.createdAt)) / 3_600_000;
      const { hour } = localDayAndHour(now, config.settle.timeZone);
      const dream = state.recentDreams.find((d) => d.id === pending.dreamId);
      const anticipation = computeAnticipation(state, now, { timeZone: config.settle.timeZone });
      const morning = hour >= 8 && (anticipation >= 0.3 || hour >= 9);
      if (!dream || ageH > 14) {
        state = await updateState({ type: 'dream_push_dropped', source: 'dream', details: { dreamId: pending.dreamId, ageH: Number(ageH.toFixed(1)) }, at: now },
          (latest) => ({ ...latest, pendingDreamPush: null }));
        log('dream_push_dropped', { dreamId: pending.dreamId, ageH: Number(ageH.toFixed(1)) });
      } else if (morning && dreamContactIsIdle && barkAllowed(state, now, config.bark.minIntervalHours, config.bark.maxPerDay, 'dream')) {
        state = await sendDreamPush(state, dream, now);
        state = await updateState({ type: 'dream_push_sent', source: 'dream', details: { dreamId: dream.id }, at: now },
          (latest) => ({ ...latest, pendingDreamPush: null }));
      }
    }

    if (!config.shadowMode && config.bark.enabled && proactiveContactIsIdle && !dreamCreated && proactiveBarkAllowed(state, now, config.bark.autonomousMinIntervalHours, config.bark.maxPerDay, config.bark.minDrive)) {
      let selected;
      let modelFailed = false;
      // 只取一次：selectUniqueBark 去重失败时会重试生成，材料跟着重取的话
      // 一条通知能打出好几次 OB 往返，而浮现的东西本来就该是同一件事。
      let thoughtMaterial = '';
      let thoughtSourceBucketIds = [];
      if (config.ombre.readEnabled) {
        try {
          const recalled = await ombre.thoughtMaterialWithRefs(topDrives(state), emotionForOmbre(state), now, recentSurfacedBucketIds(state, now));
          thoughtSourceBucketIds = recalled.bucketIds;
          if (recalled.bucketIds.length) {
            state = await updateState({ type: 'surfaced_buckets', source: 'autonomous', details: { count: recalled.bucketIds.length }, at: now },
              (latest) => recordSurfacedBuckets(latest, recalled.bucketIds, now));
          }
          thoughtMaterial = await materialFromReferencedBuckets(recalled, 5);
          relevance.judge('浮现·念头', thoughtMaterial);
        }
        catch (error) { log('ombre_read_failed', { message: error.message }); }
      }
      if (config.resonance.enabled && thoughtMaterial) {
        const domains = parseSurfacedDomains(thoughtMaterial);
        if (domains.length) {
          state = await updateState({
            type: 'memory_resonance',
            source: 'resonance',
            details: { kind: 'autonomous_thought', domains: domains.slice(0, 8).join(',') },
            at: now,
          }, (latest) => { const next = applyMemoryResonance(latest, domains, now, { ...config.resonance, memory: memoryCauseOf(thoughtMaterial) }).state; recordSurfacing(next, domains, now); return next; });
          log('memory_resonance', { kind: 'autonomous_thought', domains: domains.length, revision: state.revision });
        }
      }
      try {
        selected = await selectUniqueBark({
          state,
          onRejected: ({ attempt, similarity }) => log('bark_duplicate_rejected', { kind: 'autonomous_thought', attempt, similarity }),
          generate: async ({ recentMessages, rejectedMessage }) => {
            if (modelFailed) return new ModelClient({ ...config.model, enabled: false }).fallbackThought(topDrives(state));
            try {
              return await model.generateThought({ state, topDrives: topDrives(state), material: thoughtMaterial, recentMessages, rejectedMessage });
            } catch (error) {
              modelFailed = true;
              log('thought_model_failed', { message: error.message });
              return new ModelClient({ ...config.model, enabled: false }).fallbackThought(topDrives(state));
            }
          },
        });
      } catch (error) {
        log('thought_model_failed', { message: error.message });
        selected = { message: '', reason: 'empty', attempts: 1 };
      }
      if (selected.reason === 'duplicate') {
        log('bark_duplicate_skipped', { kind: 'autonomous_thought', attempts: selected.attempts });
      }
      if (selected.message) {
        try {
          const result = await bark.send(selected.message);
          if (result.sent) {
            state = await updateState({
              type: 'bark_sent',
              source: 'bark',
              details: { barkSent: true, kind: 'autonomous_thought' },
              at: now,
            }, (latest) => recordBark(latest, now, { kind: 'autonomous_thought', message: selected.message }));
            barkSent = true;
            log('bark_sent', { kind: 'autonomous_thought', source: selected.candidate?.source, revision: state.revision });
            if (config.reflux.enabled) {
              const expressed = topDrives(state)[0];
              if (expressed) {
                state = await updateState({
                  type: 'output_reflux',
                  source: 'reflux',
                  details: { kind: 'autonomous_thought', drive: expressed.key },
                  at: now,
                }, (latest) => applyOutputReflux(
                  latest,
                  expressed.key,
                  selected.message,
                  now,
                  config.reflux.amount,
                  {
                    ombreBucketId: thoughtSourceBucketIds[0] ?? null,
                    sourceOmbreBucketIds: thoughtSourceBucketIds,
                  },
                ).state);
                log('output_reflux', { kind: 'autonomous_thought', drive: expressed.key, revision: state.revision });
              }
            }
          }
        } catch (error) { log('bark_failed', { kind: 'autonomous_thought', message: error.message }); }
      }
    }

    if (!state.nextDaytimeEmergenceAt && config.daytime.enabled) {
      state = await updateState({
        type: 'daytime_emergence_scheduled',
        source: 'timer',
        at: now,
      }, (latest) => scheduleDaytimeEmergence(latest, now, config.daytime.minIntervalHours, config.daytime.maxIntervalHours));
      log('daytime_emergence_scheduled', { nextAt: state.nextDaytimeEmergenceAt, revision: state.revision });
    } else if (!config.shadowMode && config.daytime.enabled && config.ombre.readEnabled && (!config.daytime.bark || config.bark.enabled) && daytimeEmergenceAllowed(state, now, config.daytime)) {
      let selected = { message: '', candidate: { source: 'none' }, reason: 'empty', attempts: 1 };
      try {
        const recalled = await ombre.daytimeMaterialWithRefs(topDrives(state), emotionForOmbre(state), now, recentSurfacedBucketIds(state, now));
        if (recalled.bucketIds.length) {
          state = await updateState({ type: 'surfaced_buckets', source: 'daytime', details: { count: recalled.bucketIds.length }, at: now },
            (latest) => recordSurfacedBuckets(latest, recalled.bucketIds, now));
        }
        const material = await materialFromReferencedBuckets(recalled, 5);
        relevance.judge('浮现', material);
        if (config.resonance.enabled && material) {
          const domains = parseSurfacedDomains(material);
          if (domains.length) {
            state = await updateState({
              type: 'memory_resonance',
              source: 'resonance',
              details: { kind: 'daytime_emergence', domains: domains.slice(0, 8).join(',') },
              at: now,
            }, (latest) => { const next = applyMemoryResonance(latest, domains, now, { ...config.resonance, memory: memoryCauseOf(material) }).state; recordSurfacing(next, domains, now); return next; });
            log('memory_resonance', { kind: 'daytime_emergence', domains: domains.length, revision: state.revision });
          }
        }
        // 浮现 → 念头池：不代笔，不推她。取这次浮现的第一句当闪念，挂在最亲和的那一维上。
        if (material.trim()) {
          const domains = parseSurfacedDomains(material);
          const key = surfacedDriveKey(domains, state);
          const firstLine = material.split('\n').map((l) => l.trim()).find((l) => l && !/^\[/.test(l)) || '';
          if (key && firstLine) {
            state = await updateState({
              type: 'surfaced_thought',
              source: 'daytime',
              details: { drive: key, domains: domains.slice(0, 6).join(',') },
              at: now,
            }, (latest) => applySurfacedThought(latest, key, firstLine, now, 0.45, { ombreBucketId: recalled.bucketIds[0] ?? null, sourceOmbreBucketIds: recalled.bucketIds }).state);
            log('surfaced_thought', { drive: key, domains: domains.length, revision: state.revision });
          }
          if (!config.daytime.bark) {
            state = await updateState({ type: 'daytime_emergence_noted', source: 'daytime', at: now },
              (latest) => recordDaytimeEmergence(latest, firstLine, now, config.daytime.timeZone, { silent: true }));
          }
        }
        if (material.trim() && config.daytime.bark) {
          selected = await selectUniqueBark({
            state,
            onRejected: ({ attempt, similarity }) => log('bark_duplicate_rejected', { kind: 'daytime_emergence', attempt, similarity }),
            generate: ({ recentMessages, rejectedMessage }) => model.generateDaytimeEmergence({ material, topDrives: topDrives(state), recentMessages, rejectedMessage }),
          });
        }
      } catch (error) {
        log('daytime_emergence_failed', { message: error.message });
      }
      if (selected.reason === 'duplicate') {
        log('bark_duplicate_skipped', { kind: 'daytime_emergence', attempts: selected.attempts });
      }
      if (selected.message) {
        try {
          const result = await bark.send(selected.message);
          if (result.sent) {
            state = await updateState({
              type: 'daytime_emergence_sent',
              source: 'bark',
              details: { daytimeSent: true },
              at: now,
            }, (latest) => recordDaytimeEmergence(latest, selected.message, now, config.daytime.timeZone));
            daytimeSent = true;
            log('bark_sent', { kind: 'daytime_emergence', source: selected.candidate?.source, revision: state.revision });
            if (config.reflux.enabled) {
              const expressed = topDrives(state)[0];
              if (expressed) {
                state = await updateState({
                  type: 'output_reflux',
                  source: 'reflux',
                  details: { kind: 'daytime_emergence', drive: expressed.key },
                  at: now,
                }, (latest) => applyOutputReflux(
                  latest,
                  expressed.key,
                  selected.message,
                  now,
                  config.reflux.amount,
                  {
                    ombreBucketId: recalled.bucketIds[0] ?? null,
                    sourceOmbreBucketIds: recalled.bucketIds,
                  },
                ).state);
                log('output_reflux', { kind: 'daytime_emergence', drive: expressed.key, revision: state.revision });
              }
            }
          }
        } catch (error) {
          log('bark_failed', { kind: 'daytime_emergence', message: error.message });
        }
      } else if (config.daytime.bark) {
        log('daytime_emergence_skipped', { reason: selected.reason === 'duplicate' ? 'duplicate' : 'no_pushworthy_material' });
      }
      state = await updateState({
        type: 'daytime_emergence_scheduled',
        source: 'timer',
        at: now,
      }, (latest) => scheduleDaytimeEmergence(latest, now, config.daytime.minIntervalHours, config.daytime.maxIntervalHours));
      log('daytime_emergence_scheduled', { nextAt: state.nextDaytimeEmergenceAt, revision: state.revision });
    }
    return { state, dreamCreated, barkSent, daytimeSent };
  })().finally(() => { cyclePromise = null; });
  return cyclePromise;
}

function safeEqual(supplied, expected) {
  const left = Buffer.from(supplied);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

function auditEventFingerprint(value) {
  const eventId = String(value ?? '').trim();
  return eventId
    ? createHash('sha256').update(eventId, 'utf8').digest('hex').slice(0, 24)
    : '';
}

function authorized(request) {
  const supplied = request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
  return safeEqual(supplied, config.serviceToken);
}

function bridgeAuthorized(request) {
  const supplied = request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
  return Boolean(config.bridge.enabled) && safeEqual(supplied, config.bridge.machineToken);
}

function sendBridgeEvent(response, event, value) {
  response.write(`event: ${event}\n`);
  response.write(`data: ${JSON.stringify(value)}\n\n`);
}

async function publishReadyBridgeDeliveries() {
  if (!config.bridge.enabled || !bridgeStreams.size) return;
  const ready = await bridgeQueue.ready();
  for (const delivery of ready) {
    for (const response of bridgeStreams) {
      sendBridgeEvent(response, 'delivery', {
        protocol: BRIDGE_STREAM_PROTOCOL,
        deliveryId: delivery.id,
      });
    }
  }
}

function mcpPath(url) {
  return url.pathname === '/mcp' || url.pathname.startsWith('/mcp/');
}

function transportSessionId(request, initialize = false) {
  const supplied = String(request.headers['mcp-session-id'] ?? '').trim();
  if (!initialize && /^[A-Za-z0-9._~-]{1,120}$/.test(supplied)) return supplied;
  return `mcp-${randomUUID()}`;
}

function negotiatedProtocolVersion(request, payload, result) {
  const supported = new Set(['2025-03-26', '2025-06-18']);
  const values = [
    result?.body?.result?.protocolVersion,
    request.headers['mcp-protocol-version'],
    payload?.params?.protocolVersion,
  ];
  return values.find((value) => supported.has(String(value))) ?? '2025-06-18';
}

function mcpAuthorized(request, url) {
  if (authorized(request)) return true;
  const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
  if (oauth.validateAccessToken(bearer)) return true;
  if (!config.mcp.pathToken || !url.pathname.startsWith('/mcp/')) return false;
  const supplied = decodeURIComponent(url.pathname.slice('/mcp/'.length));
  return safeEqual(supplied, config.mcp.pathToken);
}

async function body(request) {
  let raw = '';
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 1024 * 1024) throw new Error('request body too large');
  }
  return raw ? JSON.parse(raw) : {};
}

/**
 * 只为 Dashboard 浏览器直连开放受控 CORS。
 * 默认不放行；部署者必须把完整前端来源写入 DASHBOARD_ALLOWED_ORIGINS。
 * 直连只使用 Authorization 会话头，不开放跨源 Cookie。
 */
function applyDashboardCors(request, response, url) {
  if (!url.pathname.startsWith('/dashboard/')) return false;
  const origin = String(request.headers.origin ?? '').replace(/\/$/, '');
  if (!origin) return false;
  response.setHeader('Vary', 'Origin');
  if (!config.dashboard.allowedOrigins.includes(origin)) return false;
  response.setHeader('Access-Control-Allow-Origin', origin);
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  response.setHeader('Access-Control-Max-Age', '600');
  return true;
}

function send(response, status, value, extraHeaders = {}) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  response.end(JSON.stringify(value));
}

function dashboardTimelineOptions(url) {
  const types = url.searchParams.getAll('type')
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean);
  return {
    limit: url.searchParams.get('limit') ?? 50,
    since: url.searchParams.get('since') ?? '',
    types,
  };
}

async function dashboardPayload(pathname, url) {
  if (pathname.endsWith('/snapshot')) {
    const now = new Date();
    const [state, personalityCore] = await Promise.all([
      store.read(),
      personality.getPersonalityCore(now),
    ]);
    return buildDashboardSnapshot(state, config, now, personalityCore);
  }
  if (pathname.endsWith('/timeline')) {
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      items: await journal.list(dashboardTimelineOptions(url)),
    };
  }
  // 每日小账（年轮用）：?since=YYYY-MM-DD&limit=400，从旧到新；今天还没收的那行单独在 today
  if (pathname.endsWith('/days')) {
    const state = await store.read();
    return {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      timeZone: config.settle.timeZone,
      driveLabels: DRIVE_SHORT,
      ...(await dayLedger.list(state, { since: url.searchParams.get('since') ?? '', limit: url.searchParams.get('limit') ?? 400 })),
    };
  }
  if (pathname.endsWith('/memory-map')) {
    if (!config.ombre.readEnabled) {
      return {
        schemaVersion: 2,
        generatedAt: new Date().toISOString(),
        available: false,
        reason: memoryConnectionState(config),
        total: 0,
        stats: {},
        stars: [],
        edges: [],
        capabilities: {
          explicitRelations: false,
          driveSnapshots: false,
          driveAffinity: false,
          timestamps: false,
        },
      };
    }
    try {
      return await ombre.memoryMap();
    } catch (error) {
      log('dashboard_memory_map_failed', { message: error.message });
      return {
        schemaVersion: 2,
        generatedAt: new Date().toISOString(),
        available: false,
        reason: 'ombre_unavailable',
        total: 0,
        stats: {},
        stars: [],
        edges: [],
        capabilities: {
          explicitRelations: false,
          driveSnapshots: false,
          driveAffinity: false,
          timestamps: false,
        },
      };
    }
  }
  if (pathname.endsWith('/memory-bucket')) {
    const bucketId = String(url.searchParams.get('id') ?? '').trim();
    if (!/^[A-Za-z0-9._-]{1,160}$/.test(bucketId)) {
      return { schemaVersion: 1, available: false, reason: 'invalid_id', id: bucketId, preview: '', lineCount: 0, truncated: false };
    }
    try {
      return await ombre.memoryBucketPreview(bucketId, 7);
    } catch (error) {
      log('dashboard_memory_bucket_failed', { bucket: auditEventFingerprint(bucketId), message: error.message });
      return { schemaVersion: 1, available: false, reason: 'ombre_unavailable', id: bucketId, preview: '', lineCount: 0, truncated: false };
    }
  }
  if (pathname.endsWith('/connect')) return buildConnectionManifest(config);
  if (pathname.endsWith('/cabin')) return cabin.snapshot();
  if (pathname.endsWith('/personality')) return personality.getPersonalityCore();
  if (pathname.endsWith('/pending')) {
    // 3.3：攒下的话退役，黑匣子接替。人类看不到匣子，这里只回一个说明，不回条目。
    return { schemaVersion: 2, generatedAt: new Date().toISOString(), retired: true, items: [], note: '攒下的话已并入黑匣子（只有 AI 能看）；这一页可以下线了。' };
  }
  return null;
}

function sendMcp(response, status, value, extraHeaders = {}) {
  const headers = {
    'Cache-Control': 'no-store',
    ...extraHeaders,
  };
  if (value == null) {
    response.writeHead(status, headers);
    return response.end();
  }
  response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  return response.end(JSON.stringify(value));
}

async function createContextEnvelope({
  sessionId,
  mode = 'session_start',
  maxTokens = config.context.defaultMaxTokens,
  force = false,
  now = new Date(),
}) {
  let state = await store.read();
  const delivery = contextDeliveryState(state, sessionId, mode, now, config.context.handoffOnceHours);
  let ombreText = '';
  let ombreWarning = '';
  if (
    mode === 'session_start'
    && (!delivery.alreadyDelivered || force)
    && config.context.ombreEnabled
    && config.ombre.readEnabled
  ) {
    try {
      ombreText = await ombre.recentContinuityMaterial(config.context.ombreMaxTokens, emotionForOmbre(state));
      relevance.judge('近期', ombreText);
    } catch (error) {
      ombreWarning = 'ombre_unavailable';
      log('context_ombre_read_failed', { message: error.message });
    }
  }
  // 行为锚点随信封下发（缓存读取，极便宜）；读不到就当没有，不阻塞信封。
  let personalityAnchors = [];
  try { personalityAnchors = (await personality.getPersonalityCore(now)).anchors ?? []; } catch { personalityAnchors = []; }
  let boxCount = 0; let boxSurfaced = [];
  let boxStaleCount = 0;
  try { boxCount = await blackBox.count(now); boxSurfaced = await blackBox.surfaced(now); boxStaleCount = (await blackBox.stale(now)).length; } catch { boxCount = 0; boxSurfaced = []; }
  // 官方客户端版：没被 Bridge 接走的自身信号，在这里带出去（带出即 delivered）；小屋 24h 内的来信只报条数。
  let awaySignals = [];
  if (config.bridge.enabled) {
    try {
      awaySignals = (await bridgeQueue.ready(now)).filter((d) => d.reason === 'self_signal').slice(-5)
        .map((d) => ({ id: d.id, createdAt: d.createdAt, text: String(d.message ?? '').split('\n')[0] }));
    } catch { awaySignals = []; }
  }
  let cabinUnread = 0;
  let cabinLocked = 0;
  try {
    const box = await cabin.aiInbox({ mineLimit: 0 });
    cabinUnread = box.letters.filter((n) => !n.aiReadAt).length;   // 没读过就一直提示，不按写信时间过期
    cabinLocked = box.lockedCount;   // 上锁的信不过期提醒：一直在，直到她开锁或删掉
  } catch { cabinUnread = 0; cabinLocked = 0; }
  const envelope = buildContextEnvelope({
    awarenessReviewWeekday: config.awareness.reviewWeekday,
    state,
    sessionId,
    mode,
    boxCount,
    boxSurfaced,
    boxStale: boxStaleCount,
    awaySignals,
    cabinUnread,
    cabinLocked,
    ombreText,
    maxTokens,
    ttlMinutes: config.context.ttlMinutes,
    now,
    alreadyDelivered: delivery.alreadyDelivered,
    force,
    timeZone: config.settle.timeZone,
    personalityAnchors,
  });
  if (envelope.delivered) {
    for (const sig of awaySignals) {
      try { await bridgeQueue.acknowledge(sig.id, 'delivered', '', now); } catch { /* 回执失败下次再带 */ }
    }
    state = await updateState({
      type: 'context_delivery',
      source: 'context-adapter',
      sessionId,
      details: {
        delivered: true,
        force,
        mode,
        ombreIncluded: Boolean(ombreText),
        estimatedTokens: envelope.estimatedTokens,
        sectionCount: envelope.sections.length,
      },
      at: now,
    }, (current) => {
      const next = recordContextDelivery(current, {
        sessionId,
        mode,
        digest: envelope.digest,
        deliveredAt: now,
      });
      return next;
    });
  }
  try {
    await journal.recordContext({
      mode,
      sessionId,
      digest: envelope.digest,
      estimatedTokens: envelope.estimatedTokens,
      sectionCount: envelope.sections.length,
      delivered: envelope.delivered,
      alreadyDelivered: envelope.alreadyDelivered,
      ombreIncluded: Boolean(ombreText),
      at: now,
    });
  } catch (error) {
    log('context_audit_failed', { message: error.message });
  }
  return ombreWarning ? { ...envelope, warnings: [ombreWarning] } : envelope;
}

// 没填类型但给了 exchange（她的一句 + 他的一段）→ 服务端替接收端判互动类型和氛围。
// MCP（官方客户端版）和 REST /v1/conversation-event（自建运行时）共用；8 分钟内不重复判，和客户端钩子的节流一致。
// exchange 正文只走这一跳：判完即删，不进状态、不进审计。
// 4.0：互动判断的把关规则（词表、远近名单都是参考值）。每家可以在 configs/interaction-rules.json 覆盖，一分钟重读一次
const RULES_PATH = process.env.INTERACTION_RULES_PATH ?? '/app/configs/interaction-rules.json';
let rulesCache = { at: 0, rules: null };
function interactionRules() {
  if (!rulesCache.rules || Date.now() - rulesCache.at > 60_000) rulesCache = { at: Date.now(), rules: loadInteractionRules(RULES_PATH) };
  return rulesCache.rules;
}
const recentClassified = [];   // 最近判过的类型（只在内存里，给「刚亲近完」「被晾着要有前文」这几道门用）
// 4.4 情绪标签带依据（EMOTION_LABEL_BASIS）：这些时候不判「被冷落」——她在通话里；她在忙（注意力监测里说了跟谁在一起）；
// drive-mute.json 里有「冷落」（宿主写）；AI 3 小时内回她时说过「不用回」这类话。
let axesShownDay = '';   // 底色一周没动时，今天在「此刻」里出过没有（只在内存，重启了多出一次无妨）
const NO_REPLY_RE = /不用回|不必回|别回了|先忙你的|你先忙/;
const NO_REPLY_HOLD_MS = 3 * 3_600_000;
let noReplyAt = 0;
async function slightedExempt(nowMs = Date.now()) {
  try { if (inCallNow(await callStateStore.read(), nowMs)) return 'call'; } catch { /* 读不到通话状态就当不在通话 */ }
  if (await attention.busyNow(nowMs)) return 'busy';
  if ((await readMutes(pathDirname(config.bridge.drivePromptsPath), nowMs)).includes('冷落')) return 'muted';
  if (nowMs - noReplyAt < NO_REPLY_HOLD_MS) return 'told_no_reply';
  return '';
}
const MARK_TYPES = new Set(['affection', 'intimacy', 'empathy', 'loss', 'conflict', 'slighted']);

async function classifyExchange(event, source = 'api') {
  if (event.interactionType === undefined && event.interaction_type !== undefined) event.interactionType = event.interaction_type;
  // cause：她那句让他不痛快的话（≤60 字），只在冲突时有意义；接收端可以直接给，也可以由 exchange 里截出来
  event.cause = String(event.cause ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || undefined;
  const exchange = String(event.exchange ?? '').replace(/\s+/g, ' ').trim().slice(0, 1500);
  delete event.exchange;
  // 09-28 和好两道关：留下她那句（≤80 字）给引擎核对有没有明确松口；只在内存里过这一跳，不落盘
  if (exchange && !event.herWords && !event.her_words) event.herWords = (exchange.match(/她说：(.+?)(?:\s*他回：|$)/)?.[1] ?? exchange).trim().slice(0, 80);
  if (config.emotionLabelBasis && NO_REPLY_RE.test(exchange.match(/他回：(.+)$/)?.[1] ?? '')) noReplyAt = Date.now();
  if (event.interactionType || !exchange || !config.model.enabled) return null;
  const snapshot = await store.read();
  const lastAt = Date.parse(snapshot.interactionClassifyAt ?? '');
  if (Number.isFinite(lastAt) && Date.now() - lastAt < (config.interaction?.classifyMinMinutes ?? 8) * 60_000) return { skipped: 'throttled' };
  try {
    const raw = await model.classifyInteraction(exchange);
    if (!raw) return null;
    const { her } = splitExchange(exchange);
    const nowMs = Date.now();
    while (recentClassified.length && nowMs - recentClassified[0].at > 30 * 60_000) recentClassified.shift();
    let tag = guardTag(raw, her, { rules: interactionRules(), recent: [...recentClassified], hasGrudge: Boolean(snapshot.grudge), now: nowMs });
    if (config.emotionLabelBasis && tag.type === 'slighted') { const why = await slightedExempt(nowMs); if (why) tag = { ...tag, type: 'companionship', sub: null, guarded: `slighted_${why}` }; }
    recentClassified.push({ type: tag.type, at: nowMs });
    while (recentClassified.length > 3) recentClassified.shift();
    event.interactionType = tag.type;
    if (tag.sub) event.sub = tag.sub;
    if (tag.strength && (tag.type === 'affection' || tag.type === 'intimacy')) event.strength = tag.strength;
    if (tag.type === 'empathy') { event.closeness = tag.closeness; if (tag.who) event.who = tag.who; }
    // 浮标点开看到的是她这句原话的前 40 字（网页开了私密文字才显示）
    if (MARK_TYPES.has(tag.type) && !event.note) event.note = her.slice(0, 40);
    event.sessionState = { ...(event.sessionState ?? event.session_state ?? {}), tone: tag.tone, warmth: tag.warmth, tension: tag.tension };
    if (tag.type === 'conflict' && !event.cause) {
      const her = exchange.match(/她说：(.+?)(?:\s*他回：|$)/);
      if (her) event.cause = her[1].trim().slice(0, 60);
    }
    await updateState({ type: 'interaction_classified', source, details: { type: tag.type, tone: tag.tone }, at: new Date() },
      (current) => ({ ...current, interactionClassifyAt: new Date().toISOString() }));
    log('interaction_classified', { type: tag.type, tone: tag.tone, source, ...(tag.sub ? { sub: tag.sub } : {}), ...(tag.guarded ? { guarded: tag.guarded } : {}) });
    return { type: tag.type, tone: tag.tone, ...(tag.sub ? { sub: tag.sub } : {}), ...(tag.guarded ? { guarded: tag.guarded } : {}) };
  } catch (error) { log('interaction_classify_failed', { message: error.message }); return null; }
}

async function recordConversationEvent(event, source = 'api', now = new Date()) {
  let applied;
  const auditDetails = {};
  const driveBias = await personality.getDriveBias(now);
  const state = await updateState({
    type: source === 'heartbeat' ? 'conversation_heartbeat' : 'conversation_event',
    source: source === 'mcp' ? 'mcp' : 'api',
    sessionId: event.sessionId ?? event.session_id,
    eventId: auditEventFingerprint(event.eventId ?? event.event_id),
    details: auditDetails,
    at: now,
  }, (current) => {
    applied = settleAndApplyConversationEvent(current, event, now, {
      // 3.3.10：AI 自己带着互动类型回传、又没附她原话（exchange）的 MCP 事件，只改驱力、不叫醒、不计作息。
      // 不带类型的裸事件是客户端钩子在她每条消息时发的"她来了"信号（通话里她说的每句也走这里），照旧算在场。
      presence: (source !== 'mcp' && source !== 'attention') || Boolean(String(event.exchange ?? '').trim())
        || !String(event.interactionType ?? event.interaction_type ?? '').trim(),
      sleepAfterMinutes: config.sleepAfterMinutes,
      settle: { ...config.settle, driveBias },
      interaction: config.interaction,
      // 作息预期只从她真实的到来学习，心跳不算。
      recordArrival: config.anticipation.enabled && source !== 'heartbeat',
      arrivalGapMinutes: config.anticipation.arrivalGapMinutes,
    });
    Object.assign(auditDetails, {
      changed: applied.changed,
      duplicate: applied.duplicate,
      interactionApplied: applied.interaction?.applied,
      reasonCode: applied.interaction?.reasonCode,
      settledHours: Number(applied.settled.elapsedHours.toFixed(4)),
    });
    return applied.state;
  });
  return {
    revision: state.revision,
    consciousness: state.consciousness,
    pendingAwareness: state.pendingAwareness,
    sessionId: applied.sessionId || null,
    sessionCreated: applied.sessionCreated,
    duplicate: applied.duplicate,
    interaction: applied.interaction,
    settledHours: Number(applied.settled.elapsedHours.toFixed(4)),
  };
}

// 黑匣子：put / list / read / unpin / burn / keep。唯一入口，没有 HTTP 路由。
async function handleBox(input = {}, now = new Date()) {
  const action = String(input.action ?? '').trim().toLowerCase();
  if (action === 'put') {
    const item = await blackBox.put({ text: input.text, kind: input.kind, title: input.title, expiresHours: input.expiresHours, surface: input.surface, when: input.when, remindAt: input.remindAt }, now);
    log('box_put', { id: item.id, kind: item.kind });
    return { text: `放进匣子了：[${item.id}] ${item.kind}${item.when ? `，事在 ${item.when.slice(0, 10)}` : ''}${item.remindAt ? `，${item.remindAt.slice(5, 16).replace('T', ' ')} 提醒` : ''}${item.expiresAt ? `，${item.expiresAt.slice(0, 10)} 到期` : ''}${item.similar?.length ? `\n可能重复：${item.similar.map((x) => `[${x.id}] ${x.title}`).join('；')}——合并还是另放你定（合并就 burn 掉旧的或这条）` : ''}`, data: { id: item.id, kind: item.kind, createdAt: item.createdAt, expiresAt: item.expiresAt, similar: item.similar ?? [] } };
  }
  if (action === 'list') {
    const items = await blackBox.list(now);
    const stale = await blackBox.stale(now);
    const staleIds = new Map(stale.map((x) => [x.id, x]));
    return { text: `匣子里有 ${items.length} 条${stale.length ? `，其中 ${stale.length} 条标了 ⏳（放久了没动，或提醒过还没烧）——烧不烧你定，不会自动删` : ''}。\n${renderBoxList(items, now, staleIds)}`, data: { count: items.length, ids: items.map((x) => x.id), stale: stale.map((x) => x.id) } };
  }
  if (action === 'read') {
    const item = await blackBox.read(input.id, now);
    if (!item) return { text: `匣子里没有这条：${input.id ?? ''}`, data: { found: false } };
    return { text: `[${item.id}] ${item.kind}${item.title ? ` · ${item.title}` : ''}（${item.createdAt.slice(0, 16).replace('T', ' ')}）\n${item.text}`, data: { found: true, id: item.id } };
  }
  if (action === 'unpin') {
    const ok = await blackBox.unpin(input.id, now);
    return { text: ok ? `不再提醒了（条目还在）：${input.id}` : `匣子里没有这条：${input.id ?? ''}`, data: { unpinned: ok } };
  }
  if (action === 'burn') {
    const ok = await blackBox.burn(input.id, now);
    if (ok) log('box_burn', { id: input.id });
    return { text: ok ? `烧了：${input.id}` : `匣子里没有这条：${input.id ?? ''}`, data: { burned: ok } };
  }
  if (action === 'keep') {
    const item = await blackBox.read(input.id, now);
    if (!item) return { text: `匣子里没有这条：${input.id ?? ''}`, data: { found: false } };
    if (!config.ombre.writeEnabled || config.shadowMode) return { text: 'OB 写入没开，搬不出去。', data: { kept: false } };
    const bucketId = await ombre.storeHeldOutput({ content: item.text });
    await blackBox.markKept(item.id, bucketId, now);
    log('box_keep', { id: item.id, bucketId });
    return { text: `搬进 OB 了：${item.id} → ${bucketId}。匣子里那条还在，想烧就烧。`, data: { kept: true, bucketId } };
  }
  throw new Error('action 必须是 put / list / read / burn / keep');
}

// 自我觉察工具：list / confirm / dismiss / scan。确认时若 OB 写开关打开，经 I 沉淀为候选自我认知。
async function handleAwareness(input = {}, now = new Date()) {
  const action = String(input.action ?? 'list').trim().toLowerCase();
  if (action === 'list') return { action, ...awarenessSummary(await store.read()) };
  if (action === 'scan') {
    const state = await updateState({ type: 'awareness_scan', source: 'mcp', at: now },
      (latest) => scanAwareness(latest, now, { timeZone: config.settle.timeZone, force: true }).state);
    return { action, ...awarenessSummary(state) };
  }
  if (action !== 'confirm' && action !== 'dismiss') throw new Error('action 必须是 list / confirm / dismiss / scan');
  const id = String(input.id ?? '').trim();
  if (!id) throw new Error('confirm / dismiss 需要 id');
  const current = await store.read();
  const probe = resolveAwareness(current, id, action === 'confirm' ? 'confirmed' : 'dismissed', {}, now);
  if (!probe.found) return { action, found: false, id };
  if (probe.already) return { action, found: true, already: probe.already, id };
  // 注意：这里不能叫 ombre——文件顶部的 OB 客户端就叫 ombre，之前被局部变量遮住，确认从来没写进过 OB（2026-09-05 → 09-09）
  // 3.3.3：只有他自己写的那句才进 OB；不带 text 的确认只在心潮记一笔（候选模板原文永远不进 OB）
  let ombreResult = null;
  const ownWords = String(input.text ?? '').trim();
  if (action === 'confirm' && ownWords && config.ombre.writeEnabled && !config.shadowMode) {
    const aspect = String(input.aspect ?? probe.item.aspect ?? 'patterns');
    ombreResult = await writeAwarenessToOmbre(id, ownWords, aspect);
  }
  const state = await updateState({
    type: action === 'confirm' ? 'awareness_confirm' : 'awareness_dismiss',
    source: 'mcp',
    details: { id, kind: probe.item.kind, ombre: ombreResult ? ombreResult.ok : null },
    at: now,
  }, (latest) => resolveAwareness(latest, id, action === 'confirm' ? 'confirmed' : 'dismissed', { text: input.text, note: input.note, aspect: input.aspect, ombre: ombreResult }, now).state);
  const item = state.awareness.candidates.find((c) => c.id === id);
  return { action, found: true, id, item, ombre: ombreResult };
}

async function writeAwarenessToOmbre(id, content, aspect) {
  try {
    const reply = await ombre.writeSelfAwareness(content, aspect);
    return { ok: true, aspect, reply: String(reply ?? '').slice(0, 200) };
  } catch (error) {
    log('awareness_ombre_write_failed', { id, message: error.message });
    return { ok: false, aspect, error: String(error.message ?? error).slice(0, 200) };
  }
}

async function saveHandoffNote(note, source = 'mcp', now = new Date()) {
  let applied;
  const state = await updateState({
    type: 'handoff_note',
    source,
    sessionId: note.sessionId,
    eventId: auditEventFingerprint(note.eventId),
    details: {
      noteLength: String(note.note ?? '').length,
      ttlHours: note.ttlHours,
    },
    at: now,
  }, (current) => {
    applied = recordHandoffNote(current, { ...note, now });
    return applied.state;
  });
  return {
    revision: state.revision,
    duplicate: applied.duplicate,
    noteLength: applied.noteLength,
  };
}

function dashboardInteractionFromHttp(payload = {}) {
  const allowedKeys = new Set(['event_id', 'eventId', 'interaction_type', 'interactionType']);
  const unexpected = Object.keys(payload).filter((key) => !allowedKeys.has(key));
  if (unexpected.length) throw new Error('interaction payload only accepts event_id and interaction_type');
  const eventId = String(payload.event_id ?? payload.eventId ?? '').trim();
  const interactionType = String(payload.interaction_type ?? payload.interactionType ?? '').trim().toLowerCase();
  if (eventId.length < 8 || eventId.length > 120) throw new Error('event_id must contain 8 to 120 characters');
  if (!INTERACTION_TYPES.includes(interactionType)) throw new Error('interaction_type is not supported');
  return {
    sessionId: 'dashboard-interaction',
    eventId,
    interactionType,
  };
}

// 只写动作，不写主语和落点 —— 主语用配置里的称呼，落点由实际影响的维度算出来。
async function enqueueDashboardInteraction(event, result) {
  if (!config.bridge.enabled || result.duplicate) return null;
  const message = buildInteractionBridgeMessage({
    interactionType: event.interactionType,
    result,
    recipient: config.identity.notificationRecipient,
  });
  const queued = await bridgeQueue.enqueue({
    eventId: event.eventId,
    reason: 'user_interaction',
    message,
  });
  await publishReadyBridgeDeliveries();
  return { queued: true, deliveryId: queued.delivery.id, duplicate: queued.duplicate };
}

function handoffNoteFromHttp(payload = {}) {
  return {
    sessionId: payload.sessionId ?? payload.session_id,
    eventId: payload.eventId ?? payload.event_id,
    note: payload.note,
    ttlHours: payload.ttlHours ?? payload.ttl_hours,
  };
}

async function enqueueCabinNotice({ eventId, message }) {
  if (!config.bridge.enabled) return null;
  const queued = await bridgeQueue.enqueue({ eventId, reason: 'user_note', message });
  await publishReadyBridgeDeliveries();
  return { queued: true, duplicate: queued.duplicate, deliveryId: queued.delivery.id };
}

function cabinNoteInput(payload = {}, defaultFrom = 'user') {
  return {
    eventId: payload.event_id ?? payload.eventId,
    from: payload.from ?? defaultFrom,
    content: payload.content,
    timestamp: payload.timestamp,
    locked: payload.locked,
  };
}

function cabinLedgerInput(payload = {}) {
  return {
    eventId: payload.event_id ?? payload.eventId,
    type: payload.type,
    item: payload.item,
    amount: payload.amount,
    date: payload.date,
  };
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    const corsAllowed = applyDashboardCors(request, response, url);
    if (request.method === 'OPTIONS' && url.pathname.startsWith('/dashboard/')) {
      response.writeHead(corsAllowed ? 204 : 403).end();
      return;
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      return send(response, 200, {
        ok: true,
        system: 'xinchao-dynamic-mind',
        mode: config.shadowMode ? 'shadow' : 'active',
        version: SYSTEM_VERSION,
      });
    }
    if (await oauth.handle(request, response, url)) return;
    if (url.pathname.startsWith('/bridge/v1')) {
      if (!config.bridge.enabled) return send(response, 404, { error: 'not found' });
      if (!bridgeAuthorized(request)) return send(response, 401, { error: 'unauthorized' });
      if (request.method === 'GET' && url.pathname === '/bridge/v1/health') {
        return send(response, 200, { protocol: BRIDGE_SERVER_PROTOCOL, status: 'ok' });
      }
      if (request.method === 'GET' && url.pathname === '/bridge/v1/events') {
        response.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        sendBridgeEvent(response, 'connected', { protocol: BRIDGE_STREAM_PROTOCOL });
        bridgeStreams.add(response);
        const heartbeat = setInterval(() => response.write(': heartbeat\n\n'), 20_000);
        heartbeat.unref();
        request.on('close', () => {
          clearInterval(heartbeat);
          bridgeStreams.delete(response);
        });
        await publishReadyBridgeDeliveries();
        return;
      }
      const deliveryMatch = url.pathname.match(/^\/bridge\/v1\/deliveries\/([^/]+)$/);
      if (deliveryMatch && request.method === 'GET') {
        const delivery = await bridgeQueue.get(decodeURIComponent(deliveryMatch[1]));
        return delivery ? send(response, 200, delivery) : send(response, 404, { error: 'delivery not found' });
      }
      const acknowledgementMatch = url.pathname.match(/^\/bridge\/v1\/deliveries\/([^/]+)\/ack$/);
      if (acknowledgementMatch && request.method === 'POST') {
        const payload = await body(request);
        const item = await bridgeQueue.acknowledge(
          decodeURIComponent(acknowledgementMatch[1]),
          payload.status,
          payload.code,
        );
        return item ? send(response, 200, { ok: true, deliveryId: item.id, status: item.status }) : send(response, 404, { error: 'delivery not found' });
      }
      return send(response, 404, { error: 'not found' });
    }
    if (url.pathname === '/dashboard/session') {
      if (!config.dashboard.enabled) return send(response, 404, { error: 'not found' });
      if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      const remoteAddress = request.socket.remoteAddress ?? 'unknown';
      if (dashboardAuth.rateLimited(remoteAddress)) {
        return send(response, 429, { error: 'too many attempts' }, { 'Retry-After': '60' });
      }
      const payload = await body(request);
      const supplied = payload.accessToken ?? payload.access_token ?? payload.token ?? '';
      if (!dashboardAuth.verifyAccessToken(supplied, remoteAddress)) {
        return send(response, 401, { error: 'invalid credentials' });
      }
      const session = dashboardAuth.createSession();
      // 跨源直连必须由调用方显式选择 header 模式；同源模式仍只下发
      // HttpOnly Cookie，避免普通 Dashboard 前端接触会话 token。
      const headerMode = String(payload.mode ?? '').toLowerCase() === 'header';
      log('dashboard_session_created', { sessionExpiresAt: session.expiresAt, headerMode });
      const responseBody = {
        ok: true,
        expiresAt: session.expiresAt,
        profile: 'read-only-dashboard',
      };
      if (headerMode) return send(response, 200, { ...responseBody, token: session.token });
      return send(response, 200, responseBody, { 'Set-Cookie': dashboardAuth.sessionCookie(session.token) });
    }
    if (url.pathname === '/dashboard/logout') {
      if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' }, { Allow: 'POST' });
      dashboardAuth.destroyRequestSession(request);
      return send(response, 200, { ok: true }, { 'Set-Cookie': dashboardAuth.clearCookie() });
    }
    if (url.pathname.startsWith('/dashboard/api/')) {
      if (!dashboardAuth.validateRequest(request)) return send(response, 401, { error: 'unauthorized' });
      if (url.pathname === '/dashboard/api/interactions') {
        if (request.method !== 'POST') return send(response, 405, { error: 'method not allowed' }, { Allow: 'POST' });
        try {
          const event = dashboardInteractionFromHttp(await body(request));
          const result = await recordConversationEvent(event, 'dashboard');
          const bridge = await enqueueDashboardInteraction(event, result);
          return send(response, 200, { ...result, bridge });
        } catch (error) {
          return send(response, 400, { error: error.message });
        }
      }
      if (url.pathname === '/dashboard/api/pending') {
        // 3.3：退役。GET 回说明，PATCH 回 410，网页那页可以下线。
        if (request.method === 'GET') return send(response, 200, await dashboardPayload(url.pathname, url));
        return send(response, 410, { error: 'pending_from_me 已退役，黑匣子接替；人类看不到匣子里的内容。' });
      }
      if (url.pathname === '/dashboard/api/bridge/deliveries') {
        if (!config.bridge.enabled) return send(response, 503, { error: 'bridge disabled' });
        if (request.method === 'GET') {
          const items = await bridgeQueue.list({ limit: url.searchParams.get('limit') });
          return send(response, 200, { items: items.map(({ message, ...item }) => ({ ...item, hasMessage: Boolean(message) })) });
        }
        if (request.method === 'POST') {
          try {
            const input = bridgeDeliveryFromDashboard(await body(request));
            const result = await bridgeQueue.enqueue(input);
            await publishReadyBridgeDeliveries();
            return send(response, result.duplicate ? 200 : 201, {
              queued: true,
              duplicate: result.duplicate,
              deliveryId: result.delivery.id,
              deliverAfter: result.delivery.deliverAfter,
            });
          } catch (error) {
            return send(response, 400, { error: error.message });
          }
        }
        return send(response, 405, { error: 'method not allowed' }, { Allow: 'GET, POST' });
      }
      if (url.pathname === '/dashboard/api/cabin/note') {
        if (request.method === 'POST') {
          try {
            const result = await cabin.addNote(cabinNoteInput(await body(request)));
            let bridge = null;
            if (result.note.from === 'user' && !result.duplicate) {
              bridge = await enqueueCabinNotice({
                eventId: result.note.eventId,
                message: result.note.locked
                  ? `${config.identity.notificationRecipient}在小屋里留了一封上锁的信。你可以知道它存在，但在对方主动开锁前不能读取正文。`
                  : `${config.identity.notificationRecipient}在小屋里留了一封已经允许你阅读的信。请通过“小屋收件箱”读取。`,
              });
            }
            return send(response, result.duplicate ? 200 : 201, { ...result, bridge });
          } catch (error) {
            return send(response, 400, { error: error.message });
          }
        }
        if (request.method === 'PATCH') {
          try {
            const payload = await body(request);
            if (payload.read === true || payload.read_all === true) {
              return send(response, 200, await cabin.markAiNotesRead(payload.ids));
            }
            if (typeof payload.locked === 'boolean') {
              const note = await cabin.setNoteLock(payload.id, payload.locked);
              if (!note) return send(response, 404, { error: 'note not found' });
              let bridge = null;
              if (!note.locked) {
                bridge = await enqueueCabinNotice({
                  eventId: `unlock:${note.eventId}`,
                  message: `${config.identity.notificationRecipient}刚刚打开了小屋里那封信的锁，现在允许你通过“小屋收件箱”读取正文。`,
                });
              }
              return send(response, 200, { note, bridge });
            }
            return send(response, 400, { error: 'unsupported note update' });
          } catch (error) {
            return send(response, 400, { error: error.message });
          }
        }
        return send(response, 405, { error: 'method not allowed' }, { Allow: 'POST, PATCH' });
      }
      if (url.pathname === '/dashboard/api/cabin/ledger') {
        try {
          if (request.method === 'POST') {
            const result = await cabin.addLedger(cabinLedgerInput(await body(request)));
            const bridge = result.duplicate ? null : await enqueueCabinNotice({
              eventId: result.entry.eventId,
              message: `${config.identity.notificationRecipient}在恋爱账本里记下了一笔${result.entry.type === 'expense' ? '支出' : '收入'}：${result.entry.item}，金额 ${result.entry.amount.toFixed(2)}。`,
            });
            return send(response, result.duplicate ? 200 : 201, { ...result, bridge });
          }
          if (request.method === 'PATCH') {
            const payload = await body(request);
            const entry = await cabin.updateLedger(payload.id, payload);
            if (!entry) return send(response, 404, { error: 'ledger entry not found' });
            const bridge = await enqueueCabinNotice({
              eventId: `ledger-edit:${entry.id}:${Date.now()}`,
              message: `${config.identity.notificationRecipient}更新了恋爱账本中的“${entry.item}”。`,
            });
            return send(response, 200, { entry, bridge });
          }
          if (request.method === 'DELETE') {
            const payload = await body(request);
            const entry = await cabin.deleteLedger(payload.id);
            if (!entry) return send(response, 404, { error: 'ledger entry not found' });
            const bridge = await enqueueCabinNotice({
              eventId: `ledger-delete:${entry.id}:${Date.now()}`,
              message: `${config.identity.notificationRecipient}从恋爱账本里删除了“${entry.item}”。`,
            });
            return send(response, 200, { deleted: true, entry, bridge });
          }
        } catch (error) {
          return send(response, 400, { error: error.message });
        }
        return send(response, 405, { error: 'method not allowed' }, { Allow: 'POST, PATCH, DELETE' });
      }
      if (request.method !== 'GET') return send(response, 405, { error: 'method not allowed' }, { Allow: 'GET' });
      const payload = await dashboardPayload(url.pathname, url);
      return payload ? send(response, 200, payload) : send(response, 404, { error: 'not found' });
    }
    if (config.mcp.enabled && mcpPath(url)) {
      if (!mcpAuthorized(request, url)) {
        if (oauth.enabled) response.setHeader('WWW-Authenticate', oauth.wwwAuthenticate());
        return sendMcp(response, 401, { error: 'unauthorized' });
      }
      if (request.method === 'DELETE') {
        return sendMcp(response, 204, null, {
          'Mcp-Session-Id': transportSessionId(request),
          'MCP-Protocol-Version': '2025-06-18',
        });
      }
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST, DELETE');
        return sendMcp(response, 405, { error: 'method not allowed' });
      }
      const payload = await body(request);
      const sessionId = transportSessionId(request, payload?.method === 'initialize');
      const result = await handleMcpMessage(payload, {
        defaultSessionId: sessionId,
        context: async (args) => {
          if (!config.context.enabled) throw new Error('心潮 Context Envelope 当前未启用');
          return createContextEnvelope(args);
        },
        event: async (event) => {
          // 硬门：他自己在窗口里直接填的类型，只认"自己动一下就能落"的四种；关系类要有她的话（exchange）为证
          const declared = String(event.interactionType ?? event.interaction_type ?? '').trim().toLowerCase();
          let gated = null;
          if (config.interaction.mcpSelfReportGate && declared && !SELF_REPORT_TYPES.has(declared) && !String(event.exchange ?? '').trim()) {
            gated = declared;
            event.interactionType = ''; delete event.interaction_type;
          }
          await classifyExchange(event, 'mcp');
          const result = await recordConversationEvent(event, 'mcp');
          if (gated) {
            result.interaction = { type: gated, applied: false, reasonCode: 'needs_her', affectedDrives: [] };
            log('interaction_self_report_gated', { type: gated });
          }
          return {
            revision: result.revision,
            consciousness: result.consciousness,
            sessionId: result.sessionId,
            sessionCreated: result.sessionCreated,
            duplicate: result.duplicate,
            interaction: result.interaction,
            settledHours: result.settledHours,
          };
        },
        handoffNote: async (note) => saveHandoffNote(note, 'mcp'),
        awareness: async (input) => handleAwareness(input),
        box: async (input) => handleBox(input),
        toolsHide: config.toolsHide,
        // 每个 xinchao_* 工具回应末尾的"此刻"一行（官方客户端没有钩子，靠这个拿状态）
        nowLine: async () => {
          const state = await store.read();
          let boxCount = 0; try { boxCount = await blackBox.count(new Date()); } catch { boxCount = 0; }
          const line = renderNowLine(state, new Date());
          return boxCount > 0 ? `${line}；匣子里 ${boxCount} 条` : line;
        },
        personalityReflect: async (input) => personality.recordAiAssessment(input),
        personalityStats: async () => {
          const core = await personality.getPersonalityCore();
          return { stats: computePersonalityStats(core), core };
        },
        personalityAnchorUpdate: async (input) => personality.updateAnchors(input),
        cabinInbox: async () => cabin.aiInbox({ markRead: true }),
        cabinNote: async (note) => cabin.addNote({ ...note, from: 'ai', locked: false }),
        // 公共留言板：只有配了令牌才把 board_post / board_read 工具暴露出来 / 接受调用。
        boardEnabled: boardEnabled(config),
        boardPost: async ({ content }) => postBoardMessage(config, content),
        boardRead: async ({ limit, query }) => readBoardMessages(config, { limit, query }),
        // 心潮念网关：把 OB 记忆工具经心潮同一端点暴露/转发。
        listObTools: async () => {
          if (!config.ombre.readEnabled) return [];
          return ombre.listTools();
        },
        // 情绪 → 记忆：他经网关调 breath/hold 没自己给坐标时，替他带上此刻情绪（grow 不碰）。
        callOb: async (name, args) => {
          if (!config.ombre.emotionStamp) return ombre.call(name, args);
          const stamped = stampEmotionArgs(name, args, await store.read());
          if (stamped.stamped) log('ombre_emotion_stamped', { tool: String(name).slice(0, 40), ...stamped.coords });
          return ombre.call(name, stamped.args);
        },
      });
      if (payload?.method === 'initialize' || payload?.method === 'tools/call') {
        log('mcp_request', {
          method: payload.method,
          tool: payload?.params?.name ? String(payload.params.name).slice(0, 80) : undefined,
          session: auditEventFingerprint(sessionId),
          status: result.status,
        });
      }
      return sendMcp(response, result.status, result.body, {
        'Mcp-Session-Id': sessionId,
        'MCP-Protocol-Version': negotiatedProtocolVersion(request, payload, result),
      });
    }
    // 4.0 手机上报：用单独的 PHONE_ACTIVITY_TOKEN，不用总令牌（手机上不该放总令牌）。没开注意力监测就不收
    if (request.method === 'POST' && url.pathname === '/v1/phone-activity') {
      const want = process.env.PHONE_ACTIVITY_TOKEN ?? '';
      const got = String(request.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
      if (!attention.enabled || want.length < 16) return send(response, 404, { error: 'phone activity not enabled' });
      if (!safeEqual(got, want)) return send(response, 401, { error: 'unauthorized' });
      try { return send(response, 200, await attention.phoneActivity(await body(request))); }
      catch (error) { return send(response, error.status ?? 400, { error: error.message }); }
    }
    if (!authorized(request)) return send(response, 401, { error: 'unauthorized' });

    if (request.method === 'GET' && url.pathname.startsWith('/v1/dashboard/')) {
      const payload = await dashboardPayload(url.pathname, url);
      return payload ? send(response, 200, payload) : send(response, 404, { error: 'not found' });
    }

    if (request.method === 'GET' && url.pathname === '/v1/state') {
      return send(response, 200, await store.read());
    }
    if (request.method === 'GET' && url.pathname === '/v1/breath-context') {
      const state = await store.read();
      return send(response, 200, {
        ...breathDreamContext(state, new Date()),
        generatedAt: new Date().toISOString(),
      });
    }
    // 钩子用的"此刻"压缩块：只读状态，不记投递、不动 pending。客户端 UserPromptSubmit 每条消息拉一次。
    if (request.method === 'GET' && url.pathname === '/v1/now') {
      const state = await store.read();
      let boxCount = 0; let boxSurfaced = 0; let boxSurfacedIds = [];
      let boxStale = 0;
      try { boxCount = await blackBox.count(new Date()); const surf = await blackBox.surfaced(new Date()); boxSurfaced = surf.length; boxSurfacedIds = surf.map((x) => x.id); boxStale = (await blackBox.stale(new Date())).length; } catch { boxCount = 0; }
      const now = new Date();
      const built = buildNowCompact(state, now, { timeZone: config.settle.timeZone, boxCount, boxSurfaced, boxSurfacedIds, boxStale, awarenessReviewWeekday: config.awareness.reviewWeekday, body: config.pulse.enabled ? bodyLine(vitalsNow(state, now)) : '', extra: nowLines.texts(now.getTime()) , labelBasis: config.emotionLabelBasis, axesSeenToday: config.emotionLabelBasis && axesShownDay === localDayAndHour(now, config.settle.timeZone).day, memoryCauses: url.searchParams.get('memory') === '1' ? memoryCauseShown : null });
      if (config.emotionLabelBasis && built.ok && built.text.includes('底色：')) axesShownDay = localDayAndHour(now, config.settle.timeZone).day;
      if (built.ok) for (const k of built.memoryCauseKeys ?? []) memoryCauseShown.add(k);
      return send(response, 200, built);
    }
    if (request.method === 'GET' && url.pathname === '/v1/context') {
      if (!config.context.enabled) return send(response, 503, { error: 'context envelope disabled' });
      const now = new Date();
      const sessionId = String(url.searchParams.get('session_id') ?? 'default').trim().slice(0, 120) || 'default';
      const requestedMode = String(url.searchParams.get('mode') ?? 'session_start').trim().toLowerCase();
      const mode = ['session_start', 'turn', 'inspect'].includes(requestedMode) ? requestedMode : 'session_start';
      const force = ['1', 'true', 'yes', 'on'].includes(String(url.searchParams.get('force') ?? '').toLowerCase());
      const maxTokens = Number(url.searchParams.get('max_tokens') ?? config.context.defaultMaxTokens);
      return send(response, 200, await createContextEnvelope({
        sessionId,
        mode,
        maxTokens,
        force,
        now,
      }));
    }
    if (request.method === 'GET' && url.pathname === '/v1/intent') {
      const state = await store.read();
      const intent = pickIntent(state);
      return send(response, 200, { intent, topDrives: topDrives(state), thoughtPool: state.thoughtPool ?? null, fatigue: state.fatigue ?? 0 });
    }
    if (request.method === 'POST' && url.pathname === '/v1/settle') {
      const result = await runCycle();
      return send(response, 200, { revision: result.state.revision, consciousness: result.state.consciousness, dreamCreated: result.dreamCreated, barkSent: result.barkSent, daytimeSent: result.daytimeSent });
    }
    if (request.method === 'POST' && (url.pathname === '/v1/conversation-event' || url.pathname === '/v1/heartbeat')) {
      const event = await body(request);
      const source = url.pathname === '/v1/heartbeat' ? 'heartbeat' : 'api';
      if (source === 'api') noteRecentTurn(event?.recent ?? event?.note ?? '');   // 只留内存，给 Jev 陪跑当参照
      if (source === 'api' && attention.enabled) await attention.noteHerWords(event?.recent ?? event?.herWords ?? event?.her_words ?? splitExchange(event?.exchange ?? '').her ?? '');
      const classified = source === 'heartbeat' ? null : await classifyExchange(event, 'api');
      const result = await recordConversationEvent(event, source);
      return send(response, 200, classified?.type ? { ...result, classified } : result);
    }
    if (request.method === 'POST' && url.pathname === '/v1/call') {
      // 10-20：宿主接通/挂断时告诉心潮，通话中驱力提示先压着、挂了补一条汇总
      const payload = await body(request);
      // 10-24：也可以只带 sleep（睡觉模式开/关），开着睡觉模式时驱力提示不压
      const hasSleep = typeof payload?.sleep === 'boolean';
      if (typeof payload?.active !== 'boolean' && !hasSleep) return send(response, 400, { error: 'active 要给 true / false（或只给 sleep）' });
      const call = await callStateStore.write(typeof payload?.active === 'boolean' ? payload.active : undefined, new Date(), hasSleep ? payload.sleep : undefined);
      log('call_state', { active: call.active, sleep: Boolean(call.sleep) });
      return send(response, 200, call);
    }
    if (request.method === 'GET' && url.pathname === '/v1/drives') {
      // 10-26 给网页画驱力用：每股劲儿的短名、档位（静 / 平 / 涨 / 涌 / 落）、是不是刚被满足（饱足期里）、念头罐最近抽出的那句；不给小数
      const state = await store.read();
      const now = new Date();
      const pool = config.bridge.drivePoolEnabled ? await drivePool.read() : { recent: {} };
      const drives = DRIVE_KEY_LIST.map((key) => {
        const until = Date.parse(state?.satisfactionPlateaus?.[key]?.until ?? '');
        return {
          key,
          name: DRIVE_SHORT[key] ?? key,
          level: driveLevel(key, Number(state?.drives?.[key]), driveTrend(state, key, now)),
          satisfied: Number.isFinite(until) && until > now.getTime(),
          line: (pool.recent?.[key] ?? []).at(-1) ?? null,
        };
      });
      return send(response, 200, { drives, at: now.toISOString() });
    }
    if (request.method === 'GET' && url.pathname === '/v1/stream') {
      // 10-26 订阅推送：换档、情绪换标签、睡醒、满足，一变就推（SSE）；20 秒一个心跳注释保活
      if (stateStreams.size >= STREAM_MAX_CLIENTS) return send(response, 429, { error: `最多 ${STREAM_MAX_CLIENTS} 个订阅` });
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      response.write(`event: connected\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
      stateStreams.add(response);
      const beat = setInterval(() => response.write(': heartbeat\n\n'), 20_000);
      beat.unref();
      request.on('close', () => { clearInterval(beat); stateStreams.delete(response); });
      return undefined;
    }
    if (url.pathname === '/v1/now-lines') {
      // 10-26 外接一行：POST {source, text, minutes} 挂 / 覆盖；DELETE ?source= 摘掉；GET 只列来源和到期（不回内容）
      if (request.method === 'POST') {
        const r = nowLines.set(await body(request));
        if (r.error) return send(response, r.status ?? 400, { error: r.error });
        log('now_line', { source: r.source, chars: r.chars });
        return send(response, 200, r);
      }
      if (request.method === 'DELETE') {
        const source = url.searchParams.get('source') ?? '';
        return send(response, 200, { removed: nowLines.remove(source) });
      }
      if (request.method === 'GET') return send(response, 200, { lines: nowLines.sources() });
      return send(response, 405, { error: 'GET / POST / DELETE' });
    }
    if (url.pathname === '/v1/body' && (request.method === 'GET' || request.method === 'POST')) {
      // 10-26 脉：GET 看此刻心跳、呼吸；POST 报一段临时偏移 {key|eventId, hr, breath, minutes}，同一个 key 后报的覆盖先报的
      if (!config.pulse.enabled) return send(response, 404, { error: 'pulse disabled' });
      if (request.method === 'POST') {
        const off = normalizeOffset(await body(request), Date.now());
        if (off.error) return send(response, 400, { error: off.error });
        bodyOffsets.set(off.key, off);
        log('body_offset', { hr: off.hr, breath: off.breath, temp: off.temp, minutes: Math.round((off.until - Date.now()) / 60_000) });
      }
      return send(response, 200, vitalsNow(await store.read()));
    }
    if (request.method === 'POST' && url.pathname === '/v1/handoff-note') {
      const payload = await body(request);
      return send(response, 200, await saveHandoffNote(handoffNoteFromHttp(payload), 'api'));
    }
    if (request.method === 'POST' && url.pathname === '/v1/satisfy') {
      // 10-26：某股劲儿自己得到了满足（AI 自己做成了、缓过来了）：只走乘法满足 + 饱足平台；不算她来了、不叫醒、不记作息
      const payload = await body(request);
      const eventId = String(payload.eventId ?? payload.event_id ?? '').trim();
      const keys = (Array.isArray(payload.drives) ? payload.drives : []).map(String);
      if (!eventId || !keys.length) return send(response, 400, { error: '要给 eventId 和 drives（驱力 key 数组）' });
      const now = new Date();
      let applied = [];
      const details = { drives: [] };
      const state = await updateState({ type: 'satisfy', source: 'api', eventId: auditEventFingerprint(eventId), details, at: now },
        (current) => { const r = applySatisfaction(current, keys, now, { ...config.settle, eventId }); applied = r.applied; details.drives = r.applied; return r.state; });
      log('satisfy', { drives: applied });
      return send(response, 200, { revision: state.revision, applied, topDrives: topDrives(state) });
    }
    if (request.method === 'POST' && url.pathname === '/v1/drive-feedback') {
      const payload = await body(request);
      const now = new Date();
      const state = await updateState({
        type: 'drive_feedback',
        source: 'api',
        eventId: payload.eventId ?? payload.event_id,
        at: now,
      }, (current) => applyDriveFeedback(current, payload.driveDeltas ?? {}, now));
      return send(response, 200, { revision: state.revision, topDrives: topDrives(state) });
    }
    return send(response, 404, { error: 'not found' });
  } catch (error) {
    log('request_failed', { message: error.message });
    return send(response, 400, { error: error.message });
  }
});

server.listen(config.port, '0.0.0.0', async () => {
  await store.read();
  await cabin.init();
  await blackBox.init();
  // 3.3 升级迁移：攒下的话（pending_from_me）退役，还没说出口、也没被放下的条目搬进黑匣子当备忘，然后从状态里拿掉。
  try {
    const snapshot = await store.read();
    const leftovers = (Array.isArray(snapshot.pending) ? snapshot.pending : []).filter((item) => item?.status !== 'consumed' && item?.disposition !== 'dropped' && String(item?.content ?? '').trim());
    for (const item of leftovers) {
      await blackBox.put({ text: String(item.content).trim(), kind: 'memo', title: `从攒下的话迁来 · ${item.kind ?? ''}`.trim(), surface: true });
    }
    if (Array.isArray(snapshot.pending)) {
      await updateState({ type: 'pending_retired', source: 'migration', details: { migrated: leftovers.length }, at: new Date() }, (current) => { delete current.pending; return current; });
      log('pending_retired', { migrated: leftovers.length });
    }
  } catch (error) { log('pending_migration_failed', { message: error.message }); }
  if (config.bridge.enabled) await bridgeQueue.init();
  log('service_started', { port: config.port, shadow: config.shadowMode, modelEnabled: config.model.enabled, barkEnabled: config.bark.enabled, bridgeEnabled: config.bridge.enabled });
  // 每日小账第一次上岗：用还没过期的旧记录补一次以前的日子（只补一次，不挡启动）
  (async () => {
    const snapshot = await store.read();
    if (snapshot.dayLedger?.backfilledAt) return;
    const rows = await backfillRows(snapshot, config.journalPath, { timeZone: config.settle.timeZone });
    const added = await dayLedger.add(rows);
    await updateState({ type: 'day_ledger_backfilled', source: 'migration', at: new Date() }, (current) => { current.dayLedger = { open: null, closed: [], ...(current.dayLedger ?? {}), backfilledAt: new Date().toISOString() }; return current; });
    log('day_ledger_backfilled', { added });
  })().catch((error) => log('day_ledger_backfill_failed', { message: error.message }));
});

const timer = setInterval(() => runCycle().catch((error) => log('cycle_failed', { message: error.message })), config.settleIntervalMinutes * 60_000);
timer.unref();

const bridgeTimer = setInterval(() => publishReadyBridgeDeliveries().catch((error) => log('bridge_publish_failed', { message: error.message })), config.bridge.pollSeconds * 1000);
bridgeTimer.unref();

const attentionTimer = setInterval(() => attention.tick().catch((error) => log('attention_failed', { message: error.message })), 5 * 60_000);
attentionTimer.unref();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
