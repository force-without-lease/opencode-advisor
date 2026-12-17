// WATCHDOG.md / WATCHDOG.yml discovery and roster parsing, following oh-my-pi docs/advisor-watchdog.md.
// OpenCode locations replace omp's: user level is the OpenCode config dir, project level also checks `.opencode/`.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

export type ReviewMode = 'turn' | 'agent-end';

export interface AdvisorEntry {
  name: string;
  slug: string;
  enabled: boolean;
  model?: string;
  tools?: string[];
  instructions?: string;
  reviewMode: ReviewMode;
  reviewInterval: number;
  includeReasoning: boolean;
  maxNotesPerUpdate?: number;
}

export interface Watchdog {
  /** Expanded WATCHDOG.md blocks, user first, then ancestors down to the directory. */
  attention: string[];
  /** Shared WATCHDOG.yml `instructions`, concatenated. */
  instructions: string;
  maxNotesPerUpdate?: number;
  /** Roster entries; empty means the single default advisor. */
  advisors: AdvisorEntry[];
  warnings: string[];
}

const readText = (file: string): string | undefined => {
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : undefined;
  } catch {
    return undefined;
  }
};

const inside = (root: string, target: string): boolean => {
  try {
    const relative = path.relative(fs.realpathSync(root), fs.realpathSync(target));
    return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  } catch {
    return false;
  }
};

/**
 * Expands `@path` imports outside code, up to five hops; unreadable imports stay literal.
 * With `root`, imports outside it (after resolving symlinks) stay literal too.
 */
export function expandImports(text: string, baseDir: string, root?: string, depth = 0, seen = new Set<string>()): string {
  if (depth >= 5) return text;
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((part, index) => {
      if (index % 2 === 1) return part;
      return part.replace(/(^|\s)@((?:~\/|\.{1,2}\/|\/)?[\w./-]+\.\w+)/g, (match, lead: string, ref: string) => {
        const target = ref.startsWith('~/') ? path.join(os.homedir(), ref.slice(2)) : path.resolve(baseDir, ref);
        if (seen.has(target) || (root !== undefined && !inside(root, target))) return match;
        const body = readText(target);
        if (body === undefined) return match;
        return lead + expandImports(body, path.dirname(target), root, depth + 1, new Set([...seen, target]));
      });
    })
    .join('');
}

function gitRoot(start: string): string | undefined {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** Candidate directories: user config dir, then from the walk's top down to `cwd`. */
function candidateFiles(cwd: string, configDir: string, names: string[]): string[] {
  const stop = gitRoot(cwd) ?? os.homedir();
  const chain: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    chain.unshift(dir);
    if (dir === stop || path.dirname(dir) === dir) break;
  }
  const files = names.map((name) => path.join(configDir, name));
  for (const dir of chain) {
    for (const name of names) files.push(path.join(dir, '.opencode', name), path.join(dir, name));
  }
  return [...new Set(files)];
}

export const slugify = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'advisor';

const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

export function parseEntry(raw: unknown, file: string, baseDir: string, root?: string): AdvisorEntry | string {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return `${file}: advisor entry is not a mapping`;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.name !== 'string' || entry.name.trim() === '') return `${file}: advisor entry without a name`;
  const name = entry.name.trim();
  if (entry.reviewMode !== undefined && entry.reviewMode !== 'turn' && entry.reviewMode !== 'agent-end') {
    return `${file}: advisor '${name}' has invalid reviewMode`;
  }
  if (entry.tools !== undefined && (!Array.isArray(entry.tools) || entry.tools.some((t) => typeof t !== 'string'))) {
    return `${file}: advisor '${name}' has invalid tools`;
  }
  return {
    name,
    slug: slugify(name),
    enabled: entry.enabled !== false,
    model: typeof entry.model === 'string' ? entry.model : undefined,
    tools: entry.tools as string[] | undefined,
    instructions: typeof entry.instructions === 'string' ? expandImports(entry.instructions, baseDir, root) : undefined,
    reviewMode: (entry.reviewMode as ReviewMode | undefined) ?? 'turn',
    reviewInterval: positiveInt(entry.reviewInterval) ?? 1,
    includeReasoning: entry.includeReasoning !== false,
    maxNotesPerUpdate: positiveInt(entry.maxNotesPerUpdate),
  };
}

export function discoverWatchdog(cwd: string, configDir: string): Watchdog {
  const result: Watchdog = { attention: [], instructions: '', advisors: [], warnings: [] };
  // Project files may come from an untrusted checkout, so their imports stay inside the directory
  // that holds them (the parent of `.opencode/`). User-level files import freely.
  const importRoot = (file: string): string | undefined => {
    const dir = path.dirname(file);
    if (path.resolve(dir) === path.resolve(configDir)) return undefined;
    return path.basename(dir) === '.opencode' ? path.dirname(dir) : dir;
  };
  for (const file of candidateFiles(cwd, configDir, ['WATCHDOG.md'])) {
    const text = readText(file);
    if (text !== undefined && text.trim() !== '') result.attention.push(expandImports(text, path.dirname(file), importRoot(file)));
  }
  const bySlug = new Map<string, AdvisorEntry>();
  const shared: string[] = [];
  for (const file of candidateFiles(cwd, configDir, ['WATCHDOG.yml', 'WATCHDOG.yaml'])) {
    const text = readText(file);
    if (text === undefined) continue;
    let doc: unknown;
    try {
      doc = parseYaml(text);
    } catch (error) {
      result.warnings.push(`${file}: invalid YAML (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }
    if (doc === null || doc === undefined) continue;
    if (typeof doc !== 'object' || Array.isArray(doc)) {
      result.warnings.push(`${file}: not a mapping`);
      continue;
    }
    const record = doc as Record<string, unknown>;
    if (typeof record.instructions === 'string') shared.push(expandImports(record.instructions, path.dirname(file), importRoot(file)));
    const max = positiveInt(record.maxNotesPerUpdate);
    if (max !== undefined) result.maxNotesPerUpdate = max;
    for (const raw of Array.isArray(record.advisors) ? record.advisors : []) {
      const entry = parseEntry(raw, file, path.dirname(file), importRoot(file));
      if (typeof entry === 'string') result.warnings.push(entry);
      else bySlug.set(entry.slug, entry);
    }
  }
  result.instructions = shared.join('\n\n');
  result.advisors = [...bySlug.values()];
  return result;
}
