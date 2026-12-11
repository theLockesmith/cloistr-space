// @vitest-environment node
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The image must not carry production addresses: a deployment that forgot one
 * would silently talk to production. cloistr-config sets them per environment.
 */
const read = (name: string) => readFileSync(path.resolve(process.cwd(), name), 'utf8');
const dockerfile = read('Dockerfile');
const template = read('nginx.conf.template');

describe('no production defaults in the image', () => {
  it('names no cloistr.xyz host in the Dockerfile or the nginx template', () => {
    expect(dockerfile).not.toMatch(/cloistr\.xyz/);
    expect(template).not.toMatch(/cloistr\.xyz/);
  });

  it('declares every ${CLOISTR_*} the template uses, empty', () => {
    const used = [...new Set([...template.matchAll(/\$\{(CLOISTR_[A-Z_]+)\}/g)].map((m) => m[1]))];
    expect(used.length).toBeGreaterThan(0);
    // Declared, because the entrypoint substitutes only variables that exist:
    // an unset one would be served as the literal "${CLOISTR_...}".
    const declared = [...dockerfile.matchAll(/(CLOISTR_[A-Z_]+)=(\S*)/g)].map((m) => [m[1], m[2]]);
    expect(Object.fromEntries(declared)).toEqual(Object.fromEntries(used.map((name) => [name, '""'])));
  });
});
