/* eslint-disable */

import { onObjectFinalized } from "firebase-functions/storage";
import { Storage } from "@google-cloud/storage";
import path from "path";
import { parseStream } from "music-metadata";
import { FieldValue, Firestore } from "firebase-admin/firestore";
import { moderateImage } from "./moderate-image";
import { checkSharing, isWideSharing } from "./audience";
import { anyLayerExplicit } from "./explicit";
import { countRecording, DURATION_SLACK_SECONDS, MAX_LAYERS, MAX_RECORDING_SECONDS } from "./upload-limits";
import { PENDING_PREFIX, processPendingProfileImage, RESIZED_FLAG, resizeProfileImage } from "./resize-profile-image";

const storage = new Storage();
import { BUCKET as bucket } from "./env";

/**
 * Cloud Function to generate a signed URL for uploading files to GCS.
 * Requires Firebase Auth. Returns a JSON object with { uploadUrl }.
 */
// 512MiB: decoding a full-size camera photo to resize it can exceed 256MiB
const generateClipMetadata = (db: Firestore) => onObjectFinalized({ bucket, memory: "512MiB" }, async (event) => {
    const fileBucket = event.data.bucket; // Storage bucket containing the file.
    const filePath = event.data.name; // File path in the bucket.
    // Uploads can carry metadata without clip-ids (profile images, and the
    // resized image this function writes back), so don't assume it's there
    const clipIds = event.data.metadata?.['clip-ids']?.split(',').filter(Boolean) ?? [];
    // The creator marked this recording explicit (newer app versions only)
    const markedExplicit = event.data.metadata?.['explicit'] === 'true';

    const bucket = storage.bucket(fileBucket);
    const metadata = await bucket.file(filePath).getMetadata(); //first element is metadata in the array

    console.log(event.data.metadata);
    console.log('clip ids: ' + clipIds);

    console.log(filePath);
    const parts = filePath.split(path.sep); // works on any OS
    console.log(parts);
    const [_, userId, fileName] = parts;
    console.log(fileName);

    // New profile photo: check it for explicit content, then publish it
    if (filePath.startsWith(PENDING_PREFIX)) {
        await processPendingProfileImage(db, fileBucket, filePath, moderateImage);
        return;
    }

    if (filePath.startsWith('images/')) {
        console.log('image upload, skipping clip metadata generation');

        // Already checked and published from pending-images/
        if (metadata[0].metadata?.[RESIZED_FLAG] === "true") return;

        // An upload straight to images/ (older app versions): check it too,
        // and remove it if it's explicit
        try {
            const [image] = await bucket.file(filePath).download();
            const verdict = await moderateImage(image);
            if (!verdict.allowed) {
                console.warn(`Removed explicit profile photo ${filePath}: ${verdict.reason}`);
                await bucket.file(filePath).delete({ ignoreNotFound: true });
                await db.collection("users").doc(userId).update({
                    imagePath: null,
                    imageRejectedAt: Date.now(),
                    imageRejectedReason: verdict.reason,
                });
                return;
            }
        } catch (error) {
            console.error("Could not check profile photo:", error);
        }

        const docRef = db.collection("users").doc(userId);
        // imageUpdatedAt lets the app tell a new photo from a cached old one
        // (the photo's URL never changes). This runs again after the resize
        // below, so it ends up at the final file's time.
        await docRef.update({
            imagePath: filePath,
            imageUpdatedAt: Date.now(),
        })
            .then(() => {
                console.log("Document successfully updated!");
            })
            .catch((error) => {
                console.error("Error updating document: ", error);
            });

        // Downsize new profile photos in place. Writing the resized file
        // fires this trigger again; that run sees the resized flag and stops.
        try {
            await resizeProfileImage(fileBucket, filePath);
        } catch (error) {
            // Keep the original if resizing fails, rather than losing the photo
            console.error("Error resizing profile image: ", error);
        }

        return;
    }

    //we need to add the song to subscribers feeds !

    //make sure the uploaded file is valid (size and file type etc), if not delete it and also flag the user bc they are doing sketchy shit

    //eventually we want to do some kind of data analysis but p0 we are just doing random. Tempo, key, loudness, danceability, mood, etc.

    // Exit if this is triggered on a file that is not an image.
    if (!filePath.startsWith('clips') || !(filePath.endsWith(".m4a") || filePath.endsWith(".mp3")) || Number(metadata[0].size) > 10 * 1024 * 1024) { //TODO : reduce this to 3 mb from 10
        console.log(metadata[0]);
        await storage.bucket(fileBucket).file(filePath).delete({});
        console.log(`Invalid file, deleting: ${filePath}`);
        return;
    }

    // Download file into memory from bucket. we should use this eventually to catalog the music but for now this is fine
    const file = await bucket.file(filePath);
    const stream = file.createReadStream();
    let audioDetails;

    try {
        audioDetails = await parseStream(stream, { mimeType: filePath.endsWith(".mp3") ? "audio/mpeg" : "audio/mp4" });
    } catch (err) {
        console.error("Error reading audio metadata:", err);
        throw err;
    }

    // Limits: at most 3 minutes, and 5 saved recordings a day per person
    // (see upload-limits.ts). Uploads over either are deleted.
    const seconds = Number(audioDetails?.format?.duration ?? 0);
    if (seconds > MAX_RECORDING_SECONDS + DURATION_SLACK_SECONDS) {
        console.warn(`Recording too long (${seconds.toFixed(1)}s), deleting: ${filePath}`);
        await bucket.file(filePath).delete({ ignoreNotFound: true });
        return;
    }
    // Songs hold at most MAX_LAYERS layers, the new one included
    if (clipIds.length >= MAX_LAYERS) {
        console.warn(`Too many layers (${clipIds.length} + 1), deleting: ${filePath}`);
        await bucket.file(filePath).delete({ ignoreNotFound: true });
        return;
    }
    if (!(await countRecording(db, userId))) {
        console.warn(`Daily recording limit reached for ${userId}, deleting: ${filePath}`);
        await bucket.file(filePath).delete({ ignoreNotFound: true });
        return;
    }

    const decodedFileName = decodeURIComponent(path.parse(fileName).name);
    const songName = decodedFileName.substring(decodedFileName.indexOf('_') + 1);


    const docRef = db.collection("users").doc(userId);
    const docSnap = await docRef.get();

    if (docSnap.exists) {
        console.log("Document data:", docSnap.data());
    } else {
        // docSnap.data() will be undefined in this case
        console.log("No such document!");
    }

    // Re-recording your layer of one of your tapes (editing it): the take
    // replaces your old layer in that tape. It can keep or drop the layers
    // the tape was recorded over, never add others. (If the tape is gone or
    // isn't yours, this take becomes a new tape as usual.)
    const replaceId = event.data.metadata?.['replace-composite'];
    let replaceRef: FirebaseFirestore.DocumentReference | null = null;
    let replacedOwnClipId: string | undefined;
    if (typeof replaceId === "string" && /^[A-Za-z0-9]{1,40}$/.test(replaceId)) {
        const ref = db.collection("composites").doc(replaceId);
        const tape = await ref.get();
        if (tape.exists && tape.get("artistId") === userId) {
            const old: string[] = tape.get("clipIds") ?? [];
            replacedOwnClipId = old[old.length - 1];
            const others = old.slice(0, -1);
            const kept = clipIds.filter((id) => others.includes(id));
            clipIds.splice(0, clipIds.length, ...kept);
            replaceRef = ref;
        } else {
            console.warn(`replace-composite ${replaceId} not found or not ${userId}'s: saving as a new tape`);
        }
    }

    // Who it's shared with (signed into the upload link). Checked again in
    // case the group was deleted since; anything off falls back to private,
    // never to public.
    const askedVisibility = event.data.metadata?.['visibility'];
    const askedGroupId = event.data.metadata?.['group-id'];
    let sharing = await checkSharing(db, userId, askedVisibility, askedGroupId);
    if ("error" in sharing) {
        console.warn(`Sharing ${askedVisibility}/${askedGroupId} no longer valid (${sharing.error}): saving as private`);
        sharing = { visibility: "private", groupId: null };
    }
    const clipRef = db.collection("clips").doc();
    const clipId = clipRef.id; // Get the ID here

    // The song is explicit if this layer is, or any layer it was recorded over
    const songExplicit = markedExplicit || await anyLayerExplicit(db, clipIds);
    // Everyone with a layer in it, so people who blocked any of them don't
    // get the tape (see blocking.ts)
    const layerDocs = clipIds.length > 0 ? await db.getAll(...clipIds.map((id) => db.collection("clips").doc(id))) : [];
    const layerArtistIds = [...new Set([userId, ...layerDocs.map((d) => d.get("artistId")).filter((a): a is string => typeof a === "string")])];

    // An uploaded track (audio picked from Files, signed into the upload
    // link), or a layer recorded over one: the tape stays private or in a
    // group, never public (see audience.ts). The link already refuses that,
    // so this only catches an upload made another way.
    const importedUpload = event.data.metadata?.['imported'] === 'true';
    const hasImported = importedUpload || layerDocs.some((d) => d.get("imported") === true);
    if (hasImported && isWideSharing(sharing.visibility)) {
        console.warn(`Uploaded track in a ${sharing.visibility} tape: saving as private`);
        sharing = { visibility: "private", groupId: null };
    }
    const sharingFields = sharing.visibility === "public"
        ? { visibility: "public" as const, groupId: FieldValue.delete() }
        : { visibility: sharing.visibility, groupId: sharing.groupId ?? FieldValue.delete() };

    // we need to make this a composite, how?
    await clipRef.set({
        path: filePath,
        title: songName,
        artistId: userId,
        artistName: docSnap.data()?.name,
        duration: audioDetails?.format?.duration ? audioDetails?.format?.duration : 0,
        uploadedAt: metadata[0].timeCreated,
        plays: 0,
        explicit: markedExplicit,
        // Audio picked from Files, not recorded in the app
        ...(importedUpload ? { imported: true } : {}),
    })

    clipIds.push(clipId);

    // The mix the creator set in the recorder. Only kept layers, 0..1;
    // full-volume layers are left out (missing = full volume).
    const volumes: Record<string, number> = {};
    const toVolume = (s: string | undefined) => {
        const v = Number(s);
        return Number.isFinite(v) ? Math.min(Math.max(v, 0), 1) : 1;
    };
    for (const pair of (event.data.metadata?.['volumes'] ?? '').split(',').filter(Boolean)) {
        const [id, value] = pair.split(':');
        const v = toVolume(value);
        if (clipIds.includes(id) && v < 1) volumes[id] = v;
    }
    const ownVolume = toVolume(event.data.metadata?.['own-volume']);
    if (ownVolume < 1) volumes[clipId] = ownVolume;

    if (replaceRef) {
        // Same tape (id, likes, plays, feeds), new layer of yours and new mix.
        // layerReplacedAt starts the check of the new audio (analyze-recording.ts).
        await replaceRef.update({
            title: songName,
            clipIds: clipIds,
            artistName: docSnap.data()?.name,
            duration: audioDetails?.format?.duration ? audioDetails?.format?.duration : 0,
            explicit: songExplicit,
            layerArtistIds,
            volumes: Object.keys(volumes).length > 0 ? volumes : FieldValue.delete(),
            // (Older app versions don't send sharing: keep what the tape had)
            ...(askedVisibility !== undefined || hasImported ? sharingFields : {}),
            hasImported: hasImported ? true : FieldValue.delete(),
            editedAt: Date.now(),
            layerReplacedAt: Date.now(),
        });
        // Your old layer goes too, unless someone recorded over this tape
        // since (their tapes play it), like deleting a tape
        if (replacedOwnClipId && replacedOwnClipId !== clipId) {
            const oldRef = db.collection("clips").doc(replacedOwnClipId);
            const [oldClip, usedElsewhere] = await Promise.all([
                oldRef.get(),
                db.collection("composites").where("clipIds", "array-contains", replacedOwnClipId).limit(1).get(),
            ]);
            if (oldClip.exists && oldClip.get("artistId") === userId && usedElsewhere.empty) {
                const oldPath = oldClip.get("path");
                if (typeof oldPath === "string" && oldPath) {
                    await bucket.file(oldPath).delete({ ignoreNotFound: true });
                }
                await oldRef.delete();
            }
        }
        return;
    }

    await db.collection("composites").doc().set({
        title: songName,
        artistId: userId,
        clipIds: clipIds,
        artistName: docSnap.data()?.name,
        duration: audioDetails?.format?.duration ? audioDetails?.format?.duration : 0,
        uploadedAt: metadata[0].timeCreated,
        likes: 0,
        randomKey: Math.random(),
        plays: 0,
        reported: false,
        explicit: songExplicit,
        layerArtistIds,
        // The mix: clipId -> volume 0..1, for layers not at full volume
        ...(Object.keys(volumes).length > 0 ? { volumes } : {}),
        // Who it's shared with (see audience.ts)
        visibility: sharing.visibility,
        ...(sharing.groupId ? { groupId: sharing.groupId } : {}),
        // Some layer is an uploaded track: the tape stays private or in a group
        ...(hasImported ? { hasImported: true } : {}),
    })
});

export default generateClipMetadata;
