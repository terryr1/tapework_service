/* eslint-disable */

import { onDocumentCreated } from "firebase-functions/v2/firestore";
import * as admin from "firebase-admin";
import { Firestore } from "firebase-admin/firestore";
import { DATABASE } from "./env";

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

        // Get all subscribers from the artist's subscribers subcollection
        const subscribersSnap = await db.collection("users")
            .doc(artistId)
            .collection("subscribers")
            .get();

        if (subscribersSnap.empty) {
            console.log("Artist has no subscribers, skipping fan-out");
            return;
        }

        console.log(`Fanning out to ${subscribersSnap.size} subscribers`);

        // Add to each subscriber's feed in batches
        const chunkSize = 500; // Firestore batch write limit
        let totalWritten = 0;

        // Process in chunks
        const subscriberDocs = subscribersSnap.docs;

        for (let i = 0; i < subscriberDocs.length; i += chunkSize) {
            const chunk = subscriberDocs.slice(i, i + chunkSize);
            const batch = db.batch();

            chunk.forEach(subscriberDoc => {
                const subscriberId = subscriberDoc.id; // The user ID is the doc ID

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

            console.log(`Written ${totalWritten}/${subscribersSnap.size} feed items`);
        }

        console.log(`Fan-out complete for composite ${compositeId}`);
    });

export default onCompositeCreated;