/**
 * @fileoverview Groups hook using NDK subscriptions
 * Subscribes to NIP-29 group events to list user's groups
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import type { NDKFilter } from '@nostr-dev-kit/ndk';
import { useNdk, subscribeOnce, subscribeStream, type NDKEvent } from '@/services/nostr';
import { useAuthStore } from '@/stores/authStore';
import type { Group, GroupMembership, AdminPermission } from '@/types/groups';
import { GROUP_METADATA_KIND, GROUP_ADMINS_KIND, GROUP_MEMBERS_KIND } from '@/types/groups';
import { verifyFresh } from '@/services/nostr/verifyFresh';
import { extractOwnerPrefix, TRANSFER_TAG } from './ownership';
import {
  authoritativeMembers,
  parseAdminEntries,
  parseMemberPubkeys,
  resolveTrustedWriters,
  type AdminEntry,
  type PastEra,
} from './trustedWriters';

const toPair = (entry: AdminEntry) => [entry.pubkey, entry.permissions] as const;

/** Events kept unchecked per group, newest arrivals kept. */
const MAX_PENDING_PER_GROUP = 200;
/** How soon a group may be asked for by id again. */
const REFETCH_AFTER_MS = 30_000;

function signatureHolds(event: NDKEvent): boolean {
  return (
    !!event.sig &&
    verifyFresh({
      id: event.id,
      pubkey: event.pubkey,
      created_at: event.created_at ?? 0,
      kind: event.kind ?? 0,
      tags: event.tags,
      content: event.content,
      sig: event.sig,
    })
  );
}

/**
 * Whose events could change resolveTrustedWriters' answer, given what is
 * already verified: kind:39000 from the creator or someone a verified kind:39000
 * hands the group to; kind:39001 from the current owner; kind:39002 from the
 * owner or an admin who may manage members; and, dated within their era, the
 * same from each previous owner. Nobody else's are worth checking.
 */
function authorsWhoCount(groupId: string, verified: NDKEvent[], writers: ReturnType<typeof resolveTrustedWriters>) {
  const prefix = extractOwnerPrefix(groupId) ?? '';
  const successors = new Set(
    verified.filter((e) => e.kind === GROUP_METADATA_KIND).flatMap((e) => e.tags.filter((t) => t[0] === TRANSFER_TAG).map((t) => t[1])),
  );
  return (e: NDKEvent) => {
    if (e.kind === GROUP_METADATA_KIND) return e.pubkey.startsWith(prefix) || successors.has(e.pubkey);
    if (writers.status !== 'resolved') return false;
    // A previous owner's era still counts until the new owner writes a list.
    const ofPastEra = (has: (era: PastEra) => boolean) =>
      writers.pastEras.some((era) => has(era) && (e.created_at ?? 0) <= era.until);
    if (e.kind === GROUP_ADMINS_KIND) return e.pubkey === writers.owner || ofPastEra((era) => era.owner === e.pubkey);
    if (e.kind === GROUP_MEMBERS_KIND) {
      return writers.memberWriters.has(e.pubkey) || ofPastEra((era) => era.memberWriters.has(e.pubkey));
    }
    return false;
  };
}

const GROUP_KINDS: number[] = [GROUP_METADATA_KIND, GROUP_ADMINS_KIND, GROUP_MEMBERS_KIND];

/** Parse group metadata from kind:39000 event */
function parseGroupEvent(event: NDKEvent): Group | null {
  const tags = event.tags;

  // Required: d-tag identifier
  const dTag = tags.find((t) => t[0] === 'd');
  if (!dTag?.[1]) return null;

  // Name from 'name' tag
  const nameTag = tags.find((t) => t[0] === 'name');
  const name = nameTag?.[1] || dTag[1];

  // Description
  const descTag = tags.find((t) => t[0] === 'about' || t[0] === 'description');
  const description = descTag?.[1] || event.content || undefined;

  // Picture
  const pictureTag = tags.find((t) => t[0] === 'picture');
  const picture = pictureTag?.[1];

  // Public/private
  const publicTag = tags.find((t) => t[0] === 'public');
  const privateTag = tags.find((t) => t[0] === 'private');
  const isPublic = publicTag !== undefined || privateTag === undefined;

  // Open/closed
  const openTag = tags.find((t) => t[0] === 'open');
  const closedTag = tags.find((t) => t[0] === 'closed');
  const isOpen = openTag !== undefined || closedTag === undefined;

  // Relay
  const relayTag = tags.find((t) => t[0] === 'relay');
  const relay = relayTag?.[1] || '';

  return {
    id: event.id,
    pubkey: event.pubkey,
    identifier: dTag[1],
    name,
    description,
    picture,
    isPublic,
    isOpen,
    relay,
    createdAt: event.created_at || Math.floor(Date.now() / 1000),
  };
}

