/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

/**
 * Follow or unfollow an artist.
 * POST ?artistId=<uid>, body { unfollow?: boolean }. Requires Firebase Auth.
 * Returns { following, followerCount }.
 */
const newSubscription = (db: Firestore) => gatewayOnly.https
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

        const artistId = request.query.artistId;
        if (typeof artistId !== "string" || !artistId || artistId.includes("/")) {
            response.status(400).send("artistId is required");
            return;
        }
        if (artistId === uid) {
            response.status(400).send("You can't follow yourself");
            return;
        }
        const unfollow = request.body?.unfollow === true;

        try {
            const userRef = db.collection("users").doc(uid);
            const artistRef = db.collection("users").doc(artistId);
            const subscriptionRef = userRef.collection("subscriptions").doc(artistId);
            const subscriberRef = artistRef.collection("subscribers").doc(uid);

            // In a transaction, so following twice (or unfollowing twice)
            // doesn't throw the counts off
            await db.runTransaction(async (tx) => {
                const [existing, artist] = await Promise.all([tx.get(subscriberRef), tx.get(artistRef)]);
                if (!artist.exists) throw new Error("artist-not-found");

                if (unfollow) {
                    if (!existing.exists) return;
                    tx.delete(subscriptionRef);
                    tx.delete(subscriberRef);
                    tx.update(artistRef, { followerCount: admin.firestore.FieldValue.increment(-1) });
                    tx.update(userRef, { followingCount: admin.firestore.FieldValue.increment(-1) });
                } else {
                    if (existing.exists) return;
                    const subscribedAt = admin.firestore.FieldValue.serverTimestamp();
                    tx.set(subscriptionRef, { subscribedAt });
                    tx.set(subscriberRef, { subscribedAt });
                    tx.update(artistRef, { followerCount: admin.firestore.FieldValue.increment(1) });
                    tx.update(userRef, { followingCount: admin.firestore.FieldValue.increment(1) });
                }
            });

            const count = await artistRef.collection("subscribers").count().get();
            response.status(200).send({ following: !unfollow, followerCount: count.data().count });
        } catch (error: any) {
            if (error?.message === "artist-not-found") {
                response.status(404).send("Artist not found");
                return;
            }
            console.error("Error updating follow:", error);
            response.status(500).send("Internal server error");
        }
    });

export default newSubscription;
