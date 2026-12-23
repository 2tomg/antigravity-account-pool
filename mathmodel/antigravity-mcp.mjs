#!/usr/bin/env node
/**
 * Compliant MCP subagent wrapper for unmodified official Antigravity CLI (`agy`).
 *
 * Exposes:
 *   - antigravity_status   : inspect agy CLI installation, ACP command, and :24088 network proxy
 *   - antigravity_subagent : invoke `agy -p --output-format json` in headless subagent mode
 *
 * Supports both newline-delimited JSON-RPC (MCP 2024-11-05 stdio) and
 * Content-Length framed JSON-RPC messages with zero external dependencies.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  findAgyCli,
  probeLocalAppProxy,
  buildAgyEnv,
  listAgyModels,
  getAgyUsage,
  getAgyCliInfo,
  OFFICIAL_CLI_INSTALL_URL,
} from '../sidecars/pool/lib/agy-cli.mjs';

const APP_PROXY_PORT = Number(process.env.ANTIGRAVITY_POOL_APP_PROXY_PORT || '24088');
const OFFICIAL_TERMS_URL = 'https://antigravity.google/terms/';
const OFFICIAL_APPEAL_URL = 'https://forms.gle/hGzM9MEUv2azZsrb9';

export { findAgyCli };

async function getAgyStatus() {
  const info = await getAgyCliInfo({ checkProxy: true });
  return {
    complianceMode: 'compliant',
    agyInstalled: info.installed,
    agyPath: info.path,
    agyVersion: info.version,
    acpCommand: info.acpCommand,
    headlessCommand: 'agy -p --output-format json',
    installUrl: OFFICIAL_CLI_INSTALL_URL,
    networkProxyUrl: info.proxy?.url ?? `http://127.0.0.1:${APP_PROXY_PORT}`,
    networkProxyHealthy: Boolean(info.proxy?.healthy),
    networkProxyNode: info.proxy?.proxyName ?? null,
    termsUrl: OFFICIAL_TERMS_URL,
    appealUrl: OFFICIAL_APPEAL_URL,
  };
}

function runSubagent({ prompt, model = null, effort = null, mode = null, cwd = null, timeoutSec = 180 }) {
  return new Promise(async (resolve) => {
    const agyPath = findAgyCli();
    if (!agyPath) {
      resolve({
        isError: true,
        content: [{
          type: 'text',
          text: JSON.stringify({
            ok: false,
            error: 'Official Antigravity CLI (agy) is not installed on this machine.',
            installUrl: OFFICIAL_CLI_INSTALL_URL,
            hint: 'Install official agy CLI and sign in via `agy auth login` (or Antigravity IDE), then invoke antigravity_subagent again.',
          }, null, 2),
        }],
      });
      return;
    }

    const proxy = await probeLocalAppProxy(APP_PROXY_PORT);
    const env = buildAgyEnv({ proxyUrl: proxy.healthy ? proxy.url : null });

    const args = ['-p', String(prompt), '--output-format', 'json'];
    if (model && String(model).trim()) {
      args.push('--model', String(model).trim());
    }
    if (effort && ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(effort).trim().toLowerCase())) {
      args.push('--effort', String(effort).trim().toLowerCase());
    }
    if (mode && ['accept-edits', 'auto', 'plan'].includes(String(mode).trim().toLowerCase())) {
      args.push('--mode', String(mode).trim().toLowerCase());
    }

    const workDir = cwd && existsSync(String(cwd)) ? String(cwd) : process.cwd();
    const timeoutMs = Math.max(5, Math.min(600, Number(timeoutSec) || 180)) * 1000;

    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(agyPath, args, {
      cwd: workDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({
        isError: true,
        content: [{
          type: 'text',
          text: `antigravity_subagent timed out after ${Math.round(timeoutMs / 1000)}s.\n${stderr || stdout}`.trim(),
        }],
      });
    }, timeoutMs);

    child.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        isError: true,
        content: [{ type: 'text', text: `Failed to spawn agy CLI: ${err.message}` }],
      });
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const outText = stdout.trim();
      const errText = stderr.trim();
      const combined = outText || errText || `agy exited with code ${code}`;
      resolve({
        isError: code !== 0,
        content: [{ type: 'text', text: combined }],
      });
    });
  });
}

const TOOLS = [
  {
    name: 'antigravity_status',
    description: 'Inspect official unmodified Antigravity CLI (agy) installation, ACP readiness, local network proxy (:24088), and ToS compliance status.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'antigravity_models',
    description: 'List available models and current account quota buckets directly from the official Antigravity CLI (agy models / agy usage).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'antigravity_subagent',
    description: 'Run a compliant headless subagent task using the official unmodified Antigravity CLI (agy -p --output-format json).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Task prompt to send to the Antigravity CLI subagent.',
        },
        model: {
          type: 'string',
          description: 'Optional model ID accepted by agy CLI (e.g. gemini-4-neon-xhigh, claude-opus-5-5-high).',
        },
        effort: {
          type: 'string',
          enum: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
          description: 'Optional reasoning effort override.',
        },
        mode: {
          type: 'string',
          enum: ['accept-edits', 'auto', 'plan'],
          description: 'Optional approval/execution mode for the headless turn.',
        },
        cwd: {
          type: 'string',
          description: 'Optional working directory path.',
        },
        timeoutSec: {
          type: 'integer',
          minimum: 5,
          maximum: 600,
          description: 'Timeout in seconds (default 180).',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
];

async function handleJsonRpc(msg, sendFn) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;
  const reply = (result) => {
    if (hasId) sendFn({ jsonrpc: '2.0', id, result });
  };
  const replyErr = (code, message) => {
    if (hasId) sendFn({ jsonrpc: '2.0', id, error: { code, message } });
  };

  if (method === 'initialize') {
    reply({
      protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'antigravity-cli', version: '1.0.0' },
    });
    return;
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') {
    reply({});
    return;
  }
  if (method === 'tools/list') {
    reply({ tools: TOOLS });
    return;
  }
  if (method === 'tools/call') {
    const name = String(params?.name || '');
    const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    if (name === 'antigravity_status') {
      const st = await getAgyStatus();
      reply({ content: [{ type: 'text', text: JSON.stringify(st, null, 2) }] });
      return;
    }
    if (name === 'antigravity_models') {
      const [modelsRes, usageRes] = await Promise.all([listAgyModels(), getAgyUsage()]);
      reply({ content: [{ type: 'text', text: JSON.stringify({ models: modelsRes, usage: usageRes }, null, 2) }] });
      return;
    }
    if (name === 'antigravity_subagent') {
      const prompt = typeof toolArgs.prompt === 'string' ? toolArgs.prompt.trim() : '';
      if (!prompt) {
        reply({ isError: true, content: [{ type: 'text', text: 'argument "prompt" is required' }] });
        return;
      }
      const res = await runSubagent({
        prompt,
        model: toolArgs.model ?? null,
        effort: toolArgs.effort ?? null,
        mode: toolArgs.mode ?? null,
        cwd: toolArgs.cwd ?? null,
        timeoutSec: toolArgs.timeoutSec ?? 180,
      });
      reply(res);
      return;
    }
    replyErr(-32601, `Unknown tool: ${name}`);
    return;
  }

  if (hasId) replyErr(-32601, `Method not found: ${method}`);
}

function startStdioServer() {
  let buf = Buffer.alloc(0);
  let frameMode = 'auto'; // 'auto' | 'lsp' | 'line'

  const sendMessage = (obj) => {
    const json = JSON.stringify(obj);
    if (frameMode === 'lsp') {
      const body = Buffer.from(json, 'utf8');
      process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
      process.stdout.write(body);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const drain = () => {
    while (buf.length > 0) {
      if (frameMode === 'auto') {
        const preview = buf.subarray(0, Math.min(buf.length, 64)).toString('utf8').trimStart();
        if (/^Content-Length:/i.test(preview)) frameMode = 'lsp';
        else if (preview.startsWith('{')) frameMode = 'line';
      }

      if (frameMode === 'lsp') {
        const headerEnd = buf.indexOf('\r\n\r\n');
        const altEnd = headerEnd >= 0 ? -1 : buf.indexOf('\n\n');
        const sepIdx = headerEnd >= 0 ? headerEnd : altEnd;
        const sepLen = headerEnd >= 0 ? 4 : 2;
        if (sepIdx < 0) break;
        const hdrStr = buf.subarray(0, sepIdx).toString('utf8');
        const lenMatch = hdrStr.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          buf = buf.subarray(sepIdx + sepLen);
          continue;
        }
        const len = Number(lenMatch[1]);
        const msgStart = sepIdx + sepLen;
        if (buf.length < msgStart + len) break;
        const bodyStr = buf.subarray(msgStart, msgStart + len).toString('utf8');
        buf = buf.subarray(msgStart + len);
        try {
          handleJsonRpc(JSON.parse(bodyStr), sendMessage).catch(() => {});
        } catch { /* ignore malformed JSON */ }
      } else {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.subarray(0, nl).toString('utf8').trim();
        buf = buf.subarray(nl + 1);
        if (!line) continue;
        try {
          handleJsonRpc(JSON.parse(line), sendMessage).catch(() => {});
        } catch { /* ignore malformed JSON */ }
      }
    }
  };

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    drain();
  });
  process.stdin.on('end', () => process.exit(0));
}

const isEntrypoint = process.argv[1] && /antigravity-mcp\.mjs$/.test(process.argv[1]);
if (isEntrypoint) {
  startStdioServer();
}
