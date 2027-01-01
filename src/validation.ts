/**
 * Small, shared validation primitives used across manifest.ts and
 * responses.ts. Pulled out specifically to kill duplication: before this
 * module existed, "is this an HTTPS URL" was reimplemented several times
 * (twice as a strict `new URL()` check, twice as a looser regex in
 * manifest.ts/responses.ts - the regex form accepts strings like
 * 'https://.' that aren't actually valid URLs), and the `{ required,
 * pageUrl }` apiKey shape was validated in more than one place with
 * near-identical logic and different error wording.
 *
 * Nothing here is addon-domain-specific - these are the primitives the
 * DAD-specific validators in the other modules are built from.
 */

/**
 * True only for a well-formed HTTPS URL. Uses `new URL()` rather than a
 * regex prefix check, so a string that merely STARTS WITH 'https://' but
 * isn't actually parseable (e.g. 'https://.') is correctly rejected.
 */
export function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

/**
 * Same as `isHttpsUrl`, but also rejects a path, query string, or fragment -
 * for fields like `baseUrl` where the value must be a bare origin, not
 * something carrying `/addon`, `?token=...`, or `#fragment`.
 */
export function isBareHttpsUrl(value: unknown): value is string {
  if (!isHttpsUrl(value)) return false;
  const u = new URL(value as string);
  return u.pathname === '/' && u.search === '' && u.hash === '';
}

/**
 * True only for a valid 64-character lowercase hexadecimal SHA-256 hash.
 */
export function isValidSha256(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return /^[a-f0-9]{64}$/.test(value);
}

/**
 * Validates the `{ required: boolean, pageUrl: <https url> }` apiKey shape
 * used by manifest.ts (an addon's own apiKey field). `label` prefixes each
 * error so call sites can say `apiKey` as fits their context.
 */
export function validateApiKeyShape(value: unknown, label = 'apiKey'): string[] {
  const errors: string[] = [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`'${label}' must be an object with 'required' (boolean) and 'pageUrl' (https string)`);
    return errors;
  }
  const ak = value as Record<string, unknown>;
  if (typeof ak.required !== 'boolean') {
    errors.push(`'${label}.required' must be a boolean`);
  }
  const pageUrl = ak.pageUrl !== undefined ? ak.pageUrl : ak.page_url;
  if (!isHttpsUrl(pageUrl)) {
    errors.push(`'${label}.pageUrl' must be an HTTPS URL`);
  }
  return errors;
}
