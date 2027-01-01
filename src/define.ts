import { HttpDadManifest, JsDadManifest, DadManifest, DadCapability, validateManifest } from './manifest.js';
import { DadError, DadErrorCode, DAD_ERROR_STATUS, isErrorResponse, looksLikeErrorPayload, validateErrorResponse } from './errors.js';
import {
  DadRequest,
  DadMetaResponse,
  DadStreamItem,
  DadSubtitleItem,
  validateMetaResponse,
  validateStreamItems,
  validateSubtitleItems,
  allowedStreamTypesForCapabilities,
} from './responses.js';

export interface DadAddonHandlers {
  /** Handler called when Delulu Core requests metadata (if 'meta' capability declared) */
  getMeta?: (req: DadRequest) => Promise<DadMetaResponse | null>;

  /** Handler called when Delulu Core requests streams (if 'direct_stream' or 'torrent' capability declared) */
  getStreams?: (req: DadRequest) => Promise<DadStreamItem[]>;

  /** Handler called when Delulu Core requests subtitles (if 'subtitle' capability declared) */
  getSubtitles?: (req: DadRequest) => Promise<DadSubtitleItem[]>;
}

export interface HttpAddonDefinition extends DadAddonHandlers {
  manifest: HttpDadManifest;
}

export interface JsAddonDefinition extends DadAddonHandlers {
  manifest: JsDadManifest;
}

export type AnyAddonDefinition = HttpAddonDefinition | JsAddonDefinition;

/**
 * Optional operational hooks for the HTTP adapter. The default deliberately
 * logs no exception details: upstream errors regularly contain credentials,
 * tokens, or internal URLs. Applications that have a redacting, access-
 * controlled logger can opt in to receiving the original error here.
 */
export interface HttpAddonHandlerOptions {
  onUnexpectedError?: (error: unknown) => void;
}

/**
 * Every declared DAD capability has exactly one handler it maps to.
 * Used to enforce capability <-> handler consistency at definition time.
 */
const CAPABILITY_HANDLERS: Record<DadCapability, keyof DadAddonHandlers> = {
  meta: 'getMeta',
  direct_stream: 'getStreams',
  torrent: 'getStreams',
  subtitle: 'getSubtitles',
};

/**
 * Hard validation at definition/load time (throws on violation):
 *  1. The manifest itself must be structurally valid.
 *  2. Every DECLARED capability must have its matching handler implemented.
 *  3. Every implemented handler must be covered by a declared capability.
 * Catches misconfigured addons before they ever reach Delulu Core.
 */
function assertAddonDefinition(def: AnyAddonDefinition): void {
  // At define time in source code, if JS addon manifest has an empty sha256 or bundle url,
  // provide a placeholder so developers don't have a circular hash dependency before bundling.
  let manifestToCheck = def.manifest;
  if (manifestToCheck.type === 'js' && manifestToCheck.bundle) {
    const b = manifestToCheck.bundle;
    const sha = (!b.sha256 || b.sha256.trim() === '') ? '0'.repeat(64) : b.sha256;
    const url = (!b.url || b.url.trim() === '') ? 'https://localhost/bundle.js' : b.url;
    manifestToCheck = { ...manifestToCheck, bundle: { ...b, url, sha256: sha } };
  }

  const manifestCheck = validateManifest(manifestToCheck);
  if (!manifestCheck.valid) {
    throw new TypeError(
      `DAD addon '${def.manifest.id}' has an invalid manifest: ${manifestCheck.errors.join('; ')}`
    );
  }

  const caps: DadCapability[] = def.manifest.capabilities ?? [];
  const capabilitiesByHandler = new Map<keyof DadAddonHandlers, DadCapability>();

  for (const cap of caps) {
    const handler = CAPABILITY_HANDLERS[cap];
    capabilitiesByHandler.set(handler, cap);
    if (!def[handler]) {
      throw new TypeError(
        `DAD addon '${def.manifest.id}' declares capability '${cap}' but does not implement handler '${handler}'.`
      );
    }
  }

  const allHandlers = Object.values(CAPABILITY_HANDLERS) as (keyof DadAddonHandlers)[];
  const implementedHandlers = (Object.keys(def) as (keyof DadAddonHandlers)[]).filter(
    (k) => allHandlers.includes(k) && Boolean(def[k])
  );
  for (const h of implementedHandlers) {
    if (!capabilitiesByHandler.has(h)) {
      const candidates = (Object.keys(CAPABILITY_HANDLERS) as DadCapability[]).filter(
        (c) => CAPABILITY_HANDLERS[c] === h
      );
      throw new TypeError(
        `DAD addon '${def.manifest.id}' implements handler '${h}' but does not declare the matching capability. ` +
          `Declare one of: ${candidates.map((c) => `'${c}'`).join(', ')}.`
      );
    }
  }
}

