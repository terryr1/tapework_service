#!/usr/bin/env node
/**
 * Seeds Tapework with stems from ccMixter (https://ccmixter.org), as tapes
 * built up layer by layer by 9 instrument accounts ("Drums · ccMixter", ...).
 *
 * Only songs whose license allows commercial use are taken: CC BY (credit
 * required) and CC0. Non-commercial, share-alike, no-derivatives and
 * Sampling+ licenses are skipped. Every tape is named "<title> – <artist>"
 * and carries a credit (title, artist, link, license), and `credits` writes
 * the credits page (hosting/public/credits.html) linked from Settings.
 *
 *   node seed.mjs prepare [--count 100] [--scan 800]
 *       Picks the most popular ccMixter stem uploads (sort=rank) that pass
 *       the license and stem checks, downloads their stems one at a time and
 *       cuts each to its first 3 minutes as .m4a in .cache/. Resumable.
 *   node seed.mjs credits
 *       Writes hosting/public/credits.html from what was prepared.
 *   node seed.mjs upload --env beta|production [--limit 5] [--parallel 2]
 *       Creates the 9 accounts (no sign-in method, so nobody can log in to
 *       them) and uploads the prepared songs through the normal upload
 *       trigger. Resumable: songs already uploaded are skipped.
 *   node seed.mjs remove --env beta|production
 *       Deletes everything seeded (tapes, layers, audio, accounts), except
 *       layers that real people's tapes have since been recorded over.
 *
 * upload and remove use your Google login (Application Default Credentials):
 *   gcloud auth application-default login
 */

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const cache = path.join(here, ".cache");
const songsDir = path.join(cache, "songs");
const manifestPath = path.join(cache, "manifest.json");
fs.mkdirSync(songsDir, { recursive: true });

// ---------------------------------------------------------------- settings

const ENVS = {
    beta: { projectId: "tapework-4d285", bucket: "tapework-uploads", database: "tapework" },
    production: { projectId: "tapework-prod", bucket: "tapework-prod-uploads", database: "tapework" },
};
const MAX_SECONDS = 179;      // server allows 180 (+1.5 slack)
const MAX_LAYERS = 9;         // server limit per tape
const MIN_STEM_SECONDS = 20;  // shorter files are loops or one-shots, not stems
const ALIGN_RATIO = 0.6;      // stems shorter than this share of the longest are dropped
const MAX_ZIP_BYTES = 400 * 1024 * 1024;
const API = "http://ccmixter.org/api/query";

// The 9 accounts, in the order their layers go onto a tape
const ROLES = [
    { key: "drums", name: "Drums", test: /drum|kick|snare|hi-?hat|hats?\b|cymbal|overhead|\btoms?\b|beat|breaks?\b/i },
    { key: "percussion", name: "Percussion", test: /perc|shaker|conga|bongo|clap|tamb|cajon/i },
    { key: "bass", name: "Bass", test: /bass|\bsub\b|808/i },
    { key: "guitar", name: "Guitar", test: /guitar|gtr|strum|uke|banjo|mandolin/i },
    { key: "keys", name: "Keys", test: /piano|keys|rhodes|organ|wurli|e-?piano|clav/i },
    { key: "synth", name: "Synth", test: /synth|pad|arp|pluck/i },
    { key: "sounds", name: "Sounds", test: /.*/ },
    { key: "harmony", name: "Backing Vocals", test: /back|bvox|\bbv\b|harmon|choir|chorus|ooh|aah|\bahs?\b/i },
    { key: "vocals", name: "Vocals", test: /vox|vocal|pella|voice|sing|rap\b|verse|lyric/i },
];
// Checked in this order (backing vocals before vocals, anything else last)
const CLASSIFY_ORDER = ["harmony", "vocals", "drums", "percussion", "bass", "guitar", "keys", "synth", "sounds"];
const accountId = (role) => `ccmixterseed${role}`;
const accountName = (role) => `${ROLES.find((r) => r.key === role).name} · ccMixter`;
const accountHandle = (role) => `ccmixter.${ROLES.find((r) => r.key === role).name.toLowerCase().replace(/[^a-z]/g, "")}`;

