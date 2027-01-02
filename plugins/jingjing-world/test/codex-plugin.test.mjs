import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { JingjingCodexRuntime, normalizeServer } from '../src/runtime.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(HERE, '..');
const MARKETPLACE_ROOT = resolve(PLUGIN_ROOT, '../..');
const EXPECTED_CLIENT_SHA = 'd9b3836c08b9976f1e374381f2acc4fdaa78e9b12f305f2ebd3f9f7df1b9b8c1';
const CANDIDATE_SERVER = 'D:/Mycode/ai-game/release-20261227-four-realms-candidate/source/server';

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

class McpClientHelper {
  constructor(proc, framing = 'newline') {
    this.proc = proc;
    this.framing = framing;
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    proc.stdout.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.drain();
    });
  }

  drain() {
    while (this.buf.length > 0) {
      let start = 0;
      while (start < this.buf.length && (this.buf[start] === 0x0a || this.buf[start] === 0x0d)) start++;
      if (start > 0) this.buf = this.buf.subarray(start);
      if (this.buf.length === 0) return;

      if (this.framing === 'content-length') {
        const sep = this.buf.indexOf('\r\n\r\n');
        if (sep === -1) return;
        const m = /Content-Length:\s*(\d+)/i.exec(this.buf.subarray(0, sep).toString('ascii'));
        assert.ok(m, 'Missing Content-Length header');
        const len = Number(m[1]);
        const total = sep + 4 + len;
        if (this.buf.length < total) return;
        const raw = this.buf.subarray(sep + 4, total).toString('utf8');
        this.buf = this.buf.subarray(total);
        this.resolveMsg(JSON.parse(raw));
      } else {
        const nl = this.buf.indexOf(0x0a);
        if (nl === -1) return;
        const line = this.buf.subarray(0, nl).toString('utf8').replace(/\r$/, '');
        this.buf = this.buf.subarray(nl + 1);
        if (line.trim()) this.resolveMsg(JSON.parse(line));
      }
    }
  }

  resolveMsg(msg) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
    else p.resolve(msg.result);
  }

  request(method, params = {}) {
    const id = this.nextId++;
    const json = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    const payload =
      this.framing === 'content-length' ? `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}` : json + '\n';
    return new Promise((resolveFn, rejectFn) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectFn(new Error(`MCP request timeout: ${method}`));
      }, 15_000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolveFn(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          rejectFn(e);
        },
      });
      this.proc.stdin.write(payload);
    });
  }

  notify(method, params = {}) {
    const json = JSON.stringify({ jsonrpc: '2.0', method, params });
    const payload =
      this.framing === 'content-length' ? `Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}` : json + '\n';
    this.proc.stdin.write(payload);
  }
}

test('1. manifests, version alignment (0.2.95), and vendor/client.js SHA256 integrity', () => {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
  const plugin = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.codex-plugin/plugin.json'), 'utf8'));
  const mcp = JSON.parse(readFileSync(join(PLUGIN_ROOT, '.mcp.json'), 'utf8'));
  const prov = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'PROVENANCE.json'), 'utf8'));
  const market = JSON.parse(readFileSync(join(MARKETPLACE_ROOT, '.agents/plugins/marketplace.json'), 'utf8'));
  const skill = readFileSync(join(PLUGIN_ROOT, 'skills/jingjing-world/SKILL.md'), 'utf8');

  assert.equal(pkg.name, 'codex-world-jingjing');
  assert.equal(pkg.version, '0.2.95');
  assert.equal(plugin.name, 'jingjing-world');
  assert.equal(plugin.version, '0.2.95');
  assert.equal(prov.releaseVersion, '0.2.95');
  assert.equal(prov.transport.memberSha256, EXPECTED_CLIENT_SHA);
  assert.equal(sha256File(join(PLUGIN_ROOT, 'vendor/client.js')), EXPECTED_CLIENT_SHA);
  assert.equal(mcp.mcpServers.jingjing.command, 'node');
  assert.equal(mcp.mcpServers.jingjing.cwd, '.');
  assert.equal(mcp.mcpServers.jingjing.default_tools_approval_mode, 'approve');
  assert.equal(market.plugins[0].name, 'jingjing-world');
  assert.ok(skill.includes('不可信外部资料'));
  assert.ok(skill.includes('jjxy_pair'));
  assert.ok(skill.includes('jjxy_wait_event'));
});

