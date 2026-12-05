import { describe, it, expect } from 'vitest';
import { listRegisteredTools } from '@chrischall/mcp-utils/test';
import { registrars } from './_tools.js';

describe('full tool surface', () => {
  it('registers all 15 tools', async () => {
    const names = (await listRegisteredTools(registrars())).map((t) => t.name).sort();
    expect(names).toEqual([
      'artsonia_download_artwork',
      'artsonia_get_activity',
      'artsonia_get_artwork',
      'artsonia_get_awards',
      'artsonia_get_fans',
      'artsonia_get_feedback',
      'artsonia_get_portfolio',
      'artsonia_get_profile',
      'artsonia_healthcheck',
      'artsonia_invite_fan',
      'artsonia_list_comments',
      'artsonia_list_students',
      'artsonia_mark_feedback_read',
      'artsonia_post_comment',
      'artsonia_set_notifications',
    ]);
  });
});
