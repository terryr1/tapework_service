/* eslint-disable */
import { Firestore } from "firebase-admin/firestore";
import * as functions from "firebase-functions/v1";

//https://firebase.google.com/docs/functions/1st-gen/auth-events

//this creates the doc, we will update it with more user data from the app
const createUserDoc = (db: Firestore) => functions.auth.user().onCreate(async (user) => {
    try {
        console.log(user.uid);
        await db.collection("users").doc(user.uid).set({
          userId: user.uid,
          followerCount: 0,
          followingCount: 0,
          totalListeningTime: 0,
          history: [],
          historyIndex: -1
        });
        console.log(`Created user doc for ${user.uid}`);
      } catch (err) {
        console.error("Error creating user doc:", err);
        throw err; // ensures Cloud Functions logs the failure
      }
    //subcollections for likes (song ids), followers (user ids), following (user ids);
    //have a timestamp for likes so we can start new recs for each day
});

export default createUserDoc;