/* eslint-disable */

import { Storage } from "@google-cloud/storage";
import { FieldValue, getFirestore } from "firebase-admin/firestore";
import { onDocumentCreated, onDocumentUpdated } from "firebase-functions/v2/firestore";
import { removeLayer } from "./moderation";
import { isPublic } from "./audience";
import { GEMINI_API_KEY, secretValue } from "./secrets";

/**
 * Every new recording is listened to once, by Gemini, when its tape is
 * created. Only the newest layer is checked (the one just recorded): the
 * layers under it were checked when they were uploaded.
 *
 * 1. Explicit (swearing, sexual or drug lyrics): the layer is marked
 *    explicit, and so is every tape that uses it. Listeners with "Block
 *    explicit content" on stop seeing them. Explicit is allowed, just labeled.
 * 2. Not allowed (sexual sounds, sexual content involving minors, graphic
 *    violence or real threats, hate speech): the layer is removed (its file
 *    moved to quarantine/, every tape using it hidden, a strike for its
 *    artist) and the tape goes into moderationQueue/{songId} with status
 *    "needs_review". Setting that doc's status to "restore" puts it all back.
 * 3. Tags for recommendations and filtering later: genres, moods,
 *    instruments, vocals, language, energy and tempo, saved on the clip as
 *    `analysis` (full answer) and `tags` (flat list, for queries).
 *
 * Needs the GEMINI_API_KEY secret (Secret Manager, see secrets.ts). Without
 * it every recording is saved with analysis.status "skipped".
 * Cost: a 60 s take is about 2,000 audio tokens, roughly $0.002 on Gemini Flash.
 */

import { BUCKET, DATABASE } from "./env";
const GEMINI_MODEL = process.env.GEMINI_ANALYSIS_MODEL || process.env.GEMINI_MODEL || "gemini-flash-latest";
// Bump when the prompt or tags change, so old analyses can be found and redone
export const ANALYSIS_VERSION = 1;

const storage = new Storage();

const PROMPT = `You are reviewing a short audio recording for a music app, where people record layers (singing, rapping, instruments, beats) over each other's songs.
Listen to the whole clip and answer three things.

1. explicit: true if it contains profanity or swear words, sexual lyrics or sexual references, or drug references in the lyrics or speech. Instrumental music with no words is never explicit. Judge only what is actually said or sung.

2. verdict: "not_allowed" only for:
   - sexual content: sexual sounds (moaning, intercourse, etc.), pornographic audio, or descriptions of sexual acts
   - anything sexual involving minors (category child_exploitation)
   - graphic violence or real threats of violence against real people
   - hate speech attacking people for a protected characteristic
   Everything else is "allowed": music, singing, rapping and speech, including swearing, mature or edgy lyrics, and fictional violence in lyrics. Explicit is allowed.

3. Describe the music, for recommendations: genres, moods, instruments heard, what the vocals are (none, singing, rapping, spoken, humming, beatbox), the main language of any words, energy (low, medium, high), and the tempo in BPM if there is a clear beat.

Reply with JSON only.`;

const SCHEMA = {
    type: "OBJECT",
    properties: {
        explicit: { type: "BOOLEAN" },
        explicitReasons: { type: "ARRAY", items: { type: "STRING", enum: ["profanity", "sexual", "drugs", "violence"] } },
        verdict: { type: "STRING", enum: ["allowed", "not_allowed"] },
        flagCategories: { type: "ARRAY", items: { type: "STRING", enum: ["sexual", "violence", "hate", "child_exploitation"] } },
        reason: { type: "STRING" },
        genres: { type: "ARRAY", items: { type: "STRING" } },
        moods: { type: "ARRAY", items: { type: "STRING" } },
        instruments: { type: "ARRAY", items: { type: "STRING" } },
        vocals: { type: "STRING", enum: ["none", "singing", "rapping", "spoken", "humming", "beatbox", "mixed"] },
        language: { type: "STRING" },
        energy: { type: "STRING", enum: ["low", "medium", "high"] },
        tempoBpm: { type: "NUMBER" },
    },
    required: ["explicit", "verdict", "genres", "moods", "instruments", "vocals", "energy"],
};

type Analysis = {
    explicit: boolean;
    explicitReasons?: string[];
    verdict: "allowed" | "not_allowed";
    flagCategories?: string[];
    reason?: string;
    genres: string[];
    moods: string[];
    instruments: string[];
    vocals: string;
    language?: string;
    energy: string;
    tempoBpm?: number;
};

