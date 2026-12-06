/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

const MAX_LENGTH = 2000;

/**
 * Saves feedback from the signed-in user to the `feedback` collection.
 * POST { message, appVersion?, platform? }. Requires Firebase Auth.
 */
const sendFeedback = (db: Firestore) => gatewayOnly.https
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

        let decoded: admin.auth.DecodedIdToken;
        try {
            decoded = await admin.auth().verifyIdToken(authHeader.split(" ")[1]);
        } catch {
            response.status(401).send("Unauthorized");
            return;
        }

        const message = typeof request.body?.message === "string" ? request.body.message.trim() : "";
        if (!message || message.length > MAX_LENGTH) {
            response.status(400).send(`message is required (up to ${MAX_LENGTH} characters)`);
            return;
        }
        const short = (value: unknown) => (typeof value === "string" ? value.slice(0, 50) : null);

        try {
            await db.collection("feedback").add({
                uid: decoded.uid,
                email: decoded.email ?? null,
                message,
                appVersion: short(request.body?.appVersion),
                platform: short(request.body?.platform),
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                status: "new",
            });
            response.status(200).send({ received: true });
        } catch (error) {
            console.error("Error saving feedback:", error);
            response.status(500).send("Internal server error");
        }
    });

export default sendFeedback;
