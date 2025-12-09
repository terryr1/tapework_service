/* eslint-disable */

import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

const storage = new Storage();

const bucketName = "tapework-uploads";

/**
 * Cloud Function to generate a signed URL for uploading files to GCS.
 * Requires Firebase Auth. Returns a JSON object with { uploadUrl }.
 */
const getRandomClipUrl = (db: Firestore) => functions.https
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

        const ref = db.collection("clips")
            .where("randomKey", ">=", Math.random())
            .orderBy("randomKey")
            .limit(1);

        let snapshot = await ref.get();

        if (snapshot.empty) {
            snapshot = await db.collection("clips")
                .orderBy("randomKey")
                .limit(1)
                .get();
        }

        console.log(snapshot.docs[0]);

        const documentData = snapshot.docs[0].data();

        const options = {
            version: "v4" as const,
            action: "read" as const,
            expires: Date.now() + 60 * 60 * 1000, // 60 minutes
        };

        //get filepath from the clip id in firestore

        // Get a v4 signed URL for writing the file
        const [url] = await storage
            .bucket(bucketName)
            .file(documentData.path)
            .getSignedUrl(options);

        const docRef = db.collection("users").doc(documentData?.artistId);
        const docSnap = await docRef.get();

        const [imageUrl] = await storage
            .bucket(bucketName)
            .file(docSnap.data()?.imagePath)
            .getSignedUrl(options);

        response.status(200).send({ streamUrl: url, clipData: documentData, imageUrl });
    });

export default getRandomClipUrl;
