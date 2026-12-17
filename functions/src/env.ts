/* eslint-disable */

/**
 * Which environment these functions are running in, from the Firebase
 * project they're deployed to. Same code in both; only these names differ.
 *
 *   beta        tapework-4d285   TestFlight, and every change first
 *   production  (see PROJECTS)   the App Store app, promoted by hand
 *
 * Deploy to one with --project beta or --project production (the aliases in
 * ../.firebaserc). Secrets (GEMINI_API_KEY) are set separately in each
 * project's Secret Manager.
 */

type ProjectConfig = {
    env: "beta" | "production";
    // Where the shared-tape links and their page live (this project's
    // Firebase Hosting site). The app opens these links itself when it's
    // installed (iOS universal links, see hosting/public/.well-known).
    webOrigin: string;
    // Where recordings and profile photos are stored
    bucket: string;
    // The Firestore database name
    database: string;
    // The service account the project's API gateway calls functions as
    gatewayServiceAccount: string;
    // The gateway the app talks to (a project can have others)
    gateway: string;
};

export const PROJECTS: Record<string, ProjectConfig> = {
    "tapework-4d285": {
        env: "beta",
        webOrigin: "https://tapework-4d285.web.app",
        bucket: "tapework-uploads",
        database: "tapework",
        gatewayServiceAccount: "531944033263-compute@developer.gserviceaccount.com",
        // tapework-6sddqqy7.uc.gateway.dev
        gateway: "tapework",
    },
    // Made with infra/ (Terraform)
    "tapework-prod": {
        env: "production",
        webOrigin: "https://tapework-prod.web.app",
        bucket: "tapework-prod-uploads",
        database: "tapework",
        gatewayServiceAccount: "22340414755-compute@developer.gserviceaccount.com",
        // tapework-gateway-a9gwmcj.uc.gateway.dev
        gateway: "tapework-gateway",
    },
};

// Set by Firebase both when deploying and when running
export const PROJECT_ID = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "tapework-4d285";

const config = PROJECTS[PROJECT_ID];
if (!config) {
    throw new Error(`No config for Firebase project ${PROJECT_ID}: add it to PROJECTS in env.ts`);
}

export const ENV = config.env;
export const WEB_ORIGIN = config.webOrigin;
export const BUCKET = config.bucket;
export const DATABASE = config.database;
export const GATEWAY_SERVICE_ACCOUNT = config.gatewayServiceAccount;
