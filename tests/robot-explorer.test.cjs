const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SCREENSHOT_DIR = path.join(
  '/home/antigravity/.gemini/jetski/brain/v1/default/jetski_remote_agents_3p_devbox/9ffd54ca-33fa-427f-8c26-5492b6c77ccd/scratch'
);

function findChrome() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`No Chrome/Chromium binary found (checked: ${candidates.join(', ')})`);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.gz': 'application/octet-stream',
  '.bin': 'application/octet-stream',
};

function startStaticServer(rootDir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      let pathname = decodeURIComponent(urlObj.pathname);
      if (pathname === '/') pathname = '/index.html';
      const filePath = path.join(rootDir, pathname);
      if (!filePath.startsWith(rootDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function launchChrome(chromeBin, userDataDir) {
  const isLinux = process.platform === 'linux';
  const args = [
    '--headless=new',
    '--window-size=1280,720',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--ignore-gpu-blocklist',
    '--enable-webgl',
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    ...(isLinux ? [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
    ] : ['--use-angle=metal']),
    'about:blank',
  ];
  return new Promise((resolve, reject) => {
    const proc = spawn(chromeBin, args);
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) resolve({ proc, wsUrl: m[1] });
    });
    proc.on('error', reject);
    setTimeout(() => reject(new Error(`Chrome launch timeout. Stderr: ${stderr}`)), 15000);
  });
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', reject, { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) fn(msg.params);
      }
    });
  }
  send(method, params = {}, sessionId = undefined) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }
  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }
  close() {
    this.ws?.close();
  }
}

async function waitFrames(cdp, sessionId, count = 4) {
  await cdp.send('Runtime.evaluate', {
    expression: `new Promise((resolve) => {
      let n = 0;
      function step() {
        if (++n >= ${count}) resolve(true);
        else requestAnimationFrame(step);
      }
      requestAnimationFrame(step);
    })`,
    awaitPromise: true,
    returnByValue: true,
  }, sessionId);
}

