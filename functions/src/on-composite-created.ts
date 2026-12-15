/* eslint-disable */

import { onDocumentCreated } from "firebase-functions/v2/firestore";
import * as admin from "firebase-admin";
import { Firestore } from "firebase-admin/firestore";
import { DATABASE } from "./env";
import { groupRef, visibilityOf } from "./audience";

/**
 * Firestore trigger that runs when a new composite is created.
 * Fans out the composite to all subscribers' feeds.
 *
 * (It used to watch the project's "(default)" database, which doesn't
 * exist: the app's data is in "tapework". So until now new tapes never
 * reached followers' feeds.)
 */
const onCompositeCreated = (db: Firestore) => onDocumentCreated(
    { document: "composites/{compositeId}", database: DATABASE },
    async (event) => {
        const composite = event.data?.data();
        if (!composite) return;
        const artistId = composite.artistId;
        const compositeId = event.params.compositeId;

        console.log(`New composite created: ${compositeId} by artist: ${artistId}`);

        // Who gets it in their feed: followers for public and followers-only
        // tapes, the group's members for a group tape, no one for a private
        // one (see audience.ts)
        const visibility = visibilityOf(composite);
        let recipientIds: string[];
        if (visibility === "private") {
            recipientIds = [];
        } else if (visibility === "group") {
            const group = typeof composite.groupId === "string" && composite.groupId
                ? await groupRef(db, artistId, composite.groupId).get()
                : null;
            recipientIds = ((group?.get("memberIds") as string[] | undefined) ?? []).filter((id) => id !== artistId);
        } else {
            const subscribersSnap = await db.collection("users").doc(artistId).collection("subscribers").get();
            recipientIds = subscribersSnap.docs.map((d) => d.id); // The user ID is the doc ID
        }

        if (recipientIds.length === 0) {
            console.log(`No one to send ${visibility} tape to, skipping fan-out`);
            return;
        }

        console.log(`Fanning out ${visibility} tape to ${recipientIds.length} feeds`);

        // Add to each feed in batches
        const chunkSize = 500; // Firestore batch write limit
        let totalWritten = 0;

        for (let i = 0; i < recipientIds.length; i += chunkSize) {
            const chunk = recipientIds.slice(i, i + chunkSize);
            const batch = db.batch();

            chunk.forEach(subscriberId => {

                const feedItemRef = db
                    .collection("users")
                    .doc(subscriberId)
                    .collection("feed")
                    .doc(compositeId);

                batch.set(feedItemRef, {
                    addedAt: admin.firestore.FieldValue.serverTimestamp(),
                    source: 'subscription',
                    priority: Date.now(), // Higher = newer = plays first
                    artistId: artistId,
                    compositeId: compositeId
                });
            });

            await batch.commit();
            totalWritten += chunk.length;

            console.log(`Written ${totalWritten}/${recipientIds.length} feed items`);
        }

        console.log(`Fan-out complete for composite ${compositeId}`);
    });

export default onCompositeCreated;