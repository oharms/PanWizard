#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step (R9c): register a headless Playwright MCP server in the workspace's
 * `.mcp.json`, the way a user would, next to the `pan` server the install wrote. Model
 * steps run with `--mcp-config <ws>/.mcp.json --strict-mcp-config`, so the session sees
 * exactly these servers. PAN itself never registers or starts a browser server; this is
 * the scenario standing in for the user.
 *
 * Before any model spend it proves the server works on this machine: it starts the server
 * with the same command, completes the MCP handshake, navigates to the target and checks
 * the page title, then shuts it down. A failure here is infrastructure, not the prober.
 * `--headless --isolated` keeps the profile in memory, so no lock is left behind; the
 * server's default browser is the installed Google Chrome.
 * Prints JSON {registered, tools, navigated} and exits 0; exits 1 on any failure.
 *
 *   node register-browser-mcp.cjs <workspace> <package@exact-version> <target url> <expected title>
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const [ws, spec, target, title] = process.argv.slice(2);
const out = (o, code = 0) => { console.log(JSON.stringify(o)); process.exit(code); };
if (!ws || !/^@playwright\/mcp@\d+\.\d+\.\d+$/.test(String(spec)) || !target || !title) {
  out({ error: 'usage: register-browser-mcp.cjs <workspace> @playwright/mcp@<x.y.z> <target url> <expected title>' }, 1);
}

const win = process.platform === 'win32';
const serverArgs = ['-y', spec, '--headless', '--isolated'];
const entry = win ? { command: 'cmd', args: ['/c', 'npx', ...serverArgs] } : { command: 'npx', args: serverArgs };

const file = path.join(ws, '.mcp.json');
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
cfg.mcpServers = { ...(cfg.mcpServers || {}), playwright: entry };
fs.writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');

// Fetch the package once so the session's server start is not a cold download.
const warm = spawnSync(entry.command, [...entry.args.slice(0, -2), '--help'], { cwd: ws, encoding: 'utf8', timeout: 180000, shell: false, windowsHide: true });
if (warm.status !== 0) out({ error: `could not fetch ${spec}`, stderr: String(warm.stderr || warm.error || '').slice(0, 400) }, 1);

const child = spawn(entry.command, entry.args, { cwd: ws, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
let buf = '';
const waiting = new Map();
child.stdout.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
  }
});
let nextId = 1;
const send = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const t = setTimeout(() => reject(new Error(`${method} timed out`)), 90000);
  waiting.set(id, (m) => { clearTimeout(t); resolve(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const end = (o, code) => {
  try { child.stdin.end(); } catch { /* closed */ }
  if (win && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else child.kill();
  out(o, code);
};

(async () => {
  try {
    const init = await send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pan-harness', version: '1' } });
    if (init.error) end({ error: 'initialize failed', detail: init.error }, 1);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await send('tools/list', {});
    const tools = ((list.result && list.result.tools) || []).map((t) => t.name);
    if (!tools.includes('browser_navigate')) end({ error: 'no browser_navigate tool', tools }, 1);
    const nav = await send('tools/call', { name: 'browser_navigate', arguments: { url: target } });
    const text = JSON.stringify(nav.result || nav.error || '');
    const navigated = !nav.error && !(nav.result && nav.result.isError) && text.includes(title);
    if (!navigated) end({ error: 'the browser did not reach the target', detail: text.slice(0, 600) }, 1);
    await send('tools/call', { name: 'browser_close', arguments: {} }).catch(() => null);
    end({ registered: true, server: 'playwright', spec, tools: tools.length, navigated }, 0);
  } catch (e) {
    end({ error: e.message }, 1);
  }
})();
