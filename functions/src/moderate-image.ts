/* eslint-disable */

import { ImageAnnotatorClient } from "@google-cloud/vision";

const vision = new ImageAnnotatorClient();

// Google's SafeSearch rates each category from VERY_UNLIKELY to VERY_LIKELY.
// A photo is rejected when a category is at or above its limit. Racy (e.g.
// swimwear, suggestive) is only rejected when VERY_LIKELY, so ordinary photos
// aren't caught; adult and violent content at LIKELY.
const LIKELIHOOD = ["UNKNOWN", "VERY_UNLIKELY", "UNLIKELY", "POSSIBLE", "LIKELY", "VERY_LIKELY"];
const LIMITS: Record<string, string> = {
    adult: "LIKELY",
    violence: "LIKELY",
    racy: "VERY_LIKELY",
};

export type ModerationResult =
    | { allowed: true }
    | { allowed: false; reason: string };

/**
 * Checks an image for explicit content with Cloud Vision SafeSearch.
 * Throws if the check itself fails; callers reject the photo in that case
 * rather than letting an unchecked image through.
 */
export const moderateImage = async (image: Buffer): Promise<ModerationResult> => {
    const [result] = await vision.safeSearchDetection({ image: { content: image } });
    const annotation = result.safeSearchAnnotation;
    if (!annotation) throw new Error("SafeSearch returned no result");

    for (const [category, limit] of Object.entries(LIMITS)) {
        const value = String((annotation as any)[category] ?? "UNKNOWN");
        if (LIKELIHOOD.indexOf(value) >= LIKELIHOOD.indexOf(limit)) {
            return { allowed: false, reason: category };
        }
    }
    return { allowed: true };
};
