/**
 * Session continuity across an account switch.
 *
 * The problem: switching accounts means restarting the language server
 * (`software`/`restart` levels), and the agent loop that is mid-task lives
 * inside that process. A restart therefore interrupts whatever was running.
 *
 * The fix: before switching, record which conversation was busy and what the
 * last user turn was. After the new server is up and reports the new account,
 * push that turn back in with `SendUserCascadeMessage`, which carries a
 * `continue_execution` flag — the cascade resumes from where it stopped
 * instead of starting over.
 *
 * Everything here is best-effort: if the conversation cannot be identified or
 * resumed, we report exactly that and let the normal UI error stand. Silently
 * pretending a resume happened would be worse than admitting it did not.
 */

import { existsSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { rpc, getLiveEndpoint, getUserStatus } from './ls.mjs';

/** Terminal / idle states that mean "nothing to resume". */
const BUSY_STATUSES = /RUNNING|GENERATING|WAITING|EXECUTING|THINKING|IN_PROGRESS/i;

function logf(fn, msg) {
  if (typeof fn === 'function') fn(msg);
}

/**
 * List cascade trajectories and return the most recently active ones.
 *
 * Returns [{ cascadeId, title, status, lastModified, busy }] newest first.
 */
export async function listTrajectories(ep = null) {
  const e = ep || (await getLiveEndpoint());
  if (!e) return { ok: false, error: 'no live language server', trajectories: [] };

  const r = await rpc(e, 'GetAllCascadeTrajectories', { excludeSubtrajectories: true }, 15000);
  if (!r.ok) {
    return { ok: false, error: r.error || `http ${r.status}`, trajectories: [] };
  }

  const map = r.data?.trajectorySummaries ?? r.data?.trajectory_summaries ?? {};
  const out = [];
  for (const [cascadeId, s] of Object.entries(map)) {
    out.push({
      cascadeId,
      title: s?.title ?? s?.summary ?? null,
      status: s?.status ?? null,
      busy: BUSY_STATUSES.test(String(s?.status ?? '')),
      lastModified: s?.lastModifiedTime ?? s?.last_modified_time ?? null,
      stepCount: s?.stepCount ?? s?.step_count ?? null,
    });
  }
  out.sort((a, b) => String(b.lastModified ?? '').localeCompare(String(a.lastModified ?? '')));
  return { ok: true, trajectories: out, raw: r.data };
}

/**
 * Pull the last user turn out of a conversation's own transcript.
 *
 * The transcript is the authoritative record of what the user actually asked,
 * and it lives on disk (`.gemini/antigravity/brain/<id>/.system_generated/`),
 * so it survives a language-server restart. Reading it before the switch means
 * the resume replays the real prompt instead of a placeholder.
 *
 * Returns { text, source } or null.
 */
export function lastUserTurnFromTranscript(cascadeId) {
  if (!cascadeId) return null;

  const roots = [join(homedir(), '.gemini', 'antigravity', 'brain')];
  for (const root of roots) {
    const dir = join(root, cascadeId, '.system_generated', 'logs');
    for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      const text = readLastUserTurn(file);
      if (text) return { text, source: name, file };
    }
  }
  return null;
}

/**
 * Strip Antigravity's prompt envelope.
 *
 * The transcript stores the fully-decorated prompt, e.g.
 *
 *   <USER_REQUEST>
 *   继续
 *   </USER_REQUEST>
 *   <ADDITIONAL_METADATA>
 *   The current local time is: ...
 *   </ADDITIONAL_METADATA>
 *
 * Replaying that verbatim would re-inject stale metadata (a wrong clock, for
 * one). Keep only the inner request.
 */
export function cleanUserTurn(text) {
  if (typeof text !== 'string') return '';
  let s = text;

  const req = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (req) s = req[1];

  // Drop any remaining metadata blocks.
  s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  // And the common standalone clock line.
  s = s.replace(/^\s*The current local time is:.*$/gim, '');

  return s.trim();
}

