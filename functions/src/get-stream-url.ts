/* eslint-disable */

// import * as functions from "firebase-functions/v1";
// import * as admin from "firebase-admin";
// import { Storage } from "@google-cloud/storage";
// import { Request, Response } from "express";

// const storage = new Storage();

// const bucketName = "tapework-uploads";

// /**
//  * Cloud Function to generate a signed URL for uploading files to GCS.
//  * Requires Firebase Auth. Returns a JSON object with { uploadUrl }.
//  */
// const getUploadUrl = functions.https
//   .onRequest(async (request: Request, response: Response) => {
//     const authHeader: string =
//       request.headers["x-forwarded-authorization"] as string || "";
//     console.log(`auth header: ${authHeader}`);

//     if (!authHeader.startsWith("Bearer ")) {
//       response.status(401).send("Unauthorized");
//       return;
//     }

//     const idTokenFromHeader = authHeader.split(" ")[1];
//     const decodedToken = await admin.auth().verifyIdToken(idTokenFromHeader);
//     const uid = decodedToken.uid;

//     const { clipId } = request.body;
//     if (!clipId) {
//       response.status(400).send("Missing clipId");
//       return;
//     }

//     const options = {
//       version: "v4" as const,
//       action: "read" as const,
//       expires: Date.now() + 60 * 60 * 1000, // 60 minutes
//     };

//     //get filepath from the clip id in firestore

//     // Get a v4 signed URL for writing the file
//     const [url] = await storage
//       .bucket(bucketName)
//       .file(filepath)
//       .getSignedUrl(options);

//     response.status(200).send({ uploadUrl: url });
//   });

// export default getUploadUrl;
