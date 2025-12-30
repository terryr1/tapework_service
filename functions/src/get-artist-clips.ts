/* eslint-disable */

import * as functions from "firebase-functions/v1";
import { Request, Response } from "express";
import { Firestore } from "firebase-admin/firestore";
import * as admin from "firebase-admin";

const COMPOSITES_PER_PAGE = 10; // Adjust based on your needs

/**
 * Get artist clips with pagination
 * Query params:
 * - artistId: string (required)
 * - limit: number (optional, default 10)
 * - startAfter: string (optional, composite doc ID for pagination)
 */
const getArtistClips = (db: Firestore) => functions.https
    .onRequest(async (request: Request, response: Response) => {
        try {
            const authHeader: string =
                request.headers["x-forwarded-authorization"] as string || "";
            console.log(`auth header: ${authHeader}`);

            if (!authHeader.startsWith("Bearer ")) {
                response.status(401).send("Unauthorized");
                return;
            }

            const { artistId, startAfter, limit } = request.query;

            if (!artistId || typeof artistId !== 'string') {
                response.status(400).send("artistId is required");
                return;
            }

            const pageLimit = Math.min(
                parseInt(limit as string) || COMPOSITES_PER_PAGE,
                COMPOSITES_PER_PAGE
            );

            // Build the query with pagination
            let query = db.collection("composites")
                .where('artistId', '==', artistId)
                .orderBy(admin.firestore.FieldPath.documentId())
                .limit(pageLimit);

            if (startAfter && typeof startAfter === 'string') {
                const startAfterDoc = await db.collection("composites")
                    .doc(startAfter)
                    .get();
                if (startAfterDoc.exists) {
                    query = query.startAfter(startAfterDoc);
                }
            }

            const compositesSnapshot = await query.get();

            if (compositesSnapshot.empty) {
                response.status(200).send({
                    data: [],
                    nextPageToken: null,
                    hasMore: false
                });
                return;
            }

            // Collect all unique clip IDs across all composites
            const allClipIds = new Set<string>();
            compositesSnapshot.docs.forEach(doc => {
                const clipIds = doc.data().clipIds || [];
                clipIds.forEach((id: string) => allClipIds.add(id));
            });

            const responseArray = compositesSnapshot.docs.map(doc => {
                const compositeData = doc.data();

                return {
                    compositeId: doc.id,
                    compositeData,
                };
            });

            // Determine if there are more results
            const lastDoc = compositesSnapshot.docs[compositesSnapshot.docs.length - 1];
            const nextPageToken = lastDoc ? lastDoc.id : null;

            console.log(responseArray);

            response.status(200).send({
                data: responseArray,
                nextPageToken,
                hasMore: compositesSnapshot.docs.length === pageLimit
            });

        } catch (error) {
            console.error("Error fetching artist clips:", error);
            response.status(500).send("Internal server error");
        }
    });

export default getArtistClips;