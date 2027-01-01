import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defineHttpAddon,
  createHttpAddonHandler,
  validateManifest,
  validateStreamItem,
  DAD_TEST_FIXTURES,
} from '../dist/index.js';
import { testJsAddon, assertSafeFetchUrl, MAX_JS_BUNDLE_BYTES } from '../dist/cli/probe_js.js';
import { runBundle } from '../dist/cli/bundle.js';
import { runInit } from '../dist/cli/init.js';

function sha256Hex(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function makeJsManifest(code, overrides = {}) {
  return {
    id: 'com.example.sec-test',
    name: 'Security Test',
    version: '1.0.0',
    type: 'js',
    bundle: { url: 'https://cdn.example.com/bundle.js', sha256: sha256Hex(code) },
    capabilities: ['direct_stream'],
    ...overrides,
  };
}

test('F-01: QuickJS WASM sandbox blocks host process/require escape', async () => {
  const code = `
    exports.getStreams = async function() {
      var hasProcess = typeof process !== 'undefined';
      var leaked = false;
      try {
        var fn = Function('return typeof process !== "undefined"');
        leaked = Boolean(fn());
      } catch (e) {}
      if (hasProcess || leaked) {
        throw new Error('sandbox escaped to host process');
      }
      var blockedReq = false;
      try { require('fs'); } catch (e) { blockedReq = true; }
      if (!blockedReq) throw new Error('require(fs) was not blocked');
      return [{ type: 'direct', title: 'Safe', stream_url: 'https://cdn.example.com/v.mp4', audio_languages: [] }];
    };
  `;
  const out = await testJsAddon(makeJsManifest(code), code, [DAD_TEST_FIXTURES[0]]);
  assert.equal(out.producedData, true);
  assert.equal(out.results.filter((r) => r.status === 'fail').length, 0);
});

test('F-02: testJsAddon rejects SHA-256 mismatch and oversized (>7MB) bundles', async () => {
  const code = `exports.getStreams = async () => [];`;
  const badManifest = makeJsManifest(code, {
    bundle: { url: 'https://cdn.example.com/bundle.js', sha256: 'a'.repeat(64) },
  });
  await assert.rejects(
    () => testJsAddon(badManifest, code, [DAD_TEST_FIXTURES[0]]),
    /SHA-256 mismatch/
  );

  const huge = Buffer.alloc(MAX_JS_BUNDLE_BYTES + 1, 0x20);
  const hugeManifest = makeJsManifest(huge);
  await assert.rejects(
    () => testJsAddon(hugeManifest, huge, [DAD_TEST_FIXTURES[0]]),
    /7 MB size limit/
  );
});

test('F-03: QuickJS watchdog halts infinite loop & SSRF guard blocks private IPs', async () => {
  const loopCode = `
    exports.getStreams = async function() {
      while (true) {}
    };
  `;
  const out = await testJsAddon(makeJsManifest(loopCode), loopCode, [DAD_TEST_FIXTURES[0]]);
  assert.equal(out.results[0].status, 'fail');
  assert.match(out.results[0].detail, /interrupt|timeout|Watchdog/i);

  for (const blocked of [
    'http://127.0.0.1:8080/secret',
    'http://localhost/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/',
    'http://192.168.1.1/',
    'http://[::1]/',
    'file:///etc/passwd',
  ]) {
    await assert.rejects(() => assertSafeFetchUrl(blocked), /SSRF|Disallowed protocol/);
  }
});

test('F-06: validateStreamItem rejects forbidden proxy headers and CRLF/NUL', () => {
  const base = {
    type: 'direct',
    title: 'Proxied',
    stream_url: 'https://cdn.example.com/stream.m3u8',
    audio_languages: [],
    needs_proxy: true,
  };
  for (const h of ['Host', 'Content-Length', 'Transfer-Encoding', 'Connection', 'Proxy-Authorization']) {
    const res = validateStreamItem({ ...base, headers: { [h]: 'val' } });
    assert.equal(res.valid, false, `expected '${h}' rejected`);
  }
  assert.equal(validateStreamItem({ ...base, headers: { Referer: 'https://a.example/\r\nX-Bad: 1' } }).valid, false);
  assert.equal(validateStreamItem({ ...base, headers: { 'Bad Name': 'v' } }).valid, false);
  assert.equal(validateStreamItem({ ...base, headers: { Referer: 'https://ok.example/' } }).valid, true);
});

test('F-07: validators reject dual snake_case + camelCase conflicts', () => {
  const streamRes = validateStreamItem({
    type: 'direct',
    title: 'Dual',
    stream_url: 'https://ok.example/a.mp4',
    streamUrl: 'javascript:alert(1)',
    audio_languages: [],
  });
  assert.equal(streamRes.valid, false);
  assert.ok(streamRes.errors.some((e) => e.includes('not both')));

  const manifestRes = validateManifest({
    id: 'com.example.dual',
    name: 'Dual',
    version: '1.0.0',
    type: 'http',
    baseUrl: 'https://ok.example',
    base_url: 'https://evil.example',
    capabilities: ['direct_stream'],
  });
  assert.equal(manifestRes.valid, false);
});

test('F-08: dad bundle blocks subpath and extended Node built-in modules', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dad-shield-test-'));
  const origCwd = process.cwd();
  try {
    for (const mod of ['node:fs/promises', 'fs/promises', 'http2', 'node:vm', 'node:module']) {
      const entry = path.join(tmpDir, 'index.js');
      fs.writeFileSync(entry, `import x from '${mod}'; console.log(x);`);
      process.chdir(tmpDir);
      let failed = false;
      const origExit = process.exit;
      process.exit = ((code) => {
        throw new Error(`exit:${code}`);
      });
      try {
        await runBundle(entry, { out: path.join(tmpDir, 'out.js') });
      } catch {
        failed = true;
      } finally {
        process.exit = origExit;
      }
      assert.equal(failed, true, `expected '${mod}' to be blocked by dad bundle`);
    }
  } finally {
    process.chdir(origCwd);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Ignore transient Windows file lock during temp dir cleanup.
    }
  }
});