/**
 * Define a type-safe HTTP DAD Addon.
 * The manifest is validated as-is: `logo` is the developer's choice, and the
 * client renders its own static default when it is omitted.
 */
export function defineHttpAddon(def: HttpAddonDefinition): HttpAddonDefinition {
  assertAddonDefinition(def);
  return def;
}

/**
 * Define a type-safe JavaScript DAD Addon for execution inside Delulu Core's QuickJS sandbox.
 * The manifest is validated as-is: `logo` is the developer's choice, and the
 * client renders its own static default when it is omitted.
 * Enforces manifest validity and capability <-> handler consistency at definition time.
 */
export function defineJsAddon(def: JsAddonDefinition): JsAddonDefinition {
  const normalized: JsAddonDefinition = def;
  assertAddonDefinition(normalized);

  // If running in CommonJS environment, also attach handlers to module.exports if present
  const gMod = typeof globalThis !== 'undefined' ? (globalThis as any).module : undefined;
  if (gMod && gMod.exports) {
    if (normalized.getStreams) gMod.exports.getStreams = normalized.getStreams;
    if (normalized.getMeta) gMod.exports.getMeta = normalized.getMeta;
    if (normalized.getSubtitles) gMod.exports.getSubtitles = normalized.getSubtitles;
    gMod.exports.manifest = normalized.manifest;
  }
  return normalized;
}

/**
 * Universal defineAddon helper that automatically delegates to `defineJsAddon`
 * or `defineHttpAddon` based on `manifest.type`.
 */
export function defineAddon(def: HttpAddonDefinition): HttpAddonDefinition;
export function defineAddon(def: JsAddonDefinition): JsAddonDefinition;
export function defineAddon(def: AnyAddonDefinition): AnyAddonDefinition {
  if (def.manifest.type === 'js') {
    return defineJsAddon(def as JsAddonDefinition);
  }
  return defineHttpAddon(def as HttpAddonDefinition);
}

const CORS_HEADERS = {
  'Content-Type': 'application/json',
  'X-Content-Type-Options': 'nosniff',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

function truncateSegment(value: string, max = 60): string {
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: CORS_HEADERS,
  });
}

function errorResponse(code: DadErrorCode, error_message: string): Response {
  return jsonResponse({ error: code, error_message }, DAD_ERROR_STATUS[code]);
}

function toErrorResponse(e: unknown, onUnexpectedError?: (error: unknown) => void): Response {
  if (e instanceof DadError) {
    return errorResponse(e.code, e.message);
  }
  // Anything that is not an explicit DadError is an unexpected bug. Do not
  // write its message to the default log: connection strings, API tokens, and
  // internal URLs often appear there. Hosts with a redacting logger can opt in
  // through onUnexpectedError.
  try {
    onUnexpectedError?.(e);
  } catch {
    // Observability must never turn an already-failed request into a crash.
  }
  return errorResponse('internal_error', 'Internal addon error.');
}

/** Serialize an addon-controlled value without allowing a cyclic/BigInt/etc.
 * value to escape the adapter as an unhandled exception. */
