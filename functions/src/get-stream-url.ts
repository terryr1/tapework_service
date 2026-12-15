/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { clipsWithUrls } from "./clip-urls";
import { isVisibleTo } from "./moderation";
import { audienceFor } from "./audience";

export type Composite = {
    clipIds: string[];
    artistId: string;
    artistName: string;
    duration: number;
    likes: number;
    plays: number;
    randomKey: string;
    reported: boolean;
    title: string;
    uploadedAt: string;
    // Explicit audio (any layer marked explicit by its creator)
    explicit?: boolean;
    // add other known fields here
};

/**
 * One song (composite) with its layers' stream URLs.
 * GET ?clipId=<compositeId>. Requires Firebase Auth.
 */
const getClipUrl = (db: Firestore) => gatewayOnly.https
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

        const { clipId } = request.query;
        if (typeof clipId !== "string" || !clipId) {
            response.status(400).send("clipId is required");
            return;
        }

        try {
            const doc = await db.collection("composites").doc(clipId).get();
            // Hidden by moderation (except to its own artist) or removed: gone.
            // Not shared with you: the same, so it can't be told apart.
            if (!doc.exists || !isVisibleTo(doc.data(), uid) || !(await audienceFor(db, uid).canSee(doc.data()))) {
                response.status(404).send("Song not found");
                return;
            }

            const compositeData = { ...(doc.data() as Composite), id: doc.id };
            const clipData = await clipsWithUrls(db, compositeData.clipIds, (compositeData as any).volumes);

            response.status(200).send({ clipData, compositeData });
        } catch (error) {
            console.error("Error getting song:", error);
            response.status(500).send("Internal server error");
        }
    });

export default getClipUrl;
