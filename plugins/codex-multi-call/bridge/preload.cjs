'use strict';
/*
 * Codex Desktop app-server bridge (preload).
 *
 * Loaded by app-server-host.js (inside the Electron utility process that owns
 * the one real `codex app-server` child).  It keeps the Electron <-> app-server
 * stdio pipe intact and exposes a small JSON-lines named pipe to local
 * codex-multi-call MCP servers.  External requests use `cmc-*` JSON-RPC ids
 * and their responses are removed from the stream before Electron sees them.
 *
 * No additional app-server process is started: every call is forwarded to the
 * same app-server that owns the Desktop threads, so per-thread writer locks
 * do not conflict.
 */
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { PassThrough } = require('stream');

const BRIDGE_VERSION = 1;
const HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const BRIDGE_DIR = path.join(HOME, 'codex-multi-call-bridge');
const PIPE_NAME = '\\\\.\\pipe\\codex-multi-call-bridge-v1';
const INFO_PATH = path.join(BRIDGE_DIR, 'bridge.json');
const LOG_PATH = path.join(BRIDGE_DIR, 'bridge.log');

function log(msg) {
  try {
    fs.mkdirSync(BRIDGE_DIR, { recursive: true });
    fs.appendFileSync(LOG_PATH, new Date().toISOString() + ' ' + msg + '\n');
  } catch (_) {}
}

let child = null;
let appOutput = null;
let clientSeq = 0;
let reqSeq = 0;
const pendingWrites = [];
const pendingReqs = new Map();
const clients = new Set();

function send(socket, obj) {
  try {
    if (socket && !socket.destroyed) socket.write(JSON.stringify(obj) + '\n');
  } catch (_) {}
}

function sendToApp(line) {
  if (child && child.stdin && !child.stdin.destroyed) {
    try {
      child.stdin.write(line + '\n');
      return;
    } catch (e) {
      log('stdin write error: ' + (e && e.message));
    }
  }
  pendingWrites.push(line);
  if (pendingWrites.length > 500) pendingWrites.shift();
}

const server = net.createServer((socket) => {
  const cid = ++clientSeq;
  clients.add(socket);
  let buf = '';
  socket.setEncoding('utf8');

  socket.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const raw = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!raw) continue;
      let msg;
      try { msg = JSON.parse(raw); } catch (_) { continue; }

      if (msg.type === 'ping') {
        send(socket, { type: 'pong', version: BRIDGE_VERSION, pid: process.pid, hasChild: !!child });
        continue;
      }
      if (msg.type === 'subscribe') {
        socket.cmcSubscribe = true;
        send(socket, { type: 'subscribed' });
        continue;
      }
      if (msg.type === 'injectNotification') {
        // Let the MCP server hand an already-normalized app-server notification
        // to the Electron renderer.  The official UI only discovers new
        // subagent threads when it sees item/completed for a spawnAgent
        // collabAgentToolCall (or a started subAgentActivity).  Writing the
        // notification into the app-server stdout stream reproduces exactly
        // the event Electron would have received from the real app-server.
        try {
          if (!appOutput) throw new Error('app-server stdout is not attached');
          if (!msg.notification || typeof msg.notification.method !== 'string') {
            throw new Error('invalid notification');
          }
          appOutput.write(JSON.stringify(msg.notification) + '\n');
          send(socket, { type: 'injectNotificationResult', id: msg.id, ok: true });
        } catch (e) {
          send(socket, { type: 'injectNotificationResult', id: msg.id, ok: false, error: String((e && e.message) || e) });
        }
        continue;
      }
      if (msg.method && msg.id !== undefined) {
        const bid = 'cmc-' + cid + '-' + (++reqSeq);
        pendingReqs.set(bid, { socket, id: msg.id });
        sendToApp(JSON.stringify(Object.assign({}, msg, { id: bid })));
      } else if (msg.method && msg.id === undefined) {
        // JSON-RPC notification (e.g. initialized) - pass through untouched.
        sendToApp(raw);
      }
    }
  });

  socket.on('close', () => {
    clients.delete(socket);
    for (const [k, v] of pendingReqs) {
      if (v.socket === socket) pendingReqs.delete(k);
    }
  });
  socket.on('error', () => {});

  send(socket, { type: 'hello', version: BRIDGE_VERSION, pid: process.pid, hasChild: !!child });
});

