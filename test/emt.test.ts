import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { CliError, type ErrorCode, todayInMadrid } from '../src/common.ts';
import { credentialsFromEnv, EmtClient } from '../src/emt.ts';
import { fixture, stubFetch } from './helpers.ts';

const TOKEN = '3bd5855a-ed3d-41d5-8b4b-182726f86031';
const client = () => new EmtClient(() => ({ clientId: 'my-client', passKey: 'my-pass-key' }));

function failsWith(code: ErrorCode, exitCode: number) {
  return (error: unknown) =>
    error instanceof CliError && error.code === code && error.exitCode === exitCode;
}

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('arrivals', () => {
  it('logs in with the app keys and lists the soonest bus first', async () => {
    const calls = stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/arrives/': [{ body: fixture('emt-arrivals.json') }],
    });

    const result = await client().arrivals('62');

    assert.deepEqual(
      result.arrivals.map((arrival) => [arrival.line, arrival.seconds, arrival.minutes]),
      [
        ['27', 155, 2],
        ['C03', 188, 3],
        ['27', null, null],
      ],
    );
    assert.equal(result.arrivals[2]?.beyond_range, true);
    // EMT's terms ask for this credit and for its update time to be kept.
    assert.equal(result.source, 'Powered by EMT de Madrid (http://www.emtmadrid.es)');
    assert.equal(result.updated_at, '2026-12-16T18:29:17+01:00');
    const [login, arrivals] = calls;
    assert.equal(login?.headers.get('X-ClientId'), 'my-client');
    assert.equal(login?.headers.get('passKey'), 'my-pass-key');
    assert.equal(arrivals?.method, 'POST');
    assert.equal(
      arrivals?.url,
      'https://openapi.emtmadrid.es/v2/transport/busemtmad/stops/62/arrives/',
    );
    assert.equal(arrivals?.headers.get('accessToken'), TOKEN);
    assert.deepEqual(arrivals?.body, {
      cultureInfo: 'ES',
      Text_StopRequired_YN: 'N',
      Text_EstimationsRequired_YN: 'Y',
      Text_IncidencesRequired_YN: 'N',
      DateTime_Referenced_Incidencies_YYYYMMDD: todayInMadrid().replaceAll('-', ''),
    });
  });

  it('keeps only the line asked for', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/arrives/': [{ body: fixture('emt-arrivals.json') }],
    });

    const result = await client().arrivals('62', 'c03');

    assert.deepEqual(
      result.arrivals.map((arrival) => arrival.line),
      ['C03'],
    );
  });

  it('says not_found for a stop EMT does not serve, without logging in again', async () => {
    const calls = stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      // Captured from the live API: the same code 80 as an expired session, in two languages.
      '/arrives/': [
        {
          body: {
            code: '80',
            description: [
              { ES: 'Parada no disponible actualmente o inexistente' },
              { EN: 'Bus Stop disabled or not exists' },
            ],
            data: [{ Arrive: [], StopInfo: [], ExtraInfo: [], Incident: {} }],
          },
        },
      ],
    });

    await assert.rejects(client().arrivals('999999'), failsWith('not_found', 4));
    assert.equal(calls.length, 2);
  });

  it('logs in again once when EMT has dropped the session', async () => {
    const calls = stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }, { body: fixture('emt-login.json') }],
      '/arrives/': [
        { body: { code: '80', description: 'Error, token not found in cache' } },
        { body: fixture('emt-arrivals.json') },
      ],
    });

    const result = await client().arrivals('62');

    assert.equal(result.arrivals.length, 3);
    assert.equal(calls.filter((call) => call.url.includes('/user/login/')).length, 2);
  });

  it('says auth_failed, not not_found, when EMT rejects the new session too', async () => {
    const expired = { body: { code: '80', description: 'Error, token not found in cache' } };
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }, { body: fixture('emt-login.json') }],
      '/arrives/': [expired, expired],
    });

    await assert.rejects(client().arrivals('62'), failsWith('auth_failed', 3));
  });

  it('logs in only once more when two calls find the session dropped', async () => {
    const expired = { body: { code: '80', description: 'Error, token not found in cache' } };
    const calls = stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }, { body: fixture('emt-login.json') }],
      '/arrives/': [expired, { body: fixture('emt-arrivals.json') }],
      '/lines/info/': [expired, { body: fixture('emt-lines.json') }],
    });
    const emt = client();

    await Promise.all([emt.arrivals('62'), emt.lines('2026-12-16')]);

    assert.equal(calls.filter((call) => call.url.includes('/user/login/')).length, 2);
  });

  it('reports a blank number from EMT as api_error instead of a bus arriving now', async () => {
    const answer = fixture('emt-arrivals.json') as {
      data: [{ Arrive: { estimateArrive: unknown }[] }];
    };
    const [first] = answer.data[0].Arrive;
    assert.ok(first);
    first.estimateArrive = null;
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/arrives/': [{ body: answer }],
    });

    await assert.rejects(client().arrivals('62'), failsWith('api_error', 1));
  });

  it('reports rejected credentials as auth_failed', async () => {
    stubFetch({ '/user/login/': [{ body: { code: '98', description: 'Invalid credentials' } }] });

    await assert.rejects(client().arrivals('62'), failsWith('auth_failed', 3));
  });

  it('reports any other EMT code as api_error', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/arrives/': [{ body: { code: '90', description: 'Error' } }],
    });

    await assert.rejects(client().arrivals('62'), failsWith('api_error', 1));
  });

  it('reports an EMT time it cannot read as api_error', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/arrives/': [{ body: { code: '00', datetime: '16/12/2026 18:29', data: [{ Arrive: [] }] } }],
    });

    await assert.rejects(client().arrivals('62'), failsWith('api_error', 1));
  });

  it('reports a response it cannot read as api_error instead of an empty list', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/arrives/': [{ body: { code: '00', data: [] } }],
    });

    await assert.rejects(client().arrivals('62'), failsWith('api_error', 1));
  });
});

