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
const OWNER_SK = generateSecretKey();
const OWNER_PUBKEY = getPublicKey(OWNER_SK);
const OWNED_ID = `my-project-${OWNER_PUBKEY.slice(0, 16)}-deadbeef`;
const LEGACY_ID = 'legacy-group';

const fakeRelaySet = { relays: new Set(['wss://relay.cloistr.xyz']), urls: ['wss://relay.cloistr.xyz'] };

const stop = vi.fn();

// Capture handlers passed to subscribeOnce and subscribeStream so we can
// fire events manually from inside the test.
type CapturedOnce = { filters: unknown[]; handlers: { onEvent: (e: unknown) => void } };
type CapturedStream = { filters: unknown[]; handlers: { onEvent: (e: unknown) => void; onEose?: () => void } };

let capturedOnce: CapturedOnce[] = [];
/** The first stream: lists naming the user. Later ones are by group id. */
let capturedStream: CapturedStream | null = null;
let capturedStreams: CapturedStream[] = [];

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
      const stream = { filters, handlers };
      capturedStreams.push(stream);
      capturedStream ??= stream;
      return { stop: () => { stop(); capturedStreams = capturedStreams.filter((s) => s !== stream); } };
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

const verifyCalls = { n: 0 };
vi.mock('@/services/nostr/verifyFresh', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/services/nostr/verifyFresh')>();
  return { verifyFresh: (e: Parameters<typeof real.verifyFresh>[0]) => (verifyCalls.n++, real.verifyFresh(e)) };
});

const { useGroups } = await import('./useGroups');

