import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { checkPackaging, checkReleaseFiles } from '@chrischall/mcp-utils/test';

// The publish-time invariants that only fail once a tag exists: plugin.json's
// `mcpServers` (Claude Code ignores an `mcp` key), `.mcp.json` launching the
// published package via npx (a git-source plugin install never builds dist/),
// server.json's 100-char description, the manifest schema, and every
// version-bearing file registered with release-please.
const ROOT = join(import.meta.dirname, '..');

describe('packaging', () => {
  it('passes the fleet packaging checks', () => {
    expect(checkPackaging({ root: ROOT })).toEqual([]);
  });

  it('keeps every version-bearing file in step with release-please', () => {
    expect(checkReleaseFiles({ root: ROOT, versionFiles: ['src/version.ts'] })).toEqual([]);
  });
});
