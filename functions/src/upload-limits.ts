/* eslint-disable */

import * as admin from "firebase-admin";
import { Firestore } from "firebase-admin/firestore";
import { ENV } from "./env";

/**
 * Recording limits:
 * - each recording is at most MAX_RECORDING_SECONDS long
 * - each person saves at most MAX_RECORDINGS_PER_DAY recordings a day
 *
 * The day is the calendar day in LIMIT_TIME_ZONE (resets at midnight there).
 * The count lives on the user doc (recordingsDay, recordingsToday). It's
 * checked when the app asks for an upload link (getUploadUrl) and counted,
 * in a transaction, when the recording is saved (generateClipMetadata),
 * which also deletes uploads over either limit, so old app versions and
 * scripts can't get around them.
 */

// 3 minutes per layer (a 3-minute take at 128 kbps is about 2.9 MB, under
// the 5 MB upload limit in get-upload-url.ts)
export const MAX_RECORDING_SECONDS = 3 * 60;
// A little slack for encoder padding at the end of a full-length take
export const DURATION_SLACK_SECONDS = 1.5;
// Production: 5 a day. Beta has no limit: every beta account is treated as
// premium, so testers can save as many as they like.
export const MAX_RECORDINGS_PER_DAY = ENV === "beta" ? Number.POSITIVE_INFINITY : 5;
// Most layers a song can have, the new recording included
export const MAX_LAYERS = 9;
export const LIMIT_TIME_ZONE = "America/New_York";

/** Today's date in LIMIT_TIME_ZONE, e.g. "2026-12-07" */
export const limitDay = (now = new Date()) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: LIMIT_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

/**
 * How many recordings this user has saved today. Accounts with
 * unlimitedUploads: true (set by hand, e.g. the ccMixter seed accounts)
 * always count as 0, so the daily limit never applies to them.
 */
export const recordingsToday = (userData: admin.firestore.DocumentData | undefined) =>
    userData?.unlimitedUploads === true ? 0
        : userData?.recordingsDay === limitDay() ? Number(userData?.recordingsToday ?? 0) : 0;

/**
 * Counts one saved recording for today. Returns false (and counts nothing)
 * if the user is already at the daily limit.
 */
export const countRecording = async (db: Firestore, uid: string) => {
    // No limit (beta): nothing to count, so no database write either
    if (!Number.isFinite(MAX_RECORDINGS_PER_DAY)) return true;
    return db.runTransaction(async (tx) => {
        const ref = db.collection("users").doc(uid);
        const snap = await tx.get(ref);
        if (snap.get("unlimitedUploads") === true) return true;
        const used = recordingsToday(snap.data());
        if (used >= MAX_RECORDINGS_PER_DAY) return false;
        tx.set(ref, { recordingsDay: limitDay(), recordingsToday: used + 1 }, { merge: true });
        return true;
    });
};