server.on('error', (err) => log('server error: ' + String((err && err.stack) || err)));

function attachChild(cp) {
  if (!cp || !cp.stdout || child === cp) return;
  child = cp;
  log('attached child pid=' + cp.pid);

  const original = cp.stdout;
  const filtered = new PassThrough();
  appOutput = filtered;
  let buf = Buffer.alloc(0);

  const handleLine = (lineBuf) => {
    const str = lineBuf.toString('utf8').trim();
    if (str && str.indexOf('cmc-') >= 0) {
      let msg = null;
      try { msg = JSON.parse(str); } catch (_) {}
      if (msg && typeof msg.id === 'string' && msg.id.indexOf('cmc-') === 0) {
        const p = pendingReqs.get(msg.id);
        if (p) {
          pendingReqs.delete(msg.id);
          const out = { jsonrpc: '2.0', id: p.id };
          if (Object.prototype.hasOwnProperty.call(msg, 'error')) out.error = msg.error;
          else out.result = msg.result;
          send(p.socket, out);
        }
        // Swallow the response: Electron never asked for this id.
        return;
      }
      if (msg && msg.method && msg.id === undefined) {
        for (const c of clients) {
          if (c.cmcSubscribe) send(c, msg);
        }
        // Notifications still go to Electron.
      }
    }
    filtered.write(lineBuf);
    filtered.write('\n');
  };

  original.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let i;
    while ((i = buf.indexOf(10)) >= 0) {
      const lineBuf = buf.subarray(0, i);
      buf = buf.subarray(i + 1);
      handleLine(lineBuf);
    }
  });
  original.on('end', () => {
    if (buf.length) filtered.write(buf);
    filtered.end();
  });
  original.on('error', (e) => filtered.destroy(e));

  try {
    Object.defineProperty(cp, 'stdout', { value: filtered, writable: true, configurable: true, enumerable: true });
  } catch (e) {
    log('replace stdout failed: ' + (e && e.message));
  }

  cp.on('exit', () => {
    if (child === cp) {
      child = null;
      appOutput = null;
      log('child exit pid=' + cp.pid);
    }
  });

  while (pendingWrites.length) {
    const l = pendingWrites.shift();
    try { cp.stdin.write(l + '\n'); } catch (_) {}
  }
}

function patchSpawn() {
  const cp = require('child_process');
  if (cp.spawn && cp.spawn.__cmcBridgeWrapped) return;
  const orig = cp.spawn;
  const wrapped = function (command, args, options) {
    const cpChild = orig.apply(this, arguments);
    try {
      const arr = Array.isArray(args) ? args : [];
      if (cpChild && cpChild.stdout && arr.indexOf('app-server') >= 0 && arr.indexOf('--listen') < 0) {
        attachChild(cpChild);
      }
    } catch (e) {
      log('wrap error: ' + (e && e.message));
    }
    return cpChild;
  };
  wrapped.__cmcBridgeWrapped = true;
  cp.spawn = wrapped;
}
patchSpawn();

try { fs.mkdirSync(BRIDGE_DIR, { recursive: true }); } catch (_) {}
server.listen(PIPE_NAME, () => {
  log('listening ' + PIPE_NAME + ' pid=' + process.pid);
  try {
    fs.writeFileSync(INFO_PATH, JSON.stringify({
      version: BRIDGE_VERSION,
      pid: process.pid,
      pipe: PIPE_NAME,
      startedAt: Date.now(),
      argv: process.argv.slice(0, 4),
    }));
  } catch (e) {
    log('info write error: ' + (e && e.message));
  }
});
