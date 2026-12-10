/* eslint-disable */

import * as admin from "firebase-admin";
import { Storage } from "@google-cloud/storage";
import { FieldValue, Firestore, getFirestore } from "firebase-admin/firestore";
import { onDocumentCreated, onDocumentUpdated } from "firebase-functions/v2/firestore";

/**
 * Moderation of reported songs, and bans.
 *
 * 1. Three different people report a song as inappropriate -> it's hidden
 *    everywhere and added to the review queue (moderationQueue/{songId}).
 * 2. checkReportedSong sends each of its layers to Gemini, which listens and
 *    answers allowed / not_allowed.
 *    - Any layer not allowed (sexual, violent, hateful or child-
 *      exploitation content): that layer is removed (and every song using
 *      it), and its artist gets a strike.
 *    - Otherwise, or if the check fails: status "needs_review". The song
 *      stays hidden until you review it.
 * 3. A third strike bans the artist: sign-in is disabled and their songs
 *    are hidden, but nothing is deleted. bans/{uid} keeps the record.
 *
 * Your decisions, made by editing the docs (e.g. in the Firebase console,
 * database "tapework"):
 * - moderationQueue/{songId}.status = "restore": show the song again
 * - moderationQueue/{songId}.status = "remove": remove it. Removes the
 *   song's newest layer (the artist's own) unless removeClipIds lists others.
 * - bans/{uid}.status = "reinstate": appeal granted. Sign-in re-enabled,
 *   songs shown again, strikes back to 0.
 *
 * "Removed" files aren't deleted: they're moved to quarantine/ (not
 * playable), so a wrong call can be undone and evidence is kept if a
 * report ever needs to go to the authorities.
 */

const DATABASE = "tapework";
const BUCKET = "tapework-uploads";
export const REPORTS_TO_HIDE = 3;
export const STRIKES_TO_BAN = 3;
// What the AI check looks for
const FLAG_CATEGORIES = ["sexual", "violence", "hate", "child_exploitation"];
// Gemini Developer API. Until GEMINI_API_KEY is set, the AI step is skipped
// and every queued song waits for your review (still hidden).
// To turn it on: put GEMINI_API_KEY=<key> in functions/.env (kept out of
// git) and redeploy. Before launch, move it to Secret Manager
// (defineSecret) instead.
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-flash-latest";
const geminiKey = () => process.env.GEMINI_API_KEY || "";

const storage = new Storage();
const db = () => getFirestore(DATABASE);

/** A song others may see: not hidden by reports or a ban, and not removed */
export const isVisible = (data: admin.firestore.DocumentData | undefined) =>
    !!data && data.hidden !== true && data.removed !== true;

/** A song this viewer may see: their own hidden songs still show to them */
export const isVisibleTo = (data: admin.firestore.DocumentData | undefined, uid: string) =>
    !!data && data.removed !== true && (data.hidden !== true || data.artistId === uid);

/**
 * Counts an "inappropriate" report, once per person per song. The third
 * person hides the song and queues it for checking.
 */
export const recordInappropriateReport = (fs: Firestore, compositeId: string, uid: string) =>
    fs.runTransaction(async (tx) => {
        const songRef = fs.collection("composites").doc(compositeId);
        const reporterRef = songRef.collection("reporters").doc(uid);
        const [song, reporter] = await Promise.all([tx.get(songRef), tx.get(reporterRef)]);
        if (!song.exists || reporter.exists) return;
        const count = Number(song.get("inappropriateReports") ?? 0) + 1;
        tx.set(reporterRef, { reportedAt: FieldValue.serverTimestamp() });
        const update: Record<string, unknown> = { inappropriateReports: count };
        if (count >= REPORTS_TO_HIDE && song.get("hidden") !== true && song.get("removed") !== true) {
            update.hidden = true;
            update.hiddenReason = "reports";
            tx.set(fs.collection("moderationQueue").doc(compositeId), {
                compositeId,
                artistId: song.get("artistId") ?? null,
                title: song.get("title") ?? null,
                reportCount: count,
                status: "checking",
                createdAt: FieldValue.serverTimestamp(),
            });
        }
        tx.update(songRef, update);
    });

