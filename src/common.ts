import { readFileSync } from 'node:fs';
import { z } from 'zod';

export const VERSION: string = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))).version;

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
}

export async function getJson(
  url: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const host = new URL(url).host;
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...init.headers },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    if (
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === 'TimeoutError')
    )
      throw new CliError('network_error', `Could not reach ${host}: ${error.message}`);
    throw error;
  }
  const text = await response.text();
  try {
    return { status: response.status, body: JSON.parse(text) };
  } catch {
    throw new CliError('api_error', `${host} answered HTTP ${response.status} without JSON.`);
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
    const hit = entries.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;
    const value = load(key);
    entries.set(key, { expires: Date.now() + ttlMs, value });
    value.catch(() => {
      if (entries.get(key)?.value === value) entries.delete(key);
    });
    return value;
  };
}

export function normalizeText(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** True when every word of the query appears in one of the texts, ignoring case and accents. */
export function matchesQuery(query: string, ...texts: string[]): boolean {
  const haystack = normalizeText(texts.join(' '));
  return normalizeText(query)
    .split(' ')
    .every((word) => haystack.includes(word));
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