// ---------------------------------------------------------------- helpers

const args = process.argv.slice(2);
const command = args[0];
const opt = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (p, fallback) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : fallback);
const writeJson = (p, data) => fs.writeFileSync(p, JSON.stringify(data, null, 2));

function cutTool() {
    const bin = path.join(cache, "cut");
    const src = path.join(here, "cut.swift");
    if (!fs.existsSync(bin) || fs.statSync(bin).mtimeMs < fs.statSync(src).mtimeMs) {
        console.log("Compiling cut.swift…");
        execFileSync("swiftc", ["-O", src, "-o", bin], { stdio: "inherit" });
    }
    return bin;
}
const run = (bin, a) => execFileSync(bin, a, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

/** Commercial use allowed: CC BY (any version) or CC0 */
function commercialOk(licenseUrl = "") {
    return /creativecommons\.org\/licenses\/by\/\d/i.test(licenseUrl)
        || /creativecommons\.org\/publicdomain\/zero\//i.test(licenseUrl);
}
function licenseLabel(name = "", url = "") {
    const m = url.match(/licenses\/by\/([\d.]+)/i);
    if (m) return `CC BY ${m[1]}`;
    if (/zero/i.test(url)) return "CC0 1.0";
    return name;
}

// Full mixes, previews and instrumentals are not stems
const MIX_NAME = /^(mp3|flac|wav|ogg|aiff?|zip|m4a)$|preview|\bmix\b|remix|full|instrumental|master|demo|complete|whole|\bsong\b(?!\s*stem)/i;
const FORMAT_WORDS = /\b(flac|mp3|wav|aiff?|ogg|m4a|\d{3}k?|kbps|stereo|mono|hq|lq|version|stem|file|dry|wet)\b/gi;
const dedupeKey = (part) => part.toLowerCase().replace(FORMAT_WORDS, "").replace(/[^a-z0-9]/g, "");
function partLabel(raw) {
    const s = raw.replace(/\.[a-z0-9]+$/i, "").replace(/[_]+/g, " ").replace(FORMAT_WORDS, "")
        .replace(/[\s\-–:()[\]]+$/g, "").replace(/^[\s\-–:()[\]]+/g, "").replace(/\s{2,}/g, " ").trim();
    return s.slice(0, 30) || "stem";
}
/** ccMixter's display name, or the account name when that's just its start ("Alex" for AlexBeroza) */
function artistName(u) {
    const real = (u.user_real_name || "").trim();
    const user = (u.user_name || "").trim();
    if (!real) return user;
    const squash = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
    return squash(user).startsWith(squash(real)) && squash(user) !== squash(real) ? user : real;
}
/** "urbanametronica drums" -> "drums": drops the song and artist names from a part */
function stripSongName(part, u) {
    const words = new Set(`${u.upload_name} ${u.user_name} ${u.user_real_name}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
    const squashed = (u.upload_name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const kept = part.split(/[\s_\-–]+/).filter((w) => {
        const lw = w.toLowerCase().replace(/[^a-z0-9]/g, "");
        return lw && !words.has(lw) && !(lw.length > 5 && squashed.startsWith(lw));
    });
    return kept.join(" ") || part;
}
function classify(part) {
    for (const key of CLASSIFY_ORDER) if (ROLES.find((r) => r.key === key).test.test(part)) return key;
    return "sounds";
}
const AUDIO_EXT = /\.(mp3|flac|wav|aiff?)$/i;

async function api(params) {
    const url = `${API}?f=json&${new URLSearchParams(params)}`;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const res = await fetch(url);
            const text = await res.text();
            if (res.ok && text.trim()) return JSON.parse(text);
        } catch { /* retried */ }
        await sleep(1500);
    }
    return null;
}

/** ccMixter uploads by rank, 10 at a time (bigger pages fail on their server) */
async function* rankedUploads(scan) {
    for (let offset = 0; offset < scan; offset += 10) {
        let page = await api({ sort: "rank", reqtags: "sample", limit: 10, offset });
        if (!page) {
            // One bad record breaks the page: fetch it one by one, skipping it
            page = [];
            for (let i = 0; i < 10; i++) {
                const one = await api({ sort: "rank", reqtags: "sample", limit: 1, offset: offset + i });
                if (one?.[0]) page.push(one[0]);
            }
        }
        if (page.length === 0) return;
        for (const u of page) yield u;
    }
}

async function download(url, dest, referer) {
    const res = await fetch(url, { headers: { Referer: referer } });
    if (!res.ok) throw new Error(`download ${res.status} ${url}`);
    fs.writeFileSync(dest, Buffer.from(await res.arrayBuffer()));
    await sleep(500); // easy on their server
}

// ---------------------------------------------------------------- prepare

async function prepare() {
    const count = Number(opt("count", 100));
    const scan = Number(opt("scan", 800));
    const cut = cutTool();
    const manifest = readJson(manifestPath, { songs: [], skipped: {} });
    const done = new Set([...manifest.songs.map((s) => s.id), ...Object.keys(manifest.skipped).map(Number)]);
    const skip = (u, reason) => {
        manifest.skipped[u.upload_id] = `${u.upload_name}: ${reason}`;
        writeJson(manifestPath, manifest);
        console.log(`  skip ${u.upload_id} ${u.upload_name}: ${reason}`);
    };

    for await (const u of rankedUploads(scan)) {
        if (manifest.songs.length >= count) break;
        if (done.has(u.upload_id)) continue;
        done.add(u.upload_id);
        if (!commercialOk(u.license_url)) { skip(u, `license ${u.license_name}`); continue; }

        console.log(`[${manifest.songs.length + 1}/${count}] ${u.upload_name} by ${artistName(u)}`);
        const work = path.join(cache, "work", String(u.upload_id));
        fs.rmSync(work, { recursive: true, force: true });
        fs.mkdirSync(work, { recursive: true });
        const referer = u.file_page_url || `https://ccmixter.org/files/${u.user_name}/${u.upload_id}`;

        try {
            // Stems listed on the upload, one per part (mp3 kept over lossless copies)
            const byKey = new Map();
            for (const f of u.files ?? []) {
                if (!AUDIO_EXT.test(f.file_name) || f.file_is_remote) continue;
                const part = f.file_nicname || f.file_name;
                if (MIX_NAME.test(part.trim())) continue;
                const key = dedupeKey(part) || dedupeKey(f.file_name);
                const prev = byKey.get(key);
                if (!prev || (/\.mp3$/i.test(f.file_name) && !/\.mp3$/i.test(prev.f.file_name))) byKey.set(key, { f, part });
            }
            const sources = [];
            const keys = new Set();
            for (const [key, { f, part }] of byKey) {
                const dest = path.join(work, `${sources.length}${path.extname(f.file_name).toLowerCase()}`);
                await download(f.download_url, dest, referer);
                sources.push({ file: dest, part: partLabel(stripSongName(part, u)) });
                keys.add(key);
            }
            // And the stems inside the upload's zips (parts not already listed)
            const zips = (u.files ?? []).filter((f) => /\.zip$/i.test(f.file_name) && !f.file_is_remote && Number(f.file_rawsize) < MAX_ZIP_BYTES);
            for (const [z, zip] of zips.entries()) {
                const zipPath = path.join(work, `stems${z}.zip`);
                await download(zip.download_url, zipPath, referer);
                const out = path.join(work, `zip${z}`);
                try {
                    execFileSync("unzip", ["-qq", "-C", "-j", "-o", zipPath, "*.mp3", "*.wav", "*.flac", "*.aif", "*.aiff", "-x", "__MACOSX/*", "-d", out], { stdio: "ignore" });
                } catch { /* some patterns match nothing */ }
                fs.rmSync(zipPath, { force: true });
                const seen = new Map();
                for (const name of fs.existsSync(out) ? fs.readdirSync(out) : []) {
                    const bare = stripSongName(name.replace(AUDIO_EXT, ""), u);
                    if (name.startsWith("._") || !AUDIO_EXT.test(name) || MIX_NAME.test(bare)) continue;
                    const key = dedupeKey(bare);
                    if (keys.has(key)) continue;
                    if (!seen.has(key) || /\.mp3$/i.test(name)) seen.set(key, { file: path.join(out, name), part: partLabel(bare) });
                }
                // A zip holding one file is that part (its name is on the upload)
                if (seen.size === 1) [...seen.values()][0].part = partLabel(stripSongName(zip.file_nicname || zip.file_name, u));
                for (const [key, s] of seen) { sources.push(s); keys.add(key); }
            }
            if (sources.length < 2) { skip(u, "no separate stems"); continue; }

            // Stems line up from 0:00 and run about the length of the song;
            // short files are loops or one-shots
            for (const s of sources) {
                try { s.seconds = Number(run(cut, ["probe", s.file])); } catch { s.seconds = 0; }
            }
            const longest = Math.max(0, ...sources.map((s) => s.seconds));
            const full = sources.filter((s) => s.seconds >= MIN_STEM_SECONDS && s.seconds >= longest * ALIGN_RATIO);
            if (full.length < 2) { skip(u, "fewer than 2 full-length stems"); continue; }

            // At most 9: one of each part first, then seconds of each, ...
            for (const s of full) s.role = classify(s.part);
            const order = ROLES.map((r) => r.key);
            const groups = order.map((k) => full.filter((s) => s.role === k));
            const chosen = [];
            for (let round = 0; chosen.length < MAX_LAYERS && groups.some((g) => g.length > round); round++) {
                for (const g of groups) if (g[round] && chosen.length < MAX_LAYERS) chosen.push(g[round]);
            }
            chosen.sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));

            // Cut each to its first 3 minutes, as AAC .m4a
            const dir = path.join(songsDir, String(u.upload_id));
            fs.rmSync(dir, { recursive: true, force: true });
            fs.mkdirSync(dir, { recursive: true });
            const stems = [];
            for (const [i, s] of chosen.entries()) {
                const caf = path.join(work, `cut${i}.caf`);
                const m4a = path.join(dir, `${i}-${s.role}.m4a`);
                const seconds = Number(run(cut, ["trim", s.file, caf, String(MAX_SECONDS)]));
                execFileSync("afconvert", ["-f", "m4af", "-d", "aac@44100", "-b", "128000", caf, m4a], { stdio: "ignore" });
                stems.push({ role: s.role, part: s.part, file: path.relative(cache, m4a), seconds: Math.round(seconds * 10) / 10 });
            }
            manifest.songs.push({
                id: u.upload_id,
                title: u.upload_name.trim(),
                artist: artistName(u),
                artistUrl: u.artist_page_url,
                url: referer,
                license: licenseLabel(u.license_name, u.license_url),
                licenseUrl: u.license_url,
                stems,
            });
            writeJson(manifestPath, manifest);
            console.log(`  ok: ${stems.map((s) => `${s.role}(${s.part})`).join(", ")}`);
        } catch (e) {
            skip(u, `error ${e.message}`);
        } finally {
            fs.rmSync(work, { recursive: true, force: true });
        }
    }
    console.log(`Prepared ${manifest.songs.length} songs (${Object.keys(manifest.skipped).length} skipped). Manifest: ${manifestPath}`);
}

