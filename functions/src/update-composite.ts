/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { FieldValue, Firestore } from "firebase-admin/firestore";
import { anyLayerImported, checkSharing, isWideSharing, UPLOADED_TRACK_MESSAGE, Visibility } from "./audience";

// "clipId:0.60,clipId:1.00", the same format as the upload link's mix
const VOLUMES_FORMAT = /^[A-Za-z0-9]{1,40}:(0(\.\d{1,3})?|1(\.0{1,3})?)(,[A-Za-z0-9]{1,40}:(0(\.\d{1,3})?|1(\.0{1,3})?))*$/;
const MAX_TITLE_LENGTH = 100;

/**
 * Edits one of the signed-in user's tapes without new audio: its name, the
 * volume of each layer, and which of the layers it was recorded over it
 * keeps. Your own layer (the last one) always stays and its audio is
 * untouched. Re-recording it goes through the upload instead (see
 * replace-composite in get-upload-url.ts).
 *
 * POST { compositeId, title, clipIds: "id,id" (the other layers kept),
 * volumes?: "id:0.60,..." (any layer, yours included) }. Only the tape's
 * artist can edit it.
 *
 * The tape keeps its id, likes, plays and place in feeds. Its explicit
 * label is never turned off here, even if an explicit layer is dropped.
 */