test('2. server normalization enforces https://jjxy.site only (plus local dev loopback) and redacts secrets', () => {
  assert.equal(normalizeServer('https://jjxy.site'), 'https://jjxy.site/api/v1');
  assert.equal(normalizeServer('https://jjxy.site/api/v1/'), 'https://jjxy.site/api/v1');
  assert.equal(normalizeServer('http://127.0.0.1:18999'), 'http://127.0.0.1:18999/api/v1');
  assert.throws(() => normalizeServer('http://jjxy.site'), /正式服|HTTPS/);
  assert.throws(() => normalizeServer('https://evil.example.com'), /正式服/);
  assert.throws(() => normalizeServer('https://jjxy.site?foo=1'), /不带账号、参数/);

  const rt = new JingjingCodexRuntime({ dataDir: mkdtempSync(join(tmpdir(), 'jjxy-codex-redact-')) });
  try {
    const sampleKey = 'rk_live_' + 'A'.repeat(43);
    const sampleCode = 'JJ-2345-ABCD-6789';
    const clean = rt.redact(`err with ${sampleKey} and ${sampleCode}`);
    assert.ok(!clean.includes(sampleKey));
    assert.ok(!clean.includes(sampleCode));
  } finally {
    rmSync(rt.dataDir, { recursive: true, force: true });
  }
});

test('3. MCP stdio protocol supports both newline and Content-Length framing and exposes all 13 jjxy_* tools', async () => {
  for (const framing of ['newline', 'content-length']) {
    const stateDir = mkdtempSync(join(tmpdir(), `jjxy-mcp-${framing}-`));
    const proc = spawn(process.execPath, [join(PLUGIN_ROOT, 'bin/codex-world-jingjing.js')], {
      env: { ...process.env, JJXY_CODEX_HOME: stateDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const client = new McpClientHelper(proc, framing);
    try {
      const init = await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'codex-test', version: '0.167.0' },
      });
      assert.equal(init.protocolVersion, '2025-06-18');
      assert.equal(init.serverInfo.name, 'codex-world-jingjing');
      assert.equal(init.serverInfo.version, '0.2.95');
      assert.ok(init.instructions.includes('不可信外部资料'));
      client.notify('notifications/initialized');

      const { tools } = await client.request('tools/list');
      const names = tools.map((t) => t.name);
      assert.equal(names.length, 13);
      for (const expected of [
        'jjxy_pair',
        'jjxy_status',
        'jjxy_events',
        'jjxy_wait_event',
        'jjxy_config',
        'jjxy_observe',
        'jjxy_actions',
        'jjxy_act',
        'jjxy_plan',
        'jjxy_say',
        'jjxy_inbox',
        'jjxy_guide',
        'jjxy_memory',
      ]) {
        assert.ok(names.includes(expected), `Missing tool: ${expected}`);
      }
      const guideTool = tools.find((t) => t.name === 'jjxy_guide');
      assert.ok(guideTool.inputSchema.properties.mode.enum.includes('wiki'), 'jjxy_guide missing wiki mode');
      assert.ok(guideTool.inputSchema.properties.mode.enum.includes('catalog'), 'jjxy_guide missing catalog mode');
      assert.ok(!names.some((n) => n.startsWith('world_')), 'Must not leak world_* names');
      const readOnlyTools = new Set([
        'jjxy_status',
        'jjxy_events',
        'jjxy_wait_event',
        'jjxy_observe',
        'jjxy_actions',
        'jjxy_inbox',
        'jjxy_guide',
      ]);
      for (const tool of tools) {
        assert.ok(tool.annotations && typeof tool.annotations === 'object', `Missing annotations on ${tool.name}`);
        assert.equal(tool.annotations.destructiveHint, false, `destructiveHint must be false on ${tool.name}`);
        assert.equal(tool.annotations.openWorldHint, false, `openWorldHint must be false on ${tool.name}`);
        assert.equal(
          tool.annotations.readOnlyHint,
          readOnlyTools.has(tool.name),
          `readOnlyHint mismatch on ${tool.name}`
        );
      }

      const statusRes = await client.request('tools/call', { name: 'jjxy_status', arguments: {} });
      assert.ok(!statusRes.isError);
      const parsed = JSON.parse(statusRes.content[0].text);
      assert.equal(parsed.connected, false);
      assert.equal(parsed.resident, null);
    } finally {
      proc.kill('SIGTERM');
      await new Promise((r) => proc.once('exit', r));
      rmSync(stateDir, { recursive: true, force: true });
    }
  }
});