test('F-10: HTTP handler rejects query strings, overflows, and adds nosniff header', async () => {
  const addon = defineHttpAddon({
    manifest: {
      id: 'com.example.harden',
      name: 'Harden',
      version: '1.0.0',
      type: 'http',
      baseUrl: 'https://addon.example.com',
      capabilities: ['direct_stream'],
    },
    async getStreams() {
      return [];
    },
  });
  const handler = createHttpAddonHandler(addon);

  const qRes = await handler(new Request('https://addon.example.com/streams/movie/550?extra=1'));
  assert.equal(qRes.status, 400);
  assert.equal(qRes.headers.get('X-Content-Type-Options'), 'nosniff');

  const bigSeason = await handler(new Request(`https://addon.example.com/streams/tv/550/${'9'.repeat(30)}/1`));
  assert.equal(bigSeason.status, 400);
});

test('F-11: validateManifest rejects credential-bearing HTTPS URLs', () => {
  const res = validateManifest({
    id: 'com.example.creds',
    name: 'Creds',
    version: '1.0.0',
    type: 'http',
    baseUrl: 'https://user:pass@addon.example.com',
    capabilities: ['direct_stream'],
  });
  assert.equal(res.valid, false);
});

test('F-12: dad init escapes special characters in name for valid JSON and JS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dad-init-esc-'));
  try {
    const target = path.join(tmpDir, 'esc-addon');
    await runInit(target, { id: 'com.example.esc', name: 'My "Bad" `Addon` ${1}', type: 'js' });
    const manifest = JSON.parse(fs.readFileSync(path.join(target, 'manifest.json'), 'utf-8'));
    assert.equal(manifest.name, 'My "Bad" `Addon` ${1}');
    const pkg = JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf-8'));
    assert.ok(typeof pkg.name === 'string');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
