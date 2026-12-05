import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { join, basename, dirname, relative } from 'node:path';
import {
  NumericIdString,
  assertPathWithinRoots,
  expandPath,
  mapWithConcurrency,
  messageOf,
  minifiedResult,
  resolveOutputDir,
  toIsoDateUtc,
  toolAnnotations,
  withAmbientCancellation,
} from '@chrischall/mcp-utils';
import type { ArtsoniaClient } from '../client.js';
import { schoolMeta } from './hints.js';
import { parsePortfolio, parseArtwork, parseFeedback, parseStudents, artworkImageUrl } from '../parse.js';

/**
 * An extra MCP content block the download IO can append to the tool result: an
 * inline image (the inline IO's base64 artwork bytes) or a text note (e.g. its
 * "images omitted — over the response cap" warning).
 */
export type DownloadContentBlock =
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'text'; text: string };

/**
 * The filesystem operations `artsonia_download_artwork` needs, abstracted so a
 * hosted deployment can supply an inline (no-disk) implementation. `node:fs`
 * lives ONLY behind this boundary — `download.ts` imports none of it — so a
 * server whose disk the user can't reach can register the download tool with an
 * IO that returns image bytes as MCP content blocks instead of writing them
 * somewhere unreachable. `./make-download-io.ts` picks the implementation:
 * the disk-backed `NodeDownloadIO` (`./download-io.ts`) by default, or the
 * `InlineDownloadIO` (`./download-io-inline.ts`) under
 * `ARTSONIA_INLINE_DOWNLOADS`.
 */
export interface DownloadIO {
  /**
   * Whether `writeFile` persists to a location the caller can later retrieve.
   * The disk IO is `true`; the inline IO is `false` (image bytes are returned
   * inline, but `.json` sidecars/`index.json` have nowhere to go). When
   * `false`, the tool omits the `index_file`/`metadata_count` fields rather than
   * advertise files it never wrote (honesty contract — see CLAUDE.md).
   */
  readonly persistsFiles: boolean;
  /**
   * Folders `dest` must resolve inside (checked through symlinks), on an IO that
   * writes to disk. `undefined` on an IO that touches no disk (inline), where
   * `dest` is only a label. See `downloadRoots` in `./make-download-io.ts`.
   */
  readonly allowedRoots?: readonly string[];
  /** Create `dir` and any missing parents (recursive mkdir). */
  mkdirp(dir: string): Promise<void>;
  /** Whether a file already exists at `path` (drives `skip_existing`). */
  exists(path: string): boolean;
  /**
   * Persist `bytes` at `path` (an image `.jpg` or a `.json` sidecar/index).
   * `name` is the dest-relative path (what the caller would call the file).
   * Resolves `{ omitted: reason }` when an image can NOT be delivered (the
   * inline IO's caps), so the tool lists it by name as omitted rather than
   * downloaded; anything else means it was accepted.
   */
  writeFile(path: string, bytes: Buffer, name?: string): Promise<void | { omitted: string }>;
  /** Set `path`'s modified time (no-op where filesystem mtimes don't apply). */
  setMtime(path: string, mtime: Date): Promise<void>;
  /**
   * Deliver what `writeFile` accepted and report how. The disk IO returns no
   * content (the files are on disk); the inline IO returns image blocks, a
   * zip link for the overflow, and any image it could not deliver after all
   * (`undelivered`, path → reason) — the tool moves those to `omitted`.
   * Drains: a second call starts empty.
   */
  finish(): Promise<DownloadDelivery>;
}

/** How one delivered image reached the caller (remote IOs only). */
export type DeliveredVia =
  | { via: 'inline' }
  | { via: 'archive'; name: string }
  | { via: 'link'; url: string; expires_at: string };

/** What {@link DownloadIO.finish} delivered. */
export interface DownloadDelivery {
  /** Blocks to append to the tool result. */
  content: DownloadContentBlock[];
  /** Route per image path (absent on the disk IO). */
  via?: Map<string, DeliveredVia>;
  /** Images `writeFile` accepted that could not be delivered after all: path → reason. */
  undelivered?: Map<string, string>;
  /** The one zip holding the images that did not fit inline (hosted only). */
  archive?: { url: string; expires_at: string; file_count: number; bytes: number; archive_bytes: number };
}

