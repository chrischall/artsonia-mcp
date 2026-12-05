import { createHash } from 'node:crypto';
import {
  createEnvSessionCache,
  credentialBinding,
  reportCacheWriteFailure as cacheWriteReporter,
  resolveStateFile,
  type PersistedCookieSession,
  type SyncStatePersistence,
} from '@chrischall/mcp-utils/session';
import { readEnvVar } from '@chrischall/mcp-utils';

/**
 * What actually goes on disk.
 *
 * The live session is `{ jar: CookieJar }` — a class instance with private
 * state, which cannot be JSON round-tripped. So the stored form is the jar's
 * rendered `Cookie` header, and `CookieJar.fromHeader` (mcp-utils) rebuilds a
 * jar from it — a round trip pinned by a test.
 */
export interface StoredArtsoniaSession {
  cookieHeader: string;
}

/**
 * Reduce a username to something safe to put in a file name.
 *
 * Not a digest: the file lives 0600 inside a 0700 directory, and an unsalted
 * digest of a credential-adjacent value is the kind of precomputable artifact
 * the mcp-utils review rightly objected to. A sanitised login is readable by
 * the operator who already knows it and no more revealing than the directory.
 */
function fileSegment(username: string): string {
  const normalized = username.trim().toLowerCase();
  const safe = normalized.replace(/[^a-z0-9._-]+/g, '_').slice(0, 40);
  // The readable part alone is NOT unique, from two directions: the character
  // class collapses any run of specials to one '_' (alice+bob@ and alice_bob@
  // land on the same name), and the truncation collides for addresses sharing a
  // long prefix. Either way two users share one file, each save clobbers the
  // other, and both then fail their own binding check — precisely the bug the
  // per-user path was added to fix, back again and silent.
  //
  // So the identity is carried by a digest of the FULL normalized username; the
  // prefix is there only to keep the directory legible. Normalized before
  // hashing so the path matches case-insensitively, as the binding does.
  const digest = createHash('sha256').update(normalized).digest('hex').slice(0, 12);
  return safe === '' ? digest : `${safe}-${digest}`;
}

/**
 * Where the signed-in session is cached between runs.
 *
 * PER USER, which is load-bearing rather than tidy: `createDirectClient` builds
 * a client per set of credentials, and one shared file meant each user's save
 * clobbered the previous one — every record then failing its own binding check,
 * so nobody ever got a cache hit and the file thrashed. An explicit
 * ARTSONIA_SESSION_FILE still wins outright, for a deployment that wants one.
 */
export function sessionCachePath(
  env: NodeJS.ProcessEnv = process.env,
  username?: string | null,
): string {
  return resolveStateFile({
    env,
    envVar: 'ARTSONIA_SESSION_FILE',
    subdir: '.artsonia-mcp',
    fileName: sessionFileName(username),
  });
}

function sessionFileName(username?: string | null): string {
  return username ? `session-${fileSegment(username)}.json` : 'session.json';
}

/** Guard the stored envelope: a non-empty cookie header, and a login time. */
function isStored(raw: unknown): raw is PersistedCookieSession<StoredArtsoniaSession> {
  if (raw === null || typeof raw !== 'object') return false;
  const r = raw as Partial<PersistedCookieSession<StoredArtsoniaSession>>;
  if (typeof r.sessionAt !== 'number') return false;
  const s = r.session as Partial<StoredArtsoniaSession> | undefined;
  if (s === null || typeof s !== 'object') return false;
  // An empty header is not a session — restoring one would look authenticated
  // and then fail every request until the expiry heuristic caught it.
  return typeof s.cookieHeader === 'string' && s.cookieHeader !== '';
}

/** Options for {@link createSessionCache}. */
export interface SessionCacheOptions {
  env?: NodeJS.ProcessEnv;
  /**
   * The credentials actually in use. AuthManager accepts them via `opts` as
   * well as from the environment, and binding to the env pair when the caller
   * passed different ones would be wrong twice over: a per-user client built
   * with explicit credentials would silently never cache, and if it did it
   * would be keyed to somebody else's. Falls back to the env when omitted.
   */
  username?: string | null;
  password?: string | null;
  /**
   * True when requests run over the fetchproxy browser bridge rather than
   * direct fetch. That transport authenticates from a signed-in tab, so there
   * is no server-held cookie jar worth persisting.
   */
  browserBacked?: boolean;
}

/**
 * The session cache, or `null` when it must not be used.
 *
 * Artsonia's login is a real form POST against a classic server-rendered site,
 * and a hosted child idles out after ten minutes — so most starts were
 * re-running it. Caching the jar makes those starts free; an expired cookie
 * still costs what it did, because `looksUnauthenticated` catches it on the
 * first request and the manager re-logs-in and replays.
 *
 * Bound to the credentials that minted it, so rotating either discards the
 * record. Only a salted digest is written; neither value reaches the file.
 */
export function createSessionCache(
  opts: SessionCacheOptions = {},
): SyncStatePersistence<PersistedCookieSession<StoredArtsoniaSession>> | null {
  const env = opts.env ?? process.env;
  // The bridge transport authenticates from a signed-in browser tab, so there
  // is no server-held jar worth persisting. Read here rather than passed in, so
  // it cannot drift from the selector in make-transport.ts.
  if (opts.browserBacked === true) return null;
  if (readEnvVar('ARTSONIA_TRANSPORT', { env }) === 'fetchproxy') return null;
  const username = opts.username ?? readEnvVar('ARTSONIA_USERNAME', { env });
  const password = opts.password ?? readEnvVar('ARTSONIA_PASSWORD', { env });

  // ARTSONIA_SESSION_CACHE off, or no credential pair to bind to → null.
  return createEnvSessionCache<PersistedCookieSession<StoredArtsoniaSession>>({
    env,
    envPrefix: 'ARTSONIA',
    subdir: '.artsonia-mcp',
    // Per user (see sessionCachePath); ARTSONIA_SESSION_FILE still wins outright.
    fileName: sessionFileName(username),
    boundTo: credentialBinding('password', username, password),
    validate: (raw) => (isStored(raw) ? raw : null),
  });
}

/**
 * Report a cache write that failed. Not fatal: the session is re-mintable from
 * the credentials, so a lost write costs the next start a login rather than
 * access. stderr only; stdout is the JSON-RPC channel.
 */
export const reportCacheWriteFailure = cacheWriteReporter('artsonia-mcp', { consequence: 'log in again' });
