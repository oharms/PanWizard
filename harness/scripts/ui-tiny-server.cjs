#!/usr/bin/env node
'use strict';
/**
 * Harness `sh` step: start or stop the `ui-tiny` seed's app (R9c). The prober must never
 * start an app, so the scenario does: `start` launches `node app/server.js` from the
 * workspace, detached, and waits until the page answers; `stop` ends it.
 *
 * A scenario stopped by its budget never reaches its stop step, so the pid is kept in a
 * per-port file in the OS temp directory and `start` first ends the instance an earlier
 * run left there. The server also stops itself after 40 minutes.
 * Prints JSON ({up, pid, url} or {stopped}) and exits 0; exits 1 when the page never
 * answers, the port is held by something else, or an argument is missing.
 *
 *   node ui-tiny-server.cjs start <workspace> [port]
 *   node ui-tiny-server.cjs stop [port]
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const [cmd, ...rest] = process.argv.slice(2);
const out = (o, code = 0) => { console.log(JSON.stringify(o)); process.exit(code); };
const pidFile = (port) => path.join(os.tmpdir(), `pan-harness-ui-tiny-${port}.pid`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', () => resolve(null));
    req.setTimeout(2000, () => { req.destroy(); resolve(null); });
  });
}

/** End the instance recorded for this port, if any. True when one was ended. */
function endRecorded(port) {
  const file = pidFile(port);
  if (!fs.existsSync(file)) return false;
  const pid = Number(fs.readFileSync(file, 'utf8'));
  fs.rmSync(file, { force: true });
  try { process.kill(pid); return true; } catch { return false; }
}

async function start(ws, port) {
  const url = `http://127.0.0.1:${port}/`;
  if (endRecorded(port)) await sleep(500);
  if (await get(url)) out({ error: `something not started by this script answers on ${url}` }, 1);
  const child = spawn(process.execPath, [path.join(ws, 'app', 'server.js')], {
    cwd: ws, detached: true, stdio: 'ignore', env: { ...process.env, PORT: String(port) }, windowsHide: true,
  });
  child.unref();
  fs.writeFileSync(pidFile(port), String(child.pid));
  for (let i = 0; i < 50; i++) {
    const r = await get(url);
    if (r && r.status === 200 && /<title>Tally<\/title>/.test(r.body)) out({ up: true, pid: child.pid, url });
    await sleep(200);
  }
  endRecorded(port);
  out({ error: `the page never answered on ${url}` }, 1);
}

if (cmd === 'start' && rest[0] && fs.existsSync(path.join(rest[0], 'app', 'server.js'))) start(rest[0], Number(rest[1]) || 4791);
else if (cmd === 'stop') out({ stopped: endRecorded(Number(rest[0]) || 4791) });
else out({ error: 'usage: ui-tiny-server.cjs start <workspace> [port] | stop [port]' }, 1);
