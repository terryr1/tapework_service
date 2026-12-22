/* eslint-disable */

import { Firestore } from "firebase-admin/firestore";

/**
 * Who a tape is shared with, picked by whoever saves it:
 * - "public" (or no field: every tape from before this existed): anyone
 * - "followers": people who follow the tape's artist, now
 * - "group": the members of one of the artist's groups, now
 *   (users/<artistId>/groups/<groupId>.memberIds), so adding someone to a
 *   group lets them see its earlier tapes too, and removing them stops it
 * - "private": only the artist
 * The artist always sees their own tapes.
 *
 * Speed: public tapes need no reads. Each other tape needs at most one
 * small read (a follow or a group), cached for the rest of the request, so
 * a list of tapes from the same artist or group reads it once.
 */

export type Visibility = "public" | "followers" | "group" | "private";
export const VISIBILITIES: Visibility[] = ["public", "followers", "group", "private"];

export const MAX_GROUPS = 50;
export const MAX_GROUP_MEMBERS = 200;
export const MAX_GROUP_NAME = 40;

/** A tape's sharing, with anything missing or unknown read as public */
export const visibilityOf = (data: { visibility?: unknown } | undefined | null): Visibility =>
    VISIBILITIES.includes(data?.visibility as Visibility) ? (data!.visibility as Visibility) : "public";

export const isPublic = (data: { visibility?: unknown } | undefined | null) => visibilityOf(data) === "public";

export const groupRef = (db: Firestore, artistId: string, groupId: string) =>
    db.collection("users").doc(artistId).collection("groups").doc(groupId);

/** Checks tapes for one viewer, caching follows and groups per request */
export const audienceFor = (db: Firestore, viewerUid: string) => {
    const follows = new Map<string, Promise<boolean>>();
    const groups = new Map<string, Promise<boolean>>();

    const follows_ = (artistId: string) => {
        let p = follows.get(artistId);
        if (!p) {
            p = db.collection("users").doc(artistId).collection("subscribers").doc(viewerUid).get()
                .then((d) => d.exists).catch(() => false);
            follows.set(artistId, p);
        }
        return p;
    };
    const inGroup = (artistId: string, groupId: string) => {
        const key = `${artistId}/${groupId}`;
        let p = groups.get(key);
        if (!p) {
            p = groupRef(db, artistId, groupId).get()
                .then((d) => Array.isArray(d.get("memberIds")) && (d.get("memberIds") as unknown[]).includes(viewerUid))
                .catch(() => false);
            groups.set(key, p);
        }
        return p;
    };

    /** Whether this viewer may see the tape */
    const canSee = async (data: { visibility?: unknown; artistId?: unknown; groupId?: unknown } | undefined | null): Promise<boolean> => {
        if (!data) return false;
        const v = visibilityOf(data);
        if (v === "public") return true;
        const artistId = typeof data.artistId === "string" ? data.artistId : "";
        if (!artistId) return false;
        if (artistId === viewerUid) return true;
        if (v === "private") return false;
        if (v === "followers") return follows_(artistId);
        // Group: a missing group (deleted) shows to no one but the artist
        return typeof data.groupId === "string" && !!data.groupId && inGroup(artistId, data.groupId);
    };

    /** The items whose tape this viewer may see, in their order */
    const filter = async <T>(items: T[], dataOf: (item: T) => any): Promise<T[]> => {
        const allowed = await Promise.all(items.map((item) => canSee(dataOf(item))));
        return items.filter((_, i) => allowed[i]);
    };

    return { canSee, filter };
};

/**
 * Checks the sharing the app asked for when saving: one of the options, and
 * for a group, one of the saver's own groups. Returns what to store, or an
 * error message. Missing means public (older app versions don't send it).
 */
export const checkSharing = async (
    db: Firestore,
    uid: string,
    visibility: unknown,
    groupId: unknown,
): Promise<{ visibility: Visibility; groupId: string | null } | { error: string }> => {
    if (visibility === undefined || visibility === null || visibility === "") return { visibility: "public", groupId: null };
    if (!VISIBILITIES.includes(visibility as Visibility)) return { error: "Unknown sharing option" };
    if (visibility !== "group") return { visibility: visibility as Visibility, groupId: null };
    if (typeof groupId !== "string" || !/^[A-Za-z0-9]{1,40}$/.test(groupId)) return { error: "Pick a group" };
    const group = await groupRef(db, uid, groupId).get();
    if (!group.exists) return { error: "That group doesn't exist anymore" };
    return { visibility: "group", groupId };
};

/**
 * Uploaded tracks (audio picked from the Files app, not recorded in the app)
 * can only be heard by the artist's private and group tapes: a band's own
 * bounces and stems stay inside the band. A tape with an uploaded track in
 * any layer follows the same rule, so recording over one can't make it public.
 */
export const UPLOADED_TRACK_MESSAGE =
    "A tape with an uploaded track can only be private or shared with a group.";

/** Sharing that anyone outside a group or the artist could reach */
export const isWideSharing = (visibility: Visibility) => visibility === "public" || visibility === "followers";

/** Whether any of these layers is an uploaded track */
export const anyLayerImported = async (db: Firestore, clipIds: string[]) => {
    if (clipIds.length === 0) return false;
    const docs = await db.getAll(...clipIds.map((id) => db.collection("clips").doc(id)));
    return docs.some((d) => d.get("imported") === true);
};
