import { describe, it, expect, beforeAll } from 'vitest';
import { annotationProblems, listRegisteredTools, type ListedTool } from '@chrischall/mcp-utils/test';
import { registrars } from './_tools.js';

/**
 * Fleet annotation rules (the /test kit: explicit readOnly/openWorld, every
 * write chooses destructiveHint, no destructive or non-idempotent read), read
 * off the served tools/list, plus this server's own write classification.
 */
let tools: ListedTool[];
beforeAll(async () => { tools = await listRegisteredTools(registrars()); });

describe('tool annotations', () => {
  it('follows the fleet annotation rules', () => {
    expect(annotationProblems(tools)).toEqual([]);
  });

  it('marks every tool open-world (all of them talk to artsonia.com)', () => {
    expect(tools.filter((t) => t.annotations?.openWorldHint !== true).map((t) => t.name)).toEqual([]);
  });

  it('classifies the writes by the inverse test', () => {
    // destructive:false only when a later call in THIS tool set restores the
    // prior state. set_notifications is its own inverse (flip the opt-in back).
    // mark_feedback_read has no mark-unread anywhere (and marks ALL feedback);
    // post_comment has no delete; invite_fan emails another person;
    // download_artwork can overwrite existing files.
    const writes = Object.fromEntries(
      tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => [t.name, t.annotations?.destructiveHint]),
    );
    expect(writes).toEqual({
      artsonia_mark_feedback_read: true,
      artsonia_download_artwork: true,
      artsonia_post_comment: true,
      artsonia_invite_fan: true,
      artsonia_set_notifications: false,
    });
  });
});
