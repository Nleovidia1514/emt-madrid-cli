#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { findStations, getStation } from './bicimad.ts';
import {
  CliError,
  input,
  latitude,
  lineLabel,
  longitude,
  searchWords,
  stationNumber,
  stopId,
  todayInMadrid,
  VERSION,
} from './common.ts';
import { EmtClient } from './emt.ts';
import { serveMcp } from './mcp.ts';

const HELP = `emt ${VERSION}: EMT Madrid buses and BiciMAD from the terminal, with JSON output.

Buses (need EMT MobilityLabs credentials):
  emt arrivals <stop> [--line <line>]        Real-time arrivals at a stop
  emt stop <stop>                            Lines, first/last bus and frequencies of a stop
  emt stops search <words> [--limit <n>]     Stops whose name contains the words
  emt stops near <lat>,<lon> [--radius <m>]  Stops around a point (default 300 m)
  emt lines [--date <YYYY-MM-DD>]            Lines in service (default today)
  emt line <line> [--direction 1|2]          Stops of a line in order (default direction 1)
  emt alerts [--line <line>]                 Service alerts

BiciMAD (no credentials):
  emt bicimad stations [--query <words>] [--near <lat>,<lon>] [--radius <m>] [--limit <n>]
  emt bicimad station <number>               One station by its public number

  emt mcp                                    MCP server over stdio with the same data

Bus data: Powered by EMT de Madrid (http://www.emtmadrid.es).
Credentials: EMT_CLIENT_ID and EMT_PASS_KEY, or EMT_EMAIL and EMT_PASSWORD.
Free registration: https://mobilitylabs.emtmadrid.es
Exit codes: 0 ok, 1 upstream or network error, 2 usage, 3 credentials, 4 not found.
Errors are printed as JSON on stderr.`;

type Values = {
  line?: string;
  limit?: string;
  radius?: string;
  date?: string;
  direction?: string;
  query?: string;
  near?: string;
};

function integer(
  value: string | undefined,
  name: string,
  min: number,
  max: number,
  fallback: number,
) {
  if (value === undefined) return fallback;
  return input(z.coerce.number().int().min(min).max(max), value, name);
}

function coordinate(value: string | undefined, schema: z.ZodType<number>, name: string): number {
  // Number('') is 0, so a blank coordinate would otherwise be read as a real one.
  if (value === undefined || value.trim() === '')
    throw new CliError('usage', `Missing ${name}. Run emt --help.`);
  return input(schema, Number(value), name);
}

function required(value: string | undefined, name: string): string {
  if (value === undefined) throw new CliError('usage', `Missing ${name}. Run emt --help.`);
  return value;
}

async function run(positionals: string[], values: Values): Promise<unknown> {
  const [command, ...rest] = positionals;
  const emt = new EmtClient();
  const line = values.line === undefined ? undefined : input(lineLabel, values.line, 'line');

  switch (command) {
    case 'arrivals':
      return emt.arrivals(input(stopId, required(rest[0], 'stop'), 'stop'), line);
    case 'stop':
      return emt.stop(input(stopId, required(rest[0], 'stop'), 'stop'));
    case 'stops':
      if (rest[0] === 'search')
        return emt.searchStops(
          input(
            searchWords,
            required(rest.slice(1).join(' ') || undefined, 'words to search'),
            'words to search',
          ),
          integer(values.limit, 'limit', 1, 200, 10),
        );
      if (rest[0] === 'near') {
        // One "lat,lon" argument: Madrid's longitudes are negative, and a separate "-3.70"
        // would be read as an option. "-- <lat> <lon>" still works.
        const [lat, lon] = rest.slice(1).join(',').split(',');
        return emt.stopsNear(
          coordinate(lat, latitude, 'latitude'),
          coordinate(lon, longitude, 'longitude'),
          integer(values.radius, 'radius', 50, 1000, 300),
        );
      }
      throw new CliError('usage', 'Use emt stops search <words> or emt stops near <lat>,<lon>.');
    case 'lines':
      return emt.lines(
        values.date === undefined ? todayInMadrid() : input(z.iso.date(), values.date, 'date'),
      );
    case 'line': {
      const direction = integer(values.direction, 'direction', 1, 2, 1) === 2 ? 2 : 1;
      return emt.lineStops(input(lineLabel, required(rest[0], 'line'), 'line'), direction);
    }
    case 'alerts':
      return emt.alerts(line);
    case 'bicimad':
      if (rest[0] === 'stations') {
        const near = values.near?.split(',');
        return findStations({
          query: values.query === undefined ? undefined : input(searchWords, values.query, 'query'),
          near: near && {
            lat: coordinate(near[0], latitude, 'latitude in --near'),
            lon: coordinate(near[1], longitude, 'longitude in --near'),
            radius: integer(values.radius, 'radius', 50, 5000, 500),
          },
          limit: integer(values.limit, 'limit', 1, 1000, 10),
        });
      }
      if (rest[0] === 'station')
        return getStation(input(stationNumber, required(rest[1], 'station number'), 'station'));
      throw new CliError('usage', 'Use emt bicimad stations or emt bicimad station <number>.');
    default:
      throw new CliError('usage', `Unknown command ${command ?? '(none)'}. Run emt --help.`);
  }
}

function parseCommandLine(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        line: { type: 'string' },
        limit: { type: 'string' },
        radius: { type: 'string' },
        date: { type: 'string' },
        direction: { type: 'string' },
        query: { type: 'string' },
        near: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    if (
      error instanceof TypeError &&
      'code' in error &&
      String(error.code).startsWith('ERR_PARSE_ARGS')
    )
      throw new CliError('usage', `${error.message}. Run emt --help.`);
    throw error;
  }
}

async function main(argv: string[]): Promise<void> {
  // `emt … | head` closes the pipe before the JSON is all written; that is not an error.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(0);
    throw error;
  });
  try {
    const { values, positionals } = parseCommandLine(argv);
    if (values.version) {
      process.stdout.write(`${VERSION}\n`);
      return;
    }
    if (values.help || positionals.length === 0) {
      process.stdout.write(`${HELP}\n`);
      return;
    }
    if (positionals[0] === 'mcp') {
      serveMcp();
      return;
    }
    const result = await run(positionals, values);
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    process.stderr.write(
      `${JSON.stringify({ error: { code: error.code, message: error.message } })}\n`,
    );
    process.exitCode = error.exitCode;
  }
}

await main(process.argv.slice(2));
