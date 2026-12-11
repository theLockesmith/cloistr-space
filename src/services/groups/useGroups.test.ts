/**
 * @fileoverview Tests for useGroups author-check on fetchGroupMetadata.
 *
 * fetchGroupMetadata fetches kind:39000 (group metadata) via subscribeOnce.
 * For pubkey-aware identifiers (those embedding an owner prefix), it must
 * reject events whose author does not match the prefix. Without this, anyone
 * can publish a kind:39000 with a matching d-tag and spoof a group's name,
 * description, and picture in the sidebar.
 *
 * Legacy identifiers carry no prefix and must still be accepted, because
 * there is no anchor to verify against.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

/** pubkey-aware identifier: slug, 16-hex owner prefix, 8-hex random suffix */
const OWNER_PUBKEY = 'a'.repeat(64);
const OWNED_ID = `my-project-${'a'.repeat(16)}-deadbeef`;
const LEGACY_ID = 'legacy-group';

const fakeRelaySet = { relays: new Set(['wss://relay.cloistr.xyz']), urls: ['wss://relay.cloistr.xyz'] };

const stop = vi.fn();

// Capture handlers passed to subscribeOnce and subscribeStream so we can
// fire events manually from inside the test.
type CapturedOnce = { filters: unknown[]; handlers: { onEvent: (e: unknown) => void } };
type CapturedStream = { filters: unknown[]; handlers: { onEvent: (e: unknown) => void; onEose?: () => void } };

let capturedOnce: CapturedOnce[] = [];
let capturedStream: CapturedStream | null = null;

const subscribe = vi.fn(
  (_filters: unknown[], _opts?: unknown, _handlers?: unknown) => ({
    stop,
    on: vi.fn(),
    start: vi.fn(),
  })
);

const mockService = {
  getOwnRelaySet: vi.fn(() => fakeRelaySet),
};

let connected = true;

vi.mock('@/services/nostr', async () => {
  return {
    useNdk: () => ({
      subscribe,
      service: mockService,
      isConnected: connected,
    }),
    subscribeOnce: (_sub: unknown, filters: unknown[], handlers: { onEvent: (e: unknown) => void }, _opts?: unknown) => {
      capturedOnce.push({ filters, handlers });
    },
    subscribeStream: (_sub: unknown, filters: unknown[], handlers: { onEvent: (e: unknown) => void; onEose?: () => void }, _opts?: unknown) => {
      capturedStream = { filters, handlers };
      return { stop };
    },
  };
});

let me = OWNER_PUBKEY;

vi.mock('@/stores/authStore', () => ({
  useAuthStore: () => ({
    pubkey: me,
    isAuthenticated: true,
  }),
}));

const { useGroups } = await import('./useGroups');

