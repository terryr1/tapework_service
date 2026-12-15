/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { FieldValue, Firestore } from "firebase-admin/firestore";
import { isExplicit, userBlocksExplicit } from "./explicit";
import { isVisibleTo } from "./moderation";
import { userBlockedSet, involvesBlocked } from "./blocking";
import { audienceFor } from "./audience";

// Likes live in users/{uid}/likes/{compositeId}, with the time liked. One
// document per like keeps each user's list unbounded and easy to page.
const MAX_LIKED_RETURNED = 200;

/**
 * Verifies the caller's Firebase ID token. Works both through the API
 * gateway (which forwards the app's header as x-forwarded-authorization)
 * and when the app calls the function URL directly (Authorization).
 * Returns the caller's uid, or null after sending a 401.
 */
const verifyCaller = async (request: Request, response: Response): Promise<string | null> => {
    const header =
        (request.headers["x-forwarded-authorization"] as string) ||
        (request.headers["authorization"] as string) ||
        "";
    if (!header.startsWith("Bearer ")) {
        response.status(401).send("Unauthorized");
        return null;
    }
    try {
        const decoded = await admin.auth().verifyIdToken(header.split(" ")[1]);
        return decoded.uid;
    } catch {
        response.status(401).send("Unauthorized");
        return null;
    }
};

/**
 * POST { compositeId: string, liked: boolean }
 * Likes (liked: true) or unlikes (liked: false) a song for the caller.
 */
export const likeClip = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }
        const uid = await verifyCaller(request, response);
        if (!uid) return;

        const { compositeId, liked } = request.body ?? {};
        if (typeof compositeId !== "string" || !compositeId || compositeId.includes("/")) {
            response.status(400).send("compositeId is required");
            return;
        }
        if (typeof liked !== "boolean") {
            response.status(400).send("liked must be true or false");
            return;
        }

        try {
            const likeRef = db.collection("users").doc(uid).collection("likes").doc(compositeId);
            if (liked) {
                const composite = await db.collection("composites").doc(compositeId).get();
                if (!composite.exists) {
                    response.status(404).send("Song not found");
                    return;
                }
                await likeRef.set({ likedAt: FieldValue.serverTimestamp() });
            } else {
                await likeRef.delete();
            }
            response.status(200).send({ compositeId, liked });
        } catch (error) {
            console.error("Error updating like:", error);
            response.status(500).send("Internal server error");
        }
    });

/**
 * GET: the caller's liked songs, most recently liked first, in the same
 * shape as getArtistClips: { data: [{ compositeId, compositeData }] }.
 * Songs that were deleted since being liked are left out.
 */
export const getLikedClips = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        const uid = await verifyCaller(request, response);
        if (!uid) return;

        try {
            const likes = await db.collection("users").doc(uid).collection("likes")
                .orderBy("likedAt", "desc")
                .limit(MAX_LIKED_RETURNED)
                .get();

            if (likes.empty) {
                response.status(200).send({ data: [] });
                return;
            }

            const compositeRefs = likes.docs.map((like) => db.collection("composites").doc(like.id));
            const [composites, hideExplicit, blocked] = await Promise.all([
                db.getAll(...compositeRefs),
                userBlocksExplicit(db, uid),
                userBlockedSet(db, uid),
            ]);

            // Explicit songs are hidden (not unliked) while the setting is on
            const listed = composites
                .filter((doc) => doc.exists)
                .filter((doc) => isVisibleTo(doc.data(), uid))
                .filter((doc) => !(hideExplicit && isExplicit(doc.data())))
                .filter((doc) => !involvesBlocked(doc.data(), blocked));
            // Liked while shared with you, since unshared: hidden (not unliked)
            const data = (await audienceFor(db, uid).filter(listed, (doc) => doc.data()))
                .map((doc) => ({ compositeId: doc.id, compositeData: doc.data() }));

            response.status(200).send({ data });
        } catch (error) {
            console.error("Error fetching liked clips:", error);
            response.status(500).send("Internal server error");
        }
    });
