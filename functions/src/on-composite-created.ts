/* eslint-disable */

import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { Firestore } from "firebase-admin/firestore";

/**
 * Firestore trigger that runs when a new composite is created.
 * Fans out the composite to all subscribers' feeds.
 */
const onCompositeCreated  = (db: Firestore) => functions.firestore
    .document("composites/{compositeId}")
    .onCreate(async (snap, context) => {
        const composite = snap.data();
        const artistId = composite.artistId;
        const compositeId = context.params.compositeId;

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