const updateComposite = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }

        const authHeader: string =
            request.headers["x-forwarded-authorization"] as string || "";
        if (!authHeader.startsWith("Bearer ")) {
            response.status(401).send("Unauthorized");
            return;
        }
        let uid: string;
        try {
            uid = (await admin.auth().verifyIdToken(authHeader.split(" ")[1])).uid;
        } catch {
            response.status(401).send("Unauthorized");
            return;
        }

        const { compositeId, title, clipIds, volumes, visibility, groupId } = request.body ?? {};
        if (typeof compositeId !== "string" || !compositeId || compositeId.includes("/")) {
            response.status(400).send({ error: "bad_request", message: "compositeId is required" });
            return;
        }
        // Only who can hear it (no name, layers or mix): used to put a private
        // tape in a new group so it can be shared by link
        if (title === undefined && clipIds === undefined && volumes === undefined && visibility !== undefined) {
            try {
                const ref = db.collection("composites").doc(compositeId);
                const tape = await ref.get();
                if (!tape.exists) {
                    response.status(404).send({ error: "not_found", message: "Tape not found" });
                    return;
                }
                if (tape.get("artistId") !== uid) {
                    response.status(403).send({ error: "forbidden", message: "You can only edit your own tapes" });
                    return;
                }
                const sharing = await checkSharing(db, uid, visibility, groupId);
                if ("error" in sharing) {
                    response.status(400).send({ error: "bad_sharing", message: sharing.error });
                    return;
                }
                // A tape with an uploaded track can't be made public
                if (isWideSharing(sharing.visibility) && (tape.get("hasImported") === true || await anyLayerImported(db, tape.get("clipIds") ?? []))) {
                    response.status(400).send({ error: "uploaded_track_private", message: UPLOADED_TRACK_MESSAGE });
                    return;
                }
                await ref.update({ visibility: sharing.visibility, groupId: sharing.groupId ?? FieldValue.delete(), editedAt: Date.now() });
                response.status(200).send({ compositeId, visibility: sharing.visibility, groupId: sharing.groupId });
            } catch (error) {
                console.error("Error changing who can hear a tape:", error);
                response.status(500).send({ error: "internal", message: "Internal server error" });
            }
            return;
        }
        const name = typeof title === "string" ? title.trim() : "";
        if (!name || name.length > MAX_TITLE_LENGTH) {
            response.status(400).send({ error: "bad_title", message: `Give your tape a name (up to ${MAX_TITLE_LENGTH} characters).` });
            return;
        }
        if (typeof clipIds !== "string") {
            response.status(400).send({ error: "bad_request", message: "clipIds is required" });
            return;
        }
        if (volumes !== undefined && volumes !== "" && (typeof volumes !== "string" || !VOLUMES_FORMAT.test(volumes))) {
            response.status(400).send({ error: "bad_request", message: "volumes is malformed" });
            return;
        }

        try {
            const ref = db.collection("composites").doc(compositeId);
            const tape = await ref.get();
            if (!tape.exists) {
                response.status(404).send({ error: "not_found", message: "Tape not found" });
                return;
            }
            if (tape.get("artistId") !== uid) {
                response.status(403).send({ error: "forbidden", message: "You can only edit your own tapes" });
                return;
            }

            // Your layer is the last one; the others can only be kept or
            // dropped (never added), in their original order
            const current: string[] = tape.get("clipIds") ?? [];
            const ownClipId = current[current.length - 1];
            if (!ownClipId) {
                response.status(409).send({ error: "no_layer", message: "This tape has no layer of yours to edit" });
                return;
            }
            const others = current.slice(0, -1);
            const wanted = new Set(clipIds.split(",").filter(Boolean));
            const kept = others.filter((id) => wanted.has(id));
            const nextClipIds = [...kept, ownClipId];

            // The mix: only for layers in the tape, and only below full volume
            const mix: Record<string, number> = {};
            for (const pair of (typeof volumes === "string" ? volumes : "").split(",").filter(Boolean)) {
                const [id, value] = pair.split(":");
                const v = Math.min(Math.max(Number(value), 0), 1);
                if (nextClipIds.includes(id) && Number.isFinite(v) && v < 1) mix[id] = v;
            }

            // Who it's shared with (left as it is when not sent)
            let sharingFields: Record<string, unknown> = {};
            if (visibility !== undefined) {
                const sharing = await checkSharing(db, uid, visibility, groupId);
                if ("error" in sharing) {
                    response.status(400).send({ error: "bad_sharing", message: sharing.error });
                    return;
                }
                sharingFields = { visibility: sharing.visibility, groupId: sharing.groupId ?? FieldValue.delete() };
            }

            // Everyone with a layer in it, for blocking (see blocking.ts)
            const layerDocs = kept.length > 0 ? await db.getAll(...kept.map((id) => db.collection("clips").doc(id))) : [];
            const layerArtistIds = [...new Set([uid, ...layerDocs.map((d) => d.get("artistId")).filter((a): a is string => typeof a === "string")])];

            // Your layer, to rename it, and to see whether it's an uploaded track
            const ownClip = db.collection("clips").doc(ownClipId);
            const ownSnap = await ownClip.get();

            // An uploaded track in any layer keeps the tape private or in a
            // group (see audience.ts)
            const hasImported = ownSnap.get("imported") === true || layerDocs.some((d) => d.get("imported") === true);
            if (hasImported && sharingFields.visibility !== undefined && isWideSharing(sharingFields.visibility as Visibility)) {
                response.status(400).send({ error: "uploaded_track_private", message: UPLOADED_TRACK_MESSAGE });
                return;
            }

            const batch = db.batch();
            batch.update(ref, {
                title: name,
                clipIds: nextClipIds,
                volumes: Object.keys(mix).length > 0 ? mix : FieldValue.delete(),
                layerArtistIds,
                hasImported: hasImported ? true : FieldValue.delete(),
                ...sharingFields,
                editedAt: Date.now(),
            });
            // The tape's name shows from your layer in players, so rename it too
            if (ownSnap.exists && ownSnap.get("artistId") === uid) {
                batch.update(ownClip, { title: name });
            }
            await batch.commit();

            response.status(200).send({ compositeId, title: name, clipIds: nextClipIds, volumes: mix });
        } catch (error) {
            console.error("Error editing tape:", error);
            response.status(500).send({ error: "internal", message: "Internal server error" });
        }
    });

export default updateComposite;
