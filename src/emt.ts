import { z } from 'zod';
import {
  CliError,
  getJson,
  madridTimeToIso,
  matchesQuery,
  memo,
  parse,
  todayInMadrid,
} from './common.ts';

const BASE = 'https://openapi.emtmadrid.es';
/** The credit EMT's terms of use (§5.2) ask for, with the link they name. */
export const EMT_SOURCE = 'Powered by EMT de Madrid (http://www.emtmadrid.es)';

/** EMT answers 999999 when the next bus is over 45 min away (90 min on night lines). */
const BEYOND_RANGE = 999_999;
/**
 * «Error, token not found in cache» means the session expired. Arrivals reuse the same code for
 * «Bus Stop disabled or not exists», so only a description that mentions the token counts.
 */
const TOKEN_NOT_FOUND = '80';
/** 00 is OK; login answers 01 when it extends a session that is still open. */
const SUCCESS = new Set(['00', '01']);

export type Credentials =
  { clientId: string; passKey: string } | { email: string; password: string };

/**
 * EMT takes the credentials as HTTP headers, which cannot carry control characters or characters
 * beyond Latin-1. Checked here so fetch never fails on them, because its error quotes the value.
 */
function headerValue(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name] ?? '';
  if (/[^\x20-\x7e\xa0-\xff]/.test(value))
    throw new CliError(
      'missing_credentials',
      `${name} has a character that cannot be sent in an HTTP header (a control character, or ` +
        'one outside Latin-1 such as € or an emoji), so EMT cannot receive it.',
    );
  return value;
}

export function credentialsFromEnv(env: NodeJS.ProcessEnv = process.env): Credentials {
  if (env.EMT_CLIENT_ID && env.EMT_PASS_KEY)
    return {
      clientId: headerValue(env, 'EMT_CLIENT_ID'),
      passKey: headerValue(env, 'EMT_PASS_KEY'),
    };
  if (env.EMT_EMAIL && env.EMT_PASSWORD)
    return { email: headerValue(env, 'EMT_EMAIL'), password: headerValue(env, 'EMT_PASSWORD') };
  throw new CliError(
    'missing_credentials',
    'Bus commands need EMT MobilityLabs credentials: set EMT_CLIENT_ID and EMT_PASS_KEY ' +
      '(or EMT_EMAIL and EMT_PASSWORD). Registration is free at https://mobilitylabs.emtmadrid.es',
  );
}

const Envelope = z.object({
  code: z.string(),
  // Usually a string; some errors give one text per language, as [{"ES": …}, {"EN": …}].
  description: z
    .union([z.string(), z.array(z.record(z.string(), z.string()))])
    .transform((value) =>
      typeof value === 'string'
        ? value.trim()
        : value.flatMap((texts) => Object.values(texts)).join(' / '),
    )
    .optional(),
  // When EMT produced the answer, in Madrid time without an offset. Lines and stops around a point
  // come without it.
  datetime: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
    .transform(madridTimeToIso)
    .optional(),
  data: z.unknown().optional(),
});

/** EMT's data, with the time EMT dates it (null when it does not), which its terms ask to keep. */
type Answer = { data: unknown; updatedAt: string | null };

/** An array with at least one item, typed so the first item is never undefined. */
const nonEmpty = <T extends z.ZodType>(item: T) => z.tuple([item], item);

const Point = z.object({ coordinates: z.tuple([z.number(), z.number()]) });
// EMT sends some numbers as strings ("22") and some ids as numbers (532). Anything else, such as
// null or "", is an unexpected answer rather than a 0 or a "null".
const numeric = z.union([
  z.number(),
  z
    .string()
    .trim()
    .regex(/^-?\d+(\.\d+)?$/)
    .transform(Number),
]);
const text = z.union([z.string(), z.number()]).transform(String);

const Arrivals = nonEmpty(
  z.object({
    Arrive: z.array(
      z.object({
        line: text,
        destination: z.string(),
        estimateArrive: numeric,
        DistanceBus: numeric,
        bus: text,
      }),
    ),
  }),
);

const StopDetail = z.array(
  z.object({
    stops: z.array(
      z.object({
        stop: text,
        name: z.string(),
        postalAddress: z.string().optional(),
        geometry: Point,
        dataLine: z.array(
          z.object({
            label: z.string(),
            line: z.string(),
            direction: z.string(),
            headerA: z.string(),
            headerB: z.string(),
            startTime: z.string(),
            stopTime: z.string(),
            minFreq: numeric,
            maxFreq: numeric,
            dayType: z.string(),
          }),
        ),
      }),
    ),
  }),
);