describe('stop', () => {
  it('says where each line heads, with its scheduled service', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/stops/72/detail/': [{ body: fixture('emt-stop-detail.json') }],
    });

    const { stop } = await client().stop('72');

    assert.equal(stop.name, 'Cibeles-Casa de América');
    assert.equal(stop.lat, 40.4203613685499);
    assert.deepEqual(stop.lines[0], {
      line: '5',
      code: '005',
      heading_to: 'CHAMARTIN',
      first_bus: '06:30',
      last_bus: '22:58',
      frequency_min: { min: 10, max: 22 },
      day_type: 'LA',
    });
    assert.equal(stop.lines[1]?.heading_to, 'SANCHINARRO');
  });

  it('says not_found when EMT fails on a stop that is not in its stop list', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/detail/': [{ body: { code: '90', description: 'Error managing internal services' } }],
      '/stops/list/': [{ body: fixture('emt-stop-list.json') }],
    });

    await assert.rejects(client().stop('999999'), failsWith('not_found', 4));
  });

  it('keeps api_error when EMT fails on a stop that exists', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/detail/': [{ body: { code: '90', description: 'Error managing internal services' } }],
      '/stops/list/': [{ body: fixture('emt-stop-list.json') }],
    });

    await assert.rejects(client().stop('72'), failsWith('api_error', 1));
  });

  it('says not_found when EMT answers with no stop', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/detail/': [{ body: { code: '00', data: [{ stops: [] }] } }],
    });

    await assert.rejects(client().stop('999999'), failsWith('not_found', 4));
  });
});

describe('stops', () => {
  it('searches the stop list ignoring accents and case', async () => {
    const calls = stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/stops/list/': [{ body: fixture('emt-stop-list.json') }],
    });

    const emt = client();
    const result = await emt.searchStops('estacion ATOCHA', 10);

    assert.deepEqual(
      result.stops.map((stop) => [stop.id, stop.name]),
      [['1166', 'Estación de Atocha']],
    );
    // EMT lists every stop only for a request without a body.
    const list = calls.find((call) => call.url.includes('/stops/list/'));
    assert.equal(list?.method, 'POST');
    assert.equal(list?.body, undefined);
    // The list is cached; a later search reuses it and still says when EMT produced it.
    const again = await emt.searchStops('sol', 10);
    assert.equal(result.updated_at, '2026-12-16T18:33:05+01:00');
    assert.equal(again.updated_at, '2026-12-16T18:33:05+01:00');
  });

  it('asks for stops around a point as lon/lat/radius and lists the nearest first', async () => {
    const calls = stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/arroundxy/': [{ body: fixture('emt-stops-around.json') }],
    });

    const result = await client().stopsNear(40.4169, -3.7035, 300);

    assert.equal(
      calls[1]?.url,
      'https://openapi.emtmadrid.es/v2/transport/busemtmad/stops/arroundxy/-3.7035/40.4169/300/',
    );
    assert.deepEqual(
      result.stops.map((stop) => [stop.id, stop.distance_m, stop.address]),
      [
        ['4039', 244, 'Cruz, 1'],
        ['4025', 251, 'Cruz, 39'],
      ],
    );
    assert.deepEqual(result.stops[0]?.lines[0], {
      line: '002',
      code: '362',
      heading_to: 'ARGÜELLES',
    });
    // EMT does not date this answer.
    assert.equal(result.updated_at, null);
  });
});

