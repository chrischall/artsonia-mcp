import { describe, it, expect } from 'vitest';
import { expectMintHintContract, listRegisteredTools, mintHintReport, type ListedTool } from '@chrischall/mcp-utils/test';
import { registrars } from '../_tools.js';
import type { StudentDirectory } from '../../src/tools/student-directory.js';

/**
 * Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
 * asserted against the SERVED tool list — what a host actually reads. The kit
 * checks the contract's rules; the intent table below is this server's decision.
 */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  change: ['artsonia_mark_feedback_read', 'artsonia_set_notifications'],
  lookup: [
    'artsonia_get_artwork',
    'artsonia_get_awards',
    'artsonia_get_fans',
    'artsonia_get_portfolio',
    'artsonia_get_profile',
    'artsonia_list_comments',
    'artsonia_list_students',
  ],
  other: ['artsonia_download_artwork'],
  send: ['artsonia_invite_fan', 'artsonia_post_comment'],
  'whats-new': ['artsonia_get_activity', 'artsonia_get_feedback'],
};

/** Two synthetic students — no real names. */
const DIRECTORY: StudentDirectory = {
  labels: ['Student A', 'Student B'],
  resolve: (v) => v,
};

type Props = Record<string, Record<string, unknown>>;
const served = (students: StudentDirectory | null): Promise<ListedTool[]> => listRegisteredTools(registrars(students));
const propsOf = (t: ListedTool | undefined) => (t?.inputSchema as { properties?: Props } | undefined)?.properties ?? {};

describe('_meta.mint on the served tool list', () => {
  it('meets the host contract: domain school on every tool but the healthcheck', async () => {
    const tools = await served(DIRECTORY);
    expectMintHintContract(tools, { prefix: 'artsonia', domain: 'school' });
    expect(tools.find((t) => t.name === 'artsonia_healthcheck')?._meta?.mint).toBeUndefined();
  });

  it('declares the intent table, so a new tool cannot skip the decision', async () => {
    const byIntent = mintHintReport(await served(DIRECTORY), { prefix: 'artsonia' }).byIntent;
    const sorted = Object.fromEntries(Object.entries(byIntent).map(([k, v]) => [k, [...v].sort()]));
    expect(sorted).toEqual(EXPECTED_BY_INTENT);
  });

  it('marks one canonical read: teacher feedback for whats-new', async () => {
    expect(mintHintReport(await served(DIRECTORY), { prefix: 'artsonia' }).canonical).toEqual(['artsonia_get_feedback']);
  });

  it('the canonical read takes view: brief and names artist_id as its subject', async () => {
    const tool = (await served(DIRECTORY)).find((t) => t.name === 'artsonia_get_feedback');
    expect(tool?._meta?.mint).toEqual({
      domain: 'school',
      intent: 'whats-new',
      canonical: true,
      subject: 'artist_id',
      aliases: ['art', 'art teacher', 'art class', 'artwork', 'artsonia', 'teacher feedback'],
    });
    expect(propsOf(tool).view?.enum).toEqual(['full', 'brief']);
  });

  it('publishes the student labels as the subject enum when the students were listed at start', async () => {
    const tool = (await served(DIRECTORY)).find((t) => t.name === 'artsonia_get_feedback');
    expect(propsOf(tool).artist_id?.enum).toEqual(['Student A', 'Student B']);
  });

  it('publishes no enum keyword (never an empty one) when the students could not be listed', async () => {
    const tool = (await served(null)).find((t) => t.name === 'artsonia_get_feedback');
    expect(propsOf(tool).artist_id).toBeDefined();
    expect(propsOf(tool).artist_id).not.toHaveProperty('enum');
  });
});