const StopsAround = z.array(
  z.object({
    stopId: text,
    stopName: z.string(),
    address: z.string().optional(),
    metersToPoint: numeric,
    geometry: Point,
    lines: z.array(
      z.object({
        line: z.string(),
        label: z.string(),
        to: z.string(),
        nameA: z.string(),
        nameB: z.string(),
      }),
    ),
  }),
);

const StopList = z.array(z.object({ node: text, name: z.string(), geometry: Point }));

const Lines = z.array(
  z.object({ line: z.string(), label: z.string(), nameA: z.string(), nameB: z.string() }),
);

const LineStops = nonEmpty(
  z.object({
    stops: z.array(
      z.object({
        stop: text,
        name: z.string(),
        postalAddress: z.string().optional(),
        geometry: Point,
      }),
    ),
  }),
);

// The incidents feed is RSS converted to JSON: a single value can come without its array.
const oneOrMany = <T extends z.ZodType>(item: T) =>
  z.union([z.array(item), item]).transform((value) => (Array.isArray(value) ? value : [value]));

const Incidents = nonEmpty(
  z.object({
    item: oneOrMany(
      z.object({
        guid: z.string(),
        title: z.string(),
        description: z.string(),
        category: oneOrMany(z.string()).optional(),
        rssAfectaDesde: z.string().optional(),
        rssAfectaHasta: z.string().optional(),
        pubDate: z.string().optional(),
        link: z.string().optional(),
      }),
    ).optional(),
  }),
);

function headingTo(direction: string, nameA: string, nameB: string): string {
  // EMT names directions by their destination header: B goes from A to B.
  return direction === 'A' ? nameA : nameB;
}

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactDate(date: string): string {
  return date.replaceAll('-', '');
}

/**
 * An alert time as EMT writes it, 18/12/2026 9:30:00 in Madrid, as an ISO time with its offset.
 * One in any other form is passed on as EMT wrote it.
 */
function alertTime(date: string | undefined): string | null {
  if (date === undefined) return null;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(date.trim());
  if (!match) return date;
  const [, day = '', month = '', year = '', hour = '', minute = '', second = '00'] = match;
  const pad = (part: string) => part.padStart(2, '0');
  const local = `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${minute}:${second}`;
  if (Number.isNaN(Date.parse(`${local}Z`))) return date;
  return madridTimeToIso(local);
}

export class EmtClient {
  readonly #credentials: () => Credentials;
  #token: Promise<string> | undefined;

