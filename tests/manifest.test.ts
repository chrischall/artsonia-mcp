import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkManifestRoster, listRegisteredTools } from '@chrischall/mcp-utils/test';
import { registrars } from './_tools.js';

// The .mcpb manifest is hand-maintained, so it drifts: it once listed 10 of 15
// tools (hiding the file-writing download tool from the install page) and
// declared a transport option that was never wired into the server env.

const ROOT = join(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')) as {
  server: { mcp_config: { env: Record<string, string> } };
  user_config: Record<string, unknown>;
};

describe('manifest.json', () => {
  it('lists exactly the tools the server registers', async () => {
    expect(checkManifestRoster({ root: ROOT, registered: await listRegisteredTools(registrars()) })).toEqual([]);
  });

  it('wires every user_config option into the server env', () => {
    const env = JSON.stringify(manifest.server.mcp_config.env);
    for (const key of Object.keys(manifest.user_config)) {
      expect(env, `user_config.${key} is declared but never reaches the server`).toContain(
        `\${user_config.${key}}`,
      );
    }
  });
});