function handlerJsonResponse(data: unknown, status = 200): Response {
  try {
    return jsonResponse(data, status);
  } catch {
    return errorResponse('invalid_response', 'Handler returned a response that cannot be serialized as JSON.');
  }
}

/**
 * If a handler returned something shaped like a DAD error, answer it as one.
 *
 * A valid `{ error, error_message }` object passes through with its own status;
 * a malformed one is reported as `invalid_response` naming what went wrong
 * instead of falling through to the success validator.
 *
 * Returns null when the payload isn't error-shaped at all (the normal case).
 */
function errorOrMalformedError(raw: unknown): Response | null {
  if (isErrorResponse(raw)) {
    return handlerJsonResponse(raw, DAD_ERROR_STATUS[raw.error]);
  }
  if (!looksLikeErrorPayload(raw)) return null;
  const check = validateErrorResponse(raw);
  return errorResponse(
    'invalid_response',
    `Handler returned an object with an 'error' field that is not a valid DAD error response: ${check.errors.join(
      ' '
    )}. Return a well-formed { error, error_message } pair, or throw DadError instead.`
  );
}

/**
 * Standard HTTP Request Router for HTTP DAD Addons.
 * Compatible with Cloudflare Workers, Node.js (via native fetch / Web Standard Request), Bun, Deno, Fastify, and Next.js.
 *
 * The addon's OWN `manifest.json` is the contract: it declares `baseUrl`,
 * `capabilities`, and the optional `apiKey` gate. HTTP addons are UNSIGNED by
 * design (no artifact to protect); this server only serves data.
 * HARDENED extensionless, path-segment routes (Strictly GET):
 * - GET /streams/{media_type}/{tmdb_id}[/{season}[/{episode}]]  -> Resolves streams
 * - GET /meta/{media_type}/{tmdb_id}[/{season}]                 -> Resolves meta (title ratings & per-season episode ratings)
 * - GET /subtitles/{media_type}/{tmdb_id}[/{season}[/{episode}]] -> Resolves subtitles (per-episode)
 * - OPTIONS *                                                   -> CORS preflight
 *
 * Path URLs are the only accepted shape: extensionless path segments, no
 * `.../meta/movie/tt0137523.json` suffix, no query-string routes.
 *
 * API keys arrive as `Authorization: Bearer <key>` on every request and are
 * injected into the request as `auth`. If the manifest sets `apiKey.required`,
 * a request WITHOUT a key is rejected 401 before any handler runs; otherwise
 * the key is optional and a bad key is a 401 the backend decides to raise.
 */