type LayerVerdict = { clipId: string; flagged: boolean; categories?: string[]; reason?: string; error?: string };

const PROMPT = `You are a content moderator for a music app where people record short audio layers over each other's songs.
Listen to this audio clip and decide whether it may stay on the app.

NOT allowed (verdict "not_allowed"):
- sexual content: sexual sounds (moaning, intercourse, etc.), pornographic audio, or descriptions of sexual acts
- anything sexual involving minors (child_exploitation)
- graphic violence or real threats of violence
- hate speech attacking people for a protected characteristic

Allowed (verdict "allowed"): music, singing, rapping and speech, including swearing, mature or edgy lyrics, and fictional violence in lyrics.

Reply with JSON only.`;

const RESPONSE_SCHEMA = {
    type: "OBJECT",
    properties: {
        verdict: { type: "STRING", enum: ["allowed", "not_allowed"] },
        categories: { type: "ARRAY", items: { type: "STRING", enum: FLAG_CATEGORIES } },
        reason: { type: "STRING" },
    },
    required: ["verdict"],
};

/** One layer's audio through Gemini, which says allowed or not_allowed */
const checkLayer = async (fs: Firestore, clipId: string, apiKey: string): Promise<LayerVerdict> => {
    try {
        const clip = await fs.collection("clips").doc(clipId).get();
        const path = clip.get("path") as string | undefined;
        if (!path) return { clipId, flagged: false, error: "no file" };
        const [audio] = await storage.bucket(BUCKET).file(path).download();
        const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
                body: JSON.stringify({
                    contents: [{
                        role: "user",
                        parts: [
                            { inline_data: { mime_type: path.endsWith(".mp3") ? "audio/mpeg" : "audio/mp4", data: audio.toString("base64") } },
                            { text: PROMPT },
                        ],
                    }],
                    // Moderation needs to judge the content, not refuse it
                    safetySettings: [
                        "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_HATE_SPEECH",
                        "HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_DANGEROUS_CONTENT",
                    ].map((category) => ({ category, threshold: "BLOCK_NONE" })),
                    generationConfig: { responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA, temperature: 0 },
                }),
            },
        );
        if (!res.ok) return { clipId, flagged: false, error: `gemini ${res.status}: ${(await res.text()).slice(0, 200)}` };
        const body = await res.json();
        // Refusing to even answer about it counts as not allowed
        const blocked = body?.promptFeedback?.blockReason || body?.candidates?.[0]?.finishReason === "SAFETY";
        if (blocked) return { clipId, flagged: true, categories: ["blocked"], reason: String(blocked) };
        const text = body?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "";
        const answer = JSON.parse(text);
        return {
            clipId,
            flagged: answer?.verdict === "not_allowed",
            categories: Array.isArray(answer?.categories) ? answer.categories : [],
            reason: typeof answer?.reason === "string" ? answer.reason.slice(0, 500) : undefined,
        };
    } catch (error) {
        return { clipId, flagged: false, error: String(error).slice(0, 200) };
    }
};

/** Hides a banned person's songs (marked so a reinstatement only undoes these) */
const hideArtistSongs = async (fs: Firestore, uid: string) => {
    const songs = await fs.collection("composites").where("artistId", "==", uid).get();
    const batch = fs.batch();
    songs.docs
        .filter((d) => d.get("hidden") !== true)
        .forEach((d) => batch.update(d.ref, { hidden: true, hiddenReason: "ban" }));
    await batch.commit();
};

/** Ban: sign-in disabled and songs hidden. Nothing is deleted. */
const banUser = async (fs: Firestore, uid: string, strikes: number) => {
    await admin.auth().updateUser(uid, { disabled: true }).catch((e) => console.error("Could not disable", uid, e));
    await admin.auth().revokeRefreshTokens(uid).catch(() => { });
    await fs.collection("users").doc(uid).set({ banned: true, bannedAt: Date.now() }, { merge: true });
    await hideArtistSongs(fs, uid);
    await fs.collection("bans").doc(uid).set({
        uid,
        strikes,
        status: "banned",
        createdAt: FieldValue.serverTimestamp(),
    });
    console.warn(`Banned ${uid} after ${strikes} strikes`);
};

