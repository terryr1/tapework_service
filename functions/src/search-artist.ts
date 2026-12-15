/* eslint-disable */

import { gatewayOnly } from "./gateway-only";
import * as admin from "firebase-admin";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import { isExplicit, userBlocksExplicit } from "./explicit";
import { userBlockedSet } from "./blocking";
import { isVisible } from "./moderation";
import { isPublic } from "./audience";

const MAX_RESULTS = 10;
// The artist and song lists are kept in memory this long per server, so
// typing doesn't re-read the whole database for every letter
const CACHE_MS = 60 * 1000;

type ArtistHit = { userId: string; name: string; handle: string };
type SongHit = { compositeId: string; title: string; artistId: string; artistName: string; uploadedAt: string; explicit: boolean; isPublic: boolean };

let cache: { at: number; artists: ArtistHit[]; songs: SongHit[] } | null = null;

/**
 * Every artist (name + handle) and song (title + artist), only the fields
 * search needs. Read in full and filtered here, so search ignores case and
 * matches anywhere in a name, without extra fields or indexes in the
 * database. Fine for thousands of items; past that, move to a search index.
 */
const searchable = async (db: Firestore) => {
    if (cache && Date.now() - cache.at < CACHE_MS) return cache;
    const [users, composites] = await Promise.all([
        db.collection("users").select("userId", "name", "handle").get(),
        db.collection("composites").select("title", "artistId", "artistName", "uploadedAt", "reported", "explicit", "hidden", "removed", "visibility").get(),
    ]);
    const artists = users.docs
        .map((doc) => ({
            userId: (doc.data().userId as string) || doc.id,
            name: (doc.data().name as string) || "",
            handle: (doc.data().handle as string) || "",
        }))
        .filter((artist) => artist.name || artist.handle);
    const songs = composites.docs
        .filter((doc) => !doc.data().reported && isVisible(doc.data()))
        .map((doc) => ({
            compositeId: doc.id,
            title: (doc.data().title as string) || "",
            artistId: (doc.data().artistId as string) || "",
            artistName: (doc.data().artistName as string) || "",
            uploadedAt: (doc.data().uploadedAt as string) || "",
            explicit: isExplicit(doc.data()),
            isPublic: isPublic(doc.data()),
        }))
        .filter((song) => song.title && song.artistId);
    cache = { at: Date.now(), artists, songs };
    return cache;
};

/** 0 = starts with the term (best), 1 = a word starts with it, 2 = contains it, -1 = no match */
const rank = (text: string, term: string) => {
    const lower = text.toLowerCase();
    if (lower.startsWith(term)) return 0;
    if (lower.split(/[\s._-]+/).some((word) => word.startsWith(term))) return 1;
    return lower.includes(term) ? 2 : -1;
};

/**
 * Search artists (by name or handle) and songs (by title).
 * GET ?searchTerm=<text>. Requires Firebase Auth.
 * Returns { data: artists, songs }; `data` keeps the old field name.
 */
const searchArtists = (db: Firestore) => gatewayOnly.https
    .onRequest(async (request: Request, response: Response) => {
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

        const { searchTerm } = request.query;
        const term = typeof searchTerm === "string" ? searchTerm.trim().replace(/^@/, "").toLowerCase() : "";
        if (!term) {
            response.status(200).send({ data: [], songs: [] });
            return;
        }

        try {
            const [{ artists: allArtists, songs: allSongs }, hideExplicit, blocked] = await Promise.all([
                searchable(db),
                userBlocksExplicit(db, uid),
                userBlockedSet(db, uid),
            ]);
            // Explicit songs are left out for listeners who block them (but
            // never their own), and people you blocked don't come up at all
            // Search finds public tapes, and your own whoever they're shared
            // with (others' restricted tapes are in your feed and their page)
            const songs = allSongs
                .filter((song) => song.isPublic || song.artistId === uid)
                .filter((song) => !hideExplicit || !song.explicit || song.artistId === uid)
                .filter((song) => !blocked.has(song.artistId));
            const artists = allArtists.filter((artist) => !blocked.has(artist.userId));

            const artistHits = artists
                .map((artist) => {
                    const ranks = [rank(artist.name, term), rank(artist.handle, term)].filter((r) => r >= 0);
                    return { artist, score: ranks.length ? Math.min(...ranks) : -1 };
                })
                .filter((hit) => hit.score >= 0)
                .sort((a, b) => a.score - b.score || a.artist.name.localeCompare(b.artist.name))
                .slice(0, MAX_RESULTS)
                .map((hit) => hit.artist);

            const songHits = songs
                .map((song) => ({ song, score: rank(song.title, term) }))
                .filter((hit) => hit.score >= 0)
                // Best match first, then newest
                .sort((a, b) => a.score - b.score || (a.song.uploadedAt < b.song.uploadedAt ? 1 : -1))
                .slice(0, MAX_RESULTS)
                .map((hit) => hit.song);

            response.status(200).send({ data: artistHits, songs: songHits });
        } catch (error) {
            console.error("Error searching:", error);
            response.status(500).send("Internal server error");
        }
    });

export default searchArtists;