/** Read the tail of a JSONL transcript and return the newest USER_INPUT text. */
function readLastUserTurn(file) {
  let raw;
  try {
    const st = statSync(file);
    // Only the tail matters; transcripts can be tens of MB.
    const start = Math.max(0, st.size - 512 * 1024);
    const fd = openSync(file, 'r');
    try {
      const len = st.size - start;
      const buf = Buffer.allocUnsafe(len);
      readSync(fd, buf, 0, len, start);
      raw = buf.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }

  const lines = raw.split('\n');
  // A partial first line is likely cut by the tail offset.
  if (lines.length > 1) lines.shift();

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const type = rec.type ?? rec.stepType ?? '';
    if (!/USER_INPUT/i.test(String(type))) continue;

    // Ignore our own resume nudge, otherwise repeated switches would replay
    // "继续刚才未完成的任务" back at the model forever.
    const rawText = extractText(rec);
    if (rawText && isResumeNudge(rawText)) continue;

    const cleaned = cleanUserTurn(rawText);
    if (cleaned) return cleaned;
  }
  return null;
}

/** Text we ourselves inject on resume; must never be captured as a user turn. */
const RESUME_NUDGE = '继续刚才未完成的任务';
function isResumeNudge(text) {
  const t = cleanUserTurn(text);
  return t === RESUME_NUDGE || t === '';
}

/** Dig the human-readable text out of a step record. */
function extractText(rec) {
  const direct = rec.content ?? rec.text ?? rec.userInput ?? rec.user_input;
  if (typeof direct === 'string' && direct.trim()) return direct;
  if (Array.isArray(direct)) {
    const joined = direct
      .map((p) => (typeof p === 'string' ? p : p?.text ?? ''))
      .join('\n')
      .trim();
    if (joined) return joined;
  }
  // Some records nest it under a step wrapper.
  for (const key of ['step', 'userInputStep', 'user_input_step', 'metadata']) {
    const v = rec[key];
    if (v && typeof v === 'object') {
      const nested = extractText(v);
      if (nested) return nested;
    }
  }
  return null;
}

/**
 * Capture what to resume, before the switch tears the server down.
 *
 * `preferredCascadeId` wins when the caller already knows which conversation
 * is active (the hooks do not currently pass one, so we infer).
 *
 * The returned snapshot is plain JSON and safe to persist or pass around.
 */
export async function captureSession({ preferredCascadeId = null, lastUserInput = null } = {}, log = null) {
  const ep = await getLiveEndpoint();
  if (!ep) return { ok: false, error: 'no live language server' };

  let target = null;
  let source = 'none';

  if (preferredCascadeId) {
    target = { cascadeId: preferredCascadeId };
    source = 'caller';
  } else {
    const list = await listTrajectories(ep);
    if (!list.ok) return { ok: false, error: list.error };

    // Prefer a busy conversation: that is the one a restart would hurt.
    const busy = list.trajectories.filter((t) => t.busy);
    if (busy.length) {
      target = busy[0];
      source = 'busy';
    } else if (list.trajectories.length) {
      target = list.trajectories[0];
      source = 'most-recent';
    }
  }

  if (!target?.cascadeId) {
    return { ok: false, error: 'no conversation found', source };
  }

  const meta = await rpc(ep, 'GetConversationMetadata', { conversationId: target.cascadeId }, 15000);
  const metadata = meta.ok ? (meta.data?.metadata ?? meta.data ?? null) : null;
  const summarized = metadata ? summarizeMetadata(metadata) : null;

  // The real prompt to replay. Priority:
  //   1. the hook's lastUserInput — that is the turn actually in flight, the
  //      one a restart interrupts
  //   2. the on-disk transcript — survives restarts, but during a mid-response
  //      interruption it still holds the *previous* turn
  //   3. metadata.lastUserInput — often truncated to a title
  const fromTranscript = lastUserTurnFromTranscript(target.cascadeId);
  const fromHook = lastUserInput ? cleanUserTurn(lastUserInput) : null;

  const promptText = fromHook || fromTranscript?.text || summarized?.lastUserInput || null;
  const promptSource = fromHook ? 'hook' : fromTranscript?.source ?? (summarized?.lastUserInput ? 'metadata' : null);

  const snapshot = {
    ok: true,
    source,
    cascadeId: target.cascadeId,
    title: target.title ?? null,
    status: target.status ?? null,
    busy: Boolean(target.busy),
    capturedAt: new Date().toISOString(),
    stepCount: target.stepCount ?? null,
    metadata: summarized,
    messageText: promptText,
    messageSource: promptSource,
    resumeAttempted: false,
    resumeOk: null,
    resumeError: null,
  };

  logf(log, `captured session ${snapshot.cascadeId.slice(0, 8)} (${source}, busy=${snapshot.busy}, `
    + `prompt=${snapshot.messageText ? `${snapshot.messageText.length} chars from ${snapshot.messageSource}` : 'none'})`);
  return snapshot;
}

