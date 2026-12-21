import { describe, it, expect, vi } from 'vitest';
import { RateLimitError } from '@chrischall/mcp-utils';
import { ArtsoniaClient } from '../src/client.js';
import { AuthManager } from '../src/auth.js';
import type { ArtsoniaRequest, ArtsoniaResponse, ArtsoniaTransport } from '../src/transport.js';

function scriptedTransport(steps: Array<(req: ArtsoniaRequest) => ArtsoniaResponse>): ArtsoniaTransport & { calls: ArtsoniaRequest[] } {
  const calls: ArtsoniaRequest[] = [];
  let i = 0;
  return { calls, request: async (req) => { calls.push(req); const step = steps[Math.min(i, steps.length - 1)]; i++; return step(req); } };
}

const loginOk = (): ArtsoniaResponse => ({ status: 302, body: '', url: 'https://www.artsonia.com/members/login.asp', setCookie: ['SID=good'], location: '/members/' });

function makeClient(t: ArtsoniaTransport) {
  const auth = new AuthManager(t, { username: 'u@example.com', password: 'pw' });
  return new ArtsoniaClient({ transport: t, auth });
}

describe('ArtsoniaClient.fetchHtml', () => {
  it('logs in first, then GETs the path with the session cookie', async () => {
    const t = scriptedTransport([loginOk, () => ({ status: 200, body: '<html>dash</html>', url: 'https://www.artsonia.com/members/', setCookie: [] })]);
    const html = await makeClient(t).fetchHtml('/members/');
    expect(html).toContain('dash');
    const get = t.calls[1];
    expect(get.method).toBe('GET');
    expect(get.headers?.Cookie).toBe('SID=good');
  });

  it('re-logs-in once and retries when a read redirects back to login', async () => {
    const t = scriptedTransport([
      loginOk,
      () => ({ status: 200, body: 'You need to log in to continue.', url: 'https://www.artsonia.com/members/login.asp', setCookie: [] }),
      loginOk,
      () => ({ status: 200, body: '<html>dash</html>', url: 'https://www.artsonia.com/members/', setCookie: [] }),
    ]);
    const html = await makeClient(t).fetchHtml('/members/');
    expect(html).toContain('dash');
    expect(t.calls.filter((c) => c.path === '/members/login.asp').length).toBe(2);
  });

  it('throws when still unauthenticated after one re-login', async () => {
    const t = scriptedTransport([loginOk, () => ({ status: 200, body: 'You need to log in', url: 'https://www.artsonia.com/members/login.asp', setCookie: [] })]);
    await expect(makeClient(t).fetchHtml('/members/')).rejects.toThrow(/log in|sign in|authenticated|session/i);
  });

  it('write() posts form-urlencoded with the session cookie', async () => {
    const t = scriptedTransport([loginOk, () => ({ status: 302, body: '', url: 'https://www.artsonia.com/members/', setCookie: [], location: '/members/' })]);
    const res = await makeClient(t).write('/museum/enter.asp?artist=1&art=2', 'Comment=hi');
    expect(res.status).toBe(302);
    const post = t.calls[1];
    expect(post.method).toBe('POST');
    expect(post.headers?.['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(post.headers?.Cookie).toBe('SID=good');
    expect(post.body).toBe('Comment=hi');
  });

  it('fetchproxy mode (usesBrowserSession) skips server-side login and succeeds against the authed bridge', async () => {
    // The browser tab is already signed in: the very first request returns the
    // real page. There must be NO login.asp POST — doLogin can never satisfy its
    // 302+Location marker through fetchproxy, so any attempt would throw.
    const t = scriptedTransport([
      () => ({ status: 200, body: '<html>dash</html>', url: 'https://www.artsonia.com/members/', setCookie: [] }),
    ]) as ArtsoniaTransport & { calls: ArtsoniaRequest[]; usesBrowserSession?: boolean };
    t.usesBrowserSession = true;
    // No creds configured — fetchproxy must not need them.
    const auth = new AuthManager(t, {});
    const client = new ArtsoniaClient({ transport: t, auth });

    const html = await client.fetchHtml('/members/');
    expect(html).toContain('dash');
    expect(t.calls.length).toBe(1); // single request, no login POST
    expect(t.calls.some((c) => c.path === '/members/login.asp')).toBe(false);
    // No server-jar Cookie header is forced onto the browser request.
    expect(t.calls[0].headers?.Cookie).toBeUndefined();
  });

  it('fetchproxy mode surfaces a browser-signin hint (not a credentials error) when the tab is signed out', async () => {
    const t = scriptedTransport([
      () => ({ status: 200, body: 'You need to log in', url: 'https://www.artsonia.com/members/login.asp', setCookie: [] }),
    ]) as ArtsoniaTransport & { calls: ArtsoniaRequest[]; usesBrowserSession?: boolean };
    t.usesBrowserSession = true;
    const client = new ArtsoniaClient({ transport: t, auth: new AuthManager(t, {}) });
    await expect(client.fetchHtml('/members/')).rejects.toThrow(/browser/i);
    // It did NOT try a server-side login.
    expect(t.calls.some((c) => c.path === '/members/login.asp')).toBe(false);
  });

  it('does NOT treat login-page prose inside user content as an expired session (no re-login, no false credential error)', async () => {
    // A fan comment / artwork title can contain the login page's own phrases.
    // The page itself is the real (authed) artwork page — only the final URL /
    // a login Location / the actual login FORM mean the session expired.
    const hostile = '<html><div class="comment">You need to log in to see the rest! Parent (or Fan) Login here</div></html>';
    const t = scriptedTransport([
      loginOk,
      () => ({ status: 200, body: hostile, url: 'https://www.artsonia.com/museum/art.asp?id=1', setCookie: [] }),
    ]);
    const html = await makeClient(t).fetchHtml('/museum/art.asp?id=1');
    expect(html).toBe(hostile);
    expect(t.calls.filter((c) => c.path === '/members/login.asp').length).toBe(1);
  });

  it('fetchproxy mode does not report "not signed in" for login-page prose inside user content', async () => {
    const hostile = '<html><p>You need to log in</p></html>';
    const t = scriptedTransport([
      () => ({ status: 200, body: hostile, url: 'https://www.artsonia.com/museum/art.asp?id=1', setCookie: [] }),
    ]) as ArtsoniaTransport & { calls: ArtsoniaRequest[]; usesBrowserSession?: boolean };
    t.usesBrowserSession = true;
    const client = new ArtsoniaClient({ transport: t, auth: new AuthManager(t, {}) });
    await expect(client.fetchHtml('/museum/art.asp?id=1')).resolves.toBe(hostile);
  });

  it('still re-logs-in when the login FORM is rendered in place at the requested URL', async () => {
    const loginForm = '<form method="post" action="/members/login.asp"><input type="text" name="Username"><input type="password" name="Password"></form>';
    const t = scriptedTransport([
      loginOk,
      () => ({ status: 200, body: loginForm, url: 'https://www.artsonia.com/members/', setCookie: [] }),
      loginOk,
      () => ({ status: 200, body: '<html>dash</html>', url: 'https://www.artsonia.com/members/', setCookie: [] }),
    ]);
    const html = await makeClient(t).fetchHtml('/members/');
    expect(html).toContain('dash');
    expect(t.calls.filter((c) => c.path === '/members/login.asp').length).toBe(2);
  });

  it('write() triggers re-login and retries when first response is 302 to login via Location header', async () => {
    // Simulates a mid-write session expiry: the POST returns 302 with Location: /members/login.asp
    // and empty body, url = the original request path (not the login URL), so only the Location
    // header reveals the session has expired.
    const t = scriptedTransport([
      loginOk,
      () => ({ status: 302, body: '', url: 'https://www.artsonia.com/museum/enter.asp?artist=1&art=2', setCookie: [], location: '/members/login.asp' }),
      loginOk,
      () => ({ status: 302, body: '', url: 'https://www.artsonia.com/members/', setCookie: [], location: '/members/' }),
    ]);
    const res = await makeClient(t).write('/museum/enter.asp?artist=1&art=2', 'Comment=hi');
    // Two login POSTs should have been issued (initial + re-login)
    const loginCalls = t.calls.filter((c) => c.path === '/members/login.asp');
    expect(loginCalls.length).toBe(2);
    // The final response is the successful redirect (not the login redirect)
    expect(res.status).toBe(302);
    expect(res.location).toBe('/members/');
  });
});

describe('ArtsoniaClient — rate-limit back-off', () => {
  const tooMany = (retryAfter?: string): ArtsoniaResponse => ({
    status: 429,
    body: 'slow down',
    url: 'https://www.artsonia.com/members/',
    setCookie: [],
    ...(retryAfter === undefined ? {} : { retryAfter }),
  });
  const page = (): ArtsoniaResponse => ({ status: 200, body: '<html>dash</html>', url: 'https://www.artsonia.com/members/', setCookie: [] });

  function backoff(t: ArtsoniaTransport) {
    const sleeps: number[] = [];
    const auth = new AuthManager(t, { username: 'u@example.com', password: 'pw' });
    const client = new ArtsoniaClient({ transport: t, auth, sleep: async (ms) => void sleeps.push(ms) });
    return { client, sleeps };
  }
  const reads = (t: { calls: ArtsoniaRequest[] }) => t.calls.filter((c) => c.path === '/members/');

  it('waits out Retry-After on a 429 and then succeeds', async () => {
    const t = scriptedTransport([loginOk, () => tooMany('3'), page]);
    const { client, sleeps } = backoff(t);
    await expect(client.fetchHtml('/members/')).resolves.toContain('dash');
    expect(reads(t)).toHaveLength(2);
    expect(sleeps).toEqual([3000]);
  });

  it('uses a short default wait when the 429 names none', async () => {
    const t = scriptedTransport([loginOk, () => tooMany(), page]);
    const { client, sleeps } = backoff(t);
    await client.fetchHtml('/members/');
    expect(sleeps).toEqual([2000]);
  });

  it('gives up after two retries with a rate-limit error', async () => {
    const t = scriptedTransport([loginOk, () => tooMany('1')]);
    const { client, sleeps } = backoff(t);
    const err = await client.fetchHtml('/members/').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfterSeconds).toBe(1);
    expect(reads(t)).toHaveLength(3);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('does not wait at all when Retry-After is longer than a call can afford', async () => {
    const t = scriptedTransport([loginOk, () => tooMany('120')]);
    const { client, sleeps } = backoff(t);
    const err = await client.fetchHtml('/members/').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfterSeconds).toBe(120);
    expect(reads(t)).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('never re-sends a write refused with a 429', async () => {
    const t = scriptedTransport([loginOk, () => tooMany('1')]);
    const { client, sleeps } = backoff(t);
    const err = await client.write('/members/comment.asp', 'a=1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(t.calls.filter((c) => c.path === '/members/comment.asp')).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('never retries a 403', async () => {
    const t = scriptedTransport([loginOk, () => ({ ...page(), status: 403, body: 'forbidden' })]);
    const { client, sleeps } = backoff(t);
    await expect(client.fetchHtml('/members/')).rejects.toThrow(/HTTP 403/);
    expect(reads(t)).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('backs off in browser-session mode too', async () => {
    const steps = [() => tooMany('2'), page];
    const t = { ...scriptedTransport(steps), usesBrowserSession: true as const };
    const { client, sleeps } = backoff(t);
    await expect(client.fetchHtml('/members/')).resolves.toContain('dash');
    expect(sleeps).toEqual([2000]);
  });

  it('never re-sends the password when the login is rate limited', async () => {
    const t = scriptedTransport([() => tooMany('1'), page]);
    const { client, sleeps } = backoff(t);
    await expect(client.fetchHtml('/members/')).rejects.toThrow();
    expect(t.calls.filter((c) => c.method === 'POST' && c.path.includes('login.asp'))).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it('really waits when no sleep is injected', async () => {
    vi.useFakeTimers();
    try {
      const t = scriptedTransport([loginOk, () => tooMany('2'), page]);
      const run = makeClient(t).fetchHtml('/members/');
      await vi.advanceTimersByTimeAsync(1999);
      expect(reads(t)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(run).resolves.toContain('dash');
    } finally {
      vi.useRealTimers();
    }
  });
});