const DEFAULT_TEMPLATE = '{grade} - {project} - {title}';
export const FETCH_CONCURRENCY = 6;
const MAX_NAME_LEN = 150;
/**
 * Byte cap for one name/path segment. Filesystems (APFS, ext4) limit a name to
 * 255 BYTES, and a 150-character CJK or emoji title is 450-600 bytes, which
 * failed every run with ENAMETOOLONG (chrischall/fleet-audit#364). 200 leaves
 * room for the " (<artwork_id>).jpg" suffix. ASCII names never reach it before
 * the 150-character cap, so their filenames (and idempotent re-runs) are unchanged.
 */
const MAX_NAME_BYTES = 200;

/**
 * Cap `s` at `maxChars` UTF-16 units and `maxBytes` UTF-8 bytes, cutting only
 * between characters (never through a surrogate pair or a multi-byte sequence).
 */
function capName(s: string, maxChars: number, maxBytes: number): string {
  let out = '';
  let bytes = 0;
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (out.length + ch.length > maxChars || bytes + n > maxBytes) break;
    out += ch;
    bytes += n;
  }
  return out;
}

/** "Grade 6" / "grade 6" / "6" → "6"; "Grade K" → "k". */
function normalizeGrade(g: string | null | undefined): string {
  return (g ?? '').replace(/grade/i, '').trim().toLowerCase();
}

export interface FilenameFields {
  title?: string;
  project?: string;
  grade?: string | null;
  /** YYYY-MM-DD; only known after the image's Last-Modified is read. */
  date?: string;
}

