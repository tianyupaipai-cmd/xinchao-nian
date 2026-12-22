// 【网页与看板】给平台网页的快照：网页只读这里给出的字段。字段格式是网页和各家心潮之间的约定（见 docs/4-技术参考/快照字段.md）。
// 代码地图见 src/README.md。

import { AXES, moodOf } from './core-axes.js';
import { recentMarks } from './emotion-marks.js';
import { DIMENSIONS, DRIVE_KEYS, DRIVE_SHORT, driveLevel } from './dimensions.js';
import { driveTrend } from './engine.js';
import { driveSub } from './mixed-feelings.js';
import { buildConnectionDiagnostics } from './connection-diagnostics.js';
import { emotionSummary } from './emotion.js';
import { awarenessSummary } from './awareness.js';

const clamp = (value, min = 0, max = 1) => Math.max(min, Math.min(max, Number(value) || 0));

function compact(value, maxLength = 280) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function validDate(value) {
  const timestamp = Date.parse(value ?? '');
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function driveLevel_(value) {
  if (value >= 0.75) return 'surging';
  if (value >= 0.5) return 'rising';
  if (value >= 0.25) return 'present';
  return 'quiet';
}

function projectedDrives(state, now = new Date()) {
  const trail = Array.isArray(state?.driveTrail) ? state.driveTrail.slice(-48) : [];
  return DRIVE_KEYS.map((key) => {
    const value = Number(clamp(state?.drives?.[key]).toFixed(4));
    // 10-31 网页花瓣（4.3）：两小时涨落（涌/涨/平/落/静，和【心潮·此刻】同一个算法）、细项（吃醋、心疼…，没有真实事件就 null）、
    // 刚被满足的饱足平台（until 之前不涨）、过去 24 小时的起伏（driveTrail 里这一股的 48 个点）。旧网页不认这几个字段，照旧只画高度。
    let trend = null; let sub = null;
    try { trend = projectedLevel(key, value, driveTrend(state, key, now)); } catch { /* 算不出就不给 */ }
    try { sub = trend && trend !== '静' ? (driveSub(state, key, now) || null) : null; } catch { /* */ }
    const until = Date.parse(state?.satisfactionPlateaus?.[key]?.until ?? '');
    return {
      key,
      label: DIMENSIONS[key].label,
      short: DRIVE_SHORT[key] ?? null,   // 10-03 网页花瓣用的短名（想她、牵挂…），跟心潮这一份走
      value,
      percent: Math.round(value * 100),
      level: driveLevel_(value),
      trend,
      sub: typeof sub === 'string' ? sub : sub?.label ?? null,
      satiety: Number.isFinite(until) && until > now.getTime() ? { until: new Date(until).toISOString() } : null,
      trail: trail.map((p) => ({ at: validDate(p?.at), v: Number(clamp(p?.drives?.[key]).toFixed(3)) })).filter((p) => p.at),
    };
  });
}
function projectedLevel(key, value, delta) { return driveLevel(key, value, delta); }

function projectedThoughts(state, includePrivateText = false) {
  const flash = Array.isArray(state?.thoughtPool?.flash) ? state.thoughtPool.flash : [];
  const obsessions = Array.isArray(state?.thoughtPool?.obsessions) ? state.thoughtPool.obsessions : [];
  const signals = [...flash, ...obsessions].reduce((result, item) => {
    if (!DRIVE_KEYS.includes(item?.key)) return result;
    result[item.key] = Math.max(result[item.key] ?? 0, clamp(item.intensity));
    return result;
  }, {});
  const lines = includePrivateText
    ? [...flash.map((item) => ({ ...item, kind: 'flash' })), ...obsessions.map((item) => ({ ...item, kind: 'obsession' }))]
      .filter((item) => DRIVE_KEYS.includes(item?.key) && compact(item?.text))
      .sort((left, right) => clamp(right.intensity) - clamp(left.intensity))
      .reduce((result, item) => {
        if (result.some((existing) => existing.key === item.key)) return result;
        result.push({
          key: item.key,
          text: compact(item.text, 280),
          kind: item.kind,
          intensity: Number(clamp(item.intensity).toFixed(4)),
        });
        return result;
      }, [])
    : [];
  return {
    flashCount: flash.length,
    obsessionCount: obsessions.length,
    signals: Object.entries(signals).map(([key, intensity]) => ({
      key,
      intensity: Number(intensity.toFixed(4)),
    })),
    lines,
  };
}

function projectedDreams(state, includePrivateText, limit = 12) {
  const dreams = Array.isArray(state?.recentDreams) ? state.recentDreams : [];
  return dreams.slice(-Math.max(1, Math.min(30, Number(limit) || 12))).reverse().map((dream) => {
    const summary = compact(dream?.summary || dream?.awareness, 360) || null;
    const lucidityNumber = Number(dream?.lucidity);
    const lucidity = dream?.lucidity != null && Number.isFinite(lucidityNumber)
      ? Number(clamp(lucidityNumber).toFixed(4))
      : null;
    return {
      id: compact(dream?.id, 120) || null,
      createdAt: validDate(dream?.createdAt),
      source: compact(dream?.source, 60) || 'unknown',
      hasDream: Boolean(compact(dream?.dream)),
      hasResidue: Boolean(compact(dream?.residue)),
      hasSummary: Boolean(summary),
      hasAwareness: Boolean(compact(dream?.awareness)),
      lucidity,
      // 3.3：醒来心情公开（只是两个数），意象随正文挂私密门
      mood: dream?.mood && Number.isFinite(Number(dream.mood.valence)) ? { valence: Number(clamp(dream.mood.valence).toFixed(3)), arousal: Number(clamp(dream.mood.arousal).toFixed(3)) } : null,
      ...(includePrivateText ? {
        image: compact(dream?.image, 24) || null,
        dream: compact(dream?.dream, 4000) || null,
        summary,
        residue: compact(dream?.residue, 1200) || null,
        awareness: compact(dream?.awareness, 1200) || null,
      } : {}),
    };
  });
}

function activeSessionCount(state, now) {
  return Object.values(state?.sessionOverlays ?? {}).filter((session) => {
    const expiresAt = Date.parse(session?.expiresAt ?? '');
    return !Number.isFinite(expiresAt) || expiresAt > now.getTime();
  }).length;
}

function projectedPersonality(core = {}, config = {}) {
  const dimensions = Array.isArray(core?.dimensions) ? core.dimensions : [];
  const history = Array.isArray(core?.history) ? core.history : [];
  const includePrivateText = Boolean(config.dashboard?.includePrivateText);
  return {
    available: dimensions.length > 0,
    constellation: compact(config.personality?.zodiac, 40) || null,
    month: compact(core?.month ?? history.at(-1)?.month, 7) || null,
    updatedAt: validDate(core?.updatedAt),
    ...(includePrivateText && core?.periodSummary ? { periodSummary: compact(core.periodSummary, 1500) } : {}),
    // 行为锚点：label 是身份宣言可默认展示；description 更私密，挂 includePrivateText 门。
    anchors: (Array.isArray(core?.anchors) ? core.anchors : []).map((anchor) => ({
      key: compact(anchor?.key, 60),
      label: compact(anchor?.label, 40),
      addedAt: validDate(anchor?.addedAt),
      ...(includePrivateText ? { description: compact(anchor?.description, 300) } : {}),
    })).filter((anchor) => anchor.label),
    dimensions: dimensions.map((dimension) => ({
      key: compact(dimension?.key, 80),
      label: compact(dimension?.label, 80),
      score: Number.isFinite(Number(dimension?.score)) ? Number(dimension.score) : 70,
      delta: Number.isFinite(Number(dimension?.delta)) ? Number(dimension.delta) : 0,
      ...(includePrivateText ? { reason: compact(dimension?.reason, 1200) } : {}),
    })).filter((dimension) => dimension.key || dimension.label),
  };
}

export function buildDashboardSnapshot(state = {}, config = {}, now = new Date(), personalityCore = {}) {
  const generatedAt = new Date(now);
  const drives = projectedDrives(state, generatedAt);
  const lastPresenceAt = validDate(state.lastHeartbeatAt ?? state.lastConversationAt);
  const lastPresenceMs = Date.parse(lastPresenceAt ?? '');
  const idleMinutes = Number.isFinite(lastPresenceMs)
    ? Math.max(0, Math.floor((generatedAt.getTime() - lastPresenceMs) / 60_000))
    : null;
  const topDrives = [...drives]
    .sort((left, right) => right.value - left.value)
    .slice(0, 4);

  return {
    schemaVersion: 1,
    system: 'xinchao-dynamic-mind',
    generatedAt: generatedAt.toISOString(),
    revision: Number(state.revision ?? 0),
    identity: {
      agentName: compact(config.identity?.agentName, 80) || '心潮',
      recipient: compact(config.identity?.notificationRecipient, 80) || '你的人类',
    },
    runtime: {
      mode: config.shadowMode ? 'shadow' : 'active',
      consciousness: compact(state.consciousness, 30) || 'unknown',
      fatigue: Number(clamp(state.fatigue, 0, 0.3).toFixed(4)),
      lastConversationAt: validDate(state.lastConversationAt),
      lastHeartbeatAt: validDate(state.lastHeartbeatAt),
      lastSettledAt: validDate(state.lastSettledAt),
      idleMinutes,
      activeSessions: activeSessionCount(state, generatedAt),
    },
    drives,
    topDrives,
    // 情绪层（3.3）：此刻的心情，和驱力分开。成因是互动类型名，不含正文。
    // 10-03 第 8 步：花蕊——安全感（外圈）、自信（里圈）、心境（颜色）
    stamen: { security: Number(state.axes?.security ?? AXES.baseline.security), confidence: Number(state.axes?.confidence ?? AXES.baseline.confidence), mood: moodOf(state), baseline: AXES.baseline },
    emotion: {
      ...emotionSummary(state, generatedAt),
      journal: (Array.isArray(state.emotionJournal) ? state.emotionJournal : []).slice(-48),
      days: state.emotionDays && typeof state.emotionDays === 'object' ? state.emotionDays : {},
      // 10-03 潮汐带浮标：最近 24 小时有起因的情绪；原话只在开了私密文字时给
      marks: recentMarks(state, generatedAt, { includePrivateText: Boolean(config.dashboard?.includePrivateText) }),
    },
    // 10-03 矛盾：正在拧着的那一场（收掉的不给）
    mixed: state.selfSignals?.mixed && !state.selfSignals.mixed.capped ? { id: state.selfSignals.mixed.id, name: state.selfSignals.mixed.name, since: state.selfSignals.mixed.since } : null,
    personality: projectedPersonality(personalityCore, config),
    // 自我觉察（3.3）：候选与已确认，文本是关于 AI 自己的模式描述，不含对话正文。
    awareness: awarenessSummary(state),
    // 心潮自身信号（3.3）：他不在窗口时心潮记下并递出去的那几句。只有类型、时间和那一句，没有正文以外的东西。
    signals: (() => {
      const history = Array.isArray(state.selfSignals?.history) ? state.selfSignals.history : [];
      const recent = history.slice(-20).reverse().map((item) => ({ kind: compact(item?.kind, 40), subject: compact(item?.subject, 40), text: compact(item?.text, 80) || null, at: validDate(item?.at) }));
      const dayAgo = generatedAt.getTime() - 24 * 3_600_000;
      return { last24h: history.filter((item) => Date.parse(item?.at ?? '') >= dayAgo).length, recent };
    })(),
    thoughts: projectedThoughts(state, Boolean(config.dashboard?.includePrivateText)),
    dreams: projectedDreams(
      state,
      Boolean(config.dashboard?.includePrivateText),
      config.dashboard?.dreamLimit,
    ),
    deliveries: {
      recentNotifications: Array.isArray(state.recentBarkMessages) ? state.recentBarkMessages.length : 0,
      pendingAwareness: Boolean(state.pendingAwareness),
      nextDaytimeEmergenceAt: validDate(state.nextDaytimeEmergenceAt),
    },
    capabilities: {
      contextEnvelope: Boolean(config.context?.enabled),
      remoteMcp: Boolean(config.mcp?.enabled),
      oauth: Boolean(config.oauth?.enabled),
      externalMemoryRead: Boolean(config.ombre?.readEnabled),
      externalMemoryWrite: Boolean(config.ombre?.writeEnabled),
      notifications: Boolean(config.bark?.enabled),
      wakeBridgeProtocol: Boolean(config.bridge?.enabled),
      privateDreamText: Boolean(config.dashboard?.includePrivateText),
    },
    connections: buildConnectionDiagnostics(config),
  };
}

export function buildConnectionManifest(config = {}) {
  // Dashboard and MCP may share a host, but their settings and credentials are
  // independent. Never fall back from one base URL to the other: that hides
  // incomplete configuration and encourages users to paste the wrong address.
  const dashboardBaseUrl = String(config.dashboard?.publicBaseUrl || '').replace(/\/$/, '');
  const mcpBaseUrl = String(config.oauth?.publicBaseUrl || '').replace(/\/$/, '');
  return {
    schemaVersion: 1,
    system: 'xinchao-dynamic-mind',
    publicBaseUrl: dashboardBaseUrl || mcpBaseUrl || null,
    connections: buildConnectionDiagnostics(config),
    profiles: [
      {
        id: 'web-dashboard',
        audience: ['desktop-browser', 'mobile-browser', 'self-hosted-frontend'],
        enabled: Boolean(config.dashboard?.enabled && dashboardBaseUrl),
        auth: 'http-only-session-cookie',
        endpoint: dashboardBaseUrl ? `${dashboardBaseUrl}/dashboard/session` : null,
        note: '网页只提交一次 Dashboard 访问口令；服务密钥不会进入浏览器。',
      },
      {
        id: 'remote-mcp-oauth',
        audience: ['claude', 'chatgpt', 'gemini', 'oauth-capable-ai'],
        enabled: Boolean(config.mcp?.enabled && config.oauth?.enabled && mcpBaseUrl),
        auth: 'oauth-2.1-pkce',
        endpoint: mcpBaseUrl ? `${mcpBaseUrl}/mcp` : null,
        note: '优先用于支持远程 MCP 与 OAuth 的网页 AI。',
      },
      {
        id: 'remote-mcp-bearer',
        audience: ['claude-code', 'codex', 'ide', 'agent-runtime'],
        enabled: Boolean(config.mcp?.enabled && mcpBaseUrl),
        auth: 'bearer-token',
        endpoint: mcpBaseUrl ? `${mcpBaseUrl}/mcp` : null,
        note: 'Bearer 仅放在本地配置或服务器环境变量中。',
      },
      {
        id: 'http-api',
        audience: ['backend', 'cli', 'custom-integration'],
        enabled: true,
        auth: 'bearer-token',
        endpoint: dashboardBaseUrl ? `${dashboardBaseUrl}/v1` : '/v1',
        note: '适合后端代理和自动化；不应由浏览器直接保存 SERVICE_TOKEN。',
      },
      {
        id: 'runtime-bridge',
        audience: ['self-hosted-runtime', 'local-agent', 'custom-frontend-backend'],
        enabled: Boolean(config.bridge?.enabled),
        auth: 'dedicated-machine-bearer',
        endpoint: dashboardBaseUrl ? `${dashboardBaseUrl}/bridge/v1` : '/bridge/v1',
        note: '仅投递用户互动、便签和预约；机器 Token 只保存在 Bridge 本地环境。',
      },
    ],
    heartbeatProfiles: [
      { id: 'realtime', audience: 'large-context-agent', recommendation: 'message-hook' },
      { id: 'balanced', audience: 'standard-context-agent', recommendation: 'throttled-hook-or-breath' },
      { id: 'compat', audience: 'frontend-without-hooks', recommendation: 'breath-or-manual' },
    ],
    secrets: {
      included: false,
      note: '此清单永不返回 SERVICE_TOKEN、OAuth 令牌、Dashboard 访问口令或 Bridge 机器 Token。',
    },
  };
}
