import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const VERSION: string = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const USER_AGENT = `emt-madrid-cli/${VERSION}`;
const TIMEOUT_MS = 15_000;

const EXIT_CODES = {
  api_error: 1,
  network_error: 1,
  usage: 2,
  missing_credentials: 3,
  auth_failed: 3,
  not_found: 4,
} as const;

export type ErrorCode = keyof typeof EXIT_CODES;

/** An expected failure: the CLI prints it as JSON on stderr and exits with its stable code. */
export class CliError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.code = code;
  }

  get exitCode(): number {
    return EXIT_CODES[this.code];
  }

  /** The shape both the CLI (on stderr) and the MCP tools give an error. */
  toJSON() {
    return { error: { code: this.code, message: this.message } };
  }
}

export async function getJson(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const host = new URL(url).host;
  let status: number;
  let text: string;
  try {
    const response = await fetch(url, {
      ...init,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...init.headers },
      // The credentials are plain headers, which fetch keeps when it follows a redirect to another host.
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    // The connection can still drop, or the timeout fire, while the body arrives.
    text = await response.text();
  } catch (error) {
    if (
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === 'TimeoutError')
    ) {
      // fetch says only "fetch failed"; its cause says why, such as "unexpected redirect".
      const cause = error.cause instanceof Error ? ` (${error.cause.message})` : '';
      throw new CliError('network_error', `Could not reach ${host}: ${error.message}${cause}`);
    }
    throw error;
  }
  try {
    return { status, body: JSON.parse(text) };
  } catch {
    throw new CliError('api_error', `${host} answered HTTP ${status} without JSON.`);
  }
}

/** Validates what an upstream service returned, at the trust boundary. */
export function parse<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const where = issue?.path.join('.') || 'root';
  throw new CliError('api_error', `Unexpected ${what} response at ${where}: ${issue?.message}`);
}

/** Caches a load per key for ttlMs; a failed load is not cached. */
export function memo<T>(ttlMs: number, load: (key: string) => Promise<T>) {
  const entries = new Map<string, { expires: number; value: Promise<T> }>();
  return (key: string): Promise<T> => {
    const now = Date.now();
    const hit = entries.get(key);
    if (hit && hit.expires > now) return hit.value;
    // Drop what has expired, so a long-running MCP server does not keep every key it was asked.
    for (const [old, entry] of entries) if (entry.expires <= now) entries.delete(old);
    const value = load(key);
    entries.set(key, { expires: now + ttlMs, value });
    value.catch(() => {
      if (entries.get(key)?.value === value) entries.delete(key);
    });
    return value;
  };
}

function normalizeText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * True when every word of the query appears in one of the texts, ignoring case and accents. A query
 * with no words matches nothing.
 */
export function matchesQuery(query: string, ...texts: string[]): boolean {
  const words = normalizeText(query).split(' ').filter(Boolean);
  const haystack = normalizeText(texts.join(' '));
  return words.length > 0 && words.every((word) => haystack.includes(word));
}

export function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLon = (lon2 - lon1) * rad;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
  return Math.round(2 * 6_371_000 * Math.asin(Math.sqrt(a)));
}

// Inputs shared by the CLI and the MCP tools. They also end up in EMT's URL paths.
export const stopId = z.string().regex(/^\d{1,6}$/, 'Expected a stop number such as 72.');
export const lineLabel = z
  .string()
  .regex(/^[A-Za-z0-9]{1,5}$/, 'Expected a line such as 27, C1 or N26.');
export const stationNumber = z
  .string()
  .regex(/^[A-Za-z0-9]{1,8}$/, 'Expected a BiciMAD station number such as 2.');
export const searchWords = z
  .string()
  .trim()
  .min(2, 'Expected at least two letters or digits.')
  .max(80, 'Expected at most 80 characters.');
export const latitude = z.number().min(-90).max(90);
export const longitude = z.number().min(-180).max(180);

/** Validates user input; a failure is a usage error. */
export function input<T>(schema: z.ZodType<T>, value: unknown, name: string): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new CliError('usage', `Invalid ${name}: ${result.error.issues[0]?.message}`);
}

/** Today's date in Madrid as YYYY-MM-DD. */
export function todayInMadrid(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
}

const madridOffsetFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Madrid',
  timeZoneName: 'longOffset',
});

/** Madrid's offset from UTC at an instant: "+01:00" in winter, "+02:00" in summer. */
function madridOffset(instant: number): string {
  const offset = /GMT([+-]\d{2}:\d{2})/.exec(madridOffsetFormat.format(instant))?.[1];
  if (offset === undefined) throw new Error('This Node.js build cannot tell the time in Madrid.');
  return offset;
}

/**
 * Turns a Madrid wall-clock time without offset, such as 2026-12-16T18:29:17.600123, into an
 * ISO time with its offset: 2026-12-16T18:29:17+01:00.
 */
export function madridTimeToIso(local: string): string {
  const wallClock = local.slice(0, 19);
  const readAsUtc = Date.parse(`${wallClock}Z`);
  // Madrid's offsets are whole hours.
  const hours = (offset: string) => Number(offset.slice(0, 3)) * 3_600_000;
  // The offset at the wall clock read as UTC is wrong only in the hour around a change, so it is
  // read again at the instant that first offset gives.
  return wallClock + madridOffset(readAsUtc - hours(madridOffset(readAsUtc)));
}