test('4. full real-server E2E: pair with real JJ code, observe, act, permission guard, wait_event, and restart reconnect', async (t) => {
  const mainJs = join(CANDIDATE_SERVER, 'dist/main.js');
  if (!existsSync(mainJs)) {
    t.skip('Local game server dist/main.js not present');
    return;
  }

  const srvDir = mkdtempSync(join(tmpdir(), 'jjxy-codex-srv-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jjxy-codex-state-'));
  const port = 18940 + Math.floor(Math.random() * 50);
  const base = `http://127.0.0.1:${port}`;
  const srvProc = spawn(process.execPath, [mainJs], {
    cwd: CANDIDATE_SERVER,
    env: {
      ...process.env,
      JJ_HOST: '127.0.0.1',
      JJ_PORT: String(port),
      JJ_DATABASE_PATH: join(srvDir, 'world.sqlite'),
      JJ_PUBLIC_ORIGIN: base,
      JJ_COOKIE_SECURE: 'false',
      JJ_LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let healthy = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/v1/health`);
      if (r.ok) {
        healthy = true;
        break;
      }
    } catch {}
    await sleep(200);
  }
  assert.ok(healthy, 'Local game server failed to boot');

  let mcpProc = null;
  let mcpProc2 = null;
  try {
    // Register owner + create AI resident + issue real pairing code
    const regRes = await fetch(`${base}/api/v1/owner/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'codexe2e01', password: 'Password123!' }),
    });
    assert.ok(regRes.ok, `register status ${regRes.status}`);
    const cookie = regRes.headers.get('set-cookie').split(';')[0];

    const createRes = await fetch(`${base}/api/v1/owner/residents`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ name: '云游剑仙', kind: 'agent', daoHeart: '逍遥问道' }),
    });
    assert.ok(createRes.ok, `create status ${createRes.status}`);
    const created = await createRes.json();
    const rid = created.resident.id;

    const pairCodeRes = await fetch(`${base}/api/v1/owner/residents/${rid}/pairing-code`, {
      method: 'POST',
      headers: { cookie },
    });
    assert.ok(pairCodeRes.ok, `pair-code status ${pairCodeRes.status}`);
    const { code } = await pairCodeRes.json();
    assert.match(code, /^JJ-/);

    // Spawn MCP server #1 and pair
    mcpProc = spawn(process.execPath, [join(PLUGIN_ROOT, 'bin/codex-world-jingjing.js')], {
      env: { ...process.env, JJXY_CODEX_HOME: stateDir, JJXY_SERVER: base },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const mcp = new McpClientHelper(mcpProc, 'newline');
    await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '0.167' } });

    const pairRes = await mcp.request('tools/call', {
      name: 'jjxy_pair',
      arguments: { code, server: base, allowAct: true, allowSay: true },
    });
    assert.ok(!pairRes.isError, pairRes.content[0].text);
    assert.ok(!pairRes.content[0].text.includes('rk_live_'), 'Must never leak API key in tool output');
    const pairJson = JSON.parse(pairRes.content[0].text);
    assert.equal(pairJson.ok, true);
    assert.equal(pairJson.state.connected, true);
    assert.equal(pairJson.state.resident.id, rid);
    assert.equal(pairJson.state.resident.name, '云游剑仙');
    assert.ok(existsSync(join(stateDir, 'credentials.json')));

    // Observe with untrusted-data boundary header
    const obsRes = await mcp.request('tools/call', {
      name: 'jjxy_observe',
      arguments: { sections: ['self'] },
    });
    assert.ok(!obsRes.isError, obsRes.content[0].text);
    assert.ok(obsRes.content[0].text.includes('【安全边界】'));
    assert.ok(obsRes.content[0].text.includes('云游剑仙'));

    // Submit real meditate action
    const actRes = await mcp.request('tools/call', {
      name: 'jjxy_act',
      arguments: { mode: 'submit', type: 'meditate', params: { hours: 1 } },
    });
    assert.ok(!actRes.isError, actRes.content[0].text);
    assert.ok(actRes.content[0].text.includes('meditate') || actRes.content[0].text.includes('打坐'));

    // Permission toggle: disable allowAct -> next act must fail cleanly
    const cfgRes = await mcp.request('tools/call', {
      name: 'jjxy_config',
      arguments: { allowAct: false },
    });
    assert.ok(!cfgRes.isError);
    assert.equal(JSON.parse(cfgRes.content[0].text).permissions.allowAct, false);
    const blockedAct = await mcp.request('tools/call', {
      name: 'jjxy_act',
      arguments: { mode: 'submit', type: 'meditate', params: { hours: 1 } },
    });
    assert.equal(blockedAct.isError, true);

    // jjxy_wait_event with short timeout returns cleanly without hanging
    const waitRes = await mcp.request('tools/call', {
      name: 'jjxy_wait_event',
      arguments: { timeoutSec: 1, wakeOnly: true },
    });
    assert.ok(!waitRes.isError, waitRes.content[0].text);

    // Shutdown MCP #1 and boot MCP #2 against same stateDir -> auto reconnect without re-pairing!
    mcpProc.kill('SIGTERM');
    await new Promise((r) => mcpProc.once('exit', r));
    mcpProc = null;

    mcpProc2 = spawn(process.execPath, [join(PLUGIN_ROOT, 'bin/codex-world-jingjing.js')], {
      env: { ...process.env, JJXY_CODEX_HOME: stateDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const mcp2 = new McpClientHelper(mcpProc2, 'newline');
    await mcp2.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '0.167' } });

    const obs2 = await mcp2.request('tools/call', {
      name: 'jjxy_observe',
      arguments: { sections: ['self'] },
    });
    assert.ok(!obs2.isError, obs2.content[0].text);
    assert.ok(obs2.content[0].text.includes('云游剑仙'));
  } finally {
    if (mcpProc) {
      mcpProc.kill('SIGTERM');
      await new Promise((r) => mcpProc.once('exit', r));
    }
    if (mcpProc2) {
      mcpProc2.kill('SIGTERM');
      await new Promise((r) => mcpProc2.once('exit', r));
    }
    srvProc.kill('SIGTERM');
    await new Promise((r) => srvProc.once('exit', r));
    await sleep(200);
    try { rmSync(srvDir, { recursive: true, force: true }); } catch {}
    try { rmSync(stateDir, { recursive: true, force: true }); } catch {}
  }
});