/** Trim a trajectory metadata blob down to the fields worth keeping. */
function summarizeMetadata(m) {
  return {
    trajectoryId: m.trajectoryId ?? m.trajectory_id ?? null,
    numSteps: m.numSteps ?? m.num_steps ?? null,
    title: m.title ?? null,
    lastUserInput: m.lastUserInput ?? m.last_user_input ?? null,
  };
}

/**
 * Resume a captured session on the (new) live server.
 *
 * `messageText` is the turn to replay. When the caller does not supply one we
 * fall back to the last user input recorded in the trajectory metadata, and if
 * even that is missing we send a minimal continuation instruction — the
 * cascade keeps its own step history, so a short nudge is enough.
 */
export async function resumeSession(snapshot, {
  messageText = null,
  continueExecution = true,
  timeoutMs = 30000,
} = {}, log = null) {
  if (!snapshot?.cascadeId) {
    return { ok: false, error: 'no snapshot to resume' };
  }

  // Wait for the replacement server to come up.
  const deadline = Date.now() + timeoutMs;
  let ep = null;
  while (Date.now() < deadline) {
    ep = await getLiveEndpoint({ force: true });
    if (ep) break;
    await new Promise((r) => setTimeout(r, 1200));
  }
  if (!ep) {
    snapshot.resumeAttempted = true;
    snapshot.resumeOk = false;
    snapshot.resumeError = 'language server did not come back';
    logf(log, 'resume failed: server did not come back');
    return { ok: false, error: snapshot.resumeError };
  }

  // The conversation must exist on the new server before we can post into it.
  const meta = await rpc(ep, 'GetConversationMetadata', { conversationId: snapshot.cascadeId }, 15000);
  if (!meta.ok) {
    snapshot.resumeAttempted = true;
    snapshot.resumeOk = false;
    snapshot.resumeError = `conversation not readable after restart (${meta.status || meta.error})`;
    logf(log, `resume failed: ${snapshot.resumeError}`);
    return { ok: false, error: snapshot.resumeError };
  }

  const text = messageText
    || snapshot.messageText
    || snapshot.metadata?.lastUserInput
    || '继续刚才未完成的任务';

  snapshot.resumeAttempted = true;
  snapshot.messageText = text;

  const body = {
    cascadeId: snapshot.cascadeId,
    messageText: text,
    continueExecution,
  };

  let res = await rpc(ep, 'SendUserCascadeMessage', body, 25000);

  // Some builds reject `continueExecution` on a fresh server; retry without it
  // rather than losing the resume entirely.
  if (!res.ok && res.status >= 400 && res.status < 500) {
    logf(log, `SendUserCascadeMessage rejected (${res.status}); retrying without continueExecution`);
    const body2 = { cascadeId: snapshot.cascadeId, messageText: text };
    res = await rpc(ep, 'SendUserCascadeMessage', body2, 25000);
  }

  snapshot.resumeOk = res.ok;
  snapshot.resumeError = res.ok ? null : (res.error || `http ${res.status}`);
  logf(log, res.ok
    ? `resumed session ${snapshot.cascadeId.slice(0, 8)} with ${text.length} chars`
    : `resume failed: ${snapshot.resumeError}`);

  return { ok: res.ok, error: snapshot.resumeError, sentText: text, raw: res.data };
}

