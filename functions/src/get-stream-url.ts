/* eslint-disable */

import * as functions from "firebase-functions/v1";
import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { ClipDetails } from "./get-random-clip";

const storage = new Storage();

const bucketName = "tapework-uploads";

export type Composite = {
    clipIds: string[];
    artistId: string;
    artistName: string;
    duration: number;
    likes: number;
    plays: number;
    randomKey: string;
    reported: boolean;
    title: string;
    uploadedAt: string;
    // add other known fields here
  };

/**
 * Cloud Function to generate a signed URL for uploading files to GCS.
 * Requires Firebase Auth. Returns a JSON object with { uploadUrl }.
 */
const getClipUrl = (db: Firestore) => functions.https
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

        const { clipId } = request.query;

        const clipRef = db.collection('composites').doc(clipId as string);
        const doc = await clipRef.get();

        if (!doc.exists) {
            throw new Error(`No clip with id ${clipId}`);
        }

        const compositeData = {...(doc.data() as Composite), id: doc.id};

        const clipsSnapshot = await db.collection('clips')
            .where(admin.firestore.FieldPath.documentId(), 'in', compositeData.clipIds)
            .get();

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
            }
        });


        const clips: ClipDetails[] = await Promise.all(clipDetailsPromises);
        clips.sort((clip1, clip2) => {
            if (clip1.uploadedAt < clip2.uploadedAt) return 1;
            if (clip1.uploadedAt > clip2.uploadedAt) return -1;
            return 0;
        })

        response.status(200).send({ clipData: clips, compositeData });
    });

export default getClipUrl;
