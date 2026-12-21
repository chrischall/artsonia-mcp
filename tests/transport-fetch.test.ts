import { describe, it, expect, vi, afterEach } from 'vitest';
import { FetchArtsoniaTransport } from '../src/transport-fetch.js';

function mockFetch(impl: (url: string, init: any) => Response) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(((url: any, init: any) =>
    Promise.resolve(impl(String(url), init))) as any);
}

afterEach(() => vi.restoreAllMocks());

describe('FetchArtsoniaTransport', () => {
  it('prefixes relative paths with the artsonia origin and returns body+url', async () => {
    let seenUrl = '';
    mockFetch((url) => { seenUrl = url; return new Response('<html>ok</html>', { status: 200 }); });
    const t = new FetchArtsoniaTransport();
    const res = await t.request({ method: 'GET', path: '/members/' });
    expect(seenUrl).toBe('https://www.artsonia.com/members/');
    expect(res.status).toBe(200);
    expect(res.body).toContain('ok');
  });

  it('collects Set-Cookie lines and the Location header on a manual redirect', async () => {
    mockFetch(() => new Response('', {
      status: 302,
      headers: { 'set-cookie': 'SID=xyz; path=/; HttpOnly', location: '/members/' },
    }));
    const t = new FetchArtsoniaTransport();
    const res = await t.request({ method: 'POST', path: '/members/login.asp', body: 'a=b', redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.setCookie.some((c) => c.startsWith('SID=xyz'))).toBe(true);
    expect(res.location).toBe('/members/');
  });

  it('bounds every request with an abort signal (timeout + call cancellation)', async () => {
    let signal: AbortSignal | undefined;
    mockFetch((_url, init) => { signal = init.signal; return new Response('ok', { status: 200 }); });
    await new FetchArtsoniaTransport().request({ method: 'GET', path: '/members/' });
    expect(signal).toBeInstanceOf(AbortSignal);
  });
});

describe('FetchArtsoniaTransport — pacing and Retry-After', () => {
  afterEach(() => vi.useRealTimers());

  it('starts requests at least 250 ms apart by default', async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    mockFetch(() => { starts.push(Date.now()); return new Response('ok', { status: 200 }); });
    const t = new FetchArtsoniaTransport();
    const all = Promise.all([
      t.request({ method: 'GET', path: '/a/' }),
      t.request({ method: 'GET', path: '/b/' }),
      t.request({ method: 'POST', path: '/c/', body: 'x=1', redirect: 'manual' }),
    ]);
    await vi.runAllTimersAsync();
    await all;
    expect(starts).toHaveLength(3);
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(250);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(250);
  });

  it('reports the Retry-After header of a 429', async () => {
    mockFetch(() => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } }));
    const res = await new FetchArtsoniaTransport().request({ method: 'GET', path: '/members/' });
    expect(res.status).toBe(429);
    expect(res.retryAfter).toBe('7');
  });
});
