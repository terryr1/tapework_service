/* eslint-disable */

import { Storage } from "@google-cloud/storage";
import sharp from "sharp";

const storage = new Storage();

// Profile photos show at most ~330pt wide in the app (album art), which is
// ~1000px on a 3x screen. 1080px keeps them sharp there; most of the time
// they're much smaller tiles, header backgrounds and avatars.
const MAX_DIMENSION = 1080;
const JPEG_QUALITY = 80;

// Set on the resized file so the upload trigger skips it when it fires again
// for our own re-upload
export const RESIZED_FLAG = "tapework-resized";

/**
 * Downsizes a newly uploaded profile photo in place (same path, so the app's
 * image URL doesn't change): longest side at most 1080px, JPEG at quality 80,
 * orientation from the camera's EXIF applied, and metadata like GPS stripped.
 *
 * Returns true if it rewrote the file. Already-resized files, and files that
 * are already small and JPEG, are left alone.
 */
export const resizeProfileImage = async (bucketName: string, filePath: string): Promise<boolean> => {
    const file = storage.bucket(bucketName).file(filePath);
    const [metadata] = await file.getMetadata();

    if (metadata.metadata?.[RESIZED_FLAG] === "true") {
        return false;
    }

    const [original] = await file.download();
    const image = sharp(original, { failOn: "none" }).rotate(); // apply EXIF orientation
    const info = await image.metadata();

    const width = info.width ?? 0;
    const height = info.height ?? 0;
    const alreadySmall =
        info.format === "jpeg" &&
        Math.max(width, height) <= MAX_DIMENSION &&
        original.length <= 300 * 1024;
    if (alreadySmall) {
        console.log(`Profile image ${filePath} is already small (${width}x${height}, ${original.length} bytes)`);
        await file.setMetadata({ metadata: { [RESIZED_FLAG]: "true" } });
        return false;
    }

    const resized = await image
        .resize({
            width: MAX_DIMENSION,
            height: MAX_DIMENSION,
            fit: "inside", // keep the aspect ratio, never crop
            withoutEnlargement: true,
        })
        .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
        .toBuffer();

    await file.save(resized, {
        resumable: false,
        contentType: "image/jpeg",
        metadata: {
            // Short browser/CDN cache: the URL stays the same when a user
            // changes their photo, so a long cache would keep showing the old one
            cacheControl: "public, max-age=3600",
            metadata: { [RESIZED_FLAG]: "true" },
        },
    });

    console.log(
        `Resized profile image ${filePath}: ${width}x${height}, ${original.length} bytes -> ${resized.length} bytes`
    );
    return true;
};

// New profile photos are uploaded here first, checked for explicit content,
// and only then copied to their public spot (images/<uid>/<uid>.jpg). A
// rejected photo never replaces the user's current one.
export const PENDING_PREFIX = "pending-images/";

/**
 * Checks a just-uploaded photo in pending-images/<uid>/..., then publishes
 * it as the user's profile photo (resized, as JPEG) or rejects it. Records
 * the outcome on the user doc (imageUpdatedAt or imageRejectedAt), which
 * the app watches after uploading. The pending file is always deleted.
 */
export const processPendingProfileImage = async (
    db: FirebaseFirestore.Firestore,
    bucketName: string,
    pendingPath: string,
    moderate: (image: Buffer) => Promise<{ allowed: boolean; reason?: string }>
) => {
    const uid = pendingPath.slice(PENDING_PREFIX.length).split("/")[0];
    if (!uid) return;
    const bucket = storage.bucket(bucketName);
    const pending = bucket.file(pendingPath);
    const userRef = db.collection("users").doc(uid);

    try {
        const [original] = await pending.download();

        let verdict: { allowed: boolean; reason?: string };
        try {
            verdict = await moderate(original);
        } catch (error) {
            // Never publish a photo that couldn't be checked
            console.error("Could not check profile photo:", error);
            verdict = { allowed: false, reason: "unchecked" };
        }

        if (!verdict.allowed) {
            console.warn(`Rejected profile photo for ${uid}: ${verdict.reason}`);
            await userRef.update({ imageRejectedAt: Date.now(), imageRejectedReason: verdict.reason ?? "explicit" });
            return;
        }

        const resized = await sharp(original, { failOn: "none" })
            .rotate() // apply EXIF orientation
            .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: "inside", withoutEnlargement: true })
            .jpeg({ quality: JPEG_QUALITY, mozjpeg: true })
            .toBuffer();

        const finalPath = `images/${uid}/${uid}.jpg`;
        await bucket.file(finalPath).save(resized, {
            resumable: false,
            contentType: "image/jpeg",
            metadata: {
                cacheControl: "public, max-age=3600",
                // Tells the upload trigger this one is already processed
                metadata: { [RESIZED_FLAG]: "true" },
            },
        });
        await userRef.update({ imagePath: finalPath, imageUpdatedAt: Date.now() });
        console.log(`Published profile photo for ${uid}: ${original.length} -> ${resized.length} bytes`);
    } finally {
        await pending.delete({ ignoreNotFound: true }).catch((error) =>
            console.error("Could not delete pending photo", error)
        );
    }
};