/**
 * Removes a layer: its file goes to quarantine/, every song using it is
 * removed, and its artist gets a strike (a third strike bans them).
 */
export const removeLayer = async (fs: Firestore, clipId: string, reason: string) => {
    const clipRef = fs.collection("clips").doc(clipId);
    const clip = await clipRef.get();
    if (!clip.exists || clip.get("removed") === true) return;
    const path = clip.get("path") as string | undefined;
    const artistId = clip.get("artistId") as string | undefined;

    if (path) {
        const file = storage.bucket(BUCKET).file(path);
        try {
            await file.copy(storage.bucket(BUCKET).file(`quarantine/${path}`));
            await file.delete({ ignoreNotFound: true });
        } catch (error) {
            console.error("Could not quarantine", path, error);
        }
    }
    await clipRef.update({ removed: true, removedReason: reason, removedAt: Date.now() });

    const songs = await fs.collection("composites").where("clipIds", "array-contains", clipId).get();
    const batch = fs.batch();
    songs.docs.forEach((d) => batch.update(d.ref, { removed: true, hidden: true, removedReason: reason }));
    await batch.commit();

    if (!artistId) return;
    const strikes = await fs.runTransaction(async (tx) => {
        const userRef = fs.collection("users").doc(artistId);
        const user = await tx.get(userRef);
        const next = Number(user.get("strikes") ?? 0) + 1;
        tx.set(userRef, { strikes: next }, { merge: true });
        return { next, banned: user.get("banned") === true };
    });
    if (strikes.next >= STRIKES_TO_BAN && !strikes.banned) {
        await banUser(fs, artistId, strikes.next);
    }
};

/**
 * Undoes removeLayer: the file comes back out of quarantine/, the layer and
 * the tapes it removed are shown again, and its artist's strike is taken back.
 * (A ban that strike caused stays until you reinstate it in bans/{uid}.)
 */
export const restoreLayer = async (fs: Firestore, clipId: string) => {
    const clipRef = fs.collection("clips").doc(clipId);
    const clip = await clipRef.get();
    if (!clip.exists || clip.get("removed") !== true) return;
    const path = clip.get("path") as string | undefined;
    const reason = clip.get("removedReason");
    if (path) {
        const quarantined = storage.bucket(BUCKET).file(`quarantine/${path}`);
        try {
            await quarantined.copy(storage.bucket(BUCKET).file(path));
            await quarantined.delete({ ignoreNotFound: true });
        } catch (error) {
            console.error("Could not restore", path, error);
            return;
        }
    }
    await clipRef.update({ removed: false, removedReason: FieldValue.delete(), removedAt: FieldValue.delete() });

    const songs = await fs.collection("composites").where("clipIds", "array-contains", clipId).get();
    const batch = fs.batch();
    songs.docs
        .filter((d) => d.get("removed") === true && d.get("removedReason") === reason)
        .forEach((d) => batch.update(d.ref, { removed: false, hidden: false, removedReason: FieldValue.delete() }));
    await batch.commit();

    const artistId = clip.get("artistId") as string | undefined;
    if (artistId) {
        await fs.runTransaction(async (tx) => {
            const userRef = fs.collection("users").doc(artistId);
            const user = await tx.get(userRef);
            tx.set(userRef, { strikes: Math.max(Number(user.get("strikes") ?? 0) - 1, 0) }, { merge: true });
        });
    }
};

