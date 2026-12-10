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
  // The owner's admin-list event in use for each group, to tell newer from older.
  const adminEventsRef = useRef<Map<string, { createdAt: number; id: string }>>(new Map());

  const processGroups = useCallback(() => {
    if (!pubkey) return;

    const memberships: GroupMembership[] = [];

    // Process each group the user is part of
    for (const [groupId, group] of groupMetadataRef.current) {
      const memberList = memberListsRef.current.get(groupId);
      const adminList = adminListsRef.current.get(groupId);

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
          adminPubkeys: adminList ? Array.from(adminList.keys()) : [],
        });
      }
    }

    // Sort by name
    memberships.sort((a, b) => a.group.name.localeCompare(b.group.name));

    setGroups(memberships);
  }, [pubkey]);

  /**
   * Take in a kind:39001. Threads looks for private-thread keys from these
   * admins, so where the group id names its owner, only the owner's newest
   * list counts and its signature is checked here (NDK checks only a sample).
   * A legacy group has no owner to check against; its lists are merged.
   */
  const recordAdminList = useCallback((groupId: string, event: NDKEvent) => {
    const ownerPrefix = extractOwnerPrefix(groupId);
    const entries = event.tags
      .filter((t) => t[0] === 'p' && t[1])
      .map((t) => [t[1], t.slice(2) as AdminPermission[]] as const);

    if (!ownerPrefix) {
      adminListsRef.current.set(groupId, new Map([...(adminListsRef.current.get(groupId) ?? []), ...entries]));
      return;
    }

    if (!event.pubkey.startsWith(ownerPrefix)) return;
    // A relay may answer with the owner's list for another of their groups.
    if (event.tags.find((t) => t[0] === 'd')?.[1] !== groupId) return;
    const createdAt = event.created_at ?? 0;
    const held = adminEventsRef.current.get(groupId);
    // Same tiebreak as trustedWriters.ts, so both agree on who is an admin.
    if (held && (createdAt < held.createdAt || (createdAt === held.createdAt && event.id <= held.id))) return;
    if (
      !event.sig ||
      !verifyFresh({
        id: event.id,
        pubkey: event.pubkey,
        created_at: createdAt,
        kind: event.kind ?? 0,
        tags: event.tags,
        content: event.content,
        sig: event.sig,
      })
    ) return;
    adminEventsRef.current.set(groupId, { createdAt, id: event.id });
    adminListsRef.current.set(groupId, new Map(entries));
  }, []);

  // Fetch group metadata by identifier
  const fetchGroupMetadata = useCallback((groupId: string) => {
    if (!subscribe || !isConnected) return;

    const filter: NDKFilter = {
      kinds: [GROUP_METADATA_KIND as number],
      '#d': [groupId],
      limit: 1,
    };
    const filters = [filter];

    // The admin list too. The stream below returns only lists that name the
    // user, so without this a plain member never learns who the admins are, and
    // never looks for a private-thread key an admin sent them. Not for legacy
    // groups: anyone can sign a list for one, so asking by id would let a
    // stranger in.
    if (extractOwnerPrefix(groupId)) {
      filters.push({ kinds: [GROUP_ADMINS_KIND as number], '#d': [groupId] });
    }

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
    subscribeOnce(subscribe, filters, {
      onEvent: (event: NDKEvent) => {
        if (event.kind === GROUP_ADMINS_KIND) {
          recordAdminList(groupId, event);
          processGroups();
          return;
        }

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
  }, [subscribe, service, isConnected, processGroups, recordAdminList]);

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
    adminEventsRef.current.clear();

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
        if (ownerPrefix && !event.pubkey.startsWith(ownerPrefix)) return;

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
          recordAdminList(dTag, event);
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
  }, [subscribe, service, isConnected, pubkey, processGroups, recordAdminList, fetchGroupMetadata]);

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
