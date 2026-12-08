/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { recordInappropriateReport } from "./moderation";

const REASONS = ["copyright", "inappropriate", "not_interested"];
const text = (value: unknown, max: number) => (typeof value === "string" ? value.trim().slice(0, max) : "");

/**
 * Report a song, or hide it from your own feed.
 * Body: { compositeId, reason: 'copyright' | 'inappropriate' | 'not_interested', details? }
 *
 * Copyright reports must include a claim (the details a takedown notice
 * needs): { claimantName, claimantEmail, originalWork, ownerOrAgent: true,
 * goodFaith: true, accurate: true }. originalWork describes or links the
 * original work, e.g. a streaming link, a registration or a release.
 *
 * Copyright and inappropriate reports flag the song for review.
 * "Not interested" only takes it out of the reporter's own feed.
 */
const reportContent = (db: Firestore) => gatewayOnly.https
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

        const { compositeId, reason } = request.body ?? {};
        if (typeof compositeId !== "string" || !compositeId || compositeId.includes("/") || !REASONS.includes(reason)) {
            response.status(400).send("compositeId and a valid reason are required");
            return;
        }

        // A copyright claim needs enough to act on and to contact the claimant
        let copyright: Record<string, unknown> | null = null;
        if (reason === "copyright") {
            const details = request.body?.details ?? {};
            copyright = {
                claimantName: text(details.claimantName, 200),
                claimantEmail: text(details.claimantEmail, 200),
                originalWork: text(details.originalWork, 2000),
                ownerOrAgent: details.ownerOrAgent === true,
                goodFaith: details.goodFaith === true,
                accurate: details.accurate === true,
            };
            const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(copyright.claimantEmail));
            if (!copyright.claimantName || !emailOk || String(copyright.originalWork).length < 10
                || !copyright.ownerOrAgent || !copyright.goodFaith || !copyright.accurate) {
                response.status(400).send("A copyright report needs your name, email, the original work and the statements");
                return;
            }
        }

        try {
            const batch = db.batch();

            if (reason !== "not_interested") {
                // Flag the song for review
                batch.update(db.collection("composites").doc(compositeId), {
                    reported: true,
                    reportedAt: admin.firestore.FieldValue.serverTimestamp(),
                    reportCount: admin.firestore.FieldValue.increment(1),
                });
            }

            batch.set(db.collection("reports").doc(), {
                compositeId,
                reportedBy: uid,
                reason,
                ...(copyright ? { copyright } : {}),
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                status: reason === "not_interested" ? "closed" : "pending",
            });

            // Out of the reporter's own feed in every case
            batch.delete(db.collection("users").doc(uid).collection("feed").doc(compositeId));

            await batch.commit();
            // Three different people: hidden and queued for checking
            if (reason === "inappropriate") {
                await recordInappropriateReport(db, compositeId, uid);
            }
            response.status(200).send({ success: true });
        } catch (error) {
            console.error("Error reporting content:", error);
            response.status(500).send("Internal server error");
        }
    });

export default reportContent;
