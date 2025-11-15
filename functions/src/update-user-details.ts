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

//     const { fileName } = request.body;
//     if (!fileName) {
//       response.status(400).send("Missing fileName");
//       return;
//     }

//     const options = {
//       version: "v4" as const,
//       action: "write" as const,
//       expires: Date.now() + 15 * 60 * 1000, // 15 minutes
//       contentType: "application/octet-stream",
//       conditions: [
//         ['content-length-range', 0, 5 * 1024 * 1024] // min 0, max 5MB
//       ],
//     };

//     // Get a v4 signed URL for writing the file
//     const [url] = await storage
//       .bucket(bucketName)
//       .file(`${uid}/${request.body.fileName}`)
//       .getSignedUrl(options);

//     response.status(200).send({ uploadUrl: url });
//   });

// export default getUploadUrl;
