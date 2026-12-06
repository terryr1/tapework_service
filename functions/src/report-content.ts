/* eslint-disable */

import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

/**
 * Report a composite or clip as copyrighted or inappropriate.
 * Body: { compositeId: string, reason: 'copyright' | 'inappropriate' | 'not_interested' }
 */
const reportContent = (db: Firestore) => functions.https
    .onRequest(async (request: Request, response: Response) => {
        try {
            const authHeader: string =
                request.headers["x-forwarded-authorization"] as string || "";

            if (!authHeader.startsWith("Bearer ")) {
                response.status(401).send("Unauthorized");
                return;
            }

            const idTokenFromHeader = authHeader.split(" ")[1];
            const decodedToken = await admin.auth().verifyIdToken(idTokenFromHeader);
            const uid = decodedToken.uid;

            const { compositeId, reason } = request.body;

            if (!compositeId || !reason) {
                response.status(400).send("compositeId and reason are required");
                return;
            }

            const batch = db.batch();

            // Mark composite as reported
            const compositeRef = db.collection("composites").doc(compositeId);
            batch.update(compositeRef, {
                reported: true,
                reportedAt: admin.firestore.FieldValue.serverTimestamp(),
                reportCount: admin.firestore.FieldValue.increment(1),
            });

            // Write report record for review queue
            const reportRef = db.collection("reports").doc();
            batch.set(reportRef, {
                compositeId,
                reportedBy: uid,
                reason,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                status: 'pending',
            });

            // If "not_interested", also remove from user's feed
            if (reason === 'not_interested') {
                const feedRef = db
                    .collection("users")
                    .doc(uid)
                    .collection("feed")
                    .doc(compositeId);
                batch.delete(feedRef);
            }

            await batch.commit();
            response.status(200).send({ success: true });

        } catch (error) {
            console.error("Error reporting content:", error);
            response.status(500).send("Internal server error");
        }
    });

export default reportContent;
