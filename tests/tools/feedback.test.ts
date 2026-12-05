import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { registerFeedbackTools } from '../../src/tools/feedback.js';
import { client } from '../../src/client.js';
import {
  createTestHarness, parseToolResult, restoreEnvAfterEach,
} from '@chrischall/mcp-utils/test';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIX = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
const feedback = readFileSync(join(FIX, 'feedback.html'), 'utf8');
const OK = { status: 302, body: '', url: 'https://www.artsonia.com/members/feedback/', setCookie: [] as string[], location: '/members/feedback/' };
const mockFetchHtml = vi.spyOn(client, 'fetchHtml').mockResolvedValue('' as never);
const mockWrite = vi.spyOn(client, 'write').mockResolvedValue(OK as never);

let harness: Awaited<ReturnType<typeof createTestHarness>>;
beforeEach(() => { mockFetchHtml.mockClear(); mockWrite.mockClear(); });
afterAll(async () => { if (harness) await harness.close(); });
const parse = (r: Parameters<typeof parseToolResult>[0]) => parseToolResult<any>(r);
restoreEnvAfterEach();

describe('feedback tools', () => {
  it('setup + registers both tools', async () => {
    harness = await createTestHarness((s) => registerFeedbackTools(s, client));
    const names = (await harness.listTools()).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(['artsonia_get_feedback', 'artsonia_mark_feedback_read']));
  });

  it('get_feedback fetches /members/feedback/?artist=<id> and returns items + unread_count', async () => {
    mockFetchHtml.mockResolvedValue(feedback as never);
    const out = parse(await harness.callTool('artsonia_get_feedback', { artist_id: '1001' }));
    expect(mockFetchHtml).toHaveBeenCalledWith('/members/feedback/?artist=1001');
    expect(out.feedback).toHaveLength(2);
    expect(out.unread_count).toBe(1);
    expect(out.feedback[0].message).toBe('Looks ready to start next class.');
  });

  it('mark_feedback_read takes no confirmToken and asks for no confirmation (fleet-audit#1154)', async () => {
    const tool = (await harness.client.listTools()).tools.find((t) => t.name === 'artsonia_mark_feedback_read')!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual(['artist_id']);
    expect(tool.description).not.toMatch(/confirmToken/);
  });

  it('mark_feedback_read posts ConfirmAsRead once in one call, then re-reads and reports verified when nothing is left unread', async () => {
    // The verifying re-read shows the previously-unread item now marked read.
    const allRead = feedback.replace(/This feedback has not been marked as read\./g, 'Read.');
    mockFetchHtml.mockResolvedValueOnce(allRead as never);
    const out = parse(await harness.callTool('artsonia_mark_feedback_read', { artist_id: '1001' }));
    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect(mockWrite).toHaveBeenCalledWith('/members/feedback/default.asp?artist=1001', 'ConfirmAsRead=Mark+as+Read');
    expect(mockFetchHtml).toHaveBeenCalledWith('/members/feedback/?artist=1001'); // verifying re-read
    expect(out.verified).toBe(true);
    expect(out.marked_read).toBe(true);
    expect(out.unread_remaining).toBe(0);
  });

  it('mark_feedback_read reports NOT verified when the re-read still shows unread feedback (302 did not persist)', async () => {
    mockFetchHtml.mockResolvedValueOnce(feedback as never); // re-read still has 1 unread
    const out = parse(await harness.callTool('artsonia_mark_feedback_read', { artist_id: '1001' }));
    expect(out.verified).toBe(false);
    expect(out.marked_read).toBe(false);
    expect(out.unread_remaining).toBe(1);
    expect(out.note).toMatch(/did not fully persist|still shows unread/i);
  });
});
