/* eslint-disable */

import { Firestore } from "firebase-admin/firestore";

/**
 * Explicit audio. Creators mark a recording explicit when they save it
 * (like Spotify's E), and a song is explicit if any of its layers is: a
 * layer recorded over an explicit song plays that song too.
 *
 * Listeners who turn on "Block explicit content" (users/<uid>.blockExplicit)
 * don't get explicit songs in their feed, artist pages, Liked or search.
 * Explicit images are never allowed, whatever the setting (see
 * moderate-image.ts).
 */

export const isExplicit = (data: { explicit?: unknown } | undefined | null) => data?.explicit === true;

/** Whether this user has turned on "Block explicit content" */
export const blocksExplicit = (userData: { blockExplicit?: unknown } | undefined | null) =>
    userData?.blockExplicit === true;

/** Reads the user's setting; false if they have no user doc yet */
export const userBlocksExplicit = async (db: Firestore, uid: string) =>
    blocksExplicit((await db.collection("users").doc(uid).get()).data());

/** Whether any of these layers (clip ids) is explicit */
export const anyLayerExplicit = async (db: Firestore, clipIds: string[]) => {
    const ids = clipIds.filter((id) => id && !id.includes("/"));
    if (ids.length === 0) return false;
    const docs = await db.getAll(...ids.map((id) => db.collection("clips").doc(id)));
    return docs.some((doc) => isExplicit(doc.data()));
};
