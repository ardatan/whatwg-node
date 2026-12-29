import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Import built files of a checkout by path, so the PR and the base branch can be
 * measured by the same harness. A bare specifier would always give the PR's copy.
 */
export function loadBuilt<T>(root: string, file: string): Promise<T> {
  return import(pathToFileURL(join(root, file)).href) as Promise<T>;
}
