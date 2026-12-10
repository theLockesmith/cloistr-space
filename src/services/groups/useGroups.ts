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
import { extractOwnerPrefix } from './ownership';
import { parseAdminEntries, resolveTrustedWriters, type AdminEntry } from './trustedWriters';

const toPair = (entry: AdminEntry) => [entry.pubkey, entry.permissions] as const;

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
  // Signature-checked kind:39000 and kind:39001 events by group and event id,
  // from which the current owner and their admin list are resolved.
  const trustEventsRef = useRef<Map<string, Map<string, NDKEvent>>>(new Map());
  const ownersRef = useRef<Map<string, string>>(new Map());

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

    setGroups(memberships);
  }, [pubkey]);

  /**
   * Take in a kind:39000 or kind:39001 that bears on who the admins are.
   *
   * Threads looks for private-thread keys from these admins, so where the group
   * id names its creator, trustedWriters.ts decides: it follows ownership
   * transfers and reads only the current owner's newest list. Signatures are
   * checked here because NDK checks only a sample.
   * A legacy group has no owner to check against; its lists are merged.
   */
  const recordTrustEvent = useCallback((groupId: string, event: NDKEvent) => {
    if (!extractOwnerPrefix(groupId)) {
      if (event.kind !== GROUP_ADMINS_KIND) return;
      const lists = adminListsRef.current;
      lists.set(groupId, new Map([...(lists.get(groupId) ?? []), ...parseAdminEntries(event).map(toPair)]));
      return;
    }

    const known = trustEventsRef.current.get(groupId) ?? new Map<string, NDKEvent>();
    if (known.has(event.id)) return;
    // A relay may answer with an event for another group.
    if (event.tags.find((t) => t[0] === 'd')?.[1] !== groupId) return;
    if (
      !event.sig ||
      !verifyFresh({
        id: event.id,
        pubkey: event.pubkey,
        created_at: event.created_at ?? 0,
        kind: event.kind ?? 0,
        tags: event.tags,
        content: event.content,
        sig: event.sig,
      })
    ) return;
    known.set(event.id, event);
    trustEventsRef.current.set(groupId, known);

    const writers = resolveTrustedWriters(groupId, [...known.values()]);
    if (writers.status === 'resolved') {
      ownersRef.current.set(groupId, writers.owner);
      adminListsRef.current.set(groupId, new Map(writers.admins.map(toPair)));
    } else if (!adminListsRef.current.has(groupId)) {
      // Not resolvable until the creator's kind:39000 arrives. Listing the
      // group here is what makes the stream below go and fetch it.
      adminListsRef.current.set(groupId, new Map());
    }
  }, []);

  // Fetch group metadata by identifier
  const fetchGroupMetadata = useCallback((groupId: string) => {
    if (!subscribe || !isConnected) return;

    // With an owner in the id, ask for everyone's copy of the metadata and the
    // admin list. `limit: 1` would return only the newest copy, hiding the
    // creator's behind a successor's (or a stranger's). The admin list is asked
    // for by id because the stream below returns only lists that name the user,
    // so a plain member never learned who the admins are, and never looked for
    // a private-thread key an admin sent them.
    // Not for legacy groups: anyone can sign a list for one, so asking by id
    // would let a stranger in.
    const filter: NDKFilter = extractOwnerPrefix(groupId)
      ? { kinds: [GROUP_METADATA_KIND as number, GROUP_ADMINS_KIND as number], '#d': [groupId] }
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
      onEvent: (event: NDKEvent) => {
        recordTrustEvent(groupId, event);
        processGroups();
        if (event.kind === GROUP_ADMINS_KIND) return;

        const group = parseGroupEvent(event);
        if (!group) return;

        // Author filter: for pubkey-aware identifiers, accept kind:39000
        // only from the group's owner. Without this, anyone can publish a
        // kind:39000 with a matching d-tag and spoof the group's name,
        // description, and picture in the sidebar. Legacy identifiers (no
        // embedded prefix) are accepted unconditionally because there is
        // no anchor to verify. Same check as GroupBrowser and the
        // membership subscription above.
        const ownerPrefix = extractOwnerPrefix(groupId);
        if (ownerPrefix && !event.pubkey.startsWith(ownerPrefix)) return;

        groupMetadataRef.current.set(groupId, group);
        processGroups();
      },
    }, { relaySet: service?.getOwnRelaySet() });
  }, [subscribe, service, isConnected, processGroups, recordTrustEvent]);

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
    ownersRef.current.clear();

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

        // Author filter: for pubkey-aware identifiers, accept events only
        // from the group owner. Without this, anyone can publish a
        // kind:39002 tagging a victim and the group appears in their
        // sidebar. Legacy identifiers (no embedded pubkey prefix) are
        // accepted unconditionally because there is no anchor to verify.
        //
        // This is a lighter check than the full trustedWriters resolution
        // used in useGroupMembers/useGroupAdmin. The sidebar is display-
        // only (no write amplification), so owner-only filtering is
        // sufficient: it catches the injection attack, and the workspace
        // components re-resolve with full trust chains when clicked.
        const ownerPrefix = extractOwnerPrefix(dTag);
        // Admin lists are exempt: recordTrustEvent applies the full check, which
        // must see a successor's list too.
        if (event.kind !== GROUP_ADMINS_KIND && ownerPrefix && !event.pubkey.startsWith(ownerPrefix)) return;

        if (event.kind === GROUP_MEMBERS_KIND) {
          // Track member lists
          if (!memberListsRef.current.has(dTag)) {
            memberListsRef.current.set(dTag, new Set());
          }
          // Add all members
          event.tags
            .filter((t) => t[0] === 'p')
            .forEach((t) => memberListsRef.current.get(dTag)?.add(t[1]));
        } else if (event.kind === GROUP_ADMINS_KIND) {
          recordTrustEvent(dTag, event);
        }

        // Now fetch group metadata for any new groups
        const groupIds = new Set([
          ...memberListsRef.current.keys(),
          ...adminListsRef.current.keys(),
        ]);

        // Fetch metadata for groups we don't have yet
        for (const gid of groupIds) {
          if (!groupMetadataRef.current.has(gid)) {
            fetchGroupMetadata(gid);
          }
        }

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

  return {
    groups,
    isLoading,
    error,
    refresh: startSubscription,
  };
}
