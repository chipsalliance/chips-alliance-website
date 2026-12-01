#!/usr/bin/env node
/**
 * Sync CHIPS Alliance member organizations from LFX.
 *
 * Uses the same public LFX endpoint as lfx-landscape-tools (the tool behind
 * the LF membership landscapes) and writes:
 *   - data/lfx_members.json          the list rendered on /about/members/
 *                                    and counted on the homepage
 *   - static/images/members/lfx/*    a local copy of each LFX logo in use
 *
 * The Governing Board on /about/governance/ is separate: data/board.yaml,
 * edited by hand.
 *
 * Site-only tweaks live in data/lfx_members_overrides.json:
 *   {
 *     "overrides": { "<LFX ID>": { "name"?, "url"?, "logo"?, "hide"? } },
 *     "manual":    [ { "name", "level", "url", "logo" } ]
 *   }
 * `logo` is a file name under static/images/members/ (e.g. "amd.svg").
 * `manual` lists organizations shown on the site that are not LFX members.
 *
 * Env:
 *   LFX_PROJECT_SLUG   LFX project slug (default "chips")
 *   SYNC_SUMMARY_FILE  if set, a Markdown summary of changes is written here
 */
import { createHash } from 'node:crypto';
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'data/lfx_members.json');
const OVERRIDES_FILE = path.join(ROOT, 'data/lfx_members_overrides.json');
const STATIC_DIR = path.join(ROOT, 'static');
const MEMBERS_IMAGE_DIR = 'images/members/'; // relative to static/
const LFX_LOGO_DIR = `${MEMBERS_IMAGE_DIR}lfx/`; // only folder the sync writes to

const SLUG = process.env.LFX_PROJECT_SLUG || 'chips';
const ENDPOINT = `https://api-gw.platform.linuxfoundation.org/project-service/v1/public/projects/${encodeURIComponent(
  SLUG
)}/members?orderBy=name&status=Active,At%20Risk&usePublicMembershipLogo=true`;

// LFX membership name -> level used by the site. Anything else is skipped.
const LEVELS = {
  'Platinum Membership': 'platinum',
  'Gold Membership': 'gold',
  'Silver Membership': 'silver',
  'Auditor Membership': 'auditor',
  'Associate Membership': 'associate',
};
const LEVEL_ORDER = Object.values(LEVELS);

// Same test-record rules as lfx-landscape-tools.
const isTestRecord = (record) =>
  record.Name === 'Test account' || record.ID === '0012M00002WQimKQAT';

const readJson = async (file, fallback) => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
};

const slugify = (name) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '') // drop accents: á -> a
    .replace(/ø/g, 'o')
    .replace(/æ/g, 'ae')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const normalizeUrl = (url) => {
  if (!url) return null;
  const trimmed = url.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
};

const fetchWithTimeout = (url) =>
  fetch(url, { signal: AbortSignal.timeout(30_000) });

const logoExtension = (url, contentType) => {
  const fromType = {
    'image/svg+xml': '.svg',
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/webp': '.webp',
  }[contentType?.split(';')[0].trim()];
  if (fromType) return fromType;
  const ext = path.extname(new URL(url).pathname).toLowerCase();
  if (['.svg', '.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    return ext === '.jpeg' ? '.jpg' : ext;
  }
  throw new Error(`Unsupported logo type for ${url} (${contentType})`);
};

// Logos are served from chipsalliance.org, so refuse SVGs that could run
// script if opened directly.
const assertSafeSvg = (svg, name) => {
  if (/<script|<foreignObject|\son\w+\s*=|javascript:/i.test(svg)) {
    throw new Error(
      `Logo for "${name}" contains scripting; add a "logo" override for it in data/lfx_members_overrides.json`
    );
  }
};

const downloadLogo = async (member, sourceUrl) => {
  const response = await fetchWithTimeout(sourceUrl);
  if (!response.ok) {
    throw new Error(
      `Logo download failed for "${member.name}": HTTP ${response.status} ${sourceUrl}`
    );
  }
  const ext = logoExtension(sourceUrl, response.headers.get('content-type'));
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length === 0) {
    throw new Error(`Empty logo for "${member.name}": ${sourceUrl}`);
  }
  if (ext === '.svg') assertSafeSvg(body.toString('utf8'), member.name);
  return { file: `${slugify(member.name)}${ext}`, body };
};

// Pinned logos must already exist under static/images/members/.
const pinnedLogo = async (name, file) => {
  const logo = `${MEMBERS_IMAGE_DIR}${file}`;
  await access(path.join(STATIC_DIR, logo)).catch(() => {
    throw new Error(`Logo for "${name}" not found: static/${logo}`);
  });
  return logo;
};

const summarize = (previous, next) => {
  const key = (m) => m.id ?? `manual:${m.name}`;
  const before = new Map(previous.map((m) => [key(m), m]));
  const after = new Map(next.map((m) => [key(m), m]));
  const lines = [];
  for (const m of next) {
    const old = before.get(key(m));
    if (!old) lines.push(`- Added **${m.name}** (${m.level})`);
    else if (old.level !== m.level)
      lines.push(`- **${m.name}** moved from ${old.level} to ${m.level}`);
    else if (old.name !== m.name)
      lines.push(`- Renamed **${old.name}** to **${m.name}**`);
    else if (old.url !== m.url)
      lines.push(`- **${m.name}** link changed: ${old.url} → ${m.url}`);
  }
  for (const m of previous) {
    if (!after.has(key(m))) lines.push(`- Removed **${m.name}** (${m.level})`);
  }
  return lines;
};

