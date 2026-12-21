import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

// The bridge port: unset must reach createFetchproxyTransport as `undefined`, so
// @fetchproxy/server applies its own `FETCHPROXY_WS_PORT ?? 37149` default. A
// hard-coded 37149 would always win and silently defeat FETCHPROXY_WS_PORT.
const created: Array<{ port?: number }> = [];
vi.mock('@chrischall/mcp-utils/fetchproxy', () => ({
  createFetchproxyTransport: (opts: { port?: number }) => {
    created.push(opts);
    return {
      start: async () => {},
      fetch: async () => ({ status: 200, body: 'ok', url: 'https://www.artsonia.com/members/' }),
    };
  },
}));

const { FetchproxyArtsoniaTransport } = await import('../src/transport-fetchproxy.js');

describe('FetchproxyArtsoniaTransport port', () => {
  const saved = process.env.ARTSONIA_WS_PORT;
  beforeEach(() => { created.length = 0; });
  afterEach(() => {
    if (saved === undefined) delete process.env.ARTSONIA_WS_PORT;
    else process.env.ARTSONIA_WS_PORT = saved;
  });

  it('passes no port when ARTSONIA_WS_PORT is unset (the bridge default applies)', async () => {
    delete process.env.ARTSONIA_WS_PORT;
    await new FetchproxyArtsoniaTransport().request({ method: 'GET', path: '/members/' });
    expect(created).toHaveLength(1);
    expect(created[0]!.port).toBeUndefined();
  });

  it('passes ARTSONIA_WS_PORT through as a number', async () => {
    process.env.ARTSONIA_WS_PORT = '40001';
    await new FetchproxyArtsoniaTransport().request({ method: 'GET', path: '/members/' });
    expect(created[0]!.port).toBe(40001);
  });

  it('ignores a junk ARTSONIA_WS_PORT rather than passing NaN', async () => {
    process.env.ARTSONIA_WS_PORT = 'abc';
    await new FetchproxyArtsoniaTransport().request({ method: 'GET', path: '/members/' });
    expect(created[0]!.port).toBeUndefined();
  });
});

describe('FetchproxyArtsoniaTransport pacing', () => {
  afterEach(() => vi.useRealTimers());

  it('starts requests through the browser tab at least 250 ms apart too', async () => {
    vi.useFakeTimers();
    const t = new FetchproxyArtsoniaTransport();
    // The mocked bridge answers at once, so a request's finish time is its start time.
    const finished: number[] = [];
    const all = Promise.all(
      ['/a/', '/b/', '/c/'].map((path) => t.request({ method: 'GET', path }).then(() => finished.push(Date.now()))),
    );
    await vi.runAllTimersAsync();
    await all;
    expect(finished).toHaveLength(3);
    expect(finished[1]! - finished[0]!).toBeGreaterThanOrEqual(250);
    expect(finished[2]! - finished[1]!).toBeGreaterThanOrEqual(250);
  });
});