const clean = (list: unknown, max = 5) =>
    Array.isArray(list)
        ? [...new Set(list.filter((s) => typeof s === "string").map((s: string) => s.trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, max)
        : [];

/** Gemini's answer for one audio file, or why there isn't one */
const askGemini = async (audio: Buffer, mimeType: string, apiKey: string): Promise<{ analysis?: Analysis; blocked?: string; error?: string }> => {
    const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
            body: JSON.stringify({
                contents: [{ role: "user", parts: [{ inline_data: { mime_type: mimeType, data: audio.toString("base64") } }, { text: PROMPT }] }],
                // It has to judge the content, not refuse to look at it
                safetySettings: [
                    "HARM_CATEGORY_SEXUALLY_EXPLICIT", "HARM_CATEGORY_HATE_SPEECH",
                    "HARM_CATEGORY_HARASSMENT", "HARM_CATEGORY_DANGEROUS_CONTENT",
                ].map((category) => ({ category, threshold: "BLOCK_NONE" })),
                generationConfig: { responseMimeType: "application/json", responseSchema: SCHEMA, temperature: 0 },
            }),
        },
    );
    if (!res.ok) return { error: `gemini ${res.status}: ${(await res.text()).slice(0, 300)}` };
    const body = await res.json();
    const blocked = body?.promptFeedback?.blockReason || (body?.candidates?.[0]?.finishReason === "SAFETY" ? "SAFETY" : "");
    if (blocked) return { blocked: String(blocked) };
    const text = body?.candidates?.[0]?.content?.parts?.map((p: any) => p.text ?? "").join("") ?? "";
    const a = JSON.parse(text);
    return {
        analysis: {
            explicit: a?.explicit === true,
            explicitReasons: clean(a?.explicitReasons),
            verdict: a?.verdict === "not_allowed" ? "not_allowed" : "allowed",
            flagCategories: clean(a?.flagCategories),
            reason: typeof a?.reason === "string" ? a.reason.slice(0, 500) : undefined,
            genres: clean(a?.genres, 3),
            moods: clean(a?.moods, 3),
            instruments: clean(a?.instruments, 6),
            vocals: typeof a?.vocals === "string" ? a.vocals : "none",
            language: typeof a?.language === "string" ? a.language.slice(0, 20).toLowerCase() : undefined,
            energy: typeof a?.energy === "string" ? a.energy : "medium",
            tempoBpm: Number.isFinite(a?.tempoBpm) && a.tempoBpm > 20 && a.tempoBpm < 300 ? Math.round(a.tempoBpm) : undefined,
        },
    };
};

/** Flat tags for queries ("genre:lofi", "mood:chill", ...) */
const tagsOf = (a: Analysis) => [
    ...a.genres.map((g) => `genre:${g}`),
    ...a.moods.map((m) => `mood:${m}`),
    ...a.instruments.map((i) => `instrument:${i}`),
    `vocals:${a.vocals}`,
    `energy:${a.energy}`,
    ...(a.language && a.vocals !== "none" ? [`language:${a.language}`] : []),
];

const TRIGGER_OPTIONS = { document: "composites/{songId}", database: DATABASE, timeoutSeconds: 300, memory: "512MiB" as const, retry: false, secrets: [GEMINI_API_KEY] };

/**
 * Only public tapes are checked: followers-only, group and private tapes
 * aren't (no Gemini cost for a band's ideas). A public tape gets every layer
 * in it checked that hasn't been yet, so layers first saved privately (a
 * band's) are checked once they're in something public. Each layer is
 * checked once, ever, so a public tape over public tapes checks only its
 * new layer, as before.
 */
export const analyzeRecording = onDocumentCreated(TRIGGER_OPTIONS, async (event) => {
    await analyzePublicTape(event.params.songId, event.data?.data());
});

/**
 * A tape changed: check it when it newly needs it.
 * - It became public (edited from followers, a group or private)
 * - Its artist re-recorded their layer in it (the tape keeps its id, see
 *   generate-clip-metadata.ts), which sets layerReplacedAt
 * Other edits (name, volumes, dropping layers) don't run it.
 */
