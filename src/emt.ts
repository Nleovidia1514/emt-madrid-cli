import { z } from 'zod';
import { CliError, getJson, matchesQuery, memo, parse, todayInMadrid } from './common.ts';

const BASE = 'https://openapi.emtmadrid.es';
export const EMT_SOURCE = 'EMT Madrid MobilityLabs (openapi.emtmadrid.es)';

/** EMT answers 999999 when the next bus is over 45 min away (90 min on night lines). */
const BEYOND_RANGE = 999_999;
/** «Error, token not found in cache»: the session expired, log in again. */
const TOKEN_NOT_FOUND = '80';
/** 00 is OK; login answers 01 when it extends a session that is still open. */
const SUCCESS = new Set(['00', '01']);

export type Credentials =
  { clientId: string; passKey: string } | { email: string; password: string };

export function credentialsFromEnv(env: NodeJS.ProcessEnv = process.env): Credentials {
  if (env.EMT_CLIENT_ID && env.EMT_PASS_KEY)
    return { clientId: env.EMT_CLIENT_ID, passKey: env.EMT_PASS_KEY };
  if (env.EMT_EMAIL && env.EMT_PASSWORD)
    return { email: env.EMT_EMAIL, password: env.EMT_PASSWORD };
  throw new CliError(
    'missing_credentials',
    'Bus commands need EMT MobilityLabs credentials: set EMT_CLIENT_ID and EMT_PASS_KEY ' +
      '(or EMT_EMAIL and EMT_PASSWORD). Registration is free at https://mobilitylabs.emtmadrid.es',
  );
}

const Envelope = z.object({
  code: z.string(),
  description: z.string().optional(),
  data: z.unknown().optional(),
});

/** An array with at least one item, typed so the first item is never undefined. */
const nonEmpty = <T extends z.ZodType>(item: T) => z.tuple([item], item);

const Point = z.object({ coordinates: z.tuple([z.number(), z.number()]) });
const numeric = z.coerce.number();
const text = z.coerce.string();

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
    metersToPoint: numeric,
    geometry: Point,
    lines: z.array(
      z.object({ label: z.string(), to: z.string(), nameA: z.string(), nameB: z.string() }),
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

export class EmtClient {
  readonly #credentials: () => Credentials;
  #token: Promise<string> | undefined;

  readonly #lines = memo(24 * 3_600_000, async (date) =>
    parse(
      Lines,
      await this.#call('GET', `v2/transport/busemtmad/lines/info/${compactDate(date)}/`),
      'lines',
    ),
  );
  readonly #allStops = memo(24 * 3_600_000, async () =>
    parse(
      StopList,
      await this.#call('POST', 'v1/transport/busemtmad/stops/list/', {}),
      'stop list',
    ),
  );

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
    const { body } = await getJson(`${BASE}/v1/mobilitylabs/user/login/`, { headers });
    const envelope = parse(Envelope, body, 'login');
    if (!SUCCESS.has(envelope.code))
      throw new CliError(
        'auth_failed',
        `EMT rejected the credentials (${envelope.code}: ${envelope.description ?? 'no description'}).`,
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

  async #call(method: 'GET' | 'POST', path: string, body?: object): Promise<unknown> {
    for (const isRetry of [false, true]) {
      const token = await this.#session();
      const { body: raw } = await getJson(`${BASE}/${path}`, {
        method,
        headers: {
          accessToken: token,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      const envelope = parse(Envelope, raw, path);
      if (envelope.code === TOKEN_NOT_FOUND && !isRetry) {
        this.#token = undefined;
        continue;
      }
      if (!SUCCESS.has(envelope.code))
        throw new CliError(
          'api_error',
          `EMT answered ${envelope.code} for ${path}: ${envelope.description ?? 'no description'}`,
        );
      return envelope.data;
    }
    throw new CliError(
      'auth_failed',
      'EMT kept rejecting the session token after logging in again.',
    );
  }

  async arrivals(stop: string, line?: string) {
    const data = await this.#call('POST', `v2/transport/busemtmad/stops/${stop}/arrives/`, {
      cultureInfo: 'ES',
      Text_StopRequired_YN: 'N',
      Text_EstimationsRequired_YN: 'Y',
      Text_IncidencesRequired_YN: 'N',
      DateTime_Referenced_Incidencies_YYYYMMDD: compactDate(todayInMadrid()),
    });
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
    return { stop, line: line ?? null, arrivals, source: EMT_SOURCE };
  }

  async stop(stop: string) {
    const data = parse(
      StopDetail,
      await this.#call('GET', `v1/transport/busemtmad/stops/${stop}/detail/`),
      'stop detail',
    );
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
      source: EMT_SOURCE,
    };
  }

  async stopsNear(lat: number, lon: number, radius: number) {
    const data = parse(
      StopsAround,
      await this.#call('GET', `v2/transport/busemtmad/stops/arroundxy/${lon}/${lat}/${radius}/`),
      'stops around',
    );
    return {
      center: { lat, lon },
      radius_m: radius,
      stops: data.map((stop) => ({
        id: stop.stopId,
        name: stop.stopName,
        distance_m: stop.metersToPoint,
        lat: stop.geometry.coordinates[1],
        lon: stop.geometry.coordinates[0],
        lines: stop.lines.map((line) => ({
          line: line.label,
          heading_to: headingTo(line.to, line.nameA, line.nameB),
        })),
      })),
      source: EMT_SOURCE,
    };
  }

  async searchStops(query: string, limit: number) {
    const matches = (await this.#allStops('')).filter((stop) => matchesQuery(query, stop.name));
    return {
      query,
      total: matches.length,
      stops: matches.slice(0, limit).map((stop) => ({
        id: stop.node,
        name: stop.name,
        lat: stop.geometry.coordinates[1],
        lon: stop.geometry.coordinates[0],
      })),
      source: EMT_SOURCE,
    };
  }

  async lines(date: string) {
    const lines = await this.#lines(date);
    return {
      date,
      lines: lines.map((line) => ({
        line: line.label,
        code: line.line,
        from: line.nameA,
        to: line.nameB,
      })),
      source: EMT_SOURCE,
    };
  }

  async lineStops(label: string, direction: 1 | 2) {
    const date = todayInMadrid();
    const line = (await this.#lines(date)).find(
      (candidate) => candidate.label.toUpperCase() === label.toUpperCase(),
    );
    if (!line) throw new CliError('not_found', `Line ${label} is not in EMT's lines for ${date}.`);
    const [{ stops }] = parse(
      LineStops,
      await this.#call('GET', `v1/transport/busemtmad/lines/${line.line}/stops/${direction}/`),
      'line stops',
    );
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
      source: EMT_SOURCE,
    };
  }

  async alerts(line?: string) {
    const [feed] = parse(
      Incidents,
      await this.#call('GET', 'v1/transport/busemtmad/lines/incidents/all/'),
      'incidents',
    );
    const alerts = (feed.item ?? [])
      .map((item) => ({
        id: item.guid,
        title: stripHtml(item.title),
        description: stripHtml(item.description),
        lines: item.category ?? [],
        from: item.rssAfectaDesde ?? null,
        until: item.rssAfectaHasta ?? null,
        published: item.pubDate ?? null,
        link: item.link ?? null,
      }))
      .filter((alert) => !line || alert.lines.some((l) => l.toUpperCase() === line.toUpperCase()));
    return { line: line ?? null, alerts, source: EMT_SOURCE };
  }
}