  readonly #lines = memo(24 * 3_600_000, async (date) => {
    const { data, updatedAt } = await this.#call(
      'GET',
      `v2/transport/busemtmad/lines/info/${compactDate(date)}/`,
    );
    return { lines: parse(Lines, data, 'lines'), updatedAt };
  });
  // EMT lists every stop only for a request without a body; an empty JSON object fails.
  readonly #allStops = memo(24 * 3_600_000, async () => {
    const { data, updatedAt } = await this.#call('POST', 'v1/transport/busemtmad/stops/list/');
    return { stops: parse(StopList, data, 'stop list'), updatedAt };
  });

  /** Credentials are read on first use, so BiciMAD works without them. */
  constructor(credentials: () => Credentials = credentialsFromEnv) {
    this.#credentials = credentials;
  }

  async #login(): Promise<string> {
    const credentials = this.#credentials();
    const headers: Record<string, string> =
      'clientId' in credentials
        ? { 'X-ClientId': credentials.clientId, passKey: credentials.passKey }
        : { email: credentials.email, password: credentials.password };
    const { status, body } = await getJson(`${BASE}/v1/mobilitylabs/user/login/`, { headers });
    const envelope = parse(Envelope, body, 'login');
    if (!SUCCESS.has(envelope.code))
      throw new CliError(
        'auth_failed',
        `EMT rejected the login (HTTP ${status}, code ${envelope.code}` +
          `${envelope.description ? `: ${envelope.description}` : ''}). Check the keys under ` +
          'Mis Aplicaciones at https://mobilitylabs.emtmadrid.es; a newly registered app may ' +
          'not be active yet.',
      );
    const [session] = parse(
      nonEmpty(z.object({ accessToken: z.string() })),
      envelope.data,
      'login',
    );
    return session.accessToken;
  }

  #session(): Promise<string> {
    if (!this.#token) {
      const token = this.#login();
      this.#token = token;
      token.catch(() => {
        if (this.#token === token) this.#token = undefined;
      });
    }
    return this.#token;
  }

  async #request(session: Promise<string>, method: 'GET' | 'POST', path: string, body?: object) {
    const { body: raw } = await getJson(`${BASE}/${path}`, {
      method,
      headers: {
        accessToken: await session,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const envelope = parse(Envelope, raw, path);
    const expired = envelope.code === TOKEN_NOT_FOUND && /token/i.test(envelope.description ?? '');
    return { envelope, expired };
  }

  async #call(
    method: 'GET' | 'POST',
    path: string,
    { body, notFound }: { body?: object; notFound?: { code: string; message: string } } = {},
  ): Promise<Answer> {
    let session = this.#session();
    let { envelope, expired } = await this.#request(session, method, path, body);
    if (expired) {
      // Another call may have logged in again already: only drop the session this one used.
      if (this.#token === session) this.#token = undefined;
      session = this.#session();
      ({ envelope, expired } = await this.#request(session, method, path, body));
      if (expired)
        throw new CliError(
          'auth_failed',
          `EMT kept rejecting the session token after logging in again (EMT: ${envelope.description}).`,
        );
    }
    const description = envelope.description ?? '';
    if (envelope.code === notFound?.code)
      throw new CliError('not_found', `${notFound.message} (EMT: ${description})`);
    if (!SUCCESS.has(envelope.code))
      throw new CliError(
        'api_error',
        `EMT answered ${envelope.code} for ${path}: ${description || 'no description'}`,
      );
    return { data: envelope.data, updatedAt: envelope.datetime ?? null };
  }

  async arrivals(stop: string, line?: string) {
    const { data, updatedAt } = await this.#call(
      'POST',
      `v2/transport/busemtmad/stops/${stop}/arrives/`,
      {
        body: {
          cultureInfo: 'ES',
          Text_StopRequired_YN: 'N',
          Text_EstimationsRequired_YN: 'Y',
          Text_IncidencesRequired_YN: 'N',
          DateTime_Referenced_Incidencies_YYYYMMDD: compactDate(todayInMadrid()),
        },
        notFound: { code: TOKEN_NOT_FOUND, message: `EMT has no active stop ${stop}.` },
      },
    );
    const [{ Arrive }] = parse(Arrivals, data, 'arrivals');
    const arrivals = Arrive.filter(
      (arrive) => !line || arrive.line.toUpperCase() === line.toUpperCase(),
    )
      .map((arrive) => {
        const beyondRange = arrive.estimateArrive >= BEYOND_RANGE;
        return {
          line: arrive.line,
          destination: arrive.destination,
          seconds: beyondRange ? null : arrive.estimateArrive,
          minutes: beyondRange ? null : Math.floor(arrive.estimateArrive / 60),
          beyond_range: beyondRange,
          distance_m: arrive.DistanceBus,
          bus: arrive.bus,
        };
      })
      .sort((a, b) => (a.seconds ?? Infinity) - (b.seconds ?? Infinity));
    return { stop, line: line ?? null, arrivals, updated_at: updatedAt, source: EMT_SOURCE };
  }

  async stop(stop: string) {
    let answer: Answer;
    try {
      answer = await this.#call('GET', `v1/transport/busemtmad/stops/${stop}/detail/`);
    } catch (error) {
      // EMT gives the same generic error for a stop that does not exist and for its own failures.
      const known = async () => (await this.#allStops('')).stops.some((s) => s.node === stop);
      if (error instanceof CliError && error.code === 'api_error' && !(await known()))
        throw new CliError('not_found', `EMT has no stop ${stop}.`);
      throw error;
    }
    const data = parse(StopDetail, answer.data, 'stop detail');
    const detail = data[0]?.stops[0];
    if (!detail) throw new CliError('not_found', `EMT has no stop ${stop}.`);
    const [lon, lat] = detail.geometry.coordinates;
    return {
      stop: {
        id: detail.stop,
        name: detail.name,
        address: detail.postalAddress ?? null,
        lat,
        lon,
        lines: detail.dataLine.map((line) => ({
          line: line.label,
          code: line.line,
          heading_to: headingTo(line.direction, line.headerA, line.headerB),
          first_bus: line.startTime,
          last_bus: line.stopTime,
          frequency_min: { min: line.minFreq, max: line.maxFreq },
          day_type: line.dayType,
        })),
      },
      updated_at: answer.updatedAt,
      source: EMT_SOURCE,
    };
  }

  async stopsNear(lat: number, lon: number, radius = 300) {
    const answer = await this.#call(
      'GET',
      `v2/transport/busemtmad/stops/arroundxy/${lon}/${lat}/${radius}/`,
    );
    const data = parse(StopsAround, answer.data, 'stops around');
    return {
      center: { lat, lon },
      radius_m: radius,
      stops: data
        .map((stop) => ({
          id: stop.stopId,
          name: stop.stopName,
          address: stop.address?.trim() || null,
          distance_m: stop.metersToPoint,
          lat: stop.geometry.coordinates[1],
          lon: stop.geometry.coordinates[0],
          lines: stop.lines.map((line) => ({
            line: line.label,
            code: line.line,
            heading_to: headingTo(line.to, line.nameA, line.nameB),
          })),
        }))
        .sort((a, b) => a.distance_m - b.distance_m),
      updated_at: answer.updatedAt,
      source: EMT_SOURCE,
    };
  }

  async searchStops(query: string, limit = 10) {
    const { stops, updatedAt } = await this.#allStops('');
    const matches = stops.filter((stop) => matchesQuery(query, stop.name));
    return {
      query,
      total: matches.length,
      stops: matches.slice(0, limit).map((stop) => ({
        id: stop.node,
        name: stop.name,
        lat: stop.geometry.coordinates[1],
        lon: stop.geometry.coordinates[0],
      })),
      updated_at: updatedAt,
      source: EMT_SOURCE,
    };
  }

  async lines(date = todayInMadrid()) {
    const { lines, updatedAt } = await this.#lines(date);
    return {
      date,
      lines: lines.map((line) => ({
        line: line.label,
        code: line.line,
        from: line.nameA,
        to: line.nameB,
      })),
      updated_at: updatedAt,
      source: EMT_SOURCE,
    };
  }

  async lineStops(label: string, direction: 1 | 2 = 1) {
    const date = todayInMadrid();
    const line = (await this.#lines(date)).lines.find(
      (candidate) => candidate.label.toUpperCase() === label.toUpperCase(),
    );
    if (!line) throw new CliError('not_found', `Line ${label} is not in EMT's lines for ${date}.`);
    const answer = await this.#call(
      'GET',
      `v1/transport/busemtmad/lines/${line.line}/stops/${direction}/`,
    );
    const [{ stops }] = parse(LineStops, answer.data, 'line stops');
    return {
      line: line.label,
      code: line.line,
      direction,
      // Direction 1 runs from header A to header B.
      heading_to: direction === 1 ? line.nameB : line.nameA,
      stops: stops.map((stop, index) => ({
        order: index + 1,
        id: stop.stop,
        name: stop.name,
        address: stop.postalAddress ?? null,
        lat: stop.geometry.coordinates[1],
        lon: stop.geometry.coordinates[0],
      })),
      updated_at: answer.updatedAt,
      source: EMT_SOURCE,
    };
  }

  async alerts(line?: string) {
    const answer = await this.#call('GET', 'v1/transport/busemtmad/lines/incidents/all/');
    const [feed] = parse(Incidents, answer.data, 'incidents');
    const now = Date.now();
    const alerts = (feed.item ?? [])
      .map((item) => ({
        id: item.guid,
        title: stripHtml(item.title),
        description: stripHtml(item.description),
        lines: item.category ?? [],
        from: alertTime(item.rssAfectaDesde),
        until: alertTime(item.rssAfectaHasta),
        published: item.pubDate ?? null,
        link: item.link ?? null,
      }))
      // The feed keeps alerts for a while after they end; an end EMT wrote oddly does not count.
      .filter((alert) => !(alert.until !== null && Date.parse(alert.until) < now))
      // An alert EMT tagged with no line may still affect this one: only its text says which.
      .filter(
        (alert) =>
          !line ||
          alert.lines.length === 0 ||
          alert.lines.some((l) => l.toUpperCase() === line.toUpperCase()),
      );
    return { line: line ?? null, alerts, updated_at: answer.updatedAt, source: EMT_SOURCE };
  }
}
