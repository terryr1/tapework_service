/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

// Firestore allows at most 500 writes per batch
const BATCH_LIMIT = 450;

/**
 * Updates the signed-in user's name and handle.
 * POST { name, handle }. Requires Firebase Auth.
 *
 * Songs and layers keep their own copy of the artist's name, so a new name
 * is written to those too; otherwise old songs would keep the old name.
 */
const updateUser = (db: Firestore) => gatewayOnly.https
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

        // Settings only (no name or handle): "Block explicit content"
        if (typeof request.body?.blockExplicit === "boolean" && request.body?.name === undefined) {
            try {
                const blockExplicit: boolean = request.body.blockExplicit;
                await db.collection("users").doc(uid).set({ blockExplicit }, { merge: true });
                response.status(200).send({ blockExplicit });
            } catch (error) {
                console.error("Error updating settings:", error);
                response.status(500).send("Internal server error");
            }
            return;
        }

        const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
        const handle = typeof request.body?.handle === "string" ? request.body.handle.trim().replace(/^@/, "") : "";
        if (!name || !handle || name.length > 60 || handle.length > 30) {
            response.status(400).send("name and handle are required");
            return;
        }

        try {
            const userRef = db.collection("users").doc(uid);
            const previous = (await userRef.get()).data() ?? {};
            // set+merge, not update: works even if the new-user trigger
            // hasn't made the doc yet
            await userRef.set({ userId: uid, name, handle }, { merge: true });

            // New name: update it on this artist's songs and layers
            if (previous.name !== name) {
                const [composites, clips] = await Promise.all([
                    db.collection("composites").where("artistId", "==", uid).get(),
                    db.collection("clips").where("artistId", "==", uid).get(),
                ]);
                const docs = [...composites.docs, ...clips.docs];
                for (let i = 0; i < docs.length; i += BATCH_LIMIT) {
                    const batch = db.batch();
                    docs.slice(i, i + BATCH_LIMIT).forEach((doc) => batch.update(doc.ref, { artistName: name }));
                    await batch.commit();
                }
            }

            response.status(200).send({ name, handle });
        } catch (error) {
            console.error("Error updating user:", error);
            response.status(500).send("Internal server error");
        }
    });

export default updateUser;