interface UseGroupsOptions {
  /** Auto-subscribe on mount */
  autoSubscribe?: boolean;
}

interface UseGroupsReturn {
  groups: GroupMembership[];
  isLoading: boolean;
  error: string | null;
  refresh: () => void;
}

/**
 * Hook for listing user's groups
 * Returns groups where user is a member or admin
 */
export function useGroups(options: UseGroupsOptions = {}): UseGroupsReturn {
  const { autoSubscribe = true } = options;
  const { subscribe, service, isConnected } = useNdk();
  const { pubkey, isAuthenticated } = useAuthStore();

  const [groups, setGroups] = useState<GroupMembership[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const subscriptionRef = useRef<{ unsubscribe: () => void } | null>(null);
  
  // Store raw data for processing
  const groupMetadataRef = useRef<Map<string, Group>>(new Map());
  const memberListsRef = useRef<Map<string, Set<string>>>(new Map());
  const adminListsRef = useRef<Map<string, Map<string, AdminPermission[]>>>(new Map());
  // Per group: signature-checked events by id, from which the current owner,
  // admins and members are resolved, and events not yet checked because their
  // author does not count (yet). See recordTrustEvent.
  const trustEventsRef = useRef<Map<string, Map<string, NDKEvent>>>(new Map());
  const pendingEventsRef = useRef<Map<string, Map<string, NDKEvent>>>(new Map());
  // When each group was last asked for by id. See fetchGroupMetadata.
  const fetchedAtRef = useRef<Map<string, number>>(new Map());
  const ownersRef = useRef<Map<string, string>>(new Map());
  // Groups the user is in now, for handlers that run between renders.
  const joinedRef = useRef<Set<string>>(new Set());

  const processGroups = useCallback(() => {
    if (!pubkey) return;

    const memberships: GroupMembership[] = [];

    // Process each group the user is part of
    for (const [groupId, group] of groupMetadataRef.current) {
      const memberList = memberListsRef.current.get(groupId);
      const adminList = adminListsRef.current.get(groupId);
      const owner = ownersRef.current.get(groupId);

      const isMember = memberList?.has(pubkey) || false;
      const isAdmin = adminList?.has(pubkey) || false;
      const permissions = adminList?.get(pubkey) || [];

      // Only include if user is member or admin
      if (isMember || isAdmin) {
        memberships.push({
          group,
          isMember,
          isAdmin,
          permissions,
          // The owner counts even when their own list leaves them out.
          adminPubkeys: [...new Set([...(owner ? [owner] : []), ...(adminList?.keys() ?? [])])],
        });
      }
    }

    // Sort by name
    memberships.sort((a, b) => a.group.name.localeCompare(b.group.name));

    joinedRef.current = new Set(memberships.map((m) => m.group.identifier));
    setGroups(memberships);
  }, [pubkey]);

  /**
   * Take in a group event that bears on who the admins and members are.
   *
   * Threads looks for private-thread keys from these admins, so where the group
   * id names its creator, trustedWriters.ts decides: it follows ownership
   * transfers, reads only the current owner's newest admin list, and takes the
   * newest member list signed by that owner or an admin they let manage members.
   * Signatures are checked here because NDK checks only a sample.
   * A legacy group has no owner to check against; its lists are merged.
   */
  const recordTrustEvent = useCallback((groupId: string, event: NDKEvent) => {
    if (!extractOwnerPrefix(groupId)) {
      if (event.kind === GROUP_ADMINS_KIND) {
        const lists = adminListsRef.current;
        lists.set(groupId, new Map([...(lists.get(groupId) ?? []), ...parseAdminEntries(event).map(toPair)]));
      } else if (event.kind === GROUP_MEMBERS_KIND) {
        const lists = memberListsRef.current;
        lists.set(groupId, new Set([...(lists.get(groupId) ?? []), ...parseMemberPubkeys(event)]));
      }
      return;
    }

    // A relay may answer with an event for another group.
    if (event.tags.find((t) => t[0] === 'd')?.[1] !== groupId) return;
    const verified = trustEventsRef.current.get(groupId) ?? new Map<string, NDKEvent>();
    const pending = pendingEventsRef.current.get(groupId) ?? new Map<string, NDKEvent>();
    trustEventsRef.current.set(groupId, verified);
    pendingEventsRef.current.set(groupId, pending);
    if (verified.has(event.id)) return;

    // Anyone can publish any number of events for a group, so their signatures
    // are checked only once their author could count: checking each one costs
    // the main thread about 3.5ms. The rest wait, capped, in case the owner later
    // names their author (a transfer, or a new admin).
    pending.delete(event.id);
    pending.set(event.id, event);
    if (pending.size > MAX_PENDING_PER_GROUP) pending.delete(pending.keys().next().value!);

    let writers = resolveTrustedWriters(groupId, [...verified.values()]);
    for (let changed = true; changed; ) {
      changed = false;
      const counts = authorsWhoCount(groupId, [...verified.values()], writers);
      for (const [id, candidate] of pending) {
        if (!counts(candidate)) continue;
        pending.delete(id);
        if (!signatureHolds(candidate)) continue;
        verified.set(id, candidate);
        changed = true;
      }
      if (changed) writers = resolveTrustedWriters(groupId, [...verified.values()]);
    }

    // Not resolvable until the creator's kind:39000 arrives.
    if (writers.status !== 'resolved') return;
    ownersRef.current.set(groupId, writers.owner);
    adminListsRef.current.set(groupId, new Map(writers.admins.map(toPair)));
    memberListsRef.current.set(groupId, new Set(authoritativeMembers(writers, [...verified.values()])));
  }, []);

  /** An event that came back from asking for a group by its id. */
  const onGroupEvent = useCallback((groupId: string, event: NDKEvent) => {
    recordTrustEvent(groupId, event);

    // Author filter: for pubkey-aware identifiers, accept kind:39000 only from
    // the group's owner. Without this, anyone can publish a kind:39000 with a
    // matching d-tag and spoof the group's name, description, and picture in
    // the sidebar. Legacy identifiers (no embedded prefix) are accepted
    // unconditionally because there is no anchor to verify. Same check as
    // GroupBrowser.
    const ownerPrefix = extractOwnerPrefix(groupId);
    if (event.kind === GROUP_METADATA_KIND && (!ownerPrefix || event.pubkey.startsWith(ownerPrefix))) {
      const group = parseGroupEvent(event);
      if (group) groupMetadataRef.current.set(groupId, group);
    }
    processGroups();
  }, [processGroups, recordTrustEvent]);

  // Fetch a group's events by identifier
  const fetchGroupMetadata = useCallback((groupId: string) => {
    if (!subscribe || !isConnected) return;
    // Once per group per half minute. Asking again catches someone made an admin
    // since, but a stream event per invented id must not each start a query.
    const now = Date.now();
    if (now - (fetchedAtRef.current.get(groupId) ?? -Infinity) < REFETCH_AFTER_MS) return;
    fetchedAtRef.current.set(groupId, now);

    // With an owner in the id, ask for everyone's copy of the metadata and both
    // lists. `limit: 1` would return only the newest copy, hiding the creator's
    // behind a successor's (or a stranger's). The lists are asked for by id
    // because the stream below returns only lists that name the user: a plain
    // member would never learn who the admins are, so never look for a
    // private-thread key an admin sent them, and would miss a newer member list
    // that drops them.
    // Not for legacy groups: anyone can sign a list for one, so asking by id
    // would let a stranger in.
    const filter: NDKFilter = extractOwnerPrefix(groupId)
      ? { kinds: GROUP_KINDS, '#d': [groupId] }
      : { kinds: [GROUP_METADATA_KIND as number], '#d': [groupId], limit: 1 };

    // Handlers must be registered AS PART OF subscribing, not attached
    // afterwards. NDK auto-starts inside subscribe(), and this is a one-shot
    // closeOnEose query with limit:1 against an event already in relay storage
    // -- about the fastest a reply can arrive, and therefore the case most
    // likely to be delivered before a late .on() exists.
    //
    // This is why groups vanished on reload. The member list (kind:39002)
    // arrived fine on the long-lived subscription, but processGroups iterates
    // groupMetadataRef, so a group with no metadata is dropped: the membership
    // was known and discarded for want of a name. Create appeared to work
    // because the publish genuinely did.
    // Pin to own relays: kind:39000 lives on the group's relay, which is
    // always in our configured set. Without this, NDK routes to
    // explicitRelayUrls by default (no authors in filter), which happens to
    // be the same relay today but is not guaranteed. See relayRouting.ts.
    subscribeOnce(subscribe, [filter], {
      onEvent: (event: NDKEvent) => onGroupEvent(groupId, event),
    }, { relaySet: service?.getOwnRelaySet() });
  }, [subscribe, service, isConnected, onGroupEvent]);

  const startSubscription = useCallback(() => {
    if (!subscribe || !isConnected || !pubkey) {
      setIsLoading(false);
      return;
    }

    // Clean up existing subscription
    subscriptionRef.current?.unsubscribe();
    groupMetadataRef.current.clear();
    memberListsRef.current.clear();
    adminListsRef.current.clear();
    trustEventsRef.current.clear();
    pendingEventsRef.current.clear();
    fetchedAtRef.current.clear();
    ownersRef.current.clear();
    joinedRef.current.clear();

    setIsLoading(true);
    setError(null);

    // Subscribe to groups where user is tagged as member or admin
    const filters: NDKFilter[] = [
      // Member lists that include user
      {
        kinds: [GROUP_MEMBERS_KIND as number],
        '#p': [pubkey],
      },
      // Admin lists that include user
      {
        kinds: [GROUP_ADMINS_KIND as number],
        '#p': [pubkey],
      },
    ];

    try {
      // HISTORICAL content on a long-lived subscription. kind:39001 and
      // kind:39002 are written once when a group is created and never again, so
      // the relay's opening burst IS the entire payload -- nothing follows to
      // recover a missed one.
      //
      // This was previously attach-then-start, on the reasoning that
      // closeOnEose:false made it safe. It did not. The membership events were
      // dropped before the handler existed, and since fetchGroupMetadata is
      // only ever called from inside this handler, the metadata query never ran
      // either -- so fixing that query while this one still lost its events
      // produced no observable change at all.
      // Pin to own relays: NIP-29 membership lists live on the group's relay.
      const subscription = subscribeStream(subscribe, filters, {
        onEvent: (event: NDKEvent) => {
        const dTag = event.tags.find((t) => t[0] === 'd')?.[1];
        if (!dTag) return;

        // Anyone can publish a list naming this user. recordTrustEvent decides
        // whether its author may; until the group's own events are here it
        // cannot say yes, so ask for them.
        recordTrustEvent(dTag, event);

        // Also when the group is known but the user is not in it: whoever signed
        // this list may have become an admin since the group was last fetched.
        if (!joinedRef.current.has(dTag)) fetchGroupMetadata(dTag);

        processGroups();
        },
        onEose: () => {
          setIsLoading(false);
        },
      }, { closeOnEose: false, relaySet: service?.getOwnRelaySet() });

      subscriptionRef.current = {
        unsubscribe: () => subscription.stop(),
      };
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch groups');
      setIsLoading(false);
    }
  }, [subscribe, service, isConnected, pubkey, processGroups, recordTrustEvent, fetchGroupMetadata]);

  // Auto-subscribe on mount - use startSubscription directly but include it in deps
  // The subscription is idempotent (cleans up previous before starting new)
  useEffect(() => {
    if (!autoSubscribe || !isAuthenticated || !isConnected) {
      return;
    }

    const timeoutId = setTimeout(() => {
      startSubscription();
    }, 0);

    return () => {
      clearTimeout(timeoutId);
      subscriptionRef.current?.unsubscribe();
    };
    // startSubscription is stable enough - only changes when subscribe/isConnected/pubkey change
    // which are already conditions we want to re-subscribe on
  }, [autoSubscribe, isAuthenticated, isConnected, startSubscription]);

  // Stay subscribed by id to the groups the user is in. The stream above carries
  // only lists that name the user, so without this an admin removed while the
  // page is open stays trusted, and a removed member stays in, until a reload.
  // Only joined groups: strangers can name any number of groups at a user, and
  // each must not cost an open subscription.
  const liveIdsKey = groups
    .map((g) => g.group.identifier)
    .filter((groupId) => extractOwnerPrefix(groupId))
    .sort()
    .join(',');
  useEffect(() => {
    if (!autoSubscribe || !isAuthenticated || !subscribe || !isConnected || !liveIdsKey) return;
    const ids = new Set(liveIdsKey.split(','));
    const sub = subscribeStream(subscribe, [{ kinds: GROUP_KINDS, '#d': [...ids] }], {
      onEvent: (event: NDKEvent) => {
        const groupId = event.tags.find((t) => t[0] === 'd')?.[1];
        if (groupId && ids.has(groupId)) onGroupEvent(groupId, event);
      },
    }, { closeOnEose: false, relaySet: service?.getOwnRelaySet() });
    return () => sub.stop();
  }, [autoSubscribe, isAuthenticated, subscribe, isConnected, service, liveIdsKey, onGroupEvent]);

  return {
    groups,
    isLoading,
    error,
    refresh: startSubscription,
  };
}
