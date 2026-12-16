import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { EmtClient } from '../src/emt.ts';
import { createServer } from '../src/mcp.ts';
import { fixture, stubFetch } from './helpers.ts';

type ToolResult = { content: { type: string; text: string }[]; isError?: boolean };

/** Connects to the server as an MCP client would, over an in-memory pipe. */
async function connect() {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const server = createServer(new EmtClient(() => ({ clientId: 'id', passKey: 'key' })));
  await server.connect(transport);
  const waiting = new Map<number, (result: unknown) => void>();
  client.onmessage = (message) => {
    if ('id' in message && typeof message.id === 'number')
      waiting.get(message.id)?.('result' in message ? message.result : message);
  };
  await client.start();
  let lastId = 0;
  const request = (method: string, params?: object) =>
    new Promise<unknown>((resolve) => {
      const id = ++lastId;
      waiting.set(id, resolve);
      void client.send({ jsonrpc: '2.0', id, method, params } as JSONRPCMessage);
    });
  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '0' },
  });
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' } as JSONRPCMessage);
  const callTool = async (name: string, args: object) =>
    (await request('tools/call', { name, arguments: args })) as ToolResult;
  return { request, callTool, close: () => server.close() };
}

afterEach(() => mock.restoreAll());

describe('emt mcp', () => {
  it('lists the nine read-only tools', async () => {
    const mcp = await connect();

    const { tools } = (await mcp.request('tools/list')) as {
      tools: { name: string; annotations?: { readOnlyHint?: boolean } }[];
    };

    assert.deepEqual(tools.map((tool) => tool.name).sort(), [
      'find_bicimad_stations',
      'find_stops',
      'find_stops_near',
      'get_arrivals',
      'get_bicimad_station',
      'get_line_stops',
      'get_service_alerts',
      'get_stop',
      'list_lines',
    ]);
    assert.ok(tools.every((tool) => tool.annotations?.readOnlyHint === true));
    await mcp.close();
  });

  it('answers a tool with the same JSON as the CLI', async () => {
    stubFetch({
      '/user/login/': [{ body: fixture('emt-login.json') }],
      '/arrives/': [{ body: fixture('emt-arrivals.json') }],
    });
    const mcp = await connect();

    const result = await mcp.callTool('get_arrivals', { stop: '72', line: '27' });

    assert.equal(result.isError, undefined);
    const answer = JSON.parse(result.content[0]?.text ?? '');
    assert.equal(answer.stop, '72');
    assert.deepEqual(
      answer.arrivals.map((arrival: { line: string }) => arrival.line),
      ['27', '27'],
    );
    await mcp.close();
  });

  it('answers an expected failure as a tool error with its code', async () => {
    const mcp = await connect();

    const result = await mcp.callTool('find_bicimad_stations', { lat: 40.4 });

    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0]?.text ?? '').error.code, 'usage');
    await mcp.close();
  });

  it('refuses a search with no words', async () => {
    const mcp = await connect();

    const result = await mcp.callTool('find_stops', { query: '   ' });

    assert.equal(result.isError, true);
    await mcp.close();
  });
});
