import { readFileSync } from 'node:fs';
import { mock } from 'node:test';

export function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
}

export type Call = { url: string; method: string; headers: Headers; body: unknown };
type Answer = { status?: number; body: unknown };

/**
 * Replaces fetch. Each request takes the next answer of the first route whose key is part of the
 * URL; a request with no answer left fails the test.
 */
export function stubFetch(routes: Record<string, Answer[]>): Call[] {
  const calls: Call[] = [];
  mock.method(
    globalThis,
    'fetch',
    async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({
        url,
        method: init.method ?? 'GET',
        headers: new Headers(init.headers),
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      const key = Object.keys(routes).find((pattern) => url.includes(pattern));
      const answer = key === undefined ? undefined : routes[key]?.shift();
      if (!answer) throw new Error(`Unexpected request to ${url}`);
      return Response.json(answer.body, { status: answer.status ?? 200 });
    },
  );
  return calls;
}
