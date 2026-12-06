/* eslint-disable */

import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

/**
 * The signed-in user's profile document. Requires Firebase Auth.
 * (It used to also sign a URL for the profile photo, which the app never
 * used: photos load from their public address. That cost a round trip.)
 */
const getUser = (db: Firestore) => functions.https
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
            const docSnap = await db.collection("users").doc(uid).get();
            response.status(200).send({ userData: docSnap.data() });
        } catch (error) {
            console.error("Error getting user:", error);
            response.status(500).send("Internal server error");
        }
    });

export default getUser;
