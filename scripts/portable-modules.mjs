import { relative, sep } from 'node:path'

const ALWAYS_EXCLUDED = new Set(['.bin', '.package-lock.json', '@types', 'typescript', 'undici-types'])

/** Build a cp() filter that never follows workspace links back into the source tree. */
export function portableModuleFilter(source, excludedRoots = []) {
  const excluded = new Set([...ALWAYS_EXCLUDED, ...excludedRoots])
  return (path) => !excluded.has(relative(source, path).split(sep)[0])
}
