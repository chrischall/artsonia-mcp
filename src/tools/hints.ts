/**
 * Context-group hints, published on each tool as `_meta.mint` (mcp-host's
 * context-groups spec 2026-11-03 D4). The contract — the intent vocabulary,
 * the hint shape and its limits — lives in `@chrischall/mcp-utils/mint`.
 *
 * Every Artsonia tool is in the `school` group. `artsonia_healthcheck`
 * carries no hint on purpose: it joins no group.
 */
import { mintMeta } from '@chrischall/mcp-utils/mint';

/** `_meta` for an Artsonia tool. */
export const schoolMeta = mintMeta('school');