// ---------------------------------------------------------------- credits

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
export const tapeTitle = (song) => `${song.title} – ${song.artist}`.slice(0, 100);

function credits() {
    const { songs } = readJson(manifestPath, { songs: [] });
    const rows = [...songs].sort((a, b) => a.title.localeCompare(b.title)).map((s) =>
        `<li><a href="${esc(s.url)}">${esc(s.title)}</a> by <a href="${esc(s.artistUrl || s.url)}">${esc(s.artist)}</a>, <a href="${esc(s.licenseUrl)}">${esc(s.license)}</a>. Stems: ${esc(s.stems.map((x) => x.part).join(", "))}.</li>`).join("\n");
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tapework Credits</title>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<h1>Credits</h1>

<p>Some tapes on Tapework are built from stems shared on <a href="https://ccmixter.org">ccMixter</a> under Creative Commons licenses that allow commercial use. They're posted by the instrument accounts (such as <strong>Drums · ccMixter</strong>), each tape named after the original song and artist. The first three minutes of each stem are used, and each stem is a separate layer. Thank you to the musicians who share their work.</p>

<ul>
${rows}
</ul>

<p>Are you one of these artists and want your music taken down? Email <a href="mailto:tapeworkdev@gmail.com">tapeworkdev@gmail.com</a>.</p>
</body>
</html>
`;
    const out = path.join(repo, "hosting/public/credits.html");
    fs.writeFileSync(out, html);
    console.log(`Wrote ${out} (${songs.length} songs)`);
}

// ---------------------------------------------------------------- Firebase

async function firebase(envName) {
    const env = ENVS[envName];
    if (!env) throw new Error("--env beta|production");
    const require = createRequire(path.join(repo, "functions/package.json"));
    const { initializeApp, applicationDefault } = require("firebase-admin/app");
    const { getFirestore, FieldValue } = require("firebase-admin/firestore");
    const { getStorage } = require("firebase-admin/storage");
    const app = initializeApp({ credential: applicationDefault(), projectId: env.projectId, storageBucket: env.bucket });
    return { env, db: getFirestore(app, env.database), bucket: getStorage(app).bucket(env.bucket), FieldValue };
}

async function ensureAccounts(db) {
    for (const r of ROLES) {
        const uid = accountId(r.key);
        const handle = accountHandle(r.key);
        await db.collection("users").doc(uid).set({
            userId: uid, name: accountName(r.key), handle, handleLower: handle.toLowerCase(),
            followerCount: 0, followingCount: 0, totalListeningTime: 0, history: [], historyIndex: -1,
            unlimitedUploads: true, seed: "ccmixter",
        }, { merge: true });
        await db.collection("handles").doc(handle.toLowerCase()).set({ uid, handle, claimedAt: Date.now() }, { merge: true });
    }
}

async function waitForClip(db, bucket, filePath) {
    for (let i = 0; i < 120; i++) {
        const snap = await db.collection("clips").where("path", "==", filePath).limit(1).get();
        if (!snap.empty) return snap.docs[0].id;
        if (i > 10 && i % 5 === 0) {
            const [exists] = await bucket.file(filePath).exists();
            if (!exists) throw new Error(`the server deleted ${filePath} (check the generateClipMetadata logs)`);
        }
        await sleep(2000);
    }
    throw new Error(`no layer made for ${filePath} after 4 minutes`);
}

async function tapeEndingWith(db, clipId, layers) {
    for (let i = 0; i < 60; i++) {
        const snap = await db.collection("composites").where("clipIds", "array-contains", clipId).get();
        const doc = snap.docs.find((d) => (d.get("clipIds") ?? []).length === layers && d.get("clipIds").at(-1) === clipId);
        if (doc) return doc;
        await sleep(2000);
    }
    throw new Error(`no tape made for layer ${clipId}`);
}

async function uploadSong(fb, song) {
    const { db, bucket, FieldValue } = fb;
    const base = tapeTitle(song);
    const credit = { source: "ccMixter", title: song.title, artist: song.artist, url: song.url, license: song.license, licenseUrl: song.licenseUrl };
    const clipIds = [];
    const intermediate = [];
    for (const [i, stem] of song.stems.entries()) {
        const last = i === song.stems.length - 1;
        const uid = accountId(stem.role);
        const layerTitle = `${base.slice(0, 100 - stem.part.length - 3)} (${stem.part})`;
        const filePath = `clips/${uid}/${Date.now()}_${encodeURIComponent(layerTitle)}.m4a`;
        await bucket.upload(path.join(cache, stem.file), {
            destination: filePath,
            metadata: {
                contentType: "audio/mp4",
                metadata: {
                    ...(clipIds.length ? { "clip-ids": clipIds.join(",") } : {}),
                    "own-volume": "1.00",
                    // Only the finished tape is public; the in-between ones are
                    // private (no feeds, no checks) and deleted below
                    visibility: last ? "public" : "private",
                },
            },
        });
        const clipId = await waitForClip(db, bucket, filePath);
        await db.collection("clips").doc(clipId).update({ seed: "ccmixter", credit });
        clipIds.push(clipId);
        if (!last) intermediate.push(clipId);
    }
    const tape = await tapeEndingWith(db, clipIds.at(-1), clipIds.length);
    await tape.ref.update({ title: base, seed: "ccmixter", credit });
    for (const [i, clipId] of intermediate.entries()) {
        const t = await tapeEndingWith(db, clipId, i + 1);
        await t.ref.delete();
    }
    return { compositeId: tape.id, clipIds };
}

async function upload() {
    const envName = opt("env");
    const fb = await firebase(envName);
    const { songs } = readJson(manifestPath, { songs: [] });
    if (!songs.length) throw new Error("Nothing prepared: run `node seed.mjs prepare` first");
    const statePath = path.join(cache, `uploaded-${envName}.json`);
    const state = readJson(statePath, {});
    const limit = Number(opt("limit", songs.length));
    const parallel = Number(opt("parallel", 2));
    const todo = songs.filter((s) => !state[s.id]).slice(0, Math.max(0, limit - Object.keys(state).length));

    console.log(`Uploading ${todo.length} songs to ${envName} (${fb.env.projectId}), ${Object.keys(state).length} already there`);
    await ensureAccounts(fb.db);
    let next = 0;
    let failed = 0;
    await Promise.all(Array.from({ length: parallel }, async () => {
        while (next < todo.length) {
            const song = todo[next++];
            try {
                state[song.id] = await uploadSong(fb, song);
                writeJson(statePath, state);
                console.log(`  ✓ ${tapeTitle(song)} (${song.stems.length} layers) → ${state[song.id].compositeId}`);
            } catch (e) {
                failed++;
                console.error(`  ✗ ${tapeTitle(song)}: ${e.message}`);
            }
        }
    }));
    console.log(`Done: ${Object.keys(state).length} seeded tapes on ${envName}${failed ? `, ${failed} failed (run again to retry)` : ""}`);
}

// ---------------------------------------------------------------- remove

async function remove() {
    const envName = opt("env");
    const { db, bucket } = await firebase(envName);
    const seedIds = new Set(ROLES.map((r) => accountId(r.key)));
    let tapes = 0, layers = 0, kept = 0;
    for (const uid of seedIds) {
        for (const d of (await db.collection("composites").where("artistId", "==", uid).get()).docs) {
            await d.ref.delete();
            tapes++;
        }
    }
    for (const uid of seedIds) {
        for (const d of (await db.collection("clips").where("artistId", "==", uid).get()).docs) {
            // Someone recorded over a seeded tape: their tape still plays this layer
            const users = await db.collection("composites").where("clipIds", "array-contains", d.id).get();
            if (users.docs.some((t) => !seedIds.has(t.get("artistId")))) { kept++; continue; }
            if (d.get("path")) await bucket.file(d.get("path")).delete({ ignoreNotFound: true });
            await d.ref.delete();
            layers++;
        }
    }
    for (const r of ROLES) {
        if (kept === 0) {
            await db.recursiveDelete(db.collection("users").doc(accountId(r.key)));
            await db.collection("handles").doc(accountHandle(r.key).toLowerCase()).delete();
        }
    }
    fs.rmSync(path.join(cache, `uploaded-${envName}.json`), { force: true });
    console.log(`Removed ${tapes} tapes and ${layers} layers from ${envName}.${kept ? ` Kept ${kept} layers (and the accounts) that people's own tapes use.` : " Accounts removed."}`);
}

// ---------------------------------------------------------------- main

const commands = { prepare, credits, upload, remove };
if (!commands[command]) {
    console.log("Usage: node seed.mjs prepare|credits|upload|remove (see the top of this file)");
    process.exit(1);
}
Promise.resolve().then(commands[command]).then(() => process.exit(0), (e) => { console.error(e.message ?? e); process.exit(1); });