/** School year a YYYY-MM-DD date falls in (July–June), e.g. "2021-2022". */
function schoolYear(date: string | undefined): string {
  const m = date?.match(/^(\d{4})-(\d{2})/);
  if (!m) return '';
  const [y, mo] = [Number(m[1]), Number(m[2])];
  return mo >= 7 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

function tokenMap(fields: FilenameFields, artworkId: string): Record<string, string> {
  return {
    title: fields.title?.trim() ?? '',
    project: fields.project?.trim() ?? '',
    grade: fields.grade ? `Grade ${fields.grade}` : '',
    date: fields.date ?? '',
    school_year: schoolYear(fields.date),
    artwork_id: artworkId,
  };
}

const TOKEN_RE = /\{(title|project|grade|date|school_year|artwork_id)\}/g;

/**
 * Substitute tokens into one name/path segment and slugify it: collapse the
 * " - " separators left by empty tokens, drop filesystem-unsafe + control
 * chars + leading dots ("." / ".." can never escape dest), trim, cap length (characters and UTF-8 bytes).
 */
function resolveSegment(template: string, tokens: Record<string, string>): string {
  let name = template.replace(TOKEN_RE, (_, k: string) => tokens[k] ?? '');
  // Collapse separators left by empty tokens, e.g. "Grade 6 -  - Title" → "Grade 6 - Title".
  let prev: string;
  do { prev = name; name = name.replace(/\s*-\s*-\s*/g, ' - '); } while (name !== prev);
  name = name.replace(/^[\s\-_]+|[\s\-_]+$/g, '');
  // Slugify: drop filesystem-unsafe chars + control chars + leading dots; collapse whitespace.
  name = name.replace(/[\/\\:*?"<>|\x00-\x1f]/g, '').replace(/^\.+/, '').replace(/\s+/g, ' ').trim();
  if (name.length > MAX_NAME_LEN || Buffer.byteLength(name, 'utf8') > MAX_NAME_BYTES) {
    name = capName(name, MAX_NAME_LEN, MAX_NAME_BYTES).trim();
  }
  return name;
}

/**
 * Resolve a filename template to a safe, unique `.jpg` name.
 * Tokens: {title} {project} {grade}(→"Grade N") {date} {school_year} {artwork_id}.
 * Empty tokens and their surrounding " - " separators are dropped. The result is
 * slugified for filesystem safety, and the artwork_id is always appended (unless
 * the template already includes it) so names are guaranteed unique AND a pure
 * function of the artwork (→ idempotent re-runs). Untitled/empty → just the
 * artwork_id.
 */
export function buildFilename(template: string, fields: FilenameFields, artworkId: string): string {
  let name = resolveSegment(template, tokenMap(fields, artworkId));
  // Guarantee uniqueness + idempotency: every name carries the artwork_id in its
  // canonical "(id)" form unless the template already places the id explicitly.
  if (!template.includes('{artwork_id}') && !name.includes(`(${artworkId})`)) {
    name = name ? `${name} (${artworkId})` : artworkId;
  }
  if (!name) name = artworkId;
  return `${name}.jpg`;
}

/**
 * Resolve a path template (issue #14) into slugified subfolder segments under
 * dest. Same tokens + slugification as buildFilename; segments that resolve
 * empty are dropped (no empty folders), so e.g. "{grade}/{project}/" with no
 * grade collapses to just the project. Deterministic → idempotent re-runs.
 */
export function buildRelPath(template: string, fields: FilenameFields, artworkId: string): string[] {
  const tokens = tokenMap(fields, artworkId);
  return template.split('/').map((seg) => resolveSegment(seg, tokens)).filter((seg) => seg.length > 0);
}

interface Item {
  artwork_id: string;
  is_private: boolean;
  title?: string;
  project?: string;
  grade?: string | null;
  comments?: Array<{ author: string; text: string }>;
}
type Outcome =
  | { kind: 'downloaded'; artwork_id: string; file: string; bytes: number; date_source: 'last-modified' | 'download-time'; timestamp: string; embedded?: boolean }
  | { kind: 'skipped'; artwork_id: string; file: string }
  | { kind: 'omitted'; artwork_id: string; name: string; bytes: number; reason: string }
  | { kind: 'failed'; artwork_id: string; reason: string };

/** Per-request deadline for an image CDN fetch (matches the page transport's). */
const IMAGE_FETCH_TIMEOUT_MS = 30_000;

/**
 * Signal for one image CDN request. These go to global `fetch`, not the page
 * transport, so without their own deadline a stalled connection to
 * images.artsonia.com hangs its pool worker forever (six stalls hang the whole
 * call); combined with the caller's cancellation so a cancelled portfolio pull
 * stops downloading.
 */
const imageFetchSignal = (): AbortSignal =>
  withAmbientCancellation(AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS)) as AbortSignal;

/**
 * The image's source date from its Last-Modified header, parsed defensively: a
 * missing or malformed header yields null (the caller falls back to
 * download-time) rather than failing the download.
 */
function sourceDateOf(res: Response): Date | null {
  const lastMod = res.headers.get('last-modified');
  const parsed = lastMod ? new Date(lastMod) : null;
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
}

/** YYYY-MM-DD of a source date, or '' when unknown. */
const isoDay = (d: Date | null): string => (d ? toIsoDateUtc(d) : '');

/** Per-item failure reason, naming a deadline expiry plainly. */
const failureReason = (e: unknown): string =>
  e instanceof Error && e.name === 'TimeoutError' ? `timed out after ${IMAGE_FETCH_TIMEOUT_MS / 1000}s` : messageOf(e);

/**
 * `makeIO` is called ONCE PER INVOCATION, not once per registration. A
 * filesystem-free IO accumulates image bytes and drains them on read, so a
 * shared instance would let two concurrent `artsonia_download_artwork` calls
 * interleave and one drain the other's images.
 */
export function registerDownloadTools(
  server: McpServer,
  client: ArtsoniaClient,
  makeIO: () => DownloadIO,
): void {
  server.registerTool(
    'artsonia_download_artwork',
    {
      title: "Download a student's artwork images",
      description:
        "Download full-resolution images of a student's artwork to a local folder, named from the artwork title/project/grade and time-stamped to the image's source date. Optionally filter by class/project (substring), grade, and/or keep only the most-recent N (the portfolio is reliably newest-first). Re-runs are idempotent (skip_existing). Runs immediately, with no confirmation step; writes only inside the allowed download folders. write_metadata:true also saves each artwork's comments + teacher feedback as a .json sidecar next to its image. embed_metadata:true embeds title/project/grade/date into each JPEG's EXIF/IPTC. path_template (e.g. \"{grade}/{project}\" or \"{school_year}\") organizes downloads into subfolders for multi-year archives. Note: descriptive filenames need each artwork's detail page (slower) — use filename_template \"{artwork_id}\" for the fast id-only path.",
      // destructive: skip_existing:false overwrites existing images, write_metadata
      // overwrites <image>.json sidecars, and write_index overwrites dest/index.json.
      annotations: toolAnnotations({ title: "Download a student's artwork images", readOnly: false, openWorld: true, destructive: true }),
      _meta: schoolMeta('other'),
      inputSchema: z.object({
        artist_id: NumericIdString.describe('Student artist_id (from artsonia_list_students).'),
        dest: z.string().min(1).describe('Local destination folder (a leading ~ is expanded). Created if missing. Must be inside the allowed download folders: ARTSONIA_OUTPUT_DIR when set, otherwise ~/Downloads or ~/Pictures; anything else is refused before any download. On a hosted server nothing is written to disk and dest is only a label: images come back inline, any that do not fit come back as one signed zip link (`archive.url`), and any that cannot be delivered are listed in `omitted` by name with the reason.'),
        project: z.string().min(1).optional().describe('Only artworks whose school-project/class name contains this (case-insensitive).'),
        grade: z.string().min(1).optional().describe('Only artworks created in this grade, e.g. "6" or "Grade 6".'),
        limit: z.number().int().positive().optional().describe('Keep only the N most recent matching artworks (portfolio is newest-first).'),
        resolution: z.enum(['full', 'xlarge', 'large', 'medium', 'small']).default('full').describe('Image resolution. "full" is the original (~0.7 MB each).'),
        filename_template: z.string().min(1).default(DEFAULT_TEMPLATE).describe('Filename pattern. Tokens: {title} {project} {grade} {date} {school_year} {artwork_id}. The artwork_id is auto-appended for uniqueness if absent. Use "{artwork_id}" for the fast id-only path (no detail fetch).'),
        path_template: z.string().min(1).optional().describe('Optional subfolder pattern under dest, composed with filename_template — e.g. "{grade}/{project}" or "{school_year}" for multi-year archives. Same tokens as filename_template; segments are slugified like filenames and empty tokens collapse (no empty folders). Paths are deterministic, so skip_existing re-runs stay idempotent. {school_year} (July–June, e.g. "2021-2022") derives from the image\'s Last-Modified.'),
        set_mtime_from_source: z.boolean().default(true).describe("Set each file's modified time from the image's Last-Modified header (its Artsonia upload date) instead of the download moment."),
        skip_existing: z.boolean().default(true).describe('Skip artworks whose target file already exists (idempotent re-runs). Set false to overwrite.'),
        write_index: z.boolean().default(false).describe('After downloading, write an index.json manifest into the destination folder listing the downloaded items (artwork_id, title, file, grade, project, date). Off by default.'),
        write_metadata: z.boolean().default(false).describe("After downloading, write a per-artwork <image-name>.json sidecar next to each image with the artwork's comments and teacher feedback (plus title/project/grade). Fetches each artwork's detail page + the student's feedback page. Off by default."),
        embed_metadata: z.boolean().default(false).describe("Embed each image's title/project/grade and source date (its Last-Modified, same as date_source) into the JPEG's EXIF (ImageDescription, DateTimeOriginal) and IPTC (title, keywords, date) so the metadata survives renames/moves and is searchable in Spotlight/Apple Photos. Needs each artwork's detail page (slower); applies to freshly downloaded files only (skipped files are left untouched). Off by default."),
        include_private: z.boolean().default(true).describe('Include artworks marked private in the portfolio. Set false to exclude them (excluded count is reported as private_excluded_count).'),
      }),
    },
    // Ungated (chrischall/fleet-audit#1154): `dest` is confined to the allowed
    // roots (fleet-audit#365), so a model-chosen path cannot write elsewhere.
    async (args) => {
      const { artist_id, dest, project, grade, limit, resolution, filename_template, path_template, set_mtime_from_source, skip_existing, write_index, write_metadata, embed_metadata, include_private } = args;
      const template = filename_template;
      const templates = `${template}\n${path_template ?? ''}`;
      // {date}/{school_year} anywhere in the name or path → the target path is
      // only known once the image's Last-Modified has been read.
      const deferredNaming = /\{(date|school_year)\}/.test(templates);
      // Detail pages needed to NAME or FILTER the items. The metadata-only
      // detail (write_metadata's comments, embed_metadata's EXIF fields) is
      // fetched separately below, and only when it can be used.
      const needDetail = project !== undefined || grade !== undefined || /\{(title|project|grade)\}/.test(templates);
      const destDir = expandPath(dest);

      // One IO PER INVOCATION, not one shared across calls: a filesystem-free
      // IO buffers image bytes and `finish()` drains them, so a
      // shared instance would replay this call's images into the next one's
      // result (and let concurrent calls drain each other). Made up front so a
      // `dest` outside the disk IO's roots is refused before any network call
      // (chrischall/fleet-audit#985).
      const io = makeIO();
      const roots = io.allowedRoots;
      if (roots) {
        try {
          assertPathWithinRoots(destDir, roots);
        } catch {
          throw new Error(
            `Refusing to download to ${destDir}: dest must be inside ${roots.join(', ')}. ` +
              'Pick a folder there, or set ARTSONIA_OUTPUT_DIR (a list of folders) to allow another one.',
          );
        }
      }

      /** Full target path for an item (subfolders from path_template + filename). */
      const fileOf = (it: Item, date: string): string => {
        const fields = { ...it, date };
        const segments = path_template ? buildRelPath(path_template, fields, it.artwork_id) : [];
        return join(destDir, ...segments, buildFilename(template, fields, it.artwork_id));
      };

      /** Detail-page fields for one artwork (comments only when write_metadata wants them). */
      const detailOf = async (t: { artwork_id: string; is_private: boolean }): Promise<Item> => {
        const d = parseArtwork(await client.fetchHtml(`/museum/art.asp?id=${t.artwork_id}`));
        return {
          artwork_id: t.artwork_id,
          is_private: t.is_private,
          title: d.title,
          project: d.project,
          grade: d.grade,
          ...(write_metadata ? { comments: d.comments } : {}),
        };
      };

      // 1. Portfolio → artwork ids (newest-first) + private flags.
      const allTiles = parsePortfolio(await client.fetchHtml(`/artists/portfolio.asp?id=${artist_id}`));
      const tiles = include_private ? allTiles : allTiles.filter((t) => !t.is_private);
      const privateExcluded = allTiles.length - tiles.length;
      let items: Item[] = tiles.map((t) => ({ artwork_id: t.artwork_id, is_private: t.is_private }));

      // 2. Detail fetch (for naming and/or project/grade filtering).
      if (needDetail) {
        const wantGrade = normalizeGrade(grade);
        // With a limit and no filter, only the newest N need a detail page — don't
        // fetch the whole portfolio just to throw most of it away.
        const tilesToDetail =
          limit !== undefined && project === undefined && grade === undefined ? tiles.slice(0, limit) : tiles;
        const detailed = await mapWithConcurrency(tilesToDetail, FETCH_CONCURRENCY, detailOf);
        items = detailed.filter(
          (it) =>
            (project === undefined || (it.project ?? '').toLowerCase().includes(project.toLowerCase())) &&
            (grade === undefined || normalizeGrade(it.grade) === wantGrade),
        );
      }

      // 3. Most-recent-N (no-op when already capped above; still needed for the filtered path).
      if (limit !== undefined) items = items.slice(0, limit);

      const privateCount = items.filter((it) => it.is_private).length;

      // write_metadata only earns a detail fetch where its sidecars can actually
      // be written (io.persistsFiles); on the inline IO they're dropped, so skip
      // the fetch. embed_metadata still needs detail (it embeds into the returned
      // image bytes, which works on either IO). Items already detailed above
      // (naming/filtering) carry it.
      if (!needDetail && ((write_metadata && io.persistsFiles) || embed_metadata)) {
        items = await mapWithConcurrency(items, FETCH_CONCURRENCY, detailOf);
      }

      // 4. Download (bounded concurrency).
      // On disk, create `dest` through mcp-utils' confined resolveOutputDir (it
      // re-checks the roots after mkdir, in case a component was swapped for a
      // symlink since the check above). The inline IO has no disk to create it on.
      if (roots) resolveOutputDir(dest, 'ARTSONIA_OUTPUT_DIR', { allowedRoots: roots, name: 'artsonia-mcp' });
      else await io.mkdirp(destDir);
      const outcomes = await mapWithConcurrency(items, FETCH_CONCURRENCY, async (it): Promise<Outcome> => {
        try {
          // Names/paths without {date}/{school_year} are known up-front → skip before fetching.
          let file = deferredNaming ? null : fileOf(it, '');
          if (file && skip_existing && io.exists(file)) return { kind: 'skipped', artwork_id: it.artwork_id, file };

          // {date}/{school_year} names need the image's Last-Modified. On a
          // skip_existing re-run, read it with a HEAD probe first so an item
          // already on disk is skipped without starting a full image transfer
          // (chrischall/fleet-audit#362). A failed probe falls through to the GET.
          if (!file && skip_existing) {
            try {
              const head = await fetch(artworkImageUrl(it.artwork_id, resolution), { method: 'HEAD', signal: imageFetchSignal() });
              if (head.ok) {
                const probed = fileOf(it, isoDay(sourceDateOf(head)));
                if (io.exists(probed)) return { kind: 'skipped', artwork_id: it.artwork_id, file: probed };
              }
            } catch {
              /* probe unavailable — the GET below decides */
            }
          }

          const res = await fetch(artworkImageUrl(it.artwork_id, resolution), { signal: imageFetchSignal() });
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return { kind: 'failed', artwork_id: it.artwork_id, reason: `HTTP ${res.status}` };
          }

          const sourceDate = sourceDateOf(res);
          const date = isoDay(sourceDate);
          if (!file) {
            file = fileOf(it, date);
            if (skip_existing && io.exists(file)) {
              // Release the unread body (and its socket) rather than leave it for GC.
              await res.body?.cancel().catch(() => {});
              return { kind: 'skipped', artwork_id: it.artwork_id, file };
            }
          }

          let buf: Buffer = Buffer.from(await res.arrayBuffer());
          // Best-effort EXIF/IPTC embed (lazy import — the default path never
          // evaluates the writer). A failed embed writes the original bytes.
          let embedded: boolean | undefined;
          if (embed_metadata) {
            try {
              const { embedJpegMetadata } = await import('./embed.js');
              buf = embedJpegMetadata(buf, { title: it.title, project: it.project, grade: it.grade, date: sourceDate ?? undefined });
              embedded = true;
            } catch {
              embedded = false;
            }
          }
          if (path_template !== undefined) await io.mkdirp(dirname(file));
          const name = relative(destDir, file);
          const refused = await io.writeFile(file, buf, name);
          if (refused) {
            return { kind: 'omitted', artwork_id: it.artwork_id, name, bytes: buf.length, reason: refused.omitted };
          }
          // date_source / timestamp reflect the file's ACTUAL mtime.
          const fromSource = set_mtime_from_source && sourceDate !== null;
          if (fromSource) await io.setMtime(file, sourceDate!);
          return {
            kind: 'downloaded',
            artwork_id: it.artwork_id,
            file,
            bytes: buf.length,
            date_source: fromSource ? 'last-modified' : 'download-time',
            timestamp: (fromSource ? sourceDate! : new Date()).toISOString(),
            ...(embedded !== undefined ? { embedded } : {}),
          };
        } catch (e) {
          return { kind: 'failed', artwork_id: it.artwork_id, reason: failureReason(e) };
        }
      });

      // Deliver what the IO accepted. An image it could not deliver after all
      // (e.g. the hosted zip upload failed) becomes `omitted`, by name, with
      // the reason — the caller never received it, so it is not "downloaded".
      const delivery = await io.finish();
      const settled: Outcome[] = outcomes.map((o) => {
        const reason = o.kind === 'downloaded' ? delivery.undelivered?.get(o.file) : undefined;
        return o.kind === 'downloaded' && reason !== undefined
          ? { kind: 'omitted', artwork_id: o.artwork_id, name: relative(destDir, o.file), bytes: o.bytes, reason }
          : o;
      });
      const downloaded = settled.filter((o): o is Extract<Outcome, { kind: 'downloaded' }> => o.kind === 'downloaded');
      const skipped = settled.filter((o): o is Extract<Outcome, { kind: 'skipped' }> => o.kind === 'skipped');
      const failed = settled.filter((o): o is Extract<Outcome, { kind: 'failed' }> => o.kind === 'failed');
      // Fetched but not delivered (the inline IO's caps, or a failed upload).
      // Never counted as downloaded; each carries its name and reason.
      const omitted = settled.filter((o): o is Extract<Outcome, { kind: 'omitted' }> => o.kind === 'omitted');
      const byId = new Map(items.map((it) => [it.artwork_id, it]));
      const isPrivate = (artworkId: string) => byId.get(artworkId)?.is_private ?? false;
      /** The artwork's title, when a detail page was read (names an item the caller can recognise). */
      const titleOf = (artworkId: string) => {
        const t = byId.get(artworkId)?.title;
        return t ? { title: t } : {};
      };
      /** How a delivered image reached the caller (remote IOs only). */
      const viaOf = (file: string) => {
        const v = delivery.via?.get(file);
        if (!v) return {};
        if (v.via === 'link') return { delivered_via: 'link' as const, url: v.url, expires_at: v.expires_at };
        if (v.via === 'archive') return { delivered_via: 'archive' as const, archive_file: v.name };
        return { delivered_via: 'inline' as const };
      };

      // 6. Optional sidecar manifest of what's on disk. Written whenever
      // write_index is requested on a persisting IO (even if everything was
      // skipped on a re-run), so the response always carries index_file rather
      // than silently omitting it. Lists BOTH freshly-downloaded and
      // already-present (skipped) items — it's an inventory of what's in `dest`,
      // not just this run's downloads. Skipped entirely on the inline IO
      // (no filesystem): index_file is then omitted, not advertised unwritten.
      let indexFile: string | undefined;
      if (write_index && io.persistsFiles) {
        const onDisk: Array<{ artwork_id: string; file: string; date?: string }> = [
          ...downloaded.map((d) => ({
            artwork_id: d.artwork_id,
            file: d.file,
            ...(d.date_source === 'last-modified' ? { date: d.timestamp.slice(0, 10) } : {}),
          })),
          ...skipped.map((s) => ({ artwork_id: s.artwork_id, file: s.file })),
        ];
        const manifest = {
          generated_at: new Date().toISOString(),
          count: onDisk.length,
          items: onDisk.map((o) => {
            const it = byId.get(o.artwork_id);
            return {
              artwork_id: o.artwork_id,
              // dest-relative so path_template subfolders survive in the manifest
              // (equals the bare filename for flat layouts).
              file: relative(destDir, o.file),
              ...(it?.title !== undefined ? { title: it.title } : {}),
              ...(it?.project !== undefined ? { project: it.project } : {}),
              ...(it?.grade != null ? { grade: it.grade } : {}),
              ...(o.date !== undefined ? { date: o.date } : {}),
            };
          }),
        };
        indexFile = join(destDir, 'index.json');
        await io.writeFile(indexFile, Buffer.from(JSON.stringify(manifest, null, 2)));
      }

      // 7. Optional per-artwork metadata sidecars: <image-name>.json next to each
      // image (downloaded AND already-present), carrying the artwork's comments
      // (from its detail page — same source as artsonia_list_comments) and the
      // student's teacher feedback for it (same source as artsonia_get_feedback).
      // Skipped on the inline IO (no reachable filesystem): metadata_count is then
      // omitted rather than reported for sidecars that were never written.
      let metadataCount: number | undefined;
      if (write_metadata && io.persistsFiles) {
        const feedbackByArt = new Map<string, Array<{ message: string; posted_by: string; is_read: boolean }>>();
        for (const f of parseFeedback(await client.fetchHtml(`/members/feedback/?artist=${artist_id}`))) {
          if (!f.artwork_id) continue;
          const list = feedbackByArt.get(f.artwork_id) ?? [];
          list.push({ message: f.message, posted_by: f.posted_by, is_read: f.is_read });
          feedbackByArt.set(f.artwork_id, list);
        }
        const onDisk = [...downloaded, ...skipped];
        await mapWithConcurrency(onDisk, FETCH_CONCURRENCY, async (o) => {
          const it = byId.get(o.artwork_id);
          const sidecar = {
            artwork_id: o.artwork_id,
            ...(it?.title !== undefined ? { title: it.title } : {}),
            ...(it?.project !== undefined ? { project: it.project } : {}),
            ...(it?.grade != null ? { grade: it.grade } : {}),
            is_private: it?.is_private ?? false,
            image_file: basename(o.file),
            comments: it?.comments ?? [],
            feedback: feedbackByArt.get(o.artwork_id) ?? [],
          };
          await io.writeFile(o.file.replace(/\.jpg$/i, '.json'), Buffer.from(JSON.stringify(sidecar, null, 2)));
        });
        metadataCount = onDisk.length;
      }

      // 8. Post-run sanity check (unfiltered runs only): the dashboard's
      // artwork_count should equal what's now on disk — a mismatch flags a
      // silently-partial pull. Best-effort: a failed read never fails the run.
      let countCheck: { expected: number; on_disk: number; ok: boolean } | undefined;
      let warning: string | undefined;
      if (project === undefined && grade === undefined && limit === undefined && include_private) {
        try {
          const student = parseStudents(await client.fetchHtml('/members/')).find((s) => s.artist_id === artist_id);
          if (student && student.artwork_count !== null) {
            // Omitted images count as found: the listing reached them and the
            // result names them, they just exceeded the inline cap. Leaving them
            // out flagged every capped run as a partial pull (#190).
            const onDiskCount = downloaded.length + skipped.length + omitted.length;
            countCheck = { expected: student.artwork_count, on_disk: onDiskCount, ok: onDiskCount === student.artwork_count };
            if (!countCheck.ok) {
              warning = `Sanity check: downloaded+skipped${omitted.length ? '+omitted' : ''} (${onDiskCount}) != the student's artwork_count (${student.artwork_count}) — this pull may be partial.`;
            }
          }
        } catch {
          /* best-effort check — never fail the download over it */
        }
      }

      const result = minifiedResult({
        downloaded_count: downloaded.length,
        skipped_count: skipped.length,
        failed_count: failed.length,
        ...(omitted.length ? { omitted_count: omitted.length } : {}),
        private_count: privateCount,
        ...(privateExcluded > 0 ? { private_excluded_count: privateExcluded } : {}),
        total_bytes: downloaded.reduce((sum, d) => sum + d.bytes, 0),
        ...(io.persistsFiles ? { dest: destDir } : {}),
        resolution,
        ...(warning ? { warning } : {}),
        ...(countCheck ? { count_check: countCheck } : {}),
        ...(delivery.archive ? { archive: delivery.archive } : {}),
        downloaded: downloaded.map(({ kind, file, ...rest }) => ({
          ...rest,
          // A file path only means something to the caller if a file was
          // actually written somewhere they can reach.
          ...(io.persistsFiles ? { file } : {}),
          ...viaOf(file),
          is_private: isPrivate(rest.artwork_id),
        })),
        ...(skipped.length
          ? {
              skipped: skipped.map(({ kind, file, ...rest }) => ({
                ...rest,
                ...(io.persistsFiles ? { file } : {}),
                is_private: isPrivate(rest.artwork_id),
              })),
            }
          : {}),
        ...(failed.length ? { failed: failed.map(({ kind, ...rest }) => ({ ...rest, ...titleOf(rest.artwork_id), is_private: isPrivate(rest.artwork_id) })) } : {}),
        ...(omitted.length ? { omitted: omitted.map(({ kind, ...rest }) => ({ ...rest, ...titleOf(rest.artwork_id), is_private: isPrivate(rest.artwork_id) })) } : {}),
        ...(indexFile ? { index_file: indexFile } : {}),
        ...(metadataCount !== undefined ? { metadata_count: metadataCount } : {}),
        ...(embed_metadata ? { embedded_count: downloaded.filter((d) => d.embedded).length } : {}),
      });
      // A filesystem-free DownloadIO returns the image bytes (and its notes) as
      // MCP content blocks, appended alongside the JSON summary. The disk-backed
      // NodeDownloadIO returns none (the files are on disk), so its result is
      // unchanged.
      if (delivery.content.length) result.content.push(...delivery.content);
      return result;
    },
  );
}
