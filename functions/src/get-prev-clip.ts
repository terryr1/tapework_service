/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { clipsWithUrls } from "./clip-urls";
import { Composite } from "./get-stream-url";
import { isVisibleTo } from "./moderation";
import { blockedSet, involvesBlocked } from "./blocking";
import { audienceFor } from "./audience";

export type { ClipDetails } from "./clip-urls";

const HISTORY_LIMIT = 100;

/**
 * The previous song in the signed-in user's history, which becomes the one
 * currently playing. Returns {} when there's nothing further back.
 */
const getPrevClip = (db: Firestore) => gatewayOnly.https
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
            const userRef = db.collection("users").doc(uid);
            const userData = (await userRef.get()).data() ?? {};
            const history: string[] = userData.history ?? [];
            // -1 = at the newest song (not stepped back). Missing = -1.
            const historyIndex: number = typeof userData.historyIndex === "number" ? userData.historyIndex : -1;

            const nextIndex = historyIndex + 1;
            const compositeId = history[nextIndex];
            if (!compositeId) {
                response.status(200).send({});
                return;
            }

            // Leaving the newest song for the first time: keep it on history
            const prepended = !!userData.currentlyPlaying && nextIndex == 0;
            const updatedHistory = (prepended
                ? [userData.currentlyPlaying, ...history]
                : history
            ).slice(0, HISTORY_LIMIT);

            const compositePromise = db.collection("composites").doc(compositeId).get();
            // Where the song we're going back to sits in the new history:
            // one further along when the newest song was just added in front.
            // Set exactly (not incremented), so a missing value can't put the
            // pointer on the wrong song.
            const writes = userRef.update({
                currentlyPlaying: compositeId,
                historyIndex: prepended ? 1 : nextIndex,
                history: updatedHistory,
            });

            const composite = await compositePromise;
            // Gone, or hidden/removed by moderation: nothing to go back to
            // ...or no longer shared with you
            if (!composite.exists || !isVisibleTo(composite.data(), uid) || involvesBlocked(composite.data(), blockedSet(userData))
                || !(await audienceFor(db, uid).canSee(composite.data()))) {
                await writes;
                response.status(200).send({});
                return;
            }
            const compositeData = { ...(composite.data() as Composite), id: compositeId };
            const [clipData] = await Promise.all([clipsWithUrls(db, compositeData.clipIds, (compositeData as any).volumes), writes]);

            response.status(200).send({ clipData, compositeData });
        } catch (error) {
            console.error("Error getting previous song:", error);
            response.status(500).send("Internal server error");
        }
    });

export default getPrevClip;