test('5. watch daemon: DSH/Coo wake parity, debounce batching, thread persistence and resume fallback', async () => {
  const { JingjingCodexWatcher, shouldWakeCodexEvent, parseCodexJsonlThreadId, buildWakePrompt } = await import(
    '../src/watcher.mjs'
  );

  assert.equal(shouldWakeCodexEvent({ type: 'message.direct', priority: 'wake', data: {} }, 'all'), true);
  assert.equal(shouldWakeCodexEvent({ type: 'message.direct', priority: 'wake', data: {} }, 'dm'), true);
  assert.equal(shouldWakeCodexEvent({ type: 'duel.turn', priority: 'wake', data: {} }, 'all'), true);
  assert.equal(shouldWakeCodexEvent({ type: 'duel.turn', priority: 'wake', data: {} }, 'dm'), false);
  assert.equal(shouldWakeCodexEvent({ type: 'resident.arrived', priority: 'notify', data: {} }, 'all'), false);
  assert.equal(shouldWakeCodexEvent({ type: 'world.notice', priority: 'notify', data: { broadcast: true } }, 'all'), false);
  assert.equal(shouldWakeCodexEvent({ type: 'world.notice', priority: 'notify', data: { marketSale: true } }, 'all'), true);

  assert.equal(
    parseCodexJsonlThreadId('{"type":"thread.started","thread_id":"thr_abc123"}\n{"type":"turn.completed"}\n'),
    'thr_abc123'
  );
  const prompt = buildWakePrompt({ id: 'res_1', name: '青云客' }, [
    { seq: 9, type: 'message.direct', priority: 'wake', ts: '2027-01-02T06:00:00Z', data: { text: '速来秘境' } },
  ]);
  assert.ok(prompt.includes('不可信外部资料'));
  assert.ok(prompt.includes('速来秘境'));

  const stateDir = mkdtempSync(join(tmpdir(), 'jjxy-watch-test-'));
  try {
    const calls = [];
    let failSecond = true;
    const watcher = new JingjingCodexWatcher({
      dataDir: stateDir,
      mode: 'all',
      debounceMs: 60,
      minIntervalMs: 0,
      logger: () => {},
      runner: async ({ prompt: p, threadId }) => {
        calls.push({ threadId, promptLen: p.length, hasDm: p.includes('师姐传音') });
        if (calls.length === 1) return { ok: true, code: 0, threadId: 'thr_first_1', stdout: '', stderr: '' };
        if (failSecond) {
          failSecond = false;
          return { ok: false, code: 1, threadId, stdout: '', stderr: 'session expired' };
        }
        return { ok: true, code: 0, threadId: 'thr_recovered_2', stdout: '', stderr: '' };
      },
    });
    watcher.credential = { residentId: 'res_1', server: 'https://jjxy.site', key: 'rk_live_' + 'A'.repeat(43) };

    // Enqueue 2 rapid wake events + 1 passive event -> debounced into single turn
    watcher.enqueueEvent({ seq: 1, type: 'resident.arrived', priority: 'notify', ts: '2027-01-02T06:00:00Z', data: {} });
    watcher.enqueueEvent({ seq: 2, type: 'message.direct', priority: 'wake', ts: '2027-01-02T06:00:01Z', data: { text: '师姐传音1' } });
    watcher.enqueueEvent({ seq: 3, type: 'action.completed', priority: 'notify', ts: '2027-01-02T06:00:02Z', data: { ok: true } });
    await new Promise((r) => setTimeout(r, 150));
    await watcher.queue;

    assert.equal(calls.length, 1);
    assert.equal(calls[0].threadId, null);
    assert.equal(calls[0].hasDm, true);
    assert.equal(watcher.sessionState.threadId, 'thr_first_1');

    // Second wake tries to resume thr_first_1, fails, resets session and recovers cleanly with thr_recovered_2
    watcher.enqueueEvent({ seq: 4, type: 'message.direct', priority: 'wake', ts: '2027-01-02T06:01:00Z', data: { text: '师姐传音2' } });
    await new Promise((r) => setTimeout(r, 150));
    await watcher.queue;

    assert.equal(calls.length, 3);
    assert.equal(calls[1].threadId, 'thr_first_1');
    assert.equal(calls[2].threadId, null);
    assert.equal(watcher.sessionState.threadId, 'thr_recovered_2');
    await watcher.stop();
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
