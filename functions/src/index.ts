/* eslint-disable */

import { initializeApp } from "firebase-admin/app";
import getUploadUrl from "./get-upload-url";
import generateClipMetadata from "./generate-clip-metadata";
import { getFirestore } from "firebase-admin/firestore";
import createUserDoc from "./new-user-created";
import getRandomClipUrl from "./get-random-clip";
import getUser from "./get-user-info";
import updateUser from "./update-user-details";
import getArtistClips from "./get-artist-clips";
import getClipUrl from "./get-stream-url";
import searchArtists from "./search-artist";
import newSubscription from "./new-subscription";
import onCompositeCreated from "./on-composite-created";
import getPrevClip from "./get-prev-clip";
import reportContent from "./report-content";
import { getLikedClips, likeClip } from "./likes";
import deleteComposite from "./delete-composite";
import sendFeedback from "./send-feedback";
import { checkReportedSong, onBanDecision, onModerationDecision } from "./moderation";
import { analyzeRecording, analyzeReplacedRecording } from "./analyze-recording";
import { joinTape, shareTape } from "./share";
import updateComposite from "./update-composite";
import { deleteGroup, getGroups, saveGroup } from "./groups";
import { DATABASE, PROJECT_ID } from "./env";
import { blockArtist, deleteAccount } from "./account";

initializeApp({ projectId: PROJECT_ID });
const db = getFirestore(DATABASE);

exports.getUploadUrl = getUploadUrl;
exports.generateClipMetadata = generateClipMetadata(db);
exports.createUserDoc = createUserDoc(db);
exports.getRandomClipUrl = getRandomClipUrl(db);
exports.getUser = getUser(db);
exports.updateUser = updateUser(db);
exports.getArtistClips = getArtistClips(db);
exports.getClipUrl = getClipUrl(db);
exports.searchArtists = searchArtists(db);
exports.newSubscription = newSubscription(db);
// v2 (was v1 on the wrong database; a v1 function can't become v2 under one name)
exports.onTapeCreated = onCompositeCreated(db);
exports.getPrevClip = getPrevClip(db);
exports.reportContent = reportContent(db);
exports.likeClip = likeClip(db);
exports.getLikedClips = getLikedClips(db);
exports.deleteComposite = deleteComposite(db);
exports.updateComposite = updateComposite(db);
exports.shareTape = shareTape(db);
exports.joinTape = joinTape(db);
exports.getGroups = getGroups(db);
exports.saveGroup = saveGroup(db);
exports.deleteGroup = deleteGroup(db);
exports.sendFeedback = sendFeedback(db);
// Reported songs: AI check, your decisions, and ban appeals
exports.checkReportedSong = checkReportedSong;
// Every new recording: explicit label, inappropriate audio check, music tags
exports.analyzeRecording = analyzeRecording;
exports.analyzeReplacedRecording = analyzeReplacedRecording;
// Apple requires both: delete your account, and block people
exports.blockArtist = blockArtist(db);
exports.deleteAccount = deleteAccount(db);
exports.onModerationDecision = onModerationDecision;
exports.onBanDecision = onBanDecision;

//clips composites

//how do we keep track of how much a user has been listening?

//for user account creation we need to keep track of their play time and also number of uploads per month? But we might 
//be able to calculate that via google cloud/firestore metadata. Get all firestore docs within this time frame (this month) and count them
//cap at 50 uploads per month

//rate limits per ip Firebase Functions rate limiter,

/**
 * b) Use Firebase App Check (or Play Integrity / App Attest)

This lets you confirm requests are really coming from your app binary, not random scripts.
Your backend can verify App Check tokens before issuing signed URLs.

⚡️ App Check is super effective at stopping scripts and headless clients.
 */

/**
 * This is a “nice to have” layer when your app scales:

Track metrics like “files uploaded per user / per hour / avg size”.

If a new user uploads 100 files instantly, flag and disable uploads for that user.

If multiple accounts share same IP/device fingerprint → block temporarily.
 */

// to play music use expo loadAsync and playAsync with a signed url from our api, you should queue songs so next song loading in bg as this song plays
/**
 * Use Expo AV’s setOnPlaybackStatusUpdate to know when song is about to end (e.g., 1–2 seconds remaining) → trigger the next preload if you didn’t already.

Keep your network fetch + loadAsync + playAsync fast:

Short files (<60 s) + good CDN = usually <100–300ms for loadAsync

Preloading eliminates almost all perceptible lag.
 */