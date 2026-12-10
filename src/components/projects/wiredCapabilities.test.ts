/**
 * @fileoverview Every project admin capability has a caller.
 *
 * useGroupAdmin.updateMetadata shipped with the guards right, the addressable
 * kind:39000 replacement hazard handled, and ZERO CALLERS. The operator went
 * looking for a way to edit their project, did not find one, and reported the
 * capability as missing -- correctly, because from outside there was no
 * difference between "not built" and "built and unreachable".
 *
 * That is the sixth instance of declared-but-unwired in this estate and the
 * first we created after naming the pattern. "The function exists" and "a user
 * can do it" are different claims, and the gap is invisible from inside a diff.
 *
 * So this asserts the second claim, not the first.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const SRC = join(__dirname, '..', '..');

/** Every source file, so a caller anywhere counts. */
function allSources(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) allSources(full, acc);
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) acc.push(full);
  }
  return acc;
}

const files = allSources(SRC).map((f) => ({ path: f, text: readFileSync(f, 'utf8') }));

/** Files that USE a symbol, excluding the module that defines it. */
function callersOf(symbol: string, definedIn: string) {
  return files.filter((f) => !f.path.endsWith(definedIn) && f.text.includes(symbol));
}

describe('project admin capabilities are reachable', () => {
  for (const capability of ['updateMetadata', 'addMember', 'removeMember']) {
    it(`${capability} has a caller outside useGroupAdmin`, () => {
      const callers = callersOf(capability, 'useGroupAdmin.ts');

      expect(
        callers.length,
        `${capability} is exported and nothing calls it — a user cannot reach it`
      ).toBeGreaterThan(0);
    });
  }

  it('the settings panel is rendered, not merely defined', () => {
    const callers = callersOf('GroupSettings', 'GroupSettings.tsx');

    expect(callers.length).toBeGreaterThan(0);
  });

  it('transferOwnership has a caller outside useGroupOwner', () => {
    // The transfer action must be reachable from the UI, not merely defined.
    const callers = callersOf('transferOwnership', 'useGroupOwner.ts');

    expect(
      callers.length,
      'transferOwnership is exported and nothing calls it — the owner cannot reach the transfer UI'
    ).toBeGreaterThan(0);
  });
});

/**
 * Same check, for the kind:10030 emoji list editor (added alongside this
 * test). The capability and the UI to reach it were built in the same
 * change, but that is exactly the situation that produced the ORIGINAL
 * instance of this bug (updateMetadata) -- "I just wrote the caller" is not
 * evidence that the caller ships, only that this test catches it if it doesn't.
 */
describe('emoji list capabilities are reachable', () => {
  for (const capability of ['addUnicodeEmoji', 'addCustomEmoji', 'removeEmojiEntry', 'moveEmojiEntry']) {
    it(`${capability} has a caller outside emojiListService`, () => {
      const callers = callersOf(capability, 'emojiListService.ts');

      expect(
        callers.length,
        `${capability} is exported and nothing calls it — an operator cannot reach it`
      ).toBeGreaterThan(0);
    });
  }

  it('the emoji list editor is rendered, not merely defined', () => {
    const callers = callersOf('EmojiListEditor', 'EmojiListEditor.tsx');

    expect(callers.length).toBeGreaterThan(0);
  });
});

/**
 * Saved private-thread keys are restored only by useThreadKeyLoader. The P3
 * screens (2026-10-26) removed its one caller, and for two weeks every key a
 * user had accepted was saved on each hand-off and never read back: a private
 * thread lasted as long as its hand-off stayed on the relays.
 */
describe('saved thread keys are restored', () => {
  it('useThreadKeyLoader has a caller outside the threads service', () => {
    const callers = files.filter(
      (f) => !f.path.includes(join('services', 'threads')) && f.text.includes('useThreadKeyLoader()')
    );

    expect(
      callers.length,
      'useThreadKeyLoader is exported and nothing mounts it: saved keys are never restored'
    ).toBeGreaterThan(0);
  });
});

/**
 * Card #522: the grant hook existed, published a kind nothing stores, and had
 * no caller, so no admin could hand anyone a private thread's key.
 */
describe('private-thread hand-off is reachable', () => {
  for (const hook of ['useThreadKeyGrant()', 'useHandoffResender()']) {
    it(`${hook} has a caller outside the threads service`, () => {
      const callers = files.filter(
        (f) => !f.path.includes(join('services', 'threads')) && f.text.includes(hook)
      );

      expect(callers.length, `${hook} is exported and nothing calls it`).toBeGreaterThan(0);
    });
  }

  it('the share panel is rendered, not merely defined', () => {
    expect(callersOf('<SharePrivateThread', 'SharePrivateThread.tsx').length).toBeGreaterThan(0);
  });
});

describe('a kit gate request can be answered', () => {
  // The first version of this button lived in a screen that was later deleted,
  // and the yes went with it. The send must stay reachable from a screen.
  it('sendGateYes has a caller outside the threads service', () => {
    const callers = files.filter(
      (f) => !f.path.includes(join('services', 'threads')) && !f.path.includes('.test.') && f.text.includes('sendGateYes(')
    );
    expect(callers.length, 'sendGateYes exists and no screen calls it: nobody can answer a gate request').toBeGreaterThan(0);
  });
});
