/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import * as admin from "firebase-admin";
import { blocksExplicit, isExplicit } from "./explicit";
import { isVisibleTo } from "./moderation";
import { blockedSet, involvesBlocked } from "./blocking";
import { audienceFor, visibilityOf } from "./audience";

const COMPOSITES_PER_PAGE = 10; // Adjust based on your needs

/**
 * An artist's songs, with pagination, plus follow info for the artist page.
 * Query params:
 * - artistId: string (required)
 * - limit: number (optional, default 10)
 * - startAfter: string (optional, composite doc ID for pagination)
 * Returns { data, nextPageToken, hasMore, followerCount, isFollowing }.
 */
const getArtistClips = (db: Firestore) => gatewayOnly.https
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

        try {
            const { artistId, startAfter, limit } = request.query;

            if (!artistId || typeof artistId !== 'string' || artistId.includes('/')) {
                response.status(400).send("artistId is required");
                return;
            }

            const pageLimit = Math.min(
                parseInt(limit as string) || COMPOSITES_PER_PAGE,
                COMPOSITES_PER_PAGE
            );

            // Build the query with pagination
            let query = db.collection("composites")
                .where('artistId', '==', artistId)
                .orderBy(admin.firestore.FieldPath.documentId())
                .limit(pageLimit);

            if (startAfter && typeof startAfter === 'string') {
                const startAfterDoc = await db.collection("composites").doc(startAfter).get();
                if (startAfterDoc.exists) {
                    query = query.startAfter(startAfterDoc);
                }
            }

            const subscribers = db.collection("users").doc(artistId).collection("subscribers");
            const [compositesSnapshot, followers, mine, artistDoc, viewerDoc] = await Promise.all([
                query.get(),
                subscribers.count().get(),
                subscribers.doc(uid).get(),
                db.collection("users").doc(artistId).get(),
                db.collection("users").doc(uid).get(),
            ]);

            // Explicit songs are left out for listeners who block them (you
            // always see all of your own)
            const hideExplicit = uid !== artistId && blocksExplicit(viewerDoc.data());
            // Someone you blocked: their page is empty for you
            const blocked = blockedSet(viewerDoc.data());
            const isBlocked = uid !== artistId && blocked.has(artistId);
            const listed = compositesSnapshot.docs
                // Removed songs are gone; hidden ones (reported, banned)
                // still show on the artist's own page
                .filter(doc => isVisibleTo(doc.data(), uid))
                .filter(doc => !(hideExplicit && isExplicit(doc.data())))
                .filter(doc => !isBlocked && (uid === artistId || !involvesBlocked(doc.data(), blocked)));
            // Only the tapes shared with you (all of them on your own page).
            // You following this artist is already known, so followers-only
            // tapes need no extra read.
            const shared = uid === artistId
                ? listed
                : await audienceFor(db, uid).filter(listed, (doc) => {
                    const d = doc.data();
                    return visibilityOf(d) === "followers" ? { ...d, visibility: mine.exists ? "public" : "private" } : d;
                });
            const data = shared.map(doc => ({
                compositeId: doc.id,
                compositeData: doc.data(),
            }));
            const lastDoc = compositesSnapshot.docs[compositesSnapshot.docs.length - 1];

            response.status(200).send({
                data,
                nextPageToken: lastDoc ? lastDoc.id : null,
                hasMore: compositesSnapshot.docs.length === pageLimit,
                followerCount: followers.data().count,
                isFollowing: mine.exists,
                isBlocked,
                // When the artist's photo last changed, so the app can show
                // a new one at once instead of its cached copy
                artistImageUpdatedAt: artistDoc.get("imageUpdatedAt") ?? null,
            });

        } catch (error) {
            console.error("Error fetching artist clips:", error);
            response.status(500).send("Internal server error");
        }
    });

export default getArtistClips;
