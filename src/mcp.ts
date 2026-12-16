import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { findStations, getStation } from './bicimad.ts';
import {
  CliError,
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

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

/** Same JSON as the CLI; expected failures come back as a tool error with their code. */
async function reply(load: () => Promise<unknown>) {
  try {
    return { content: [{ type: 'text' as const, text: JSON.stringify(await load(), null, 2) }] };
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    const text = JSON.stringify({ error: { code: error.code, message: error.message } });
    return { content: [{ type: 'text' as const, text }], isError: true };
  }
}

export function createServer(emt = new EmtClient()): McpServer {
  const server = new McpServer(
    { name: 'emt-madrid', title: 'EMT Madrid and BiciMAD', version: VERSION },
    {
      instructions:
        'Madrid city buses (EMT) and BiciMAD bike stations. Find a stop with find_stops or ' +
        'find_stops_near, then use its number with get_arrivals for real-time estimates or get_stop ' +
        'for the lines, first/last bus and frequencies (day_type LA = weekday, SA = Saturday, ' +
        'FE = Sunday and holidays). Bus tools need EMT MobilityLabs credentials; BiciMAD tools do not. ' +
        'Cite the source field of each answer: when you show bus data, credit it as ' +
        '"Powered by EMT de Madrid" with a link to http://www.emtmadrid.es, as EMT\'s terms of use ' +
        'require. updated_at says when the data was produced.',
    },
  );

  server.registerTool(
    'find_stops',
    {
      title: 'Find bus stops by name',
      description:
        'EMT stops whose name contains every word of the query, ignoring case and accents. `total` counts all matches.',
      inputSchema: z.object({
        query: searchWords,
        limit: z.number().int().min(1).max(50).optional().describe('Default 10.'),
      }),
      annotations: READ_ONLY,
    },
    ({ query, limit }) => reply(() => emt.searchStops(query, limit ?? 10)),
  );
  server.registerTool(
    'find_stops_near',
    {
      title: 'Find bus stops near a point',
      description: 'EMT stops around a point, nearest first, with the lines that stop there.',
      inputSchema: z.object({
        lat: latitude,
        lon: longitude,
        radius_m: z.number().int().min(50).max(1000).optional().describe('Default 300.'),
      }),
      annotations: READ_ONLY,
    },
    ({ lat, lon, radius_m }) => reply(() => emt.stopsNear(lat, lon, radius_m ?? 300)),
  );
  server.registerTool(
    'get_stop',
    {
      title: 'Bus stop detail',
      description:
        'Name, address and lines of a stop, with first and last bus and minimum and maximum frequency (scheduled, not real time).',
      inputSchema: z.object({ stop: stopId }),
      annotations: READ_ONLY,
    },
    ({ stop }) => reply(() => emt.stop(stop)),
  );
  server.registerTool(
    'get_arrivals',
    {
      title: 'Real-time bus arrivals',
      description:
        'Real-time estimates for the next buses at a stop, soonest first. `beyond_range` means over 45 minutes away (90 on night lines).',
      inputSchema: z.object({ stop: stopId, line: lineLabel.optional() }),
      annotations: READ_ONLY,
    },
    ({ stop, line }) => reply(() => emt.arrivals(stop, line)),
  );
  server.registerTool(
    'list_lines',
    {
      title: 'Bus lines',
      description: 'EMT lines in service on a date, with their two terminals.',
      inputSchema: z.object({
        date: z.iso.date().optional().describe('YYYY-MM-DD. Default today.'),
      }),
      annotations: READ_ONLY,
    },
    ({ date }) => reply(() => emt.lines(date ?? todayInMadrid())),
  );
  server.registerTool(
    'get_line_stops',
    {
      title: 'Stops of a line',
      description: 'Stops of a line in order, in one direction (1 = towards `to` in list_lines).',
      inputSchema: z.object({
        line: lineLabel,
        direction: z
          .union([z.literal(1), z.literal(2)])
          .optional()
          .describe('Default 1.'),
      }),
      annotations: READ_ONLY,
    },
    ({ line, direction }) => reply(() => emt.lineStops(line, direction ?? 1)),
  );
  server.registerTool(
    'get_service_alerts',
    {
      title: 'Service alerts',
      description:
        'EMT incidents (works, diversions, moved stops) that have not ended, optionally for one line. `from` and `until` are ISO times. With `line`, alerts EMT tagged with no line (`lines: []`) are kept too, because they may affect it: read their text to tell.',
      inputSchema: z.object({ line: lineLabel.optional() }),
      annotations: READ_ONLY,
    },
    ({ line }) => reply(() => emt.alerts(line)),
  );
  server.registerTool(
    'find_bicimad_stations',
    {
      title: 'Find BiciMAD stations',
      description:
        'BiciMAD stations with bikes and free docks right now. Filter by words in the name or address, by distance from a point (nearest first), or both. `total` counts all matches. A station with `renting` or `returning` false is closed for that and keeps its last counts; check `last_reported`.',
      inputSchema: z.object({
        query: searchWords.optional(),
        lat: latitude.optional(),
        lon: longitude.optional(),
        radius_m: z.number().int().min(50).max(5000).optional().describe('Default 500.'),
        limit: z.number().int().min(1).max(50).optional().describe('Default 10.'),
      }),
      annotations: READ_ONLY,
    },
    ({ query, lat, lon, radius_m, limit }) =>
      reply(() => {
        if ((lat === undefined) !== (lon === undefined))
          throw new CliError('usage', 'Give both lat and lon, or neither.');
        const near =
          lat !== undefined && lon !== undefined
            ? { lat, lon, radius: radius_m ?? 500 }
            : undefined;
        return findStations({ query, near, limit: limit ?? 10 });
      }),
  );
  server.registerTool(
    'get_bicimad_station',
    {
      title: 'BiciMAD station',
      description: 'One BiciMAD station by its public number (the one before the name).',
      inputSchema: z.object({ station: stationNumber }),
      annotations: READ_ONLY,
    },
    ({ station }) => reply(() => getStation(station)),
  );
  return server;
}

export function serveMcp(): void {
  serveStdio(() => createServer());
}
