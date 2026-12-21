import { createThrottle, fetchBounded, setCookiesOf, type Throttle } from '@chrischall/mcp-utils';
import {
  ARTSONIA_ORIGIN,
  MIN_REQUEST_INTERVAL_MS,
  type ArtsoniaRequest,
  type ArtsoniaResponse,
  type ArtsoniaTransport,
} from './transport.js';

// Default transport: node fetch against the user's cookie session. The login
// POST passes redirect:'manual' so its 302's Set-Cookie is readable; reads use
// redirect:'follow' and detect login-redirects by the final URL/body.
//
// `fetchBounded` keeps the 30 s timer armed through the body read and folds in
// the tool call's cancellation, so a stalled page or a cancelled call never
// holds the request open.
//
// Requests are paced: each starts at least MIN_REQUEST_INTERVAL_MS after the
// previous one (createThrottle schedules nothing until the first request, so
// constructing a transport stays pure).
export class FetchArtsoniaTransport implements ArtsoniaTransport {
  private readonly throttle: Throttle;

  constructor(minIntervalMs: number = MIN_REQUEST_INTERVAL_MS) {
    this.throttle = createThrottle({ minIntervalMs });
  }

  request(req: ArtsoniaRequest): Promise<ArtsoniaResponse> {
    return this.throttle(() => this.send(req));
  }

  private async send(req: ArtsoniaRequest): Promise<ArtsoniaResponse> {
    const url = req.path.startsWith('http') ? req.path : `${ARTSONIA_ORIGIN}${req.path}`;
    const { res, status, headers, body } = await fetchBounded(
      url,
      { method: req.method, headers: req.headers, body: req.body, redirect: req.redirect ?? 'follow' },
      { service: 'Artsonia' },
    );
    const location = headers.get('location') ?? undefined;
    const retryAfter = headers.get('retry-after') ?? undefined;
    return {
      status,
      body,
      url: res.url || url,
      setCookie: setCookiesOf(headers),
      location,
      ...(retryAfter === undefined ? {} : { retryAfter }),
    };
  }
}
