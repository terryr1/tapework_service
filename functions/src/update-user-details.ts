/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

// Firestore allows at most 500 writes per batch
const BATCH_LIMIT = 450;

// A new handle: 2-30 letters, numbers, dots or underscores. (Older handles
// that don't fit are kept as they are until changed.)
const HANDLE_FORMAT = /^[A-Za-z0-9._]{2,30}$/;

class HandleTaken extends Error {}

/**
 * Updates the signed-in user's name and handle.
 * POST { name, handle }. Requires Firebase Auth.
 *
 * Songs and layers keep their own copy of the artist's name, so a new name
 * is written to those too; otherwise old songs would keep the old name.
 *
 * Handles are unique, ignoring capitals. Each one is claimed in
 * handles/{lowercase handle} = { uid }, in a transaction, so two people
 * can't take the same one even at the same moment. A taken handle: 409.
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

        const handleLower = handle.toLowerCase();
        try {
            const userRef = db.collection("users").doc(uid);
            const previous = (await userRef.get()).data() ?? {};
            const previousLower = typeof previous.handle === "string" ? previous.handle.toLowerCase() : "";
            // A handle is set once, at account setup, and never changes
            // (names can). Sending the same handle back is fine.
            if (typeof previous.handle === "string" && previous.handle && previous.handle !== handle) {
                response.status(403).send({ error: "handle_locked", message: "Handles can't be changed." });
                return;
            }
            if (handleLower !== previousLower && !HANDLE_FORMAT.test(handle)) {
                response.status(400).send({ error: "bad_handle", message: "Use 2 to 30 letters, numbers, dots or underscores." });
                return;
            }

            await db.runTransaction(async (tx) => {
                // (All reads first: Firestore transactions require it)
                const claimRef = db.collection("handles").doc(handleLower);
                const oldRef = previousLower && previousLower !== handleLower
                    ? db.collection("handles").doc(previousLower)
                    : null;
                const [claim, sameLower, sameExact, old] = await Promise.all([
                    tx.get(claimRef),
                    // Accounts from before handles were claimed
                    tx.get(db.collection("users").where("handleLower", "==", handleLower).limit(3)),
                    tx.get(db.collection("users").where("handle", "==", handle).limit(3)),
                    oldRef ? tx.get(oldRef) : Promise.resolve(null),
                ]);
                const takenByOther =
                    (claim.exists && claim.get("uid") !== uid) ||
                    sameLower.docs.some((d) => d.id !== uid) ||
                    sameExact.docs.some((d) => d.id !== uid);
                if (takenByOther) throw new HandleTaken();

                tx.set(claimRef, { uid, handle, claimedAt: Date.now() });
                // Let go of the old handle, if this account held it
                if (oldRef && old?.exists && old.get("uid") === uid) tx.delete(oldRef);
                // set+merge, not update: works even if the new-user trigger
                // hasn't made the doc yet
                tx.set(userRef, { userId: uid, name, handle, handleLower }, { merge: true });
            });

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
            if (error instanceof HandleTaken) {
                response.status(409).send({ error: "handle_taken", message: "That handle is taken." });
                return;
            }
            console.error("Error updating user:", error);
            response.status(500).send("Internal server error");
        }
    });

export default updateUser;
