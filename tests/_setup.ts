// Suite-wide guard: no test may touch the developer's real session cache.
//
// `createSessionCache` resolves its path from MCP_DATA_DIR/HOME, so any test
// with ARTSONIA_USERNAME + ARTSONIA_PASSWORD set would read and write
// ~/.artsonia-mcp — non-hermetic, order-dependent, and able to leave a real
// file behind. So: the cache is OFF before every test, its path is pinned into
// a temp dir (a test that turns it ON still cannot reach $HOME), and a tripwire
// fails the suite if the real home's ~/.artsonia-mcp was created or written —
// asserting the outcome, because a client handed an INJECTED env bypasses
// process.env and falls back to os.homedir(), which no variable can redirect.
import { join } from 'node:path';
import { installHomeLeakGuard, isolateStateDir } from '@chrischall/mcp-utils/test';

const { realHome } = isolateStateDir({
  prefix: 'artsonia-test-cache-',
  env: {
    ARTSONIA_SESSION_CACHE: 'false',
    ARTSONIA_SESSION_FILE: (dir) => join(dir, 'session.json'),
  },
});
installHomeLeakGuard({ home: realHome, stateDirs: ['.artsonia-mcp'], removeCreated: true });
