import { join } from 'node:path';
import { defineServerBootSuite } from '@chrischall/mcp-utils/test';

// End-to-end boot guard. A shipped 0.1.0 crashed on launch because the bundled
// .mcpb eagerly imported the externalized @fetchproxy/server (which isn't present
// in the bundle's runtime) and because the npm `bin` pointed at a path tsc never
// emitted. The kit boots the REAL built artifacts — the bundle alone, with no
// node_modules, and the npm bin — and confirms they answer tools/list with no
// credentials (the deferred-config-error contract).
defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 5, // a floor, never the exact count (index.test.ts owns the roster)
  mustInclude: ['artsonia_healthcheck'],
  blankEnv: ['ARTSONIA_USERNAME', 'ARTSONIA_PASSWORD'],
});