beforeEach(() => {
  vi.useFakeTimers();
  capturedOnce = [];
  capturedStream = null;
  stop.mockClear();
  subscribe.mockClear();
  mockService.getOwnRelaySet.mockClear();
  connected = true;
  me = OWNER_PUBKEY;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function memberEvent(groupId: string, memberPubkey: string, authorPubkey: string) {
  return {
    id: `mem-${groupId}`,
    pubkey: authorPubkey,
    kind: 39002,
    content: '',
    tags: [['d', groupId], ['p', memberPubkey]],
    created_at: 1000,
  };
}

function metadataEvent(groupId: string, authorPubkey: string, name: string) {
  return {
    id: `meta-${groupId}-${authorPubkey.slice(0, 4)}`,
    pubkey: authorPubkey,
    kind: 39000,
    content: '',
    tags: [['d', groupId], ['name', name]],
    created_at: 1000,
  };
}

// ---------------------------------------------------------------------------
// Author filter in fetchGroupMetadata
// ---------------------------------------------------------------------------

describe('useGroups fetchGroupMetadata author filter', () => {
  it('rejects a kind:39000 from a non-owner for a pubkey-aware identifier', async () => {
    const { result } = renderHook(() => useGroups({ autoSubscribe: true }));

    // Wait for the stream subscription to be set up.
    // startSubscription runs inside setTimeout(fn, 0), so advance timers.
    await act(async () => { vi.advanceTimersByTime(0); });
    expect(capturedStream).not.toBeNull();

    // Simulate a membership event arriving for the pubkey-aware group. The
    // membership author must match the owner prefix (the sidebar subscription
    // has its own check), so use the owner's key.
    act(() => {
      capturedStream!.handlers.onEvent(memberEvent(OWNED_ID, OWNER_PUBKEY, OWNER_PUBKEY));
    });

    // That should trigger fetchGroupMetadata, which calls subscribeOnce.
    expect(capturedOnce.length).toBeGreaterThanOrEqual(1);

    const onceCaller = capturedOnce.find(
      (c) => JSON.stringify(c.filters).includes(OWNED_ID)
    );
    expect(onceCaller).toBeDefined();

    // Fire a metadata event from an ATTACKER (different pubkey).
    const attacker = 'b'.repeat(64);
    act(() => {
      onceCaller!.handlers.onEvent(metadataEvent(OWNED_ID, attacker, 'Spoofed Name'));
    });

    // The spoofed metadata must NOT appear in the groups list.
    expect(result.current.groups.find((g) => g.group.name === 'Spoofed Name')).toBeUndefined();
  });

  it('accepts a kind:39000 from the owner for a pubkey-aware identifier', async () => {
    const { result } = renderHook(() => useGroups({ autoSubscribe: true }));
    // startSubscription runs inside setTimeout(fn, 0), so advance timers.
    await act(async () => { vi.advanceTimersByTime(0); });

    act(() => {
      capturedStream!.handlers.onEvent(memberEvent(OWNED_ID, OWNER_PUBKEY, OWNER_PUBKEY));
    });

    const onceCaller = capturedOnce.find(
      (c) => JSON.stringify(c.filters).includes(OWNED_ID)
    );
    expect(onceCaller).toBeDefined();

    // Fire a metadata event from the REAL owner.
    act(() => {
      onceCaller!.handlers.onEvent(metadataEvent(OWNED_ID, OWNER_PUBKEY, 'Real Project'));
    });

    // The real metadata must appear.
    expect(result.current.groups.find((g) => g.group.name === 'Real Project')).toBeDefined();
  });

  it('accepts a kind:39000 from anyone for a legacy identifier', async () => {
    const { result } = renderHook(() => useGroups({ autoSubscribe: true }));
    // startSubscription runs inside setTimeout(fn, 0), so advance timers.
    await act(async () => { vi.advanceTimersByTime(0); });

    // Legacy identifier has no owner prefix, so the membership event is
    // accepted from anyone (the sidebar subscription also skips the check
    // for legacy ids).
    const someAuthor = 'c'.repeat(64);
    act(() => {
      capturedStream!.handlers.onEvent(memberEvent(LEGACY_ID, OWNER_PUBKEY, someAuthor));
    });

    const onceCaller = capturedOnce.find(
      (c) => JSON.stringify(c.filters).includes(LEGACY_ID)
    );
    expect(onceCaller).toBeDefined();

    // Fire a metadata event from a random pubkey. Legacy ids must be accepted.
    const randomAuthor = 'd'.repeat(64);
    act(() => {
      onceCaller!.handlers.onEvent(metadataEvent(LEGACY_ID, randomAuthor, 'Old Group'));
    });

    expect(result.current.groups.find((g) => g.group.name === 'Old Group')).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// A plain member learns who the admins are
//
// adminPubkeys decides whose private-thread keys Threads looks for. The stream
// only returns admin lists that name the user, so a plain member had none and
// never received a key an admin sent them (card 522, found live 2026-12-10).
// ---------------------------------------------------------------------------

describe('useGroups adminPubkeys for a plain member', () => {
  const ownerSk = generateSecretKey();
  const owner = getPublicKey(ownerSk);
  const member = getPublicKey(generateSecretKey());
  const coAdmin = getPublicKey(generateSecretKey());
  const id = `proj-${owner.slice(0, 16)}-deadbeef`;

  const adminList = (admins: string[], created_at = 1000, sk = ownerSk, groupId = id) =>
    finalizeEvent(
      { kind: 39001, created_at, content: '', tags: [['d', groupId], ...admins.map((a) => ['p', a, 'add-user'])] },
      sk,
    );

  const metadata = (sk: Uint8Array, extra: string[][] = [], created_at = 1000, groupId = id) =>
    finalizeEvent({ kind: 39000, created_at, content: '', tags: [['d', groupId], ['name', 'Proj'], ...extra] }, sk);

  /**
   * Sign in as the member, join the group, and answer by-id queries the way a
   * relay would: each stored event goes only to a query whose filters match it.
   */
  async function joinedWith(
    stored: ReturnType<typeof adminList>[],
    groupId = id,
    groupMetadata = [metadata(ownerSk, [], 1000, groupId)],
  ) {
    me = member;
    const { result } = renderHook(() => useGroups({ autoSubscribe: true }));
    await act(async () => { vi.advanceTimersByTime(0); });
    act(() => capturedStream!.handlers.onEvent(memberEvent(groupId, member, owner)));
    act(() => {
      for (const { filters, handlers } of [...capturedOnce]) {
        // Newest first, honouring `limit`, as a relay does.
        const events = [...groupMetadata, ...stored];
        const answers = (filters as { kinds: number[]; '#d': string[]; limit?: number }[]).flatMap((f) => {
          const hits = events.filter((e) => f.kinds.includes(e.kind) && f['#d'].includes(groupId));
          return f.limit ? hits.sort((a, b) => b.created_at - a.created_at).slice(0, f.limit) : hits;
        });
        answers.forEach((event) => handlers.onEvent(event));
      }
    });
    const group = result.current.groups.find((g) => g.group.identifier === groupId);
    expect(group).toMatchObject({ isMember: true, isAdmin: false });
    return group!.adminPubkeys;
  }

  it('lists the admins the owner named', async () => {
    expect(await joinedWith([adminList([owner, coAdmin])])).toEqual([owner, coAdmin]);
  });

  it('ignores an admin list signed by anyone but the owner', async () => {
    const attackerSk = generateSecretKey();
    const forged = adminList([getPublicKey(attackerSk)], 2000, attackerSk);
    expect(await joinedWith([adminList([owner]), forged])).toEqual([owner]);
  });

  it('ignores a list that names the owner as author without their signature', async () => {
    const attackerSk = generateSecretKey();
    const forged = { ...adminList([getPublicKey(attackerSk)], 2000, attackerSk), pubkey: owner };
    expect(await joinedWith([adminList([owner]), forged])).toEqual([owner]);
  });

  it('ignores the same owner\'s list for a different group', async () => {
    const other = adminList([owner, coAdmin], 2000, ownerSk, `other-${owner.slice(0, 16)}-cafebabe`);
    expect(await joinedWith([adminList([owner]), other])).toEqual([owner]);
  });

  it.each(['newest first', 'oldest first'])('drops an admin the owner has since removed (%s)', async (order) => {
    const lists = [adminList([owner], 2000), adminList([owner, coAdmin], 1000)];
    expect(await joinedWith(order === 'newest first' ? lists : lists.reverse())).toEqual([owner]);
  });

  describe('after the owner hands the project to someone else', () => {
    const successorSk = generateSecretKey();
    const successor = getPublicKey(successorSk);
    const transferred = [metadata(ownerSk, [['transfer-to', successor]], 2000), metadata(successorSk, [], 3000)];

    it('follows the new owner\'s list, so an admin they removed is gone', async () => {
      const lists = [adminList([owner, coAdmin], 1000), adminList([successor], 3000, successorSk)];
      expect(await joinedWith(lists, id, transferred)).toEqual([successor]);
      expect(await joinedWith(lists.reverse(), id, transferred.slice().reverse())).toEqual([successor]);
    });

    it('trusts the new owner, and not the old list, before they publish one', async () => {
      expect(await joinedWith([adminList([owner, coAdmin])], id, transferred)).toEqual([successor]);
    });

    it('ignores a transfer the owner did not sign', async () => {
      const forged = { ...metadata(successorSk, [['transfer-to', successor]], 4000), pubkey: owner };
      const lists = [adminList([owner]), adminList([successor], 3000, successorSk)];
      expect(await joinedWith(lists, id, [metadata(ownerSk), forged])).toEqual([owner]);
    });
  });

  it('does not take admins by id for a legacy group, where anyone could have signed the list', async () => {
    const attackerSk = generateSecretKey();
    const list = adminList([getPublicKey(attackerSk)], 1000, attackerSk, LEGACY_ID);
    expect(await joinedWith([list], LEGACY_ID)).toEqual([]);
  });
});