describe('San Francisco Robot Explorer (Headless Chrome GTA2 Streaming Verification)', () => {
  let srv, port, chrome, userDataDir, cdp, sessionId;

  before(async () => {
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
    ({ server: srv, port } = await startStaticServer(ROOT));
    userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gta-robot-'));
    chrome = await launchChrome(findChrome(), userDataDir);
    cdp = new CDPClient(chrome.wsUrl);
    await cdp.connect();
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = targetInfos.find((t) => t.type === 'page');
    const attached = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    sessionId = attached.sessionId;
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280, height: 720, deviceScaleFactor: 1, mobile: false,
    }, sessionId);
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.__SKIP_SHADER_PRECOMPILE__ = true;',
    }, sessionId);
  });

  after(() => {
    cdp?.close();
    chrome?.proc?.kill('SIGKILL');
    srv?.close();
    if (userDataDir) {
      try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch {}
    }
  });

  it('boots SF, streams/evicts GTA2 packs across 5 landmarks, and captures screenshots', async (t) => {
    const manifestPath = path.join(ROOT, 'cities/sanfrancisco/world/manifest.json');
    if (!fs.existsSync(manifestPath)) {
      t.skip('cities/sanfrancisco/world/manifest.json not installed');
      return;
    }

    const targetTier = process.env.ROBOT_TIER || (process.platform === 'linux' ? 'phone' : 'light');
    const exceptions = [];
    const consoleErrors = [];
    cdp.on('Runtime.exceptionThrown', (params) => {
      exceptions.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || 'Unknown exception');
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') {
        consoleErrors.push(params.args.map((a) => a.value || a.description || '').join(' '));
      }
    });

    const tStart = Date.now();
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/?city=sanfrancisco&tier=${targetTier}` }, sessionId);

    const deadline = Date.now() + 120000;
    let bootState = null;
    while (Date.now() < deadline) {
      if (exceptions.length > 0) break;
      const evalRes = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const overlay = document.getElementById('loading-overlay');
          const status = document.getElementById('loading-status')?.textContent || '';
          const hidden = overlay ? overlay.classList.contains('hidden') : false;
          const perf = globalThis.__GTA_PERF__;
          return {
            hidden,
            status,
            hasPerf: Boolean(perf),
            tier: perf?.tier,
            world: perf?.world || null,
            draws: perf?.draws,
            tris: perf?.tris,
            pos: perf?.pos ? perf.pos() : null,
          };
        })()`,
        returnByValue: true,
      }, sessionId);
      bootState = evalRes.result?.value;
      if (bootState && bootState.hidden && bootState.hasPerf) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    assert.deepEqual(exceptions, [], `Uncaught exceptions during SF boot: ${exceptions.join('; ')}`);
    assert.ok(bootState?.hidden && bootState?.hasPerf, `SF failed to finish loading. Last state: ${JSON.stringify(bootState)}`);
    assert.equal(bootState.tier, targetTier);
    assert.ok(bootState.world?.active, 'worldStreamer must be active for San Francisco');
    assert.ok(bootState.world.loadedPacks >= 1, `Expected >=1 loaded pack, got ${bootState.world.loadedPacks}`);
    assert.ok(bootState.world.farSkylineCount > 200, `Expected >200 far skyline blocks, got ${bootState.world.farSkylineCount}`);
    assert.ok(bootState.world.culledPartyWallPct > 0, `Expected party wall culling >0%, got ${bootState.world.culledPartyWallPct}%`);

    console.log(`[robot] SF boot [${targetTier}] (${Date.now() - tStart}ms):`, JSON.stringify(bootState.world), `draws=${bootState.draws} tris=${bootState.tris}`);

    await cdp.send('Runtime.evaluate', {
      expression: `globalThis.__GTA_PERF__.setTime('golden');`,
    }, sessionId);

    const stops = [
      { id: 'union-square', x: 0, z: 0, heading: -0.6, shot: 'sf_union_square.png' },
      { id: 'fidi', x: 620, z: -520, heading: 0.4, shot: null },
      { id: 'alamo-square', x: -2226, z: 1289, heading: Math.PI * 0.5, shot: 'sf_alamo_square.png' },
      { id: 'ggp', x: -5384, z: 1823, heading: 0.0, shot: null },
      { id: 'ggb', x: -6229, z: -3556, heading: 0.0, shot: 'sf_golden_gate_bridge.png' },
    ];

    let maxEvicted = 0;
    let totalChecks = 0;

    for (const stop of stops) {
      const ts = Date.now();
      await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          globalThis.__GTA_PERF__.teleport(${stop.x}, ${stop.z}, ${stop.heading});
        })()`,
      }, sessionId);

      // Wait briefly for worker pack streaming, then let the renderer draw the updated scene
      await new Promise((r) => setTimeout(r, 1500));
      await waitFrames(cdp, sessionId, 1);

      const stRes = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const p = globalThis.__GTA_PERF__;
          return { pos: p.pos(), world: p.world, draws: p.draws, tris: p.tris };
        })()`,
        returnByValue: true,
      }, sessionId);
      const st = stRes.result?.value;
      assert.ok(st && Number.isFinite(st.pos.x) && Number.isFinite(st.pos.y) && Number.isFinite(st.pos.z),
        `Invalid player position at ${stop.id}: ${JSON.stringify(st?.pos)}`);
      if (st.world.evictedPacks > maxEvicted) maxEvicted = st.world.evictedPacks;
      totalChecks++;
      console.log(`[robot] Stop ${stop.id} (${Date.now() - ts}ms):`, JSON.stringify(st.pos), JSON.stringify(st.world), `draws=${st.draws} tris=${st.tris}`);

      if (stop.shot) {
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
        const outPath = path.join(SCREENSHOT_DIR, stop.shot);
        fs.writeFileSync(outPath, Buffer.from(shot.data, 'base64'));
        console.log(`[robot] Saved screenshot ${outPath}`);
      }
    }

    assert.equal(totalChecks, stops.length);
    assert.ok(maxEvicted > 0, `Expected distant packs to be evicted across SF tour (got maxEvicted=${maxEvicted})`);
    assert.deepEqual(exceptions, [], `Uncaught exceptions during SF tour: ${exceptions.join('; ')}`);
    if (consoleErrors.length) {
      console.warn('[robot] Console errors observed:', consoleErrors.slice(0, 10));
    }
  });
});
