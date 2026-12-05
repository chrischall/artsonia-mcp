import { tmpdir } from 'node:os';
import type { McpServer } from '@modelcontextprotocol/server';
import { client } from '../src/client.js';
import { registerHealthcheckTools } from '../src/tools/healthcheck.js';
import { registerStudentTools } from '../src/tools/students.js';
import { registerPortfolioTools } from '../src/tools/portfolio.js';
import { registerFanTools } from '../src/tools/fans.js';
import { registerFeedbackTools } from '../src/tools/feedback.js';
import { registerAccountTools } from '../src/tools/account.js';
import { registerDownloadTools } from '../src/tools/download.js';
import { NodeDownloadIO } from '../src/tools/download-io.js';
import { registerWriteTools } from '../src/tools/writes.js';
import type { StudentDirectory } from '../src/tools/student-directory.js';

/**
 * Every registrar `src/index.ts` serves, in the same order, for the in-process
 * surface tests (`listRegisteredTools`). `students` is the start-time listing
 * the canonical feedback read publishes as its subject enum.
 */
export function registrars(students: StudentDirectory | null = null): Array<(s: McpServer) => void> {
  return [
    (s) => registerHealthcheckTools(s, client),
    (s) => registerStudentTools(s, client),
    (s) => registerPortfolioTools(s, client),
    (s) => registerFanTools(s, client),
    (s) => registerFeedbackTools(s, client, students),
    (s) => registerAccountTools(s, client),
    (s) => registerDownloadTools(s, client, () => new NodeDownloadIO([tmpdir()])),
    (s) => registerWriteTools(s, client),
  ];
}