describe('lines', () => {
  it('resolves a line label to its EMT code before asking for its stops', async () => {
    const calls = stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/lines/info/': [{ body: fixture('emt-lines.json') }],
      '/stops/1/': [{ body: fixture('emt-line-stops.json') }],
    });

    const result = await client().lineStops('c1', 1);

    assert.equal(
      calls[2]?.url,
      'https://openapi.emtmadrid.es/v1/transport/busemtmad/lines/068/stops/1/',
    );
    assert.equal(result.code, '068');
    // The time of the stops, not of the line list used to find the code.
    assert.equal(result.updated_at, '2026-12-16T18:29:20+01:00');
    assert.deepEqual(
      result.stops.map((stop) => [stop.order, stop.id]),
      [
        [1, '1890'],
        [2, '2693'],
        [3, '2695'],
      ],
    );
  });

  it('tells label 1 from label 001, which are different lines', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/lines/info/': [{ body: fixture('emt-lines.json') }],
    });

    const { lines } = await client().lines('2026-12-16');

    assert.deepEqual(
      lines.filter((line) => line.line.endsWith('1')).map((line) => [line.line, line.code]),
      [
        ['001', '361'],
        ['1', '001'],
        ['C1', '068'],
        ['N1', '501'],
      ],
    );
  });

  it('says not_found for a line EMT does not run that day', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/lines/info/': [{ body: fixture('emt-lines.json') }],
    });

    await assert.rejects(client().lineStops('999', 1), failsWith('not_found', 4));
  });
});

describe('alerts', () => {
  // The fixture's alerts affect 18 December, 17 December and 6 December 2026.
  const clockAt = (iso: string) => mock.timers.enable({ apis: ['Date'], now: new Date(iso) });
  const stubIncidents = () =>
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/incidents/all/': [{ body: fixture('emt-incidents.json') }],
    });

  it('strips the HTML, reads the lines as a list, a single value or none, and gives ISO times', async () => {
    clockAt('2026-12-01T12:00:00Z');
    stubIncidents();

    const { alerts } = await client().alerts();

    assert.deepEqual(
      alerts.map((alert) => alert.lines),
      [['2'], ['25', '39', '158'], []],
    );
    assert.match(alerts[0]?.description ?? '', /Ver más detalle en documento adjunto\.$/);
    assert.doesNotMatch(alerts[0]?.description ?? '', /</);
    assert.equal(alerts[0]?.from, '2026-12-18T09:30:00+01:00');
    assert.equal(alerts[0]?.until, '2026-12-18T13:30:00+01:00');
  });

  it('leaves out the alerts that have ended', async () => {
    clockAt('2026-12-16T18:00:00Z');
    stubIncidents();

    const { alerts } = await client().alerts();

    assert.deepEqual(
      alerts.map((alert) => alert.title),
      [
        'Obras: Ibiza. Afectada línea 2 de EMT.',
        'Obras: Maestro Guerrero. Afectadas 3 líneas de EMT.',
      ],
    );
  });

  it('filters by line ignoring case, and keeps the alerts tagged with no line', async () => {
    clockAt('2026-12-01T12:00:00Z');
    stubIncidents();

    const { alerts } = await client().alerts('39');

    assert.deepEqual(
      alerts.map((alert) => alert.title),
      [
        'Obras: Maestro Guerrero. Afectadas 3 líneas de EMT.',
        'Acto religioso en Atocha. Afectadas 3 líneas de EMT.',
      ],
    );
  });
});

describe('credentialsFromEnv', () => {
  it('prefers the app keys over the portal password', () => {
    assert.deepEqual(
      credentialsFromEnv({
        EMT_CLIENT_ID: 'id',
        EMT_PASS_KEY: 'key',
        EMT_EMAIL: 'a@b.c',
        EMT_PASSWORD: 'x',
      }),
      { clientId: 'id', passKey: 'key' },
    );
  });

  it('asks for credentials when none are set', () => {
    assert.throws(() => credentialsFromEnv({}), failsWith('missing_credentials', 3));
  });

  it('refuses a key that cannot go in a header, without quoting it', () => {
    for (const passKey of ['se\ncret', 'pass€key'])
      assert.throws(
        () => credentialsFromEnv({ EMT_CLIENT_ID: 'id', EMT_PASS_KEY: passKey }),
        (error) =>
          failsWith('missing_credentials', 3)(error) &&
          error instanceof Error &&
          error.message.includes('EMT_PASS_KEY') &&
          !error.message.includes(passKey),
      );
  });

  it('accepts Latin-1 letters such as ñ', () => {
    assert.deepEqual(credentialsFromEnv({ EMT_EMAIL: 'a@b.c', EMT_PASSWORD: 'contraseña' }), {
      email: 'a@b.c',
      password: 'contraseña',
    });
  });
});
