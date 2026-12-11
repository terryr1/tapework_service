/* eslint-disable */

import { gatewayOnly, gatewayOnlyWith } from "./gateway-only";
import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { Request, Response } from "express";
import { FieldValue, Firestore } from "firebase-admin/firestore";
import { BUCKET } from "./env";
import { MAX_BLOCKED } from "./blocking";

const storage = new Storage();

/** The signed-in user's uid, or null (and a 401 sent) */
const signedIn = async (request: Request, response: Response) => {
    const authHeader = (request.headers["x-forwarded-authorization"] as string) || "";
    if (!authHeader.startsWith("Bearer ")) {
        response.status(401).send("Unauthorized");
        return null;
    }
    try {
        return (await admin.auth().verifyIdToken(authHeader.split(" ")[1])).uid;
    } catch {
        response.status(401).send("Unauthorized");
        return null;
    }
};

/**
 * Block or unblock someone. POST ?artistId=<uid>, body { unblock?: boolean }.
 * Blocking also unfollows them. Returns { blocked }.
 */
export const blockArtist = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }
        const uid = await signedIn(request, response);
        if (!uid) return;
        const artistId = request.query.artistId;
        if (typeof artistId !== "string" || !artistId || artistId.includes("/") || artistId === uid) {
            response.status(400).send("artistId is required");
            return;
        }
        const unblock = request.body?.unblock === true;

        try {
            const userRef = db.collection("users").doc(uid);
            const artistRef = db.collection("users").doc(artistId);
            const subscriptionRef = userRef.collection("subscriptions").doc(artistId);
            const subscriberRef = artistRef.collection("subscribers").doc(uid);
            await db.runTransaction(async (tx) => {
                const [user, following] = await Promise.all([tx.get(userRef), tx.get(subscriberRef)]);
                const list: string[] = Array.isArray(user.get("blockedArtists")) ? user.get("blockedArtists") : [];
                if (unblock) {
                    tx.set(userRef, { blockedArtists: FieldValue.arrayRemove(artistId) }, { merge: true });
                    return;
                }
                if (list.length >= MAX_BLOCKED && !list.includes(artistId)) throw new Error("too-many");
                tx.set(userRef, { blockedArtists: FieldValue.arrayUnion(artistId) }, { merge: true });
                // Blocking someone you follow also unfollows them
                if (following.exists) {
                    tx.delete(subscriptionRef);
                    tx.delete(subscriberRef);
                    tx.set(artistRef, { followerCount: FieldValue.increment(-1) }, { merge: true });
                    tx.set(userRef, { followingCount: FieldValue.increment(-1) }, { merge: true });
                }
            });
            // Their tapes already in your feed come out of it
            if (!unblock) {
                const queued = await userRef.collection("feed").where("artistId", "==", artistId).get();
                const batch = db.batch();
                queued.docs.forEach((d) => batch.delete(d.ref));
                await batch.commit();
            }
            response.status(200).send({ blocked: !unblock });
        } catch (error: any) {
            if (error?.message === "too-many") {
                response.status(400).send(`You can block up to ${MAX_BLOCKED} people`);
                return;
            }
            console.error("Error updating block:", error);
            response.status(500).send("Internal server error");
        }
    });

/** Deletes every doc in a query, in batches */
const deleteAll = async (db: Firestore, query: FirebaseFirestore.Query) => {
    for (;;) {
        const page = await query.limit(400).get();
        if (page.empty) return;
        const batch = db.batch();
        page.docs.forEach((d) => batch.delete(d.ref));
        await batch.commit();
    }
};

/**
 * Deletes the signed-in user's account and everything they made, as Apple
 * requires (App Review guideline 5.1.1(v)). POST, body { confirm: "DELETE" }.
 *
 * Gone: their sign-in, profile, photo, tapes, recordings (files too),
 * likes, follows (both ways, with the counts fixed) and feed. Their layers
 * also drop out of other people's tapes, which keep playing with the rest.
 * Kept: files moderation moved to quarantine/ and the bans/ record, for
 * safety and legal reasons (said in the privacy policy).
 */
export const deleteAccount = (db: Firestore) => gatewayOnlyWith({ timeoutSeconds: 300, memory: "512MB" })
    .https.onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }
        const uid = await signedIn(request, response);
        if (!uid) return;
        if (request.body?.confirm !== "DELETE") {
            response.status(400).send('Send { confirm: "DELETE" }');
            return;
        }

        try {
            const bucket = storage.bucket(BUCKET);
            const userRef = db.collection("users").doc(uid);

            // Their tapes and recordings (and the audio files)
            await deleteAll(db, db.collection("composites").where("artistId", "==", uid));
            const clips = await db.collection("clips").where("artistId", "==", uid).get();
            for (const clip of clips.docs) {
                const path = clip.get("path");
                if (typeof path === "string" && path && clip.get("removed") !== true) {
                    await bucket.file(path).delete({ ignoreNotFound: true }).catch(() => { });
                }
            }
            await deleteAll(db, db.collection("clips").where("artistId", "==", uid));

            // Profile photos
            await bucket.deleteFiles({ prefix: `images/${uid}/` }).catch(() => { });
            await bucket.deleteFiles({ prefix: `pending-images/${uid}/` }).catch(() => { });

            // Follows, both ways, keeping everyone else's counts right
            const following = await userRef.collection("subscriptions").get();
            for (const f of following.docs) {
                const artistRef = db.collection("users").doc(f.id);
                await artistRef.collection("subscribers").doc(uid).delete().catch(() => { });
                await artistRef.set({ followerCount: FieldValue.increment(-1) }, { merge: true }).catch(() => { });
            }
            const followers = await userRef.collection("subscribers").get();
            for (const f of followers.docs) {
                const fanRef = db.collection("users").doc(f.id);
                await fanRef.collection("subscriptions").doc(uid).delete().catch(() => { });
                await fanRef.set({ followingCount: FieldValue.increment(-1) }, { merge: true }).catch(() => { });
            }

            // Their handle becomes free again
            const handleLower = String((await userRef.get()).get("handleLower") ?? (await userRef.get()).get("handle") ?? "").toLowerCase();
            if (handleLower) {
                const claimRef = db.collection("handles").doc(handleLower);
                const claim = await claimRef.get();
                if (claim.exists && claim.get("uid") === uid) await claimRef.delete();
            }

            // Everything under their user doc, then the doc itself
            await db.recursiveDelete(userRef);

            // Last, so a failure above can be retried while still signed in
            await admin.auth().deleteUser(uid);
            console.log(`Deleted account ${uid}`);
            response.status(200).send({ deleted: true });
        } catch (error) {
            console.error("Error deleting account:", error);
            response.status(500).send("Internal server error");
        }
    });
