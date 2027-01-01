import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import net from 'node:net';
import * as cheerio from 'cheerio';
import CryptoJS from 'crypto-js';
import { getQuickJS, newAsyncContext } from 'quickjs-emscripten';
import { validateManifest, type DadCapability, type DadRoute, type JsDadManifest } from '../manifest.js';
import {
  validateMetaResponse,
  validateStreamItems,
  validateSubtitleItems,
  allowedStreamTypesForCapabilities,
} from '../responses.js';
import type { DadTestFixture } from '../fixtures.js';

export const MAX_JS_BUNDLE_BYTES = 7 * 1024 * 1024; // Matches delulu_core installer.rs
const JS_MEMORY_LIMIT_BYTES = 48 * 1024 * 1024; // Matches delulu_core engine.rs
const JS_MAX_STACK_SIZE_BYTES = 512 * 1024; // Matches delulu_core engine.rs
const MODULE_WATCHDOG_MS = 10_000;
const STREAMS_WATCHDOG_MS = 10_000;
const META_WATCHDOG_MS = 3_500;
const SUBTITLES_WATCHDOG_MS = 3_500;
const MAX_FETCH_RESPONSE_BYTES = 10 * 1024 * 1024; // Matches delulu_core bridges/fetch.rs
const MAX_REDIRECTS = 10;
const FETCH_TIMEOUT_MS = 30_000;

export interface ProbeResult {
  route: DadRoute;
  label: string;
  url: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

export interface JsTestOutcome {
  manifest: { name: string; id: string; capabilities: DadCapability[] };
  results: ProbeResult[];
  producedData: boolean;
  warnings: string[];
  gateExercisedOnly: boolean;
}

export interface TestJsAddonOptions {
  /** Skip SHA-256 verification (for local pre-bundle dev only). */
  skipIntegrity?: boolean;
  /** Allow fetch() to reach loopback/private IPs (disabled by default to match delulu_core). */
  allowPrivateNetwork?: boolean;
}

function isRestrictedIp(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized.startsWith('::ffff:')) {
    return isRestrictedIp(normalized.slice(7));
  }
  if (net.isIPv4(normalized)) {
    const parts = normalized.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a >= 224) return true; // multicast / reserved / broadcast
    return false;
  }
  if (net.isIPv6(normalized)) {
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA
    if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
      return true; // link-local
    }
    if (normalized.startsWith('ff')) return true; // multicast
    return false;
  }
  return true;
}

