/* eslint-disable */

import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

const storage = new Storage();

const bucketName = "tapework-uploads";

export type ClipDetails = {
    artistId: string,
    artistName: string,
    duration: number,
    likes: number,
    path: string,
    plays: number,
    randomKey: number,
    reported: boolean,
    title: string,
    uploadedAt: string
    id: string,
    imageUrl: string,
    streamUrl: string
}

/**
 * Cloud Function to generate a signed URL for uploading files to GCS.
 * Requires Firebase Auth. Returns a JSON object with { uploadUrl }.
 */
const getRandomClipUrl = (db: Firestore) => functions.https
    .onRequest(async (request: Request, response: Response) => {
        const authHeader: string =
            request.headers["x-forwarded-authorization"] as string || "";

        if (!authHeader.startsWith("Bearer ")) {
            response.status(401).send("Unauthorized");
            return;
        }

        const idTokenFromHeader = authHeader.split(" ")[1];
        const decodedToken = await admin.auth().verifyIdToken(idTokenFromHeader);
        const uid = decodedToken.uid;
        console.log(uid);

        const ref = db.collection("composites")
            .where("randomKey", ">=", Math.random())
            .orderBy("randomKey")
            .limit(1);

        let snapshot = await ref.get();

        if (snapshot.empty) {
            snapshot = await db.collection("composites")
                .orderBy("randomKey")
                .limit(1)
                .get();
        }

        const compositeData = snapshot.docs[0].data();

        const clipsSnapshot = await db.collection('clips')
            .where(admin.firestore.FieldPath.documentId(), 'in', compositeData.clipIds)
            .get();

        const artistIds = clipsSnapshot.docs.map(doc => doc.data().artistId);

        const artistsSnapshot = await db.collection("users")
            .where(admin.firestore.FieldPath.documentId(), 'in', artistIds)
            .get();

        const imageMap = new Map<string, string>(
            artistsSnapshot.docs.map(doc => [doc.id, doc.data().imagePath])
        );

        const options = {
            version: "v4" as const,
            action: "read" as const,
            expires: Date.now() + 60 * 60 * 1000, // 60 minutes
        };

        const clipDetailsPromises = clipsSnapshot.docs.map(async (doc, idx) => {
            const [url] = await storage
                .bucket(bucketName)
                .file(doc.data().path)
                .getSignedUrl(options);

            const [imageUrl] = await storage
                .bucket(bucketName)
                .file(imageMap.get(doc.data().artistId) as string)
                .getSignedUrl(options);

            return {
                id: doc.id,
                artistId: doc.data().artistId,
                artistName: doc.data().artistName,
                duration: doc.data().duration,
                likes: doc.data().likes,
                path: doc.data().path,
                plays: doc.data().plays,
                randomKey: doc.data().randomKey,
                reported: doc.data().reported,
                title: doc.data().title,
                uploadedAt: doc.data().uploadedAt,
                streamUrl: url,
                imageUrl: imageUrl
            }
        });

        const clips: ClipDetails[] = await Promise.all(clipDetailsPromises);

        response.status(200).send({ clipData: clips });
    });

export default getRandomClipUrl;
