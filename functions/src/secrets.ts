/* eslint-disable */

import { defineSecret } from "firebase-functions/params";

/**
 * Keys kept in Google Cloud Secret Manager, never in files or git. A
 * function that uses one lists it in its `secrets` option, and only those
 * functions can read it.
 *
 * Set or change one (it asks for the value, so it never lands in your
 * shell history), then redeploy the functions that use it:
 *   npx firebase-tools functions:secrets:set GEMINI_API_KEY --project beta  (or production)
 */

// Gemini, for the recording checks. Create it in Google AI Studio under the
// project it is for (billing on), so Google doesn't train on the audio.
export const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");

/** The secret's value, or "" when it hasn't been set yet */
export const secretValue = (secret: ReturnType<typeof defineSecret>) => {
    try {
        return secret.value() || "";
    } catch {
        return "";
    }
};