export async function assertSafeFetchUrl(rawUrl: string, allowPrivate = false): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Disallowed protocol '${parsed.protocol}' in fetch URL`);
  }
  if (allowPrivate) return parsed;
  if (parsed.protocol !== 'https:') {
    // Allow HTTP only if host is public? Match delulu_core default strictly: block private IPs on both.
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (host.toLowerCase() === 'localhost') {
    throw new Error(`SSRF blocked: loopback host '${host}'`);
  }
  if (net.isIP(host)) {
    if (isRestrictedIp(host)) throw new Error(`SSRF blocked: restricted IP '${host}'`);
    return parsed;
  }
  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (records.length === 0) throw new Error(`DNS lookup returned no addresses for '${host}'`);
  for (const r of records) {
    if (isRestrictedIp(r.address)) {
      throw new Error(`SSRF blocked: '${host}' resolved to restricted IP '${r.address}'`);
    }
  }
  return parsed;
}

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  const cl = res.headers.get('content-length');
  if (cl && Number(cl) > maxBytes) {
    throw new Error(`Response content-length (${cl} bytes) exceeds ${maxBytes} byte limit`);
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Response body exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

async function guardedFetchJson(
  urlStr: string,
  methodStr: string,
  headersJson: string,
  bodyStr: string,
  followRedirects: boolean,
  allowPrivate: boolean
): Promise<string> {
  try {
    let currentUrl = urlStr;
    let currentMethod = (methodStr || 'GET').toUpperCase();
    let currentBody: string | undefined = bodyStr || undefined;
    let headersObj: Record<string, string> = {};
    if (headersJson) {
      try {
        headersObj = JSON.parse(headersJson) as Record<string, string>;
      } catch {
        headersObj = {};
      }
    }

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await assertSafeFetchUrl(currentUrl, allowPrivate);
      const res = await fetch(currentUrl, {
        method: currentMethod,
        headers: headersObj,
        body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });

      const status = res.status;
      if ([301, 302, 303, 307, 308].includes(status)) {
        if (!followRedirects) {
          const bytes = await readResponseBytesWithLimit(res, MAX_FETCH_RESPONSE_BYTES);
          const respHeaders: Record<string, string> = {};
          res.headers.forEach((v, k) => {
            respHeaders[k.toLowerCase()] = v;
          });
          return JSON.stringify({
            ok: false,
            status,
            statusText: res.statusText,
            url: currentUrl,
            body: new TextDecoder().decode(bytes),
            headers: respHeaders,
          });
        }
        const loc = res.headers.get('location');
        if (!loc) break;
        if (hop === MAX_REDIRECTS) {
          throw new Error(`Too many redirects (exceeded limit of ${MAX_REDIRECTS})`);
        }
        currentUrl = new URL(loc, currentUrl).toString();
        if ([301, 302, 303].includes(status) && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          currentMethod = 'GET';
          currentBody = undefined;
        }
        continue;
      }

      const bytes = await readResponseBytesWithLimit(res, MAX_FETCH_RESPONSE_BYTES);
      const respHeaders: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        respHeaders[k.toLowerCase()] = v;
      });
      return JSON.stringify({
        ok: res.ok,
        status: res.status,
        statusText: res.statusText,
        url: currentUrl,
        body: new TextDecoder().decode(bytes),
        headers: respHeaders,
      });
    }
    throw new Error(`Too many redirects (exceeded limit of ${MAX_REDIRECTS})`);
  } catch (err: any) {
    return JSON.stringify({
      ok: false,
      status: 0,
      statusText: String(err?.message || err),
      url: urlStr,
      body: '',
      headers: {},
    });
  }
}

function handleCheerioBridge(opJson: string): string {
  const op = JSON.parse(opJson) as {
    html: string;
    action: string;
    selector?: string;
    arg?: string;
    steps?: Array<{ op: string; arg?: string | number }>;
  };
  const $ = cheerio.load(op.html);

  const selectByPath = () => {
    let cur = $(op.selector ?? '');
    if (op.steps) {
      for (const s of op.steps) {
        if (s.op === 'eq') cur = cur.eq(Number(s.arg));
        else if (s.op === 'first') cur = cur.first();
        else if (s.op === 'last') cur = cur.last();
        else if (s.op === 'next') cur = cur.next();
        else if (s.op === 'prev') cur = cur.prev();
        else if (s.op === 'find') cur = cur.find(String(s.arg ?? ''));
      }
    }
    return cur;
  };

  switch (op.action) {
    case 'doc_html':
      return JSON.stringify($.html());
    case 'text':
      return JSON.stringify(selectByPath().text());
    case 'html':
      return JSON.stringify(selectByPath().html() ?? '');
    case 'attr':
      return JSON.stringify(op.arg ? selectByPath().attr(op.arg) : undefined);
    case 'details': {
      const out: Array<{ id: string; text: string; html: string; attrs: Record<string, string> }> = [];
      selectByPath().each((idx, el) => {
        out.push({
          id: `doc:e${idx}`,
          text: $(el).text(),
          html: $.html(el),
          attrs: (el as any).attribs || {},
        });
      });
      return JSON.stringify(out);
    }
    case 'count':
      return JSON.stringify(selectByPath().length);
    case 'element_html': {
      const el = selectByPath();
      return JSON.stringify(el.length > 0 ? $.html(el.first()) : '');
    }
    case 'find_html': {
      const found = selectByPath().find(op.arg ?? '');
      const items: string[] = [];
      found.each((_, el) => {
        items.push($.html(el));
      });
      return JSON.stringify(items);
    }
    case 'next_html': {
      const n = selectByPath().next();
      return JSON.stringify(n.length > 0 ? $.html(n.first()) : '');
    }
    case 'prev_html': {
      const p = selectByPath().prev();
      return JSON.stringify(p.length > 0 ? $.html(p.first()) : '');
    }
    case 'items_html': {
      const items: string[] = [];
      selectByPath().each((_, el) => {
        items.push($.html(el));
      });
      return JSON.stringify(items);
    }
    default:
      throw new Error(`Unsupported cheerio bridge action: '${op.action}'`);
  }
}

function handleCryptoBridge(opJson: string): string {
  const op = JSON.parse(opJson) as {
    action: string;
    msg?: string;
    key?: string;
    encoding?: string;
    iv?: string;
    mode?: string;
  };
  const pickEnc = (name?: string) => {
    switch (name) {
      case 'Base64': return CryptoJS.enc.Base64;
      case 'Utf8': return CryptoJS.enc.Utf8;
      case 'Latin1': return CryptoJS.enc.Latin1;
      default: return CryptoJS.enc.Hex;
    }
  };
  const pickMode = (name?: string) => (name === 'ECB' ? CryptoJS.mode.ECB : CryptoJS.mode.CBC);

  switch (op.action) {
    case 'MD5': return CryptoJS.MD5(op.msg ?? '').toString(pickEnc(op.encoding));
    case 'SHA1': return CryptoJS.SHA1(op.msg ?? '').toString(pickEnc(op.encoding));
    case 'SHA256': return CryptoJS.SHA256(op.msg ?? '').toString(pickEnc(op.encoding));
    case 'SHA512': return CryptoJS.SHA512(op.msg ?? '').toString(pickEnc(op.encoding));
    case 'HmacMD5': return CryptoJS.HmacMD5(op.msg ?? '', op.key ?? '').toString(pickEnc(op.encoding));
    case 'HmacSHA1': return CryptoJS.HmacSHA1(op.msg ?? '', op.key ?? '').toString(pickEnc(op.encoding));
    case 'HmacSHA256': return CryptoJS.HmacSHA256(op.msg ?? '', op.key ?? '').toString(pickEnc(op.encoding));
    case 'HmacSHA512': return CryptoJS.HmacSHA512(op.msg ?? '', op.key ?? '').toString(pickEnc(op.encoding));
    case 'AES_encrypt': {
      const opts: Record<string, any> = { mode: pickMode(op.mode), padding: CryptoJS.pad.Pkcs7 };
      if (op.iv) opts.iv = CryptoJS.enc.Utf8.parse(op.iv);
      return CryptoJS.AES.encrypt(op.msg ?? '', op.key ?? '', opts).toString();
    }
    case 'AES_decrypt': {
      const opts: Record<string, any> = { mode: pickMode(op.mode), padding: CryptoJS.pad.Pkcs7 };
      if (op.iv) opts.iv = CryptoJS.enc.Utf8.parse(op.iv);
      return CryptoJS.AES.decrypt(op.msg ?? '', op.key ?? '', opts).toString(CryptoJS.enc.Utf8);
    }
    default:
      throw new Error(`Unsupported CryptoJS bridge action: '${op.action}'`);
  }
}

// Pure-JS shims evaluated inside the isolated QuickJS WASM context.
// No host objects ever cross the boundary — only JSON/strings.
const SANDBOX_BOOTSTRAP = `
(function() {
  var g = globalThis;
  g.module = { exports: {} };
  g.exports = g.module.exports;

  // Minimal WHATWG-compatible URL shim (QuickJS WASM has no built-in URL).
  if (typeof g.URL === 'undefined') {
    g.URL = function URL(input, base) {
      var raw = String(input);
      if (base !== undefined && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw)) {
        var b = new g.URL(String(base));
        if (raw.startsWith('/')) raw = b.origin + raw;
        else {
          var bp = b.pathname.replace(/\\/[^/]*$/, '/');
          raw = b.origin + bp + raw;
        }
      }
      var m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\/([^/?#]*)([^?#]*)(\\?[^#]*)?(#.*)?$/.exec(raw);
      if (!m) {
        var s = /^([a-zA-Z][a-zA-Z0-9+.-]*):([^#]*)(#.*)?$/.exec(raw);
        if (!s) throw new TypeError('Invalid URL: ' + raw);
        this.protocol = s[1].toLowerCase() + ':';
        this.username = '';
        this.password = '';
        this.host = '';
        this.hostname = '';
        this.port = '';
        this.origin = 'null';
        this.pathname = s[2] || '';
        this.search = '';
        this.hash = s[3] || '';
        this.href = raw;
        return;
      }
      var auth = m[2];
      var userinfo = '';
      var hostport = auth;
      var at = auth.lastIndexOf('@');
      if (at !== -1) {
        userinfo = auth.slice(0, at);
        hostport = auth.slice(at + 1);
      }
      if (!hostport) throw new TypeError('Invalid URL: ' + raw);
      var colon = userinfo.indexOf(':');
      this.protocol = m[1].toLowerCase() + ':';
      this.username = colon === -1 ? userinfo : userinfo.slice(0, colon);
      this.password = colon === -1 ? '' : userinfo.slice(colon + 1);
      this.host = hostport.toLowerCase();
      var hp = /^(?:\\[([^\\]]+)\\]|([^:]+))(?::(\\d+))?$/.exec(hostport);
      if (!hp) throw new TypeError('Invalid URL host: ' + raw);
      this.hostname = (hp[1] || hp[2]).toLowerCase();
      this.port = hp[3] || '';
      this.origin = this.protocol + '//' + this.host;
      this.pathname = m[3] || '/';
      this.search = m[4] || '';
      this.hash = m[5] || '';
      this.href = raw;
    };
    g.URL.prototype.toString = function() { return this.href; };
  }

  g.console = {
    log: function() { __native_console('log', JSON.stringify(Array.prototype.slice.call(arguments))); },
    info: function() { __native_console('info', JSON.stringify(Array.prototype.slice.call(arguments))); },
    warn: function() { __native_console('warn', JSON.stringify(Array.prototype.slice.call(arguments))); },
    error: function() { __native_console('error', JSON.stringify(Array.prototype.slice.call(arguments))); },
  };

  function makeHeaders(raw) {
    var map = {};
    if (raw && typeof raw === 'object') {
      Object.keys(raw).forEach(function(k) { map[String(k).toLowerCase()] = String(raw[k]); });
    }
    return {
      get: function(k) { return map[String(k).toLowerCase()] ?? null; },
      has: function(k) { return Object.prototype.hasOwnProperty.call(map, String(k).toLowerCase()); },
      forEach: function(cb) { Object.keys(map).forEach(function(k) { cb(map[k], k); }); },
    };
  }

  g.fetch = async function(url, options) {
    var opts = options || {};
    var headers = {};
    if (opts.headers && typeof opts.headers === 'object') {
      if (typeof opts.headers.forEach === 'function') {
        opts.headers.forEach(function(v, k) { headers[k] = String(v); });
      } else {
        Object.keys(opts.headers).forEach(function(k) { headers[k] = String(opts.headers[k]); });
      }
    }
    var follow = opts.redirect !== 'manual';
    var raw = await __native_fetch(
      String(url),
      String(opts.method || 'GET'),
      JSON.stringify(headers),
      opts.body != null ? String(opts.body) : '',
      follow
    );
    var res = JSON.parse(raw);
    if (res.status === 0) {
      throw new Error(res.statusText || 'Fetch failed');
    }
    return {
      ok: Boolean(res.ok),
      status: res.status,
      statusText: res.statusText || '',
      url: res.url || String(url),
      headers: makeHeaders(res.headers),
      text: async function() { return res.body; },
      json: async function() { return JSON.parse(res.body); },
    };
  };

  function makeSelection(docHtml, selector, steps) {
    var path = steps || [];
    function call(action, extra) {
      var payload = Object.assign({ html: docHtml, action: action, selector: selector, steps: path }, extra || {});
      return JSON.parse(__native_cheerio(JSON.stringify(payload)));
    }
    var sel = {
      text: function() { return call('text'); },
      attr: function(name) { return call('attr', { arg: String(name) }); },
      html: function() { return call('html'); },
      details: function() { return call('details'); },
      first: function() { return makeSelection(docHtml, selector, path.concat([{ op: 'first' }])); },
      last: function() { return makeSelection(docHtml, selector, path.concat([{ op: 'last' }])); },
      eq: function(i) { return makeSelection(docHtml, selector, path.concat([{ op: 'eq', arg: Number(i) }])); },
      find: function(sub) { return makeSelection(docHtml, selector, path.concat([{ op: 'find', arg: String(sub) }])); },
      next: function() { return makeSelection(docHtml, selector, path.concat([{ op: 'next' }])); },
      prev: function() { return makeSelection(docHtml, selector, path.concat([{ op: 'prev' }])); },
      each: function(cb) {
        var n = call('count');
        for (var i = 0; i < n; i++) {
          cb(i, makeSelection(docHtml, selector, path.concat([{ op: 'eq', arg: i }])));
        }
        return sel;
      },
    };
    return sel;
  }

  g.cheerio = {
    load: function(html) {
      var docHtml = String(html);
      var $ = function(selector) {
        return makeSelection(docHtml, String(selector));
      };
      $.html = function() {
        return JSON.parse(__native_cheerio(JSON.stringify({ html: docHtml, action: 'doc_html' })));
      };
      $.details = function(selector) {
        return $(selector).details();
      };
      return $;
    },
  };

  function makeHashResult(action, msg, key) {
    return {
      toString: function(enc) {
        var encName = (enc && enc.__name) ? enc.__name : 'Hex';
        return __native_crypto(JSON.stringify({ action: action, msg: String(msg), key: key !== undefined ? String(key) : undefined, encoding: encName }));
      },
    };
  }

  g.CryptoJS = {
    MD5: function(m) { return makeHashResult('MD5', m); },
    SHA1: function(m) { return makeHashResult('SHA1', m); },
    SHA256: function(m) { return makeHashResult('SHA256', m); },
    SHA512: function(m) { return makeHashResult('SHA512', m); },
    HmacMD5: function(m, k) { return makeHashResult('HmacMD5', m, k); },
    HmacSHA1: function(m, k) { return makeHashResult('HmacSHA1', m, k); },
    HmacSHA256: function(m, k) { return makeHashResult('HmacSHA256', m, k); },
    HmacSHA512: function(m, k) { return makeHashResult('HmacSHA512', m, k); },
    AES: {
      encrypt: function(msg, key, opts) {
        return {
          toString: function() {
            return __native_crypto(JSON.stringify({
              action: 'AES_encrypt',
              msg: String(msg),
              key: String(key),
              iv: opts && opts.iv ? String(opts.iv) : undefined,
              mode: opts && opts.mode && opts.mode.__name ? opts.mode.__name : 'CBC',
            }));
          },
        };
      },
      decrypt: function(msg, key, opts) {
        return {
          toString: function() {
            return __native_crypto(JSON.stringify({
              action: 'AES_decrypt',
              msg: String(msg),
              key: String(key),
              iv: opts && opts.iv ? String(opts.iv) : undefined,
              mode: opts && opts.mode && opts.mode.__name ? opts.mode.__name : 'CBC',
            }));
          },
        };
      },
    },
    enc: {
      Hex: { __name: 'Hex' },
      Base64: { __name: 'Base64' },
      Utf8: { __name: 'Utf8' },
      Latin1: { __name: 'Latin1' },
    },
    mode: {
      CBC: { __name: 'CBC' },
      ECB: { __name: 'ECB' },
    },
    pad: {
      Pkcs7: { __name: 'Pkcs7' },
    },
  };

  g.require = function(id) {
    if (id === 'cheerio' || id === 'cheerio-without-node-native' || id === 'react-native-cheerio') return g.cheerio;
    if (id === 'crypto-js') return g.CryptoJS;
    throw new Error("Module '" + id + "' is not available in sandbox (bundle must be self-contained)");
  };
})();
`;

export function verifyBundleIntegrity(
  manifest: JsDadManifest,
  bundleBytes: Buffer,
  skipIntegrity = false
): void {
  if (bundleBytes.byteLength > MAX_JS_BUNDLE_BYTES) {
    throw new Error(
      `JS bundle for addon '${manifest.id}' exceeds 7 MB size limit (${bundleBytes.byteLength} bytes)`
    );
  }
  // Ensure valid UTF-8 (matches delulu_core installer.rs)
  new TextDecoder('utf-8', { fatal: true }).decode(bundleBytes);

  if (skipIntegrity) return;
  const expected = manifest.bundle.sha256.trim().toLowerCase();
  const actual = crypto.createHash('sha256').update(bundleBytes).digest('hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  const actualBuf = Buffer.from(actual, 'hex');
  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error(
      `JS bundle SHA-256 mismatch for addon '${manifest.id}': expected ${expected}, got ${actual}`
    );
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Watchdog timeout (${ms}ms) exceeded while running '${label}'`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Tests a sandboxed JavaScript addon bundle against public-domain fixtures
 * inside an isolated WebAssembly QuickJS runtime (matching delulu_core limits).
 */
export async function testJsAddon(
  manifest: JsDadManifest,
  bundleCode: string | Buffer,
  fixtures: DadTestFixture[],
  apiKey?: string,
  options: TestJsAddonOptions = {}
): Promise<JsTestOutcome> {
  const warnings: string[] = [];
  const results: ProbeResult[] = [];
  let producedData = false;
  let gateOnlyCount = 0;

  // 1. Validate manifest first (matches delulu_core installer.rs order).
  const manifestCheck = validateManifest(manifest);
  if (!manifestCheck.valid) {
    throw new Error(`Manifest is invalid: ${manifestCheck.errors.join('; ')}`);
  }

  // 2. Verify size ceiling, UTF-8, and SHA-256 integrity.
  const bundleBytes = Buffer.isBuffer(bundleCode) ? bundleCode : Buffer.from(bundleCode, 'utf-8');
  verifyBundleIntegrity(manifest, bundleBytes, options.skipIntegrity);
  const codeStr = bundleBytes.toString('utf-8');

  // 3. Spin up an isolated QuickJS WASM context (memory/stack/watchdog parity with delulu_core).
  await getQuickJS(); // Ensure WASM module is loaded cleanly.
  const ctx = await newAsyncContext();
  const runtime = ctx.runtime;
  runtime.setMemoryLimit(JS_MEMORY_LIMIT_BYTES);
  runtime.setMaxStackSize(JS_MAX_STACK_SIZE_BYTES);

  let deadline = 0;
  runtime.setInterruptHandler(() => deadline > 0 && Date.now() > deadline);

  const allowPrivate = Boolean(options.allowPrivateNetwork);

  try {
    // Register string-only native bridges (zero host objects enter QuickJS).
    const consoleFn = ctx.newFunction('__native_console', (levelHandle, argsJsonHandle) => {
      const level = ctx.getString(levelHandle);
      const raw = ctx.getString(argsJsonHandle);
      try {
        const parsed = JSON.parse(raw);
        if (level === 'error') console.error(...parsed);
        else if (level === 'warn') console.warn(...parsed);
        else if (level === 'info') console.info(...parsed);
        else console.log(...parsed);
      } catch {
        console.log(raw);
      }
    });
    ctx.setProp(ctx.global, '__native_console', consoleFn);
    consoleFn.dispose();

    const cheerioFn = ctx.newFunction('__native_cheerio', (opJsonHandle) => {
      const out = handleCheerioBridge(ctx.getString(opJsonHandle));
      return ctx.newString(out);
    });
    ctx.setProp(ctx.global, '__native_cheerio', cheerioFn);
    cheerioFn.dispose();

    const cryptoFn = ctx.newFunction('__native_crypto', (opJsonHandle) => {
      const out = handleCryptoBridge(ctx.getString(opJsonHandle));
      return ctx.newString(out);
    });
    ctx.setProp(ctx.global, '__native_crypto', cryptoFn);
    cryptoFn.dispose();

    const fetchFn = ctx.newAsyncifiedFunction(
      '__native_fetch',
      async (urlH, methodH, headersH, bodyH, followH) => {
        const out = await guardedFetchJson(
          ctx.getString(urlH),
          ctx.getString(methodH),
          ctx.getString(headersH),
          ctx.getString(bodyH),
          ctx.dump(followH) !== false,
          allowPrivate
        );
        return ctx.newString(out);
      }
    );
    ctx.setProp(ctx.global, '__native_fetch', fetchFn);
    fetchFn.dispose();

    // Bootstrap QuickJS shims + evaluate user bundle under watchdog.
    deadline = Date.now() + MODULE_WATCHDOG_MS;
    const bootRes = ctx.evalCode(SANDBOX_BOOTSTRAP, 'bootstrap.js');
    if (bootRes.error) {
      const errDump = ctx.dump(bootRes.error);
      bootRes.error.dispose();
      throw new Error(`Failed to initialize QuickJS sandbox: ${JSON.stringify(errDump)}`);
    }
    bootRes.value.dispose();

    const bundleRes = ctx.evalCode(`(function(){\n${codeStr}\n})();`, 'bundle.js');
    if (bundleRes.error) {
      const errDump = ctx.dump(bundleRes.error);
      bundleRes.error.dispose();
      throw new Error(`Failed to execute bundle: ${errDump?.message || JSON.stringify(errDump)}`);
    }
    bundleRes.value.dispose();
    deadline = 0;

    // 4. Verify declared capability exports.
    const caps = new Set(manifest.capabilities);
    const checkExport = (name: string) => {
      const r = ctx.evalCode(
        `(function(){ var m = (module && module.exports) ? module.exports : {}; if (m.default && typeof m.default === 'object') m = m.default; return typeof (m.${name} || (exports && exports.${name}) || globalThis.${name}) === 'function'; })()`
      );
      if (r.error) {
        r.error.dispose();
        return false;
      }
      const ok = Boolean(ctx.dump(r.value));
      r.value.dispose();
      return ok;
    };

    if ((caps.has('direct_stream') || caps.has('torrent')) && !checkExport('getStreams')) {
      throw new Error(`Addon declares 'direct_stream'/'torrent' but does not export 'getStreams' function.`);
    }
    if (caps.has('meta') && !checkExport('getMeta')) {
      throw new Error(`Addon declares 'meta' but does not export 'getMeta' function.`);
    }
    if (caps.has('subtitle') && !checkExport('getSubtitles')) {
      throw new Error(`Addon declares 'subtitle' but does not export 'getSubtitles' function.`);
    }

    const allowedStreamTypes = allowedStreamTypesForCapabilities(manifest.capabilities);
    const declaresKeyGate = Boolean(manifest.apiKey);

    async function invokeHandler(handlerName: string, reqObj: Record<string, unknown>, timeoutMs: number): Promise<any> {
      const script = `
        (async function() {
          var m = (module && module.exports) ? module.exports : {};
          if (m.default && typeof m.default === 'object') m = m.default;
          var fn = m.${handlerName} || (exports && exports.${handlerName}) || globalThis.${handlerName};
          var args = JSON.parse(${JSON.stringify(JSON.stringify(reqObj))});
          var res = await fn(args);
          return JSON.stringify({ ok: true, data: res === undefined ? null : res });
        })().catch(function(e) {
          return JSON.stringify({ ok: false, error: (e && e.message) ? String(e.message) : String(e) });
        });
      `;
      deadline = Date.now() + timeoutMs;
      try {
        const evalRes = ctx.evalCode(script, `invoke_${handlerName}.js`);
        if (evalRes.error) {
          const errDump = ctx.dump(evalRes.error);
          evalRes.error.dispose();
          throw new Error(errDump?.message || JSON.stringify(errDump));
        }
        const promiseHandle = evalRes.value;
        const resolved = ctx.resolvePromise(promiseHandle);
        promiseHandle.dispose();
        // Pump QuickJS microtask queue so async handlers settle immediately.
        const pump = runtime.executePendingJobs();
        if (pump.error) {
          const errDump = ctx.dump(pump.error);
          pump.error.dispose();
          throw new Error(errDump?.message || JSON.stringify(errDump));
        }
        const promiseRes = await withTimeout(resolved, timeoutMs, handlerName);
        if (promiseRes.error) {
          const errDump = ctx.dump(promiseRes.error);
          promiseRes.error.dispose();
          throw new Error(errDump?.message || JSON.stringify(errDump));
        }
        const rawOut = ctx.getString(promiseRes.value);
        promiseRes.value.dispose();
        const parsed = JSON.parse(rawOut);
        if (!parsed.ok) throw new Error(parsed.error || 'Handler failed');
        return parsed.data;
      } finally {
        deadline = 0;
      }
    }

    // 5. Probe handlers with fixtures.
    for (const fixture of fixtures) {
      const req = {
        tmdb_id: fixture.tmdb_id,
        media_type: fixture.media_type,
        s: fixture.s,
        e: fixture.e,
        auth: apiKey,
        tmdbId: fixture.tmdb_id,
        mediaType: fixture.media_type,
        season: fixture.s,
        episode: fixture.e,
        apiKey,
      };

      if (caps.has('direct_stream') || caps.has('torrent')) {
        const label = `${fixture.title} - getStreams (${manifest.capabilities.filter((c) => c === 'direct_stream' || c === 'torrent').join('+')})`;
        try {
          const items = await invokeHandler('getStreams', req, STREAMS_WATCHDOG_MS);
          if (!Array.isArray(items)) {
            results.push({ route: 'streams', label, url: 'js:getStreams', status: 'fail', detail: `getStreams must return an array, got ${typeof items}` });
          } else {
            const val = validateStreamItems(items, { allowedTypes: allowedStreamTypes });
            if (!val.valid) {
              results.push({ route: 'streams', label, url: 'js:getStreams', status: 'fail', detail: `Contract validation failed: ${val.errors.join('; ')}` });
            } else if (items.length === 0) {
              if (declaresKeyGate && !apiKey) {
                gateOnlyCount++;
                results.push({ route: 'streams', label, url: 'js:getStreams', status: 'ok', detail: `Returned 0 streams (expected for unauthenticated probe against key-gated addon)` });
              } else {
                results.push({ route: 'streams', label, url: 'js:getStreams', status: 'warn', detail: `Returned 0 streams for valid public fixture` });
              }
            } else {
              producedData = true;
              const qualities = items.map((i: any) => i.resolution || i.quality || i.type).join(', ');
              results.push({ route: 'streams', label, url: 'js:getStreams', status: 'ok', detail: `Returned ${items.length} stream(s) [${qualities}]` });
            }
          }
        } catch (err: any) {
          if (declaresKeyGate && !apiKey && /unauthorized|auth|key/i.test(err.message)) {
            gateOnlyCount++;
            results.push({ route: 'streams', label, url: 'js:getStreams', status: 'ok', detail: `Rejected unauthenticated probe gracefully: ${err.message}` });
          } else {
            results.push({ route: 'streams', label, url: 'js:getStreams', status: 'fail', detail: `Thrown exception: ${err.message || err}` });
          }
        }
      }

      if (caps.has('meta')) {
        const label = `${fixture.title} - getMeta`;
        const metaReq = {
          tmdb_id: fixture.tmdb_id,
          media_type: fixture.media_type,
          s: fixture.s,
          e: undefined,
          auth: apiKey,
          tmdbId: fixture.tmdb_id,
          mediaType: fixture.media_type,
          season: fixture.s,
          episode: undefined,
          apiKey,
        };
        try {
          const meta = await invokeHandler('getMeta', metaReq, META_WATCHDOG_MS);
          if (meta == null) {
            results.push({ route: 'meta', label, url: 'js:getMeta', status: 'warn', detail: `Returned null (no metadata found)` });
          } else {
            const val = validateMetaResponse(meta);
            if (!val.valid) {
              results.push({ route: 'meta', label, url: 'js:getMeta', status: 'fail', detail: `Contract validation failed: ${val.errors.join('; ')}` });
            } else {
              producedData = true;
              const epCount = meta.episode_imdb_ratings ? Object.keys(meta.episode_imdb_ratings).length : 0;
              const tm = meta.tomatometer ? `${meta.tomatometer.score}% (${meta.tomatometer.state})` : 'none';
              const pm = meta.popcornmeter ? `${meta.popcornmeter.score}% (${meta.popcornmeter.state})` : 'none';
              results.push({
                route: 'meta',
                label,
                url: 'js:getMeta',
                status: 'ok',
                detail: `Returned valid metadata (overall: ${meta.overall_imdb_rating ?? 'none'}, episodes: ${epCount}, rt: ${tm} / ${pm}, mc: ${meta.metacritic_score ?? 'none'})`,
              });
            }
          }
        } catch (err: any) {
          results.push({ route: 'meta', label, url: 'js:getMeta', status: 'fail', detail: `Thrown exception: ${err.message || err}` });
        }
      }

      if (caps.has('subtitle')) {
        const label = `${fixture.title} - getSubtitles`;
        try {
          const subs = await invokeHandler('getSubtitles', req, SUBTITLES_WATCHDOG_MS);
          if (!Array.isArray(subs)) {
            results.push({ route: 'subtitles', label, url: 'js:getSubtitles', status: 'fail', detail: `getSubtitles must return an array, got ${typeof subs}` });
          } else {
            const val = validateSubtitleItems(subs);
            if (!val.valid) {
              results.push({ route: 'subtitles', label, url: 'js:getSubtitles', status: 'fail', detail: `Contract validation failed: ${val.errors.join('; ')}` });
            } else if (subs.length === 0) {
              results.push({ route: 'subtitles', label, url: 'js:getSubtitles', status: 'warn', detail: `Returned 0 subtitle tracks` });
            } else {
              producedData = true;
              results.push({ route: 'subtitles', label, url: 'js:getSubtitles', status: 'ok', detail: `Returned ${subs.length} subtitle track(s)` });
            }
          }
        } catch (err: any) {
          results.push({ route: 'subtitles', label, url: 'js:getSubtitles', status: 'fail', detail: `Thrown exception: ${err.message || err}` });
        }
      }
    }
  } finally {
    ctx.dispose();
  }

  return {
    manifest: { name: manifest.name, id: manifest.id, capabilities: manifest.capabilities },
    results,
    producedData,
    warnings,
    gateExercisedOnly: results.length > 0 && gateOnlyCount === results.length,
  };
}
