/* eslint-disable */

import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { Firestore } from "firebase-admin/firestore";

const storage = new Storage();
import { BUCKET as bucketName } from "./env";

// Signing a URL is a round trip to Google's signing service (~100-300ms),
// and every song request used to sign one per layer. Signed URLs are now
// reused: kept on the clip's document (shared by every server instance)
// and in memory, and only re-signed when close to expiring.
const URL_LIFETIME_MS = 6 * 24 * 60 * 60 * 1000; // v4 URLs last at most 7 days
const RESIGN_WHEN_LEFT_MS = 24 * 60 * 60 * 1000; // re-sign with < 1 day left

type CachedUrl = { url: string; expiresAt: number };
const memoryCache = new Map<string, CachedUrl>();

const isFresh = (cached: CachedUrl | undefined, now: number): cached is CachedUrl =>
    !!cached && typeof cached.url === "string" && cached.expiresAt - now > RESIGN_WHEN_LEFT_MS;

export type ClipDetails = {
    id: string;
    artistId: string;
    artistName: string;
    duration: number;
    likes: number;
    path: string;
    plays: number;
    randomKey: number;
    reported: boolean;
    title: string;
    uploadedAt: string;
    // This layer's volume in the song's mix, 0..1
    volume: number;
    streamUrl: string;
};

/** A read URL for a clip's audio, reusing a still-valid one when possible */
const streamUrlFor = async (doc: FirebaseFirestore.QueryDocumentSnapshot, now: number): Promise<string> => {
    const path = doc.data().path as string;

    const inMemory = memoryCache.get(path);
    if (isFresh(inMemory, now)) return inMemory.url;

    const stored = doc.data().signedStream as CachedUrl | undefined;
    if (isFresh(stored, now)) {
        memoryCache.set(path, stored);
        return stored.url;
    }

    const expiresAt = now + URL_LIFETIME_MS;
    const [url] = await storage.bucket(bucketName).file(path).getSignedUrl({
        version: "v4",
        action: "read",
        expires: expiresAt,
    });
    const fresh = { url, expiresAt };
    memoryCache.set(path, fresh);
    // Save it for the next request (any instance). Awaited by the caller
    // with the rest, so it finishes before the function's CPU is paused.
    await doc.ref.update({ signedStream: fresh }).catch((error) =>
        console.error("Could not save signed URL", error)
    );
    return url;
};

/**
 * A song's layers with stream URLs, newest layer first (the order the app
 * expects). `clipIds` is the composite's clipIds (at most 30, Firestore's
 * limit for an 'in' query).
 */
export const clipsWithUrls = async (
    db: Firestore,
    clipIds: string[],
    // The song's mix: clipId -> volume 0..1 (missing = full volume)
    volumes?: Record<string, number>,
): Promise<ClipDetails[]> => {
    if (!clipIds?.length) return [];

    const snapshot = await db
        .collection("clips")
        .where(admin.firestore.FieldPath.documentId(), "in", clipIds)
        .get();

    const now = Date.now();
    const clips = await Promise.all(
        snapshot.docs.map(async (doc) => {
            const data = doc.data();
            return {
                id: doc.id,
                artistId: data.artistId,
                artistName: data.artistName,
                duration: data.duration,
                likes: data.likes,
                path: data.path,
                plays: data.plays,
                randomKey: data.randomKey,
                reported: data.reported,
                title: data.title,
                uploadedAt: data.uploadedAt,
                volume: typeof volumes?.[doc.id] === "number" ? Math.min(Math.max(volumes[doc.id], 0), 1) : 1,
                streamUrl: await streamUrlFor(doc, now),
            };
        })
    );

    clips.sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : a.uploadedAt > b.uploadedAt ? -1 : 0));
    return clips;
};