const main = async () => {
  console.log(`Fetching members for LFX project "${SLUG}"`);
  const response = await fetchWithTimeout(ENDPOINT);
  if (!response.ok) {
    throw new Error(`LFX API returned HTTP ${response.status}`);
  }
  const records = await response.json();
  if (!Array.isArray(records)) {
    throw new Error('LFX API did not return a list of members');
  }

  // Stored as { members: [...] }: some templates range over every file in
  // .Site.Data and expect each to be a map, so the file must not be a bare list.
  const { members: previous = [] } = await readJson(DATA_FILE, {});
  const { overrides = {}, manual = [] } = await readJson(OVERRIDES_FILE, {});

  const members = [];
  for (const record of records) {
    if (isTestRecord(record)) continue;
    const level = LEVELS[record.Membership?.Name];
    if (!level) {
      console.log(
        `Skipping ${record.Name} (${record.Membership?.Name ?? 'no membership'})`
      );
      continue;
    }
    const override = overrides[record.ID] ?? {};
    if (override.hide) {
      console.log(`Skipping ${record.Name} (hidden by override)`);
      continue;
    }
    members.push({
      id: record.ID,
      name: override.name ?? record.Name,
      level,
      url: override.url ?? normalizeUrl(record.Website),
      logoSource: override.logo ? null : record.Logo,
      logoFile: override.logo ?? null,
    });
  }

  // Never wipe the page because of a bad API response.
  if (members.length === 0) {
    throw new Error('LFX returned no displayable members; refusing to sync');
  }
  const previousFromLfx = previous.filter((m) => m.id).length;
  if (previousFromLfx > 0 && members.length < previousFromLfx / 2) {
    throw new Error(
      `LFX returned ${members.length} members, less than half of the current ${previousFromLfx}; refusing to sync`
    );
  }

  for (const entry of manual) {
    if (!LEVEL_ORDER.includes(entry.level) || !entry.name || !entry.logo) {
      throw new Error(
        `Manual member ${JSON.stringify(entry)} needs a name, logo and a level of ${LEVEL_ORDER.join('/')}`
      );
    }
    members.push({
      id: null,
      name: entry.name,
      level: entry.level,
      url: entry.url ?? null,
      logoSource: null,
      logoFile: entry.logo,
    });
  }

  // Resolve every logo before touching anything on disk.
  const downloads = new Map();
  for (const member of members) {
    if (member.logoFile) {
      member.logo = await pinnedLogo(member.name, member.logoFile);
      continue;
    }
    if (!member.logoSource) {
      throw new Error(
        `"${member.name}" has no logo in LFX; add one in LFX, or a "logo" or "hide" override`
      );
    }
    const { file, body } = await downloadLogo(member, member.logoSource);
    if (downloads.has(file)) {
      throw new Error(`Two members map to the same logo file: ${file}`);
    }
    downloads.set(file, body);
    member.logo = `${LFX_LOGO_DIR}${file}`;
  }

  members.sort(
    (a, b) =>
      LEVEL_ORDER.indexOf(a.level) - LEVEL_ORDER.indexOf(b.level) ||
      a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })
  );
  const output = members.map(({ id, name, level, url, logo }) => ({
    id,
    name,
    level,
    url,
    logo,
  }));

  const logoDir = path.join(STATIC_DIR, LFX_LOGO_DIR);
  await mkdir(logoDir, { recursive: true });
  for (const [file, body] of downloads) {
    const target = path.join(logoDir, file);
    const existing = await readFile(target).catch(() => null);
    const same =
      existing &&
      createHash('sha256').update(existing).digest('hex') ===
        createHash('sha256').update(body).digest('hex');
    if (!same) await writeFile(target, body);
  }
  // Remove LFX logos that are no longer used. Only static/images/members/lfx/
  // is ever cleaned; the hand-managed logos one level up are left alone.
  for (const entry of await readdir(logoDir, { withFileTypes: true })) {
    if (entry.isFile() && !downloads.has(entry.name)) {
      await rm(path.join(logoDir, entry.name));
    }
  }

  await writeFile(
    DATA_FILE,
    `${JSON.stringify({ members: output }, null, 2)}\n`
  );

  const counts = LEVEL_ORDER.map(
    (level) => `${level}: ${output.filter((m) => m.level === level).length}`
  ).join(', ');
  const changes = summarize(previous, output);
  const summary = [
    `Synced ${output.length} members (${counts}).`,
    '',
    changes.length
      ? changes.join('\n')
      : '- No membership changes (logos may have been updated).',
  ].join('\n');
  console.log(summary);

  if (process.env.SYNC_SUMMARY_FILE) {
    await writeFile(
      process.env.SYNC_SUMMARY_FILE,
      `${summary}\n\nGenerated daily by \`scripts/sync-members.mjs\` from LFX. Fix company details in LFX, or use \`data/lfx_members_overrides.json\` for site-only tweaks. Check /about/members/ on the PR preview before merging.\n`
    );
  }
};

main().catch((error) => {
  console.error(`sync-members failed: ${error.message}`);
  process.exit(1);
});
