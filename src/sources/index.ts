import { readdir } from 'node:fs/promises';
import type { SourceType } from './types.ts';

const HELPERS = new Set(['index.ts', 'types.ts']);

/** Loads every source type in this directory. */
export async function loadSourceTypes(): Promise<Map<string, SourceType>> {
  const types = new Map<string, SourceType>();
  for (const file of await readdir(import.meta.dirname)) {
    if (!file.endsWith('.ts') || HELPERS.has(file)) continue;
    const { default: source } = (await import(`./${file}`)) as { default?: SourceType };
    if (!source?.type) throw new Error(`src/sources/${file} has no default-exported source type`);
    types.set(source.type, source);
  }
  return types;
}