beforeEach(() => {
  vi.useFakeTimers();
  capturedOnce = [];
  capturedStream = null;
  capturedStreams = [];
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
  const event = {
    id: `mem-${groupId}`,
    pubkey: authorPubkey,
    kind: 39002,
    content: '',
    tags: [['d', groupId], ['p', memberPubkey]],
    created_at: 1000,
  };
  return authorPubkey === OWNER_PUBKEY ? finalizeEvent(event, OWNER_SK) : event;
}

function metadataEvent(groupId: string, authorPubkey: string, name: string) {
  const event = {
    id: `meta-${groupId}-${authorPubkey.slice(0, 4)}`,
    pubkey: authorPubkey,
    kind: 39000,
    content: '',
    tags: [['d', groupId], ['name', name]],
    created_at: 1000,
  };
  return authorPubkey === OWNER_PUBKEY ? finalizeEvent(event, OWNER_SK) : event;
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

  const memberList = (members: string[], created_at = 1000, sk = ownerSk, groupId = id) =>
    finalizeEvent({ kind: 39002, created_at, content: '', tags: [['d', groupId], ...members.map((m) => ['p', m])] }, sk);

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
    act(() => capturedStream!.handlers.onEvent(memberList([member], 1000, ownerSk, groupId)));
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

    // One page per test: the harness captures only the first live stream.
    it.each(['oldest first', 'newest first'])('follows the new owner\'s list, so an admin they removed is gone (%s)', async (order) => {
      const lists = [adminList([owner, coAdmin], 1000), adminList([successor], 3000, successorSk)];
      const flip = <T,>(xs: T[]) => (order === 'newest first' ? xs.slice().reverse() : xs);
      expect(await joinedWith(flip(lists), id, flip(transferred))).toEqual([successor]);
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

// ---------------------------------------------------------------------------
// Whose member lists count, and changes while the page is open
// ---------------------------------------------------------------------------

describe('useGroups membership follows the current owner and admins', () => {
  const ownerSk = generateSecretKey();
  const owner = getPublicKey(ownerSk);
  const coAdminSk = generateSecretKey();
  const coAdmin = getPublicKey(coAdminSk);
  const strangerSk = generateSecretKey();
  const member = getPublicKey(generateSecretKey());
  const id = `proj-${owner.slice(0, 16)}-deadbeef`;

  const event = (kind: number, tags: string[][], sk: Uint8Array, created_at: number) =>
    finalizeEvent({ kind, created_at, content: '', tags: [['d', id], ...tags] }, sk);
  const metadata = (sk = ownerSk, at = 1000, extra: string[][] = []) => event(39000, [['name', 'Proj'], ...extra], sk, at);
  const admins = (who: string[], sk = ownerSk, at = 1000) => event(39001, who.map((p) => ['p', p, 'add-user']), sk, at);
  const members = (who: string[], sk = ownerSk, at = 1000) => event(39002, who.map((p) => ['p', p]), sk, at);
  type Signed = ReturnType<typeof event>;

  const matches = (filters: unknown[], e: Signed) =>
    (filters as Record<string, unknown>[]).some(
      (f) =>
        (f.kinds as number[]).includes(e.kind) &&
        ['d', 'p'].every((t) => {
          const want = f[`#${t}`] as string[] | undefined;
          return !want || e.tags.some((tag) => tag[0] === t && want.includes(tag[1]));
        }),
    );

  /** A relay: open streams get what is stored and what is published later; one-shots get what is stored. */
  async function signedIn(stored: Signed[]) {
    me = member;
    const answered = new Set<unknown>();
    const { result } = renderHook(() => useGroups({ autoSubscribe: true }));
    const settle = async () => {
      await act(async () => { vi.advanceTimersByTime(0); });
      for (let sub; (sub = [...capturedStreams, ...capturedOnce].find((c) => !answered.has(c))); ) {
        answered.add(sub);
        const { filters, handlers } = sub;
        await act(async () => stored.filter((e) => matches(filters, e)).forEach((e) => handlers.onEvent(e)));
      }
    };
    await settle();
    return {
      project: () => result.current.groups.find((g) => g.group.identifier === id),
      publish: async (e: Signed) => {
        stored.push(e);
        await act(async () => [...capturedStreams].filter((s) => matches(s.filters, e)).forEach((s) => s.handlers.onEvent(e)));
        await settle();
      },
    };
  }

  it('shows a project to someone a co-admin added', async () => {
    const { project } = await signedIn([metadata(), admins([owner, coAdmin]), members([owner]), members([owner, member], coAdminSk, 2000)]);
    expect(project()).toMatchObject({ isMember: true, isAdmin: false });
  });

  it('shows a transferred project to someone the new owner added', async () => {
    const { project } = await signedIn([
      metadata(ownerSk, 2000, [['transfer-to', coAdmin]]),
      metadata(coAdminSk, 3000),
      members([owner]),
      members([coAdmin, member], coAdminSk, 3000),
    ]);
    expect(project()).toMatchObject({ isMember: true });
  });

  it('ignores a member list from an admin the owner has removed', async () => {
    const { project } = await signedIn([metadata(), admins([owner], ownerSk, 2000), members([owner]), members([member], coAdminSk, 3000)]);
    expect(project()).toBeUndefined();
  });

  it('ignores a member list from a stranger', async () => {
    const { project } = await signedIn([metadata(), admins([owner]), members([owner]), members([member], strangerSk, 3000)]);
    expect(project()).toBeUndefined();
  });

  it('keeps no subscription open for a project a stranger named', async () => {
    await signedIn([metadata(), admins([owner]), members([owner]), members([member], strangerSk, 3000)]);
    expect(capturedStreams).toHaveLength(1);
  });

  it('stops trusting an admin removed while the page is open', async () => {
    const { project, publish } = await signedIn([metadata(), admins([owner, coAdmin]), members([owner, member])]);
    expect(project()!.adminPubkeys).toEqual([owner, coAdmin]);
    await publish(admins([owner], ownerSk, 2000));
    expect(project()!.adminPubkeys).toEqual([owner]);
  });

  it('drops a project the user is removed from while the page is open', async () => {
    const { project, publish } = await signedIn([metadata(), admins([owner]), members([owner, member])]);
    expect(project()).toBeDefined();
    await publish(members([owner], ownerSk, 2000));
    expect(project()).toBeUndefined();
  });

  it('makes the user an admin by a new owner\'s list that arrives naming them', async () => {
    // The stranger's list names the user, so the project is fetched by id now;
    // the new owner's list then arrives inside the refetch window, on the
    // stream alone.
    const { project, publish } = await signedIn([
      metadata(ownerSk, 2000, [['transfer-to', coAdmin]]), metadata(coAdminSk, 3000), members([owner]),
      admins([member], strangerSk, 2500),
    ]);
    expect(project()).toBeUndefined();
    const fetches = capturedOnce.length;
    await publish(admins([coAdmin, member], coAdminSk, 3000));
    expect(capturedOnce.length).toBe(fetches);
    expect(project()).toMatchObject({ isAdmin: true });
  });

  it('asks once, not once per event, about a project a stranger keeps naming', async () => {
    const invented = `junk-${getPublicKey(strangerSk).slice(0, 16)}-00000000`;
    const { publish } = await signedIn([]);
    const before = capturedOnce.length;
    for (let i = 0; i < 25; i++) {
      await publish(finalizeEvent({ kind: 39002, created_at: 1000 + i, content: '', tags: [['d', invented], ['p', member]] }, strangerSk));
    }
    expect(capturedOnce.length - before).toBe(1);
  });

  it('does not check the signatures of events whose author cannot count', async () => {
    verifyCalls.n = 0;
    const junk = Array.from({ length: 300 }, (_, i) => members([member], strangerSk, 2000 + i));
    await signedIn([metadata(), admins([owner]), members([owner]), ...junk]);
    // The owner's three, and none of the 300: each check costs about 3.5ms of
    // main thread (500 fresh events took 1.74s in Node, 2026-12-11).
    expect(verifyCalls.n).toBe(3);
  });

  it('shows a project when someone made an admin meanwhile adds the user', async () => {
    const { project, publish } = await signedIn([metadata(), admins([owner]), members([owner]), members([member], strangerSk, 1500)]);
    expect(project()).toBeUndefined();
    await publish(admins([owner, coAdmin], ownerSk, 2000));
    vi.advanceTimersByTime(30_000);
    await publish(members([owner, member], coAdminSk, 3000));
    expect(project()).toMatchObject({ isMember: true });
  });
});
