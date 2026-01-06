/* eslint-disable */

import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

const newSubscription = (db: Firestore) => functions.https
    .onRequest(async (request: Request, response: Response) => {
        try {
            const authHeader: string =
                request.headers["x-forwarded-authorization"] as string || "";
            console.log(`auth header: ${authHeader}`);

            if (!authHeader.startsWith("Bearer ")) {
                response.status(401).send("Unauthorized");
                return;
            }

            const { artistId } = request.query;

            const idTokenFromHeader = authHeader.split(" ")[1];
            const decodedToken = await admin.auth().verifyIdToken(idTokenFromHeader);
            const uid = decodedToken.uid;

            // Use a batch to update both atomically
            const batch = db.batch();

            // Add to user's subscriptions subcollection
            const userSubscriptionRef = db
                .collection("users")
                .doc(uid)
                .collection("subscriptions")
                .doc(artistId as string);

            batch.set(userSubscriptionRef, {
                subscribedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            // Add to artist's subscribers subcollection
            const artistSubscriberRef = db
                .collection("users")
                .doc(artistId as string)
                .collection("subscribers")
                .doc(uid);

            batch.set(artistSubscriberRef, {
                subscribedAt: admin.firestore.FieldValue.serverTimestamp()
            });

            // Commit both writes together
            await batch.commit();
            response.status(200).send({});

        } catch (error) {
            console.error("Error adding new subscription: ", error);
            response.status(500).send("Internal server error");
        }
    });

export default newSubscription;