/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

const storage = new Storage();
import { BUCKET as bucketName } from "./env";

/**
 * Deletes one of the signed-in user's tapes (a composite).
 * POST { compositeId }. Requires Firebase Auth; only the tape's artist can
 * delete it.
 *
 * The layer this user recorded for it is deleted too (its audio file and
 * doc), unless someone else has since recorded over this tape: their songs
 * include that layer, so it stays for them. Likes and feed entries pointing
 * at the deleted tape are skipped when read.
 */
const deleteComposite = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }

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

        const compositeId = request.body?.compositeId;
        if (typeof compositeId !== "string" || !compositeId || compositeId.includes("/")) {
            response.status(400).send("compositeId is required");
            return;
        }

        try {
            const compositeRef = db.collection("composites").doc(compositeId);
            const composite = await compositeRef.get();
            if (!composite.exists) {
                response.status(404).send("Tape not found");
                return;
            }
            if (composite.data()?.artistId !== uid) {
                response.status(403).send("You can only delete your own tapes");
                return;
            }

            // The layer recorded for this tape is the last one added
            const clipIds: string[] = composite.data()?.clipIds ?? [];
            const ownClipId = clipIds[clipIds.length - 1];

            await compositeRef.delete();

            let layerDeleted = false;
            if (ownClipId) {
                const clipRef = db.collection("clips").doc(ownClipId);
                const [clip, usedElsewhere] = await Promise.all([
                    clipRef.get(),
                    db.collection("composites").where("clipIds", "array-contains", ownClipId).limit(1).get(),
                ]);
                if (clip.exists && clip.data()?.artistId === uid && usedElsewhere.empty) {
                    const path = clip.data()?.path;
                    if (typeof path === "string" && path) {
                        await storage.bucket(bucketName).file(path).delete({ ignoreNotFound: true });
                    }
                    await clipRef.delete();
                    layerDeleted = true;
                }
            }

            response.status(200).send({ deleted: true, layerDeleted });
        } catch (error) {
            console.error("Error deleting tape:", error);
            response.status(500).send("Internal server error");
        }
    });

export default deleteComposite;
