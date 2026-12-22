/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import { PENDING_PREFIX } from "./resize-profile-image";
import { MAX_LAYERS, MAX_RECORDINGS_PER_DAY, recordingsToday } from "./upload-limits";
import { getFirestore } from "firebase-admin/firestore";
import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { Request, Response } from "express";

const storage = new Storage();

// "0.60", "1.00", "0"
const VOLUME_FORMAT = /^(0(\.\d{1,3})?|1(\.0{1,3})?)$/;
// "clipId:0.60,clipId:1.00" (empty when no layers are kept)
const VOLUMES_FORMAT = /^([A-Za-z0-9]{1,40}:(0(\.\d{1,3})?|1(\.0{1,3})?)(,|$))*$/;

import { BUCKET as bucketName, DATABASE } from "./env";
import { anyLayerImported, checkSharing, isWideSharing, UPLOADED_TRACK_MESSAGE } from "./audience";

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

    // An uploaded track (audio picked from Files): mp3 or m4a, with a
    // lowercase extension (the upload trigger reads it from the file name)
    const imported = mediaType === "clip" && request.body.imported === true;
    if (imported && !/\.(mp3|m4a)$/.test(String(fileName))) {
      response.status(400).send({ error: "bad_file", message: "Upload an mp3 or m4a file." });
      return;
    }

    // Songs hold at most MAX_LAYERS layers, the new recording included
    if (mediaType === "clip" && typeof clipIds === "string" && clipIds.split(",").filter(Boolean).length >= MAX_LAYERS) {
      response.status(400).send({ error: "too_many_layers", message: `Tapes can have up to ${MAX_LAYERS} layers.` });
      return;
    }

    // Daily recording limit: refuse the upload link once it's reached, so
    // the app can say so before uploading. (generateClipMetadata enforces it
    // again when the recording is saved.)
    const userDoc = await getFirestore(DATABASE).collection("users").doc(uid).get();
    // Banned accounts can't upload (sign-in is disabled too; this covers a
    // token issued just before the ban)
    if (userDoc.get("banned") === true) {
      response.status(403).send({ error: "banned", message: "This account is suspended." });
      return;
    }
    // Re-recording your layer of one of your tapes (editing it): the new
    // take replaces your old one in that tape, which keeps its id, likes
    // and place in feeds (see generate-clip-metadata.ts). Only your own.
    const replaceCompositeId = mediaType === "clip" && typeof request.body.replaceCompositeId === "string"
      ? request.body.replaceCompositeId
      : undefined;
    if (replaceCompositeId !== undefined) {
      const tape = /^[A-Za-z0-9]{1,40}$/.test(replaceCompositeId)
        ? await getFirestore(DATABASE).collection("composites").doc(replaceCompositeId).get()
        : null;
      if (!tape?.exists) {
        response.status(404).send({ error: "not_found", message: "Tape not found" });
        return;
      }
      if (tape.get("artistId") !== uid) {
        response.status(403).send({ error: "forbidden", message: "You can only edit your own tapes" });
        return;
      }
    }
    // Who the tape is shared with: public, followers, a group of yours, or
    // only you (missing = public)
    const sharing = mediaType === "clip"
      ? await checkSharing(getFirestore(DATABASE), uid, request.body.visibility, request.body.groupId)
      : { visibility: "public" as const, groupId: null };
    if ("error" in sharing) {
      response.status(400).send({ error: "bad_sharing", message: sharing.error });
      return;
    }
    // An uploaded track, or a tape recorded over one, can't be public
    if (mediaType === "clip" && isWideSharing(sharing.visibility)) {
      const keptIds = typeof clipIds === "string" ? clipIds.split(",").filter(Boolean) : [];
      if (imported || await anyLayerImported(getFirestore(DATABASE), keptIds)) {
        response.status(400).send({ error: "uploaded_track_private", message: UPLOADED_TRACK_MESSAGE });
        return;
      }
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
            // The mix (newer app versions): "clipId:0.60,clipId:1.00" for the
            // layers kept, and the new take's own volume. Signed only when
            // sent, so older versions can still upload.
            // (never an empty value: an empty header can be dropped in
            // transit, which would break the signature)
            ...(typeof request.body.volumes === "string" && request.body.volumes.length > 0 && VOLUMES_FORMAT.test(request.body.volumes)
              ? { 'x-goog-meta-volumes': request.body.volumes }
              : {}),
            ...(typeof request.body.ownVolume === "string" && VOLUME_FORMAT.test(request.body.ownVolume)
              ? { 'x-goog-meta-own-volume': request.body.ownVolume }
              : {}),
            // The tape this take replaces your layer in (checked above)
            ...(replaceCompositeId ? { 'x-goog-meta-replace-composite': replaceCompositeId } : {}),
            // Who it's shared with (checked above). Signed only when not
            // public, so older app versions (which don't send it) still upload.
            // (Editing always sends it, so a tape can be changed back to public)
            ...(sharing.visibility !== "public" || replaceCompositeId ? { 'x-goog-meta-visibility': sharing.visibility } : {}),
            ...(sharing.groupId ? { 'x-goog-meta-group-id': sharing.groupId } : {}),
            // An uploaded track (signed, so it can't be added or dropped in transit)
            ...(imported ? { 'x-goog-meta-imported': 'true' } : {}),
          },
        }
        : {}),
      conditions: [
        // Recordings made in the app are about 1 MB a minute; an uploaded mp3
        // can be bigger (3 minutes at 320 kbps is about 7 MB)
        ['content-length-range', 0, (imported ? 10 : 5) * 1024 * 1024]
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
