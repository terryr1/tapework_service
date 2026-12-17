/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { groupRef, MAX_GROUP_MEMBERS, MAX_GROUP_NAME, MAX_GROUPS } from "./audience";
import { newInviteCode } from "./share";

/**
 * Sharing groups: a name and some people, made by an artist to share tapes
 * with just them (a band, say). users/<uid>/groups/<groupId> holds
 * { name, memberIds, createdAt, updatedAt }. Only the artist sees their
 * groups; members aren't told and can't see the group or its name.
 */

// Followers listed to pick group members from
const MAX_FOLLOWERS_LISTED = 500;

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

/** The people with these ids, for showing: { userId, name, handle } */
const peopleOf = async (db: Firestore, ids: string[]) => {
    if (ids.length === 0) return [];
    const docs = await db.getAll(...ids.map((id) => db.collection("users").doc(id)));
    return docs
        .filter((d) => d.exists)
        .map((d) => ({ userId: d.id, name: (d.get("name") as string) || "", handle: (d.get("handle") as string) || "" }));
};

/**
 * GET: your groups, and your followers to pick members from.
 * { groups: [{ groupId, name, memberIds, members: [{ userId, name, handle }] }],
 *   followers: [{ userId, name, handle }] }
 */
export const getGroups = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        const uid = await callerOf(request, response);
        if (!uid) return;
        try {
            const userRef = db.collection("users").doc(uid);
            const [groupsSnap, subscribersSnap] = await Promise.all([
                userRef.collection("groups").orderBy("createdAt", "asc").limit(MAX_GROUPS).get(),
                userRef.collection("subscribers").limit(MAX_FOLLOWERS_LISTED).get(),
            ]);
            const followerIds = subscribersSnap.docs.map((d) => d.id);
            // Members can include people who've since unfollowed: they stay
            // in the group until removed, so they're named too
            const memberIds = groupsSnap.docs.flatMap((g) => (g.get("memberIds") as string[] | undefined) ?? []);
            const everyone = [...new Set([...followerIds, ...memberIds])];
            const people = await peopleOf(db, everyone);
            const byId = new Map(people.map((p) => [p.userId, p]));

            const groups = groupsSnap.docs.map((g) => {
                const ids = ((g.get("memberIds") as string[] | undefined) ?? []).filter((id) => byId.has(id));
                return { groupId: g.id, name: (g.get("name") as string) || "", memberIds: ids, members: ids.map((id) => byId.get(id)!) };
            });
            const followers = followerIds
                .map((id) => byId.get(id))
                .filter((p): p is NonNullable<typeof p> => !!p)
                .sort((a, b) => (a.name || a.handle).localeCompare(b.name || b.handle));

            response.status(200).send({ groups, followers });
        } catch (error) {
            console.error("Error listing groups:", error);
            response.status(500).send({ error: "internal", message: "Internal server error" });
        }
    });

/**
 * POST { groupId?, name, memberIds: string[] }: makes a group (no groupId)
 * or changes one of yours. Returns { groupId, name, memberIds }.
 */
export const saveGroup = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }
        const uid = await callerOf(request, response);
        if (!uid) return;

        const { groupId, name, memberIds } = request.body ?? {};
        const groupName = typeof name === "string" ? name.trim() : "";
        if (!groupName || groupName.length > MAX_GROUP_NAME) {
            response.status(400).send({ error: "bad_name", message: `Give the group a name (up to ${MAX_GROUP_NAME} characters).` });
            return;
        }
        if (!Array.isArray(memberIds) || memberIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9]{1,128}$/.test(id))) {
            response.status(400).send({ error: "bad_members", message: "Pick who's in the group." });
            return;
        }
        // You always see your own tapes, so you're never a member. A group can
        // start with no one: people join it by opening a link to one of its
        // tapes (see share.ts).
        const members = [...new Set(memberIds as string[])].filter((id) => id !== uid);
        if (members.length > MAX_GROUP_MEMBERS) {
            response.status(400).send({ error: "too_many", message: `Groups can have up to ${MAX_GROUP_MEMBERS} people.` });
            return;
        }

        try {
            const groups = db.collection("users").doc(uid).collection("groups");
            if (groupId !== undefined && groupId !== null && groupId !== "") {
                if (typeof groupId !== "string" || !/^[A-Za-z0-9]{1,40}$/.test(groupId)) {
                    response.status(400).send({ error: "bad_request", message: "Unknown group" });
                    return;
                }
                const ref = groupRef(db, uid, groupId);
                const existing = await ref.get();
                if (!existing.exists) {
                    response.status(404).send({ error: "not_found", message: "That group doesn't exist anymore" });
                    return;
                }
                // New members must follow you; people already in it can stay
                const old = new Set((existing.get("memberIds") as string[] | undefined) ?? []);
                const added = members.filter((id) => !old.has(id));
                if (!(await allFollow(db, uid, added))) {
                    response.status(400).send({ error: "not_follower", message: "Only people who follow you can be added." });
                    return;
                }
                await ref.update({ name: groupName, memberIds: members, updatedAt: Date.now() });
                response.status(200).send({ groupId, name: groupName, memberIds: members });
                return;
            }

            const count = await groups.count().get();
            if (count.data().count >= MAX_GROUPS) {
                response.status(400).send({ error: "too_many_groups", message: `You can have up to ${MAX_GROUPS} groups.` });
                return;
            }
            if (!(await allFollow(db, uid, members))) {
                response.status(400).send({ error: "not_follower", message: "Only people who follow you can be added." });
                return;
            }
            const ref = groups.doc();
            await ref.set({ name: groupName, memberIds: members, inviteCode: newInviteCode(), createdAt: Date.now(), updatedAt: Date.now() });
            response.status(200).send({ groupId: ref.id, name: groupName, memberIds: members });
        } catch (error) {
            console.error("Error saving group:", error);
            response.status(500).send({ error: "internal", message: "Internal server error" });
        }
    });

/**
 * POST { groupId }: deletes one of your groups. Tapes shared with it then
 * show only to you (change them in the edit screen to share them again).
 */
export const deleteGroup = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
        if (request.method !== "POST") {
            response.status(405).send("Method not allowed");
            return;
        }
        const uid = await callerOf(request, response);
        if (!uid) return;
        const { groupId } = request.body ?? {};
        if (typeof groupId !== "string" || !/^[A-Za-z0-9]{1,40}$/.test(groupId)) {
            response.status(400).send({ error: "bad_request", message: "groupId is required" });
            return;
        }
        try {
            await groupRef(db, uid, groupId).delete();
            response.status(200).send({ deleted: true });
        } catch (error) {
            console.error("Error deleting group:", error);
            response.status(500).send({ error: "internal", message: "Internal server error" });
        }
    });

/** Whether every one of these people follows this artist */
const allFollow = async (db: Firestore, artistId: string, ids: string[]) => {
    if (ids.length === 0) return true;
    const subs = db.collection("users").doc(artistId).collection("subscribers");
    const docs = await db.getAll(...ids.map((id) => subs.doc(id)));
    return docs.every((d) => d.exists);
};
