import { initializeApp } from "firebase-admin/app";
import getUploadUrl from "./get-upload-url";

initializeApp();

exports.getUploadUrl = getUploadUrl;

