/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { clipsWithUrls } from "./clip-urls";
import { Composite } from "./get-stream-url";
import { blocksExplicit, isExplicit } from "./explicit";
import { blockedSet, involvesBlocked } from "./blocking";
import { isVisible } from "./moderation";
import { audienceFor, isPublic } from "./audience";

export type { ClipDetails } from "./clip-urls";

const HISTORY_LIMIT = 100;
// Deleted songs to skip over in the feed before giving up
const MAX_SKIPPED = 5;
// With explicit songs blocked, more of the feed may need skipping
const MAX_SKIPPED_FILTERED = 20;

/** A song with its layers' stream URLs, or null if it no longer exists */
const songFor = async (db: Firestore, compositeId: string, canSee: (data: any) => Promise<boolean>) => {
    const doc = await db.collection("composites").doc(compositeId).get();
    // Hidden (reported or banned) and removed songs are skipped like deleted
    // ones, and so are tapes not (or no longer) shared with this listener
    if (!doc.exists || !isVisible(doc.data()) || !(await canSee(doc.data()))) return null;
    const compositeData = { ...(doc.data() as Composite), id: compositeId };
    const clipData = await clipsWithUrls(db, compositeData.clipIds, (compositeData as any).volumes);
    return { clipData, compositeData };
};

/**
 * The next song in the signed-in user's feed.
 *
 * GET: moves the feed forward (the song becomes "currently playing").
 * GET ?peek=1: returns the song Next would give, without moving anything,
 * so the app can download it ahead of time; the app then calls without
 * peek when Next is tapped.
 */
const getRandomClipUrl = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        const authHeader: string =
            request.headers["x-forwarded-authorization"] as string || "";

        if (!authHeader.startsWith("Bearer ")) {
            response.status(401).send("Unauthorized");
            return;
        }

        let uid: string;
        try {
            uid = (await admin.auth().verifyIdToken(authHeader.split(" ")[1])).uid;
        } catch {
            response.status(401).send("Unauthorized");
            return;
        }

        const peek = request.query.peek === "1";
        // Who this listener may hear (public tapes need no reads)
        const { canSee } = audienceFor(db, uid);

        try {
            const userRef = db.collection("users").doc(uid);
            const feedRef = userRef.collection("feed");
            const topOfFeed = () => feedRef.orderBy("priority", "desc").limit(1).get();

            // Both reads at once
            const [userDoc, feedSnap] = await Promise.all([userRef.get(), topOfFeed()]);
            const userData = userDoc.data() ?? {};
            // -1 = at the newest song (not stepped back). Missing = -1.
            const historyIndex: number = typeof userData.historyIndex === "number" ? userData.historyIndex : -1;
            const history: string[] = userData.history ?? [];

            // Went back earlier: Next walks forward through history first
            if (historyIndex > 0) {
                const compositeId = history[historyIndex - 1];
                const writes = peek ? Promise.resolve() : userRef.update({
                    currentlyPlaying: compositeId,
                    historyIndex: historyIndex - 1,
                });
                const [song] = await Promise.all([songFor(db, compositeId, canSee), writes]);
                if (!song) {
                    response.status(404).send({ error: "Song not found" });
                    return;
                }
                response.status(200).send(song);
                return;
            }

            // The feed: refill it with recent songs if it ran out
            let top = feedSnap;
            if (top.empty) {
                const recent = await db.collection("composites").orderBy("uploadedAt").limit(50).get();
                const batch = db.batch();
                // Discovery only brings in public tapes; followers and group
                // members get the others when they're saved
                recent.docs.filter((composite) => isPublic(composite.data())).forEach((composite) => {
                    batch.set(feedRef.doc(composite.id), {
                        addedAt: admin.firestore.FieldValue.serverTimestamp(),
                        source: "random",
                        compositeId: composite.id,
                        // Below subscription items, which use Date.now()
                        priority: Date.now() - 1000000000,
                    });
                });
                await batch.commit();
                top = await topOfFeed();
            }

            if (top.empty) {
                response.status(404).send({ error: "No songs available" });
                return;
            }

            // Skip songs deleted since they were added to the feed, and
            // explicit songs for listeners who block them (taken out of
            // their feed, so they're skipped only once)
            // ...and tapes by (or with a layer by) someone they blocked
            const blockExplicit = blocksExplicit(userData);
            const blocked = blockedSet(userData);
            const usable = (s: Awaited<ReturnType<typeof songFor>>) =>
                !!s && !(blockExplicit && isExplicit(s.compositeData)) && !involvesBlocked(s.compositeData, blocked);
            const maxSkipped = blockExplicit || blocked.size > 0 ? MAX_SKIPPED_FILTERED : MAX_SKIPPED;
            let feedItem = top.docs[0];
            let song = await songFor(db, feedItem.id, canSee);
            for (let skipped = 0; !usable(song) && skipped < maxSkipped; skipped++) {
                await feedItem.ref.delete();
                const nextTop = await topOfFeed();
                if (nextTop.empty) break;
                feedItem = nextTop.docs[0];
                song = await songFor(db, feedItem.id, canSee);
            }
            if (!song || !usable(song)) {
                response.status(404).send({ error: "No songs available" });
                return;
            }

            if (peek) {
                response.status(200).send(song);
                return;
            }

            // Move forward: the current song goes onto history (newest first)
            const updatedHistory = (userData.currentlyPlaying && historyIndex !== 0
                ? [userData.currentlyPlaying, ...history]
                : history
            ).slice(0, HISTORY_LIMIT);

            // Finish the writes before responding (the function may be paused
            // after it)
            await Promise.all([
                feedItem.ref.delete(),
                userRef.update({
                    currentlyPlaying: feedItem.id,
                    history: updatedHistory,
                    // Back at the newest song
                    historyIndex: -1,
                }),
            ]);
            response.status(200).send(song);
        } catch (error) {
            console.error("Error getting next song:", error);
            response.status(500).send("Internal server error");
        }
    });

export default getRandomClipUrl;
