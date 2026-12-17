/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { randomBytes } from "crypto";
import { Request, Response } from "express";
import { FieldValue, Firestore } from "firebase-admin/firestore";
import { audienceFor, groupRef, MAX_GROUP_MEMBERS, visibilityOf } from "./audience";
import { isVisibleTo } from "./moderation";
import { WEB_ORIGIN } from "./env";

/**
 * Sharing a tape by link. From a tape you're listening to, "Share tape"
 * gives a link to it:
 *
 * - Public: a plain link.
 * - Followers-only: a plain link; it opens only for people who follow the
 *   artist (the same check as everywhere else).
 * - In a group: the link carries the group's invite code, and whoever opens
 *   it is added to the group (so they hear this tape and the group's other
 *   tapes). Anyone who can hear the tape can pass the link on. Deleting the
 *   group stops its links (its tapes become private again).
 * - Private: can't be shared as it is. The app asks the artist to put it in
 *   a group first.
 *
 * Links look like <hosting site>/t/<tapeId>?i=<invite code>.
 */

/** A random code for a group's invite links (12 URL-safe characters) */
export const newInviteCode = () => randomBytes(9).toString("base64url");

const tapeLink = (compositeId: string, code?: string) =>
    `${WEB_ORIGIN}/t/${compositeId}${code ? `?i=${encodeURIComponent(code)}` : ""}`;

const callerOf = async (request: Request, response: Response): Promise<string | null> => {
    const header = (request.headers["x-forwarded-authorization"] as string) || "";
    if (!header.startsWith("Bearer ")) {
        response.status(401).send("Unauthorized");
        return null;
    }
    try {
        return (await admin.auth().verifyIdToken(header.split(" ")[1])).uid;
    } catch {
        response.status(401).send("Unauthorized");
        return null;
    }
};

const tapeIdOf = (body: any): string | null =>
    typeof body?.compositeId === "string" && /^[A-Za-z0-9]{1,40}$/.test(body.compositeId) ? body.compositeId : null;

const notFound = (response: Response) =>
    response.status(404).send({ error: "not_found", message: "This tape isn't available." });

/**
 * POST { compositeId }: the link to share a tape you can hear.
 * { link, visibility } or, for your own private tape, { needsGroup: true }.
 */
export const shareTape = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }
        const uid = await callerOf(request, response);
        if (!uid) return;
        const compositeId = tapeIdOf(request.body);
        if (!compositeId) {
            response.status(400).send({ error: "bad_request", message: "compositeId is required" });
            return;
        }

        try {
            const tape = await db.collection("composites").doc(compositeId).get();
            // Not there, hidden, or not shared with you: the same answer
            if (!tape.exists || !isVisibleTo(tape.data(), uid) || !(await audienceFor(db, uid).canSee(tape.data()))) {
                notFound(response);
                return;
            }
            const visibility = visibilityOf(tape.data());

            if (visibility === "private") {
                // Only the artist can see it, so only they get here
                response.status(200).send({ needsGroup: true });
                return;
            }
            if (visibility !== "group") {
                response.status(200).send({ link: tapeLink(compositeId), visibility });
                return;
            }

            const artistId = tape.get("artistId") as string;
            const ref = groupRef(db, artistId, tape.get("groupId") as string);
            const group = await ref.get();
            if (!group.exists) {
                // The group was deleted: the tape is the artist's alone again
                if (uid === artistId) response.status(200).send({ needsGroup: true });
                else notFound(response);
                return;
            }
            let code = group.get("inviteCode") as string | undefined;
            if (!code) {
                // Groups made before invite links get their code the first time
                code = newInviteCode();
                await ref.update({ inviteCode: code });
            }
            response.status(200).send({ link: tapeLink(compositeId, code), visibility });
        } catch (error) {
            console.error("Error sharing tape:", error);
            response.status(500).send({ error: "internal", message: "Internal server error" });
        }
    });

/**
 * POST { compositeId, code? }: what the app does when a shared link is
 * opened. Adds the person to the tape's group when the code is the group's
 * current one. Returns { ok: true, artistId, compositeId, joined?, groupName? }
 * when they can hear the tape, or an error:
 * - 403 followers_only (with artistId and artistName): follow them to listen
 * - 404: no such tape, or not for you
 */
export const joinTape = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }
        const uid = await callerOf(request, response);
        if (!uid) return;
        const compositeId = tapeIdOf(request.body);
        if (!compositeId) {
            response.status(400).send({ error: "bad_request", message: "compositeId is required" });
            return;
        }
        const code = typeof request.body?.code === "string" ? request.body.code : "";

        try {
            const tape = await db.collection("composites").doc(compositeId).get();
            if (!tape.exists || !isVisibleTo(tape.data(), uid)) {
                notFound(response);
                return;
            }
            const artistId = tape.get("artistId") as string;
            const audience = audienceFor(db, uid);
            const ok = { ok: true, artistId, compositeId };

            if (await audience.canSee(tape.data())) {
                response.status(200).send(ok);
                return;
            }

            const visibility = visibilityOf(tape.data());
            if (visibility === "followers") {
                response.status(403).send({ error: "followers_only", artistId, artistName: tape.get("artistName") ?? "" });
                return;
            }
            if (visibility !== "group" || !code) {
                notFound(response);
                return;
            }

            // A group tape and not (yet) in the group: the group's code lets you in
            const ref = groupRef(db, artistId, tape.get("groupId") as string);
            const joined = await db.runTransaction(async (tx) => {
                const group = await tx.get(ref);
                if (!group.exists || group.get("inviteCode") !== code) return null;
                const members: string[] = group.get("memberIds") ?? [];
                if (members.length >= MAX_GROUP_MEMBERS) return "full" as const;
                tx.update(ref, { memberIds: FieldValue.arrayUnion(uid), updatedAt: Date.now() });
                return { name: (group.get("name") as string) || "" };
            });
            if (joined === "full") {
                response.status(409).send({ error: "group_full", message: "That group is full." });
                return;
            }
            if (!joined) {
                notFound(response);
                return;
            }
            response.status(200).send({ ...ok, joined: true, groupName: joined.name });
        } catch (error) {
            console.error("Error joining tape:", error);
            response.status(500).send({ error: "internal", message: "Internal server error" });
        }
    });
