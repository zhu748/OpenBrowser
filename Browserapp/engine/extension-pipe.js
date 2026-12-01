const cdp = require('../cdp');
const { extensionPathKey } = require('../automation/extension-identity');

// Rate-limited unparseable-frame warning: a corrupted frame used to surface
// only as a mysterious per-command timeout later; a chatty broken installer
// would otherwise warn once per frame and flood the console (same pattern as
// credential-crypto.js LEGACY_PLAINTEXT_WARN_LIMIT).
const BAD_FRAME_WARN_LIMIT = 5;
let badFrameWarnCount = 0;
function warnUnparseableFrame(raw) {
  if (badFrameWarnCount >= BAD_FRAME_WARN_LIMIT) return;
  badFrameWarnCount += 1;
  const preview = String(raw).slice(0, 120);
  console.warn(`[extension-pipe] dropping unparseable installer frame (${raw.length} bytes): ${JSON.stringify(preview)}${raw.length > 120 ? '…' : ''}`);
  if (badFrameWarnCount === BAD_FRAME_WARN_LIMIT) {
    console.warn('[extension-pipe] unparseable-frame warning limit reached; further warnings suppressed for this process');
  }
}

class PipeConnection {
  constructor(child) {
    this.child = child; this.input = child.stdio[3]; this.output = child.stdio[4];
    this.nextId = 1; this.pending = new Map(); this.buffer = Buffer.alloc(0);
    this.closed = false; this.failure = null;
    this.output.on('data', (chunk) => this.onData(chunk));
    const fail = (error) => this.fail(error);
    this.input.on('error', fail);
    this.output.on('error', fail);
    this.input.once('close', () => fail(new Error('Chrome extension installer input closed')));
    this.output.once('close', () => fail(new Error('Chrome extension installer output closed')));
    this.output.once('end', () => fail(new Error('Chrome extension installer output ended')));
    // A failed spawn (ENOENT, EACCES) emits 'error' on the child itself, not on the
    // stdio pipes; without this listener the host process dies with uncaughtException.
    child.once('error', (error) => fail(error instanceof Error ? error : new Error(String(error))));
    child.once('exit', (code) => fail(new Error(`Chrome extension installer exited: ${code}`)));
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.failure = error instanceof Error ? error : new Error(String(error));
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(this.failure); }
    this.pending.clear(); this.buffer = Buffer.alloc(0);
  }

  onData(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    // A hung or corrupted installer streaming bytes without a NUL separator
    // would otherwise grow this buffer without bound.
    if (this.buffer.length > 16 * 1024 * 1024) {
      const error = new Error('Chrome extension installer frame too large');
      this.fail(error);
      try { this.child.kill(); } catch (_) {}
      return;
    }
    for (;;) {
      const end = this.buffer.indexOf(0); if (end < 0) break;
      const raw = this.buffer.subarray(0, end).toString('utf8'); this.buffer = this.buffer.subarray(end + 1);
      // Frames are NUL-separated JSON; skip keepalive/empty frames silently,
      // but a genuinely corrupted frame must leave a (rate-limited) trace —
      // otherwise its pending command only fails later as a bare timeout.
      if (!raw) continue; let value; try { value = JSON.parse(raw); } catch (_) { warnUnparseableFrame(raw); continue; }
      if (!value || typeof value !== 'object') continue;
      const item = this.pending.get(value.id); if (!item) continue;
      this.pending.delete(value.id); clearTimeout(item.timer);
      if (value.error) item.reject(new Error(value.error.message || 'Chrome extension installer command failed'));
      else item.resolve(value.result || {});
    }
  }

  command(method, params = {}, timeout = 15000) {
    if (this.closed) return Promise.reject(this.failure);
    const id = this.nextId++;
    let frame;
    try { frame = Buffer.from(JSON.stringify({ id, method, params }) + '\0', 'utf8'); }
    catch (error) { return Promise.reject(error); }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Chrome extension installer timeout: ${method}`)); }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.input.write(frame, (error) => { if (error) this.fail(error); });
      } catch (error) { this.fail(error); }
    });
  }
}

async function closeInstaller(value) {
  if (!value) return;
  const { child, connection } = value;
  const exited = () => child.exitCode !== null || Boolean(child.signalCode);
  if (exited()) return;
  await new Promise((resolve) => {
    let timer;
    const finish = () => { clearTimeout(timer); child.removeListener('exit', finish); resolve(); };
    // Listen before sending: Browser.close can exit before its reply arrives.
    child.once('exit', finish);
    timer = setTimeout(finish, 5000);
    try { Promise.resolve(connection.command('Browser.close', {}, 5000)).catch(() => {}); }
    catch (_) { finish(); }
    if (exited()) finish();
  });
  if (!exited()) { try { child.kill(); } catch (_) {} }
}

function isExtensionsCdpUnavailable(message) {
  return /not available|unknown method|wasn't found|not found|unsupported/i.test(message);
}

async function reconcileOnConnection(connection, desired, managedPaths = []) {
  // Older Chrome and bundled kernels may lack the Extensions.* CDP domain.
  // Probe first; if unavailable, keep browser alive and rely on --load-extension only.
  let current;
  try {
    current = await connection.command('Extensions.getExtensions');
  } catch (error) {
    const msg = String(error && error.message || error || '');
    if (isExtensionsCdpUnavailable(msg)) {
      return {
        installed: desired.map((item) => ({ ...item, chromeExtensionId: null })),
        extensions: [],
        skipped: true,
        reason: msg,
      };
    }
    throw error;
  }
  const wanted = new Set(desired.map((item) => extensionPathKey(item.path)));
  const managed = new Set(managedPaths.map((item) => extensionPathKey(item)));
  let extensions = current.extensions || [];
  let removed = false;
  for (const extension of extensions) {
    const currentPath = extensionPathKey(extension.path);
    if (!managed.has(currentPath) || wanted.has(currentPath)) continue;
    await connection.command('Extensions.uninstall', { id: extension.id });
    removed = true;
  }
  if (removed) extensions = (await connection.command('Extensions.getExtensions')).extensions || [];
  const present = new Map(extensions.map((item) => [extensionPathKey(item.path), item]));
  const installed = [];
  const warnings = [];
  let changed = false;
  for (const extension of desired) {
    const existing = present.get(extensionPathKey(extension.path));
    if (existing?.enabled) { installed.push({ ...extension, chromeExtensionId: existing.id }); continue; }
    if (existing) {
      await connection.command('Extensions.uninstall', { id: existing.id });
      changed = true;
    }
    try {
      const result = await connection.command('Extensions.loadUnpacked', { path: extension.path, enableInIncognito: false }, 30000);
      changed = true;
      installed.push({ ...extension, chromeExtensionId: result.id });
    } catch (error) {
      const denied = /loading of unpacked extensions is disabled by the administrator/i.test(error.message);
      if (!denied || !extension.builtIn) {
        throw Object.assign(new Error(`扩展「${extension.name || extension.id}」加载失败：${error.message}`, { cause: error }),
          { code: 'EXTENSION_STARTUP_FAILED' });
      }
      warnings.push(`内核策略禁止加载内置扩展「${extension.name || extension.id}」`);
    }
  }
  if (changed) extensions = (await connection.command('Extensions.getExtensions')).extensions || [];
  return { installed, warnings, extensions };
}

function browserConnection(webSocketUrl) {
  let closed = false;
  return {
    webSocketUrl,
    get closed() { return closed; },
    command(method, params = {}, timeout = 15000, { signal } = {}) {
      if (closed) return Promise.reject(new Error('CDP browser connection is closed'));
      return cdp.call(webSocketUrl, method, params, signal ? { timeout, signal } : timeout);
    },
    // Lifecycle cleanup calls cdpConnection?.close?.(); without this method the
    // pooled socket only ever went away via the 30s idle reaper.
    close() {
      if (closed) return;
      closed = true;
      cdp.closePooledSocket(webSocketUrl);
    },
  };
}

module.exports = { PipeConnection, closeInstaller, reconcileOnConnection, browserConnection, isExtensionsCdpUnavailable };
