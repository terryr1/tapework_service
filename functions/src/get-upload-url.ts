/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import { PENDING_PREFIX } from "./resize-profile-image";
import { MAX_RECORDINGS_PER_DAY, recordingsToday } from "./upload-limits";
import { getFirestore } from "firebase-admin/firestore";
import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { Request, Response } from "express";

const storage = new Storage();

const bucketName = "tapework-uploads";

/**
 * Cloud Function to generate a signed URL for uploading files to GCS.
 * Requires Firebase Auth. Returns a JSON object with { uploadUrl }.
 */
const getUploadUrl = gatewayOnly.https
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

    const { fileName, mediaType, clipIds } = request.body;

    console.log(fileName);

    if (!fileName) {
      response.status(400).send("Missing fileName");
      return;
    }

    console.log(mediaType)

    if (mediaType !== "clip" && mediaType !== "image") {
      response.status(400).send("Invalid mediaType");
      return;
    }

    // Daily recording limit: refuse the upload link once it's reached, so
    // the app can say so before uploading. (generateClipMetadata enforces it
    // again when the recording is saved.)
    const userDoc = await getFirestore("tapework").collection("users").doc(uid).get();
    // Banned accounts can't upload (sign-in is disabled too; this covers a
    // token issued just before the ban)
    if (userDoc.get("banned") === true) {
      response.status(403).send({ error: "banned", message: "This account is suspended." });
      return;
    }
    if (mediaType === "clip") {
      if (recordingsToday(userDoc.data()) >= MAX_RECORDINGS_PER_DAY) {
        response.status(429).send({
          error: "daily_limit",
          message: `You can save up to ${MAX_RECORDINGS_PER_DAY} recordings a day. Try again tomorrow.`,
          limit: MAX_RECORDINGS_PER_DAY,
        });
        return;
      }
    }

    console.log('building url');

    const options = {
      version: "v4" as const,
      action: "write" as const,
      expires: Date.now() + 15 * 60 * 1000, // 15 minutes
      contentType: "application/octet-stream",
      // Only clips carry clip ids. Signing this header for images (with no
      // value) made the signature require a header the app never sends, so
      // every profile photo upload was rejected by Storage.
      // The explicit header is signed only when the app says whether the
      // recording is explicit (newer versions), so older versions, which
      // don't send it, can still upload.
      ...(mediaType === "clip"
        ? {
          extensionHeaders: {
            'x-goog-meta-clip-ids': clipIds,
            ...(typeof request.body.explicit === "boolean"
              ? { 'x-goog-meta-explicit': request.body.explicit ? 'true' : 'false' }
              : {}),
          },
        }
        : {}),
      conditions: [
        ['content-length-range', 0, 5 * 1024 * 1024] // min 0, max 5MB
      ],
    };

    // Profile photos go to pending-images/ first: the upload trigger checks
    // them for explicit content before publishing to images/<uid>/<uid>.jpg
    const objectPath = mediaType == 'clip'
      ? `clips/${uid}/${Date.now()}_${encodeURIComponent(request.body.fileName)}`
      : `${PENDING_PREFIX}${uid}/${Date.now()}`;

    // Get a v4 signed URL for writing the file
    const [url] = await storage
      .bucket(bucketName)
      .file(objectPath)
      .getSignedUrl(options);

    response.status(200).send({ uploadUrl: url });
  });

export default getUploadUrl;
