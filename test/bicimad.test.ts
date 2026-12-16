import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { findStations, getStation } from '../src/bicimad.ts';
import { CliError } from '../src/common.ts';
import { fixture, stubFetch } from './helpers.ts';

// Puerta del Sol. The fixture has station 33 (47 m), 2 (about 430 m) and 41 (about 640 m).
const SOL = { lat: 40.4169, lon: -3.7035 };

// Station information is cached for an hour, so only the first test reads it; status is read on
// every call.
beforeEach(() => {
  stubFetch({
    station_information: [{ body: fixture('bicimad-station-information.json') }],
    station_status: [
      { body: fixture('bicimad-station-status.json') },
      { body: fixture('bicimad-station-status.json') },
    ],
  });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('findStations', () => {
  it('joins each station with its live status', async () => {
    const result = await findStations({ limit: 10 });

    assert.equal(result.total, 3);
    assert.deepEqual(
      result.stations.map((station) => station.number),
      ['2', '33', '41'],
    );
    const callao = result.stations[0];
    assert.equal(callao?.name, '2 - Metro Callao');
    assert.equal(callao?.id, '1406');
    assert.equal(typeof callao?.bikes_available, 'number');
    assert.equal(result.updated_at, '2026-12-16T17:04:25Z');
  });

  it('matches words of the name or address ignoring case and accents', async () => {
    const result = await findStations({ query: 'ANTON martin', limit: 10 });

    assert.deepEqual(
      result.stations.map((station) => station.number),
      ['41'],
    );
  });

  it('keeps the stations within the radius, nearest first', async () => {
    const close = await findStations({ near: { ...SOL, radius: 300 }, limit: 10 });
    assert.deepEqual(
      close.stations.map((station) => [station.number, station.distance_m]),
      [['33', 47]],
    );

    const wider = await findStations({ near: { ...SOL, radius: 1000 }, limit: 2 });
    assert.equal(wider.total, 3);
    assert.deepEqual(
      wider.stations.map((station) => station.number),
      ['33', '2'],
    );
  });
});

describe('getStation', () => {
  it('finds a station by its public number or its feed id', async () => {
    assert.equal((await getStation('2')).station.id, '1406');
    assert.equal((await getStation('1437')).station.number, '33');
  });

  it('says not_found for a station that does not exist', async () => {
    await assert.rejects(
      getStation('9999'),
      (error) => error instanceof CliError && error.code === 'not_found' && error.exitCode === 4,
    );
  });
});

describe('a failing feed', () => {
  it('is an api_error, not an empty list', async () => {
    mock.restoreAll();
    stubFetch({
      station_information: [{ body: fixture('bicimad-station-information.json') }],
      station_status: [{ status: 503, body: {} }],
    });

    await assert.rejects(
      findStations({ limit: 10 }),
      (error) => error instanceof CliError && error.code === 'api_error' && error.exitCode === 1,
    );
  });
});

// Last in the file: it leaves its altered station information in the hour-long cache.
describe('a feed with unusual station numbers', () => {
  it('finds a lettered number in either case, and numbers a station without one by its id', async () => {
    type Station = { station_id: string; short_name?: unknown };
    const info = fixture('bicimad-station-information.json') as { data: { stations: Station[] } };
    const [lettered, unnumbered] = info.data.stations;
    assert.ok(lettered && unnumbered);
    lettered.short_name = [{ text: '1a', language: 'es' }];
    delete unnumbered.short_name;
    mock.restoreAll();
    stubFetch({
      station_information: [{ body: info }],
      station_status: [
        { body: fixture('bicimad-station-status.json') },
        { body: fixture('bicimad-station-status.json') },
      ],
    });
    // Move the clock past the cached station information, so this feed is read.
    mock.timers.enable({ apis: ['Date'], now: Date.now() + 2 * 3_600_000 });

    assert.equal((await getStation('1A')).station.id, lettered.station_id);
    const { stations } = await findStations({ limit: 10 });
    assert.ok(stations.some((station) => station.number === unnumbered.station_id));
  });
});