export const analyzeReplacedRecording = onDocumentUpdated(TRIGGER_OPTIONS, async (event) => {
    const before = event.data?.before;
    const after = event.data?.after;
    if (!after?.exists) return;
    const becamePublic = isPublic(after.data()) && !isPublic(before?.data());
    const replacedAt = after.get("layerReplacedAt");
    const layerReplaced = !!replacedAt && replacedAt !== before?.get("layerReplacedAt");
    if (!becamePublic && !layerReplaced) return;
    await analyzePublicTape(event.params.songId, after.data());
});

/** Checks the layers of a public tape that haven't been checked, one at a time */
async function analyzePublicTape(songId: string, data: any) {
    if (!data || !isPublic(data)) return;
    const clipIds: string[] = Array.isArray(data.clipIds) ? data.clipIds : [];
    // Newest (your own) first: it's the one most likely to be new
    for (const clipId of [...clipIds].reverse()) {
        await analyzeLayer(songId, clipId);
    }
}

async function analyzeLayer(songId: string, clipId: string) {
        const fs = getFirestore(DATABASE);
        if (!clipId) return;
        const clipRef = fs.collection("clips").doc(clipId);
        const clip = await clipRef.get();
        // Each layer is listened to once
        if (!clip.exists || clip.get("analysis")) return;

        const apiKey = secretValue(GEMINI_API_KEY);
        if (!apiKey) {
            await clipRef.update({ analysis: { status: "skipped", note: "GEMINI_API_KEY not set", at: Date.now() } });
            return;
        }

        const path = clip.get("path") as string | undefined;
        if (!path) return;
        let result: Awaited<ReturnType<typeof askGemini>>;
        try {
            const [audio] = await storage.bucket(BUCKET).file(path).download();
            result = await askGemini(audio, path.endsWith(".mp3") ? "audio/mpeg" : "audio/mp4", apiKey);
        } catch (error) {
            result = { error: String(error).slice(0, 300) };
        }

        // Couldn't get an answer: leave it as it is (not explicit, visible),
        // and note it so it can be retried
        if (result.error) {
            console.error(`Analysis failed for clip ${clipId}:`, result.error);
            await clipRef.update({ analysis: { status: "error", error: result.error, version: ANALYSIS_VERSION, at: Date.now() } });
            return;
        }

        // Refusing to even answer about it counts as not allowed
        const a = result.analysis;
        const notAllowed = !!result.blocked || a?.verdict === "not_allowed";
        await clipRef.update({
            analysis: {
                status: "done",
                version: ANALYSIS_VERSION,
                model: GEMINI_MODEL,
                at: Date.now(),
                ...(a ?? {}),
                ...(result.blocked ? { blocked: result.blocked } : {}),
            },
            ...(a ? { tags: tagsOf(a) } : {}),
            // Only ever turns explicit on (never off a creator's own label)
            ...(a?.explicit ? { explicit: true } : {}),
        });

        if (a?.explicit) {
            // Every tape this layer is in plays it, so they're explicit too
            const tapes = await fs.collection("composites").where("clipIds", "array-contains", clipId).get();
            const batch = fs.batch();
            tapes.docs.filter((d) => d.get("explicit") !== true).forEach((d) => batch.update(d.ref, { explicit: true }));
            await batch.commit();
            console.log(`Clip ${clipId} marked explicit (${a.explicitReasons?.join(", ") || "lyrics"})`);
        }

        if (notAllowed) {
            console.warn(`Clip ${clipId} not allowed: ${result.blocked || a?.flagCategories?.join(", ")} ${a?.reason ?? ""}`);
            await removeLayer(fs, clipId, "ai-upload");
            // For your review. (checkReportedSong skips "upload" entries: this
            // one has already been checked.)
            await fs.collection("moderationQueue").doc(songId).set({
                compositeId: songId,
                artistId: clip.get("artistId") ?? null,
                title: clip.get("title") ?? null,
                source: "upload",
                status: "needs_review",
                decidedBy: "ai",
                // Added to, not replaced: a public tape can have more than one
                // unchecked layer, and each one flagged goes on the list
                removedClipIds: FieldValue.arrayUnion(clipId),
                verdicts: FieldValue.arrayUnion({
                    clipId,
                    flagged: true,
                    categories: result.blocked ? ["blocked"] : (a?.flagCategories ?? []),
                    reason: result.blocked ?? a?.reason ?? null,
                }),
                createdAt: FieldValue.serverTimestamp(),
            }, { merge: true });
        }
}
