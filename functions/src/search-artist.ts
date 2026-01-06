/* eslint-disable */

import * as functions from "firebase-functions/v1";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";

const COMPOSITES_PER_PAGE = 10; // Adjust based on your needs

/**
 * Get artist clips with pagination
 * Query params:
 * - artistId: string (required)
 * - limit: number (optional, default 10)
 * - startAfter: string (optional, composite doc ID for pagination)
 */
const searchArtists = (db: Firestore) => functions.https
    .onRequest(async (request: Request, response: Response) => {
        try {
            const authHeader: string =
                request.headers["x-forwarded-authorization"] as string || "";
            console.log(`auth header: ${authHeader}`);

            if (!authHeader.startsWith("Bearer ")) {
                response.status(401).send("Unauthorized");
                return;
            }

            const { searchTerm, limit } = request.query;

            if (!searchTerm || typeof searchTerm !== 'string') {
                response.status(400).send("artistId is required");
                return;
            }

            const pageLimit = Math.min(
                parseInt(limit as string) || COMPOSITES_PER_PAGE,
                COMPOSITES_PER_PAGE
            );
             
            console.log('pageLimit', pageLimit);

            const artistsRef = db.collection('users').
                where('handle', '>=', searchTerm).
                where('handle', '<=', searchTerm + '\uf8ff').
                limit(pageLimit);

            const snapshot = await artistsRef.get();
            console.log(snapshot);

            const searchResponse = snapshot.docs.map(doc => doc.data());

            response.status(200).send({
                data: searchResponse,
            });

        } catch (error) {
            console.error("Error fetching artist clips:", error);
            response.status(500).send("Internal server error");
        }
    });

export default searchArtists;