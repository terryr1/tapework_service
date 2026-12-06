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
