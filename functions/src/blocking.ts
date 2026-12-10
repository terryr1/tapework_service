/* eslint-disable */

import { Firestore } from "firebase-admin/firestore";

/**
 * Blocking. users/<uid>.blockedArtists lists the people this user blocked.
 * Their tapes stop showing to the blocker: in the feed, on artist pages,
 * in Liked and in search, and so do tapes with a layer of theirs in them.
 * Blocking is one way and silent: the blocked person isn't told and still
 * sees everything.
 */

// Enough for anyone; keeps the user doc small
export const MAX_BLOCKED = 1000;

/** The people this user blocked */
export const blockedSet = (userData: { blockedArtists?: unknown } | undefined | null) =>
    new Set(Array.isArray(userData?.blockedArtists) ? (userData!.blockedArtists as unknown[]).filter((x): x is string => typeof x === "string") : []);

export const userBlockedSet = async (db: Firestore, uid: string) =>
    blockedSet((await db.collection("users").doc(uid).get()).data());

/**
 * Whether a tape involves someone blocked: its artist, or (for tapes made
 * after blocking was added, which list their layers' artists) any layer.
 */
export const involvesBlocked = (
    data: { artistId?: unknown; layerArtistIds?: unknown } | undefined | null,
    blocked: Set<string>,
) => {
    if (!data || blocked.size === 0) return false;
    if (typeof data.artistId === "string" && blocked.has(data.artistId)) return true;
    return Array.isArray(data.layerArtistIds) && data.layerArtistIds.some((id) => typeof id === "string" && blocked.has(id));
};
