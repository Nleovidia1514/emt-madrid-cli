import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { VERSION } from '../src/common.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

function emt(...args: string[]) {
  const env = { ...process.env };
  for (const name of ['EMT_CLIENT_ID', 'EMT_PASS_KEY', 'EMT_EMAIL', 'EMT_PASSWORD'])
    delete env[name];
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env });
}

function error(stderr: string): { code: string; message: string } {
  return JSON.parse(stderr).error;
}

describe('emt', () => {
  it('prints its version', () => {
    const result = emt('--version');
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), VERSION);
  });

  it('answers an unknown command with a usage error on stderr', () => {
    const result = emt('timetable');
    assert.equal(result.status, 2);
    assert.equal(result.stdout, '');
    assert.equal(error(result.stderr).code, 'usage');
  });

  it('checks the stop number before calling EMT', () => {
    const result = emt('arrivals', '72; rm');
    assert.equal(result.status, 2);
    assert.equal(error(result.stderr).code, 'usage');
  });

  it('asks for credentials without calling EMT', () => {
    const result = emt('arrivals', '72');
    assert.equal(result.status, 3);
    assert.equal(error(result.stderr).code, 'missing_credentials');
  });

  // Without credentials, exit 3 means the arguments were read and the CLI went on to log in.
  it('reads stops near as one lat,lon argument, or as two numbers after --', () => {
    assert.equal(emt('stops', 'near', '40.4169,-3.7035').status, 3);
    assert.equal(emt('stops', 'near', '--', '40.4169', '-3.7035').status, 3);
  });

  it('refuses a blank coordinate instead of reading it as 0', () => {
    for (const args of [
      ['stops', 'near', '40.4169,'],
      ['stops', 'near', ',-3.7035'],
      ['bicimad', 'stations', '--near', '40.4169, '],
    ]) {
      const result = emt(...args);
      assert.equal(result.status, 2, args.join(' '));
      assert.equal(error(result.stderr).code, 'usage');
    }
  });

  it('refuses a search with no words', () => {
    assert.equal(emt('stops', 'search', '  ').status, 2);
    assert.equal(emt('bicimad', 'stations', '--query', ' ').status, 2);
  });
});