/** True when any conversation is currently mid-run. */
export async function anyConversationBusy(ep = null) {
  const list = await listTrajectories(ep);
  if (!list.ok) return { ok: false, busy: false, error: list.error };
  const busy = list.trajectories.filter((t) => t.busy);
  return {
    ok: true,
    busy: busy.length > 0,
    count: busy.length,
    ids: busy.map((t) => t.cascadeId),
    titles: busy.map((t) => t.title).filter(Boolean),
  };
}

/**
 * Wait until no conversation is running, so a restart does not cut a turn in
 * half. Returns as soon as the pool goes idle, or when `maxWaitMs` elapses.
 *
 * `soft`/`restart` kill the agent loop, so switching while a turn is in flight
 * would force a resume — which works, but replaying a turn is lossier than
 * never interrupting it. Waiting is the better default when the account still
 * has enough headroom to finish the current step; the caller decides by
 * choosing the timeout.
 */
export async function waitForIdle({ maxWaitMs = 120000, pollMs = 2500 } = {}, log = null) {
  const deadline = Date.now() + maxWaitMs;
  let lastCount = null;

  while (Date.now() < deadline) {
    const s = await anyConversationBusy();
    if (s.ok && !s.busy) return { ok: true, idle: true, waitedMs: maxWaitMs - (deadline - Date.now()) };
    if (s.ok && s.busy) {
      if (s.count !== lastCount) {
        logf(log, `waiting for ${s.count} running conversation(s) to finish`);
        lastCount = s.count;
      }
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  const s = await anyConversationBusy();
  return {
    ok: true,
    idle: !s.busy,
    timedOut: Boolean(s.busy),
    waitedMs: maxWaitMs,
    stillBusy: s.ids ?? [],
  };
}

/**
 * End-to-end helper used by the switch path: capture, switch, resume.
 *
 * `doSwitch` is called between the two steps and must return a result with
 * `.ok`. The snapshot is returned either way so the caller can record it.
 */
export async function withSessionContinuity({ preferredCascadeId = null, messageText = null } = {}, doSwitch, log = null) {
  const snapshot = await captureSession({ preferredCascadeId }, log);

  // A capture failure must not block the switch: losing the resume is bad,
  // but refusing to switch when the account is exhausted is worse.
  const switchResult = await doSwitch();

  if (!switchResult?.ok) {
    return { switchResult, snapshot, resume: null };
  }

  if (!snapshot?.ok) {
    logf(log, `switch succeeded but nothing to resume: ${snapshot?.error ?? 'unknown'}`);
    return { switchResult, snapshot, resume: { ok: false, error: snapshot?.error ?? 'no snapshot' } };
  }

  const resume = await resumeSession(snapshot, { messageText }, log);
  return { switchResult, snapshot, resume };
}

/** Summarize a snapshot for logs and the panel, with no content leakage. */
export function describeSnapshot(snapshot) {
  if (!snapshot) return null;
  return {
    cascadeId: snapshot.cascadeId,
    title: snapshot.title,
    source: snapshot.source,
    busy: snapshot.busy,
    capturedAt: snapshot.capturedAt,
    resumeAttempted: Boolean(snapshot.resumeAttempted),
    resumeOk: snapshot.resumeOk,
    resumeError: snapshot.resumeError ?? null,
    sentChars: snapshot.messageText ? snapshot.messageText.length : 0,
  };
}
