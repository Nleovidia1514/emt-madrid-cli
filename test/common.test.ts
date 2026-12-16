import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { CliError, getJson, madridTimeToIso, matchesQuery, memo } from '../src/common.ts';

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

describe('getJson', () => {
  it('reports a connection that drops while the body arrives as network_error', async () => {
    mock.method(globalThis, 'fetch', async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"code":'));
          controller.error(new TypeError('terminated'));
        },
      });
      return new Response(body);
    });

    await assert.rejects(
      getJson('https://example.test/feed'),
      (error) => error instanceof CliError && error.code === 'network_error',
    );
  });
});

describe('matchesQuery', () => {
  it('needs every word, ignoring case and accents', () => {
    assert.equal(matchesQuery('ESTACION atocha', 'Estación de Atocha'), true);
    assert.equal(matchesQuery('atocha sol', 'Estación de Atocha'), false);
  });

  it('matches nothing for a query with no words', () => {
    assert.equal(matchesQuery('   ', 'Estación de Atocha'), false);
  });
});

describe('memo', () => {
  it('loads a key again once its time is up, and not before', async () => {
    mock.timers.enable({ apis: ['Date'], now: 0 });
    let loads = 0;
    const cached = memo(1_000, async (key) => `${key}${++loads}`);

    assert.equal(await cached('a'), 'a1');
    assert.equal(await cached('a'), 'a1');
    mock.timers.tick(1_000);
    assert.equal(await cached('b'), 'b2');
    assert.equal(await cached('a'), 'a3');
  });
});

describe('madridTimeToIso', () => {
  it('adds the winter offset and drops EMT microseconds', () => {
    assert.equal(madridTimeToIso('2026-12-16T18:29:17.600123'), '2026-12-16T18:29:17+01:00');
  });

  it('adds the summer offset', () => {
    assert.equal(madridTimeToIso('2026-07-01T12:00:00'), '2026-07-01T12:00:00+02:00');
  });

  it('picks the right offset on the days the clocks change', () => {
    // 2026-03-29: 02:00 becomes 03:00. 2026-10-25: 03:00 goes back to 02:00.
    assert.equal(madridTimeToIso('2026-03-29T01:30:00'), '2026-03-29T01:30:00+01:00');
    assert.equal(madridTimeToIso('2026-03-29T03:30:00'), '2026-03-29T03:30:00+02:00');
    assert.equal(madridTimeToIso('2026-10-25T01:00:00'), '2026-10-25T01:00:00+02:00');
    assert.equal(madridTimeToIso('2026-10-25T04:00:00'), '2026-10-25T04:00:00+01:00');
  });
});
