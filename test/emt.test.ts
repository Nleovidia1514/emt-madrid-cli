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

afterEach(() => mock.restoreAll());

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
        ['45', 71, 1],
        ['27', 280, 4],
        ['27', null, null],
      ],
    );
    assert.equal(result.arrivals[2]?.beyond_range, true);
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

    const result = await client().arrivals('62', '27');

    assert.deepEqual(
      result.arrivals.map((arrival) => arrival.line),
      ['27', '27'],
    );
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

    assert.equal(stop.name, 'Cibeles');
    assert.equal(stop.lat, 40.4203613685499);
    assert.deepEqual(stop.lines[0], {
      line: '5',
      code: '005',
      heading_to: 'CHAMARTIN',
      first_bus: '06:30',
      last_bus: '22:58',
      frequency_min: { min: 9, max: 20 },
      day_type: 'LA',
    });
    assert.equal(stop.lines[1]?.heading_to, 'CONDE DE CASAL');
  });

  it('says not_found when EMT has no such stop', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/detail/': [{ body: { code: '00', data: [{ stops: [] }] } }],
    });

    await assert.rejects(client().stop('999999'), failsWith('not_found', 4));
  });
});

describe('alerts', () => {
  it('strips the HTML and keeps the lines even when there is only one', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/incidents/all/': [{ body: fixture('emt-incidents.json') }],
    });

    const { alerts } = await client().alerts();

    assert.equal(alerts.length, 2);
    assert.equal(
      alerts[0]?.description,
      'Desde las 8:00 horas, las líneas 2, 143 y 145 trasladan la parada 151 & sus avisos.',
    );
    assert.deepEqual(alerts[1]?.lines, ['N26']);
  });

  it('filters by line ignoring case', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/incidents/all/': [{ body: fixture('emt-incidents.json') }],
    });

    const { alerts } = await client().alerts('n26');

    assert.deepEqual(
      alerts.map((alert) => alert.title),
      ['Desvío de la línea N26'],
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
});
