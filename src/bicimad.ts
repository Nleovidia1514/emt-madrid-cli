import { z } from 'zod';
import { CliError, distanceMeters, getJson, matchesQuery, memo, parse } from './common.ts';

const GBFS = 'https://madrid.publicbikesystem.net/customer/gbfs/v3.0';
export const BICIMAD_SOURCE = 'BiciMAD GBFS feed (madrid.publicbikesystem.net)';

const LocalizedText = z.object({ text: z.string(), language: z.string() });
const Localized = z.tuple([LocalizedText], LocalizedText);

const StationInformation = z.object({
  data: z.object({
    stations: z.array(
      z.object({
        station_id: z.string(),
        name: Localized,
        // Optional in GBFS: one station without it must not fail the whole feed.
        short_name: Localized.optional(),
        lat: z.number(),
        lon: z.number(),
        address: z.string().optional(),
        capacity: z.number().optional(),
      }),
    ),
  }),
});

const StationStatus = z.object({
  last_updated: z.string(),
  data: z.object({
    stations: z.array(
      z.object({
        station_id: z.string(),
        num_vehicles_available: z.number(),
        num_docks_available: z.number(),
        num_bikes_overflow: z.number().optional(),
        is_installed: z.boolean(),
        is_renting: z.boolean(),
        is_returning: z.boolean(),
        last_reported: z.string(),
      }),
    ),
  }),
});

function spanish(texts: z.infer<typeof Localized>): string {
  return (texts.find((text) => text.language === 'es') ?? texts[0]).text;
}

async function feed<T>(name: string, schema: z.ZodType<T>): Promise<T> {
  const { status, body } = await getJson(`${GBFS}/${name}`);
  if (status !== 200) throw new CliError('api_error', `BiciMAD ${name} answered HTTP ${status}.`);
  return parse(schema, body, `BiciMAD ${name}`);
}

// Station names and places barely change; availability is always read fresh.
const information = memo(3_600_000, () => feed('station_information', StationInformation));

async function stations() {
  const [info, status] = await Promise.all([
    information(''),
    feed('station_status', StationStatus),
  ]);
  const statusById = new Map(status.data.stations.map((station) => [station.station_id, station]));
  // A station without status has no availability to report, so it is left out.
  const joined = info.data.stations.flatMap((station) => {
    const live = statusById.get(station.station_id);
    if (!live) return [];
    return [
      {
        number: station.short_name ? spanish(station.short_name) : station.station_id,
        id: station.station_id,
        name: spanish(station.name),
        address: station.address ?? null,
        lat: station.lat,
        lon: station.lon,
        capacity: station.capacity ?? null,
        bikes_available: live.num_vehicles_available,
        bikes_overflow: live.num_bikes_overflow ?? 0,
        docks_available: live.num_docks_available,
        installed: live.is_installed,
        renting: live.is_renting,
        returning: live.is_returning,
        last_reported: live.last_reported,
      },
    ];
  });
  return { updatedAt: status.last_updated, stations: joined };
}

type StationFilter = {
  query?: string;
  near?: { lat: number; lon: number; radius?: number };
  limit?: number;
};

export async function findStations({ query, near: point, limit = 10 }: StationFilter) {
  const near = point && { ...point, radius: point.radius ?? 500 };
  const { updatedAt, stations: all } = await stations();
  const byQuery = all.filter(
    (station) => !query || matchesQuery(query, station.name, station.address ?? ''),
  );
  const matches = near
    ? byQuery
        .map((station) => ({
          ...station,
          distance_m: distanceMeters(near.lat, near.lon, station.lat, station.lon),
        }))
        .filter((station) => station.distance_m <= near.radius)
        .sort((a, b) => a.distance_m - b.distance_m)
    : byQuery
        .map((station) => ({ ...station, distance_m: null }))
        .sort((a, b) => a.number.localeCompare(b.number, 'es', { numeric: true }));
  return {
    query: query ?? null,
    near: near ?? null,
    total: matches.length,
    stations: matches.slice(0, limit),
    updated_at: updatedAt,
    source: BICIMAD_SOURCE,
  };
}

export async function getStation(numberOrId: string) {
  const { updatedAt, stations: all } = await stations();
  // Numbers such as 1a and 1b have letters, which people may type in either case.
  const wanted = numberOrId.toLowerCase();
  const station =
    all.find((s) => s.number.toLowerCase() === wanted) ??
    all.find((s) => s.id.toLowerCase() === wanted);
  if (!station) throw new CliError('not_found', `BiciMAD has no station ${numberOrId}.`);
  return { station, updated_at: updatedAt, source: BICIMAD_SOURCE };
}