/** A song entering the queue: check every layer with Gemini */
export const checkReportedSong = onDocumentCreated(
    { document: "moderationQueue/{songId}", database: DATABASE, timeoutSeconds: 300, memory: "512MiB" },
    async (event) => {
        const fs = db();
        const songId = event.params.songId;
        // Removed when it was uploaded (analyze-recording.ts): already
        // checked, it just waits for your review
        if (event.data?.get("source") === "upload") return;
        const queueRef = fs.collection("moderationQueue").doc(songId);
        const song = await fs.collection("composites").doc(songId).get();
        if (!song.exists) {
            await queueRef.update({ status: "closed", note: "song no longer exists" });
            return;
        }

        const apiKey = geminiKey();
        const clipIds: string[] = song.get("clipIds") ?? [];
        const verdicts = apiKey
            ? await Promise.all(clipIds.map((id) => checkLayer(fs, id, apiKey)))
            : [];
        const flagged = verdicts.filter((v) => v.flagged);

        if (flagged.length > 0) {
            for (const v of flagged) await removeLayer(fs, v.clipId, "ai");
            await queueRef.update({
                status: "removed",
                decidedBy: "ai",
                removedClipIds: flagged.map((v) => v.clipId),
                verdicts,
                checkedAt: FieldValue.serverTimestamp(),
            });
            return;
        }
        await queueRef.update({
            status: "needs_review",
            verdicts,
            ...(apiKey ? {} : { note: "AI check not set up yet (GEMINI_API_KEY)" }),
            checkedAt: FieldValue.serverTimestamp(),
        });
    });

/** Your call on a queued song: "restore" or "remove" */
export const onModerationDecision = onDocumentUpdated(
    { document: "moderationQueue/{songId}", database: DATABASE },
    async (event) => {
        const before = event.data?.before.data();
        const after = event.data?.after.data();
        if (!after || before?.status === after.status) return;
        const fs = db();
        const songId = event.params.songId;
        const songRef = fs.collection("composites").doc(songId);
        const queueRef = fs.collection("moderationQueue").doc(songId);

        if (after.status === "restore" && after.source === "upload") {
            // Removed by the upload check, and you disagree: put the layer
            // and its tapes back, and take the strike away
            for (const id of (after.removedClipIds ?? []) as string[]) await restoreLayer(fs, id);
            await queueRef.update({ status: "restored", decidedBy: "you", decidedAt: FieldValue.serverTimestamp() });
        } else if (after.status === "restore") {
            const song = await songRef.get();
            if (song.exists && song.get("removed") !== true) {
                // Reporters stay recorded, so the same people can't hide it again
                await songRef.update({ hidden: false, hiddenReason: FieldValue.delete(), inappropriateReports: 0 });
            }
            await queueRef.update({ status: "restored", decidedBy: "you", decidedAt: FieldValue.serverTimestamp() });
        } else if (after.status === "remove") {
            const song = await songRef.get();
            const clipIds: string[] = song.get("clipIds") ?? [];
            const chosen: string[] = Array.isArray(after.removeClipIds) && after.removeClipIds.length > 0
                ? after.removeClipIds
                : clipIds.slice(-1); // the artist's own, newest layer
            for (const id of chosen) await removeLayer(fs, id, "review");
            await queueRef.update({ status: "removed", decidedBy: "you", removedClipIds: chosen, decidedAt: FieldValue.serverTimestamp() });
        }
    });

/** Appeal granted: bans/{uid}.status = "reinstate" */
export const onBanDecision = onDocumentUpdated(
    { document: "bans/{uid}", database: DATABASE },
    async (event) => {
        const before = event.data?.before.data();
        const after = event.data?.after.data();
        if (!after || before?.status === after.status || after.status !== "reinstate") return;
        const fs = db();
        const uid = event.params.uid;
        await admin.auth().updateUser(uid, { disabled: false });
        await fs.collection("users").doc(uid).set({ banned: false, strikes: 0 }, { merge: true });
        const songs = await fs.collection("composites").where("artistId", "==", uid).where("hiddenReason", "==", "ban").get();
        const batch = fs.batch();
        songs.docs.forEach((d) => batch.update(d.ref, { hidden: false, hiddenReason: FieldValue.delete() }));
        await batch.commit();
        await fs.collection("bans").doc(uid).update({ status: "reinstated", reinstatedAt: FieldValue.serverTimestamp() });
    });
