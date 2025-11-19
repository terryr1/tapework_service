/* eslint-disable */

import * as functions from "firebase-functions/v1";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

/**
 * Cloud Function to generate a signed URL for uploading files to GCS.
 * Requires Firebase Auth. Returns a JSON object with { uploadUrl }.
 */
const getArtistClips = (db: Firestore) => functions.https
    .onRequest(async (request: Request, response: Response) => {
        const authHeader: string =
            request.headers["x-forwarded-authorization"] as string || "";
        console.log(`auth header: ${authHeader}`);

        if (!authHeader.startsWith("Bearer ")) {
            response.status(401).send("Unauthorized");
            return;
        }

        const { artistId } = request.query;
        console.log(request);

        const clipsRef = db.collection('clips');
        const snapshot = await clipsRef.where('artistId', '==', artistId).get();
        console.log(snapshot.docs);

        const clips = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))

        response.status(200).send({ clips });
    });

export default getArtistClips;