export function createHttpAddonHandler(
  addon: HttpAddonDefinition,
  options: HttpAddonHandlerOptions = {}
): (request: Request) => Promise<Response> {
  return async function handleRequest(request: Request): Promise<Response> {
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return errorResponse('bad_request', 'Malformed request URL.');
    }

    // 1. CORS Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: CORS_HEADERS });
    }

    // Strictly enforce GET method
    if (request.method !== 'GET') {
      return errorResponse('method_not_allowed', 'DAD HTTP addons strictly use GET requests.');
    }

    const pathname = url.pathname.replace(/\/+$/, '');

    // The addon's OWN manifest is part of its HTTP contract: install/discovery
    // and `dad test` fetch it at `{baseUrl}/manifest.json`. Serve the validated
    // manifest here so every deployment (Workers, Node, Deno, ...) exposes it
    // with zero extra code - matching what `dad dev` already served.
    if (pathname === '/manifest.json' || pathname === '/manifest') {
      return handlerJsonResponse(addon.manifest);
    }

    // Health check endpoints are universal across local & HTTP addons:
    // 4 fields, ungated even when apiKey.required is true.
    if (pathname === '/health' || pathname === '/healthCheck' || pathname === '/ping') {
      return handlerJsonResponse({
        ok: true,
        addon_id: addon.manifest.id,
        name: addon.manifest.name,
        version: addon.manifest.version,
      });
    }

    const segments = pathname.split('/').filter(Boolean);
    const route = segments[0] as string | undefined;

    // Reject query strings on DAD routes (matches contract in README.md).
    if (url.search !== '') {
      return errorResponse(
        'bad_request',
        'DAD routes do not accept query strings - use extensionless path segments instead.'
      );
    }

    // DAD data routes are extensionless - any file extension is a 400. The
    // one exception is the addon's own `/manifest.json`, served above.
    if (pathname.includes('.')) {
      return errorResponse(
        'bad_request',
        `DAD routes are extensionless by design - no '.json' or any file extension. ` +
          `Request '/${truncateSegment(route ?? 'streams')}/{media_type}/{tmdb_id}' instead.`
      );
    }

    if (route !== 'meta' && route !== 'streams' && route !== 'subtitles') {
      return errorResponse('not_found', `Not found: ${truncateSegment(pathname)}`);
    }
    if (segments.length < 3) {
      return errorResponse(
        'bad_request',
        `Malformed DAD request '${truncateSegment(pathname)}' - expected ` +
          `'/${route}/{media_type}/{tmdb_id}[/{season}[/{episode}]]'`
      );
    }

    // Result object rather than a `DadRequest | string` union: both branches
    // hold strings, so a message can never be mistaken for a parsed request.
    type ParseOutcome = { ok: true; request: DadRequest } | { ok: false; error: string };

    function parsePathRequest(): ParseOutcome {
      const fail = (error: string): ParseOutcome => ({ ok: false, error });

      const mediaTypeSegment = segments[1];
      if (mediaTypeSegment !== 'movie' && mediaTypeSegment !== 'tv') {
        return fail(`Invalid 'media_type' - must be 'movie' or 'tv' (got '${truncateSegment(mediaTypeSegment)}')`);
      }

      const idSegment = segments[2];
      const numericId = Number(idSegment);
      if (!/^[1-9]\d*$/.test(idSegment) || !Number.isSafeInteger(numericId)) {
        return fail(`Invalid 'tmdb_id' - must be a positive integer (e.g. '/${route}/movie/550'), got '${truncateSegment(idSegment)}'`);
      }

      // Movies have no seasons or episodes - reject extra segments outright
      // rather than silently parsing and forwarding s/e to the handler.
      if (mediaTypeSegment === 'movie' && segments.length > 3) {
        return fail(
          `'season'/'episode' segments are TV-only - got '/${route}/movie/${idSegment}/${segments
            .slice(3)
            .join('/')}'. Use '/${route}/movie/${idSegment}' instead.`
        );
      }

      let s: number | undefined;
      let e: number | undefined;

      // Season/episode segments are optional on every route:
      //   3 segments -> movie / season-agnostic TV show
      //   4 segments -> season only   (e.g. /meta/tv/{tmdb_id}/{season})
      //   5 segments -> season+episode (e.g. /subtitles/tv/{tmdb_id}/{season}/{episode})
      if (segments.length > 5) {
        return fail(`Malformed DAD request - too many segments. Max is '/${route}/{media_type}/{tmdb_id}/{season}/{episode}'`);
      }
      if (route === 'meta' && segments.length > 4) {
        return fail(
          `Episode-level requests are forbidden on /meta. Query the season ('/meta/tv/{tmdb_id}/{season}') to receive all episode ratings at once.`
        );
      }
      if (segments.length >= 4) {
        if (!/^\d+$/.test(segments[3])) {
          return fail("Invalid 's' (season) - must be an integer");
        }
        s = parseInt(segments[3], 10);
        if (!Number.isSafeInteger(s)) {
          return fail("Invalid 's' (season) - out of safe integer range");
        }
      }
      if (segments.length === 5) {
        if (!/^\d+$/.test(segments[4])) {
          return fail("Invalid 'e' (episode) - must be an integer");
        }
        e = parseInt(segments[4], 10);
        if (!Number.isSafeInteger(e)) {
          return fail("Invalid 'e' (episode) - out of safe integer range");
        }
      }

      const authHeader = request.headers.get('authorization');
      let auth: string | undefined;
      if (authHeader) {
        const match = /^Bearer\s+(\S+)$/i.exec(authHeader);
        if (!match) {
          return fail("Invalid 'Authorization' header - must be 'Bearer <apiKey>'");
        }
        auth = match[1];
      }

      return {
        ok: true,
        request: {
          tmdb_id: numericId,
          media_type: mediaTypeSegment as DadRequest['media_type'],
          s,
          e,
          auth,
        },
      };
    }

    const parsed = parsePathRequest();
    if (!parsed.ok) {
      return errorResponse('bad_request', parsed.error);
    }
    const req = parsed.request;

    // Enforce a declared `apiKey.required` gate before any handler runs.
    if (addon.manifest.apiKey?.required === true && req.auth === undefined) {
      return errorResponse(
        'unauthorized',
        `This addon requires an API key${
          addon.manifest.apiKey.pageUrl ? ` - get one at ${addon.manifest.apiKey.pageUrl}` : ''
        }.`
      );
    }

    // 3. Streams Endpoint (/streams/{media_type}/{tmdb_id}[/{season}[/{episode}]])
    if (route === 'streams') {
      if (!addon.getStreams) {
        return errorResponse(
          'not_found',
          `Addon '${addon.manifest.id}' does not declare 'direct_stream' or 'torrent' - no streams capability to serve.`
        );
      }
      let raw: unknown;
      try {
        raw = (await addon.getStreams(req)) ?? [];
      } catch (e: unknown) {
        return toErrorResponse(e, options.onUnexpectedError);
      }
      const errored = errorOrMalformedError(raw);
      if (errored) return errored;
      const streamCheck = validateStreamItems(raw, {
        allowedTypes: allowedStreamTypesForCapabilities(addon.manifest.capabilities),
      });
      if (!streamCheck.valid) {
        return errorResponse('invalid_response', `Invalid stream response: ${streamCheck.errors.join(' ')}`);
      }
      return handlerJsonResponse(raw);
    }

    // 4. Meta Endpoint (/meta/{media_type}/{tmdb_id})
    if (route === 'meta') {
      if (!addon.getMeta) {
        return errorResponse('not_found', `Addon '${addon.manifest.id}' does not declare the 'meta' capability.`);
      }
      let raw: unknown;
      try {
        raw = (await addon.getMeta(req)) ?? null;
      } catch (e: unknown) {
        return toErrorResponse(e, options.onUnexpectedError);
      }
      const errored = errorOrMalformedError(raw);
      if (errored) return errored;
      const metaCheck = validateMetaResponse(raw);
      if (!metaCheck.valid) {
        return errorResponse('invalid_response', `Invalid meta response: ${metaCheck.errors.join(' ')}`);
      }
      return handlerJsonResponse(raw);
    }

    // 5. Subtitles Endpoint (/subtitles/{media_type}/{tmdb_id}[/{season}[/{episode}]])
    if (route === 'subtitles') {
      if (!addon.getSubtitles) {
        return errorResponse(
          'not_found',
          `Addon '${addon.manifest.id}' does not declare the 'subtitle' capability.`
        );
      }
      let raw: unknown;
      try {
        raw = (await addon.getSubtitles(req)) ?? [];
      } catch (e: unknown) {
        return toErrorResponse(e, options.onUnexpectedError);
      }
      const errored = errorOrMalformedError(raw);
      if (errored) return errored;
      const subtitleCheck = validateSubtitleItems(raw);
      if (!subtitleCheck.valid) {
        return errorResponse('invalid_response', `Invalid subtitle response: ${subtitleCheck.errors.join(' ')}`);
      }
      return handlerJsonResponse(raw);
    }

    return errorResponse('not_found', `Not found: ${pathname}`);
  };
}
