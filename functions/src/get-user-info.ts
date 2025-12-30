/* eslint-disable */

import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { Storage } from "@google-cloud/storage";

const storage = new Storage();
const bucketName = "tapework-uploads";

/**
 * Cloud Function to generate a signed URL for uploading files to GCS.
 * Requires Firebase Auth. Returns a JSON object with { uploadUrl }.
 */
const getUser = (db: Firestore) => functions.https
    .onRequest(async (request: Request, response: Response) => {
        const authHeader: string =
            request.headers["x-forwarded-authorization"] as string || "";
        console.log(`auth header: ${authHeader}`);

        if (!authHeader.startsWith("Bearer ")) {
            response.status(401).send("Unauthorized");
            return;
        }

        const idTokenFromHeader = authHeader.split(" ")[1];
        const decodedToken = await admin.auth().verifyIdToken(idTokenFromHeader);
        const uid = decodedToken.uid;
        console.log(uid);

        const docRef = db.collection("users").doc(uid);
        const docSnap = await docRef.get();

        if (docSnap.exists) {
            console.log("Document data:", docSnap.data());
        } else {
            // docSnap.data() will be undefined in this case
            console.log("No such document!");
        }

        const options = {
            version: "v4" as const,
            action: "read" as const,
            expires: Date.now() + 60 * 60 * 1000, // 60 minutes
        };

        const [imageUrl] = await storage
            .bucket(bucketName)
            .file(docSnap.data()?.imagePath)
            .getSignedUrl(options);

        response.status(200).send({ userData: docSnap.data(), imageUrl });
    });

export default getUser;
