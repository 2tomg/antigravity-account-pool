/**
 * Account health: is this account usable right now, and if not why?
 *
 * Reads expiry from account.tokenMeta (plaintext non-sensitive metadata) or
 * supplied __token so state snapshots never require DPAPI decryption.
 */

export const NEEDS_REAUTH = 'revoked';

const LOW_PCT = 25;
const EXHAUSTED_PCT = 3;

const FATAL_REFRESH_ERRORS = new Set([
  'invalid_grant',
  'unauthorized_client',
  'invalid_client',
]);

export function isFatalRefreshError(error) {
  const e = String(error || '').toLowerCase();
  if (!e) return false;
  for (const f of FATAL_REFRESH_ERRORS) if (e.includes(f)) return true;
  return /revoked|expired or revoked|token has been revoked/.test(e);
}

export function accountHealth(account, { now = Date.now(), lowPct = LOW_PCT } = {}) {
  const q = account?.quota || {};
  const token = account?.__token || null;

  if (account?.disabled) {
    const isAuto = account.disabledSource === 'auto'
      || (Boolean(account.disabledReason) && account.disabledReason !== '手动停用');
    const dead = Boolean(q.needsReauth || isFatalRefreshError(q.error) || isFatalRefreshError(q.refreshError));
    return {
      state: 'disabled',
      label: '已停用',
      detail: dead
        ? '授权已失效，需重新登录'
        : (isAuto
          ? `${account.disabledReason || '临时停用'}（恢复可用后将自动启用）`
          : (account.disabledReason || '手动停用')),
      needsReauth: dead,
      severity: dead ? 3 : 0,
    };
  }

  if (q.needsReauth || isFatalRefreshError(q.error) || isFatalRefreshError(q.refreshError)) {
    return {
      state: NEEDS_REAUTH,
      label: '需重新授权',
      detail: q.error || 'refresh token 已被撤销或失效',
      needsReauth: true,
      severity: 3,
    };
  }

  if (q.forbidden) {
    return {
      state: 'forbidden',
      label: '请求受限',
      detail: q.error || '上游返回 403',
      needsReauth: false,
      severity: 2,
    };
  }

  if ((q.tosStrikes ?? 0) > 0) {
    return {
      state: 'tos-warn',
      label: '服务受限',
      detail: `上游返回 TOS 403 拒绝（已触发 ${q.tosStrikes}/5 次，中继将自动绕行）`,
      needsReauth: false,
      severity: 2,
    };
  }

  const expirySec = account?.tokenMeta?.expiryTimestamp ?? token?.expiry_timestamp ?? null;
  const hasRefresh = account?.tokenMeta?.hasRefresh ?? Boolean(token?.refresh_token);
  if (expirySec && !hasRefresh) {
    const expMs = Number(expirySec) * 1000;
    const fetchedAt = q.fetchedAt ? Date.parse(q.fetchedAt) : 0;
    if (expMs < now && (!fetchedAt || fetchedAt < expMs)) {
      return {
        state: 'expired',
        label: '访问令牌过期',
        detail: '缺少刷新令牌，需重新授权',
        needsReauth: true,
        severity: 3,
      };
    }
  }

  if (q.network) {
    return {
      state: 'network',
      label: '网络不可达',
      detail: '显示的是上次成功值',
      needsReauth: false,
      severity: 1,
    };
  }

  if (q.error && (q.headroomPct === null || q.headroomPct === undefined)) {
    return {
      state: 'unknown',
      label: '状态未知',
      detail: String(q.error).slice(0, 80),
      needsReauth: false,
      severity: 1,
    };
  }

  const pct = q.headroomPct;
  if (pct === null || pct === undefined) {
    return {
      state: 'unknown',
      label: '尚未检测',
      detail: '等待首次额度查询',
      needsReauth: false,
      severity: 0,
    };
  }

  if (pct <= EXHAUSTED_PCT) {
    return {
      state: 'exhausted',
      label: '额度耗尽',
      detail: bindingLabel(q.binding),
      needsReauth: false,
      severity: 2,
    };
  }

  if (pct <= lowPct) {
    return {
      state: 'low',
      label: '额度偏低',
      detail: bindingLabel(q.binding),
      needsReauth: false,
      severity: 1,
    };
  }

  return {
    state: 'ready',
    label: '可用',
    detail: bindingLabel(q.binding),
    needsReauth: false,
    severity: 0,
  };
}

function bindingLabel(binding) {
  if (binding === 'gemini-5h') return '受限：5 小时';
  if (binding === 'gemini-weekly') return '受限：周额度';
  if (binding === 'model-fallback') return '受限：模型级';
  return '';
}

export function recordAvailability(history, accountId, health, { now = Date.now() } = {}) {
  const entry = history.availability?.[accountId] || {
    checks: 0,
    ok: 0,
    failStreak: 0,
    lastState: null,
    lastOkAt: null,
    lastFailAt: null,
    transitions: [],
  };

  entry.checks++;
  const ok = health.severity <= 1 && health.state !== 'network';
  if (ok) {
    entry.ok++;
    entry.lastOkAt = new Date(now).toISOString();
    entry.failStreak = 0;
  } else {
    entry.failStreak++;
    entry.lastFailAt = new Date(now).toISOString();
  }

  if (entry.lastState !== health.state) {
    entry.transitions.push({ at: new Date(now).toISOString(), from: entry.lastState, to: health.state });
    if (entry.transitions.length > 20) entry.transitions.splice(0, entry.transitions.length - 20);
  }
  entry.lastState = health.state;
  entry.uptimePct = entry.checks ? Math.round((entry.ok / entry.checks) * 100) : null;

  if (!history.availability) history.availability = {};
  history.availability[accountId] = entry;
  return entry;
}

export function availabilityFor(history, accountId) {
  return history?.availability?.[accountId] ?? null;
}
