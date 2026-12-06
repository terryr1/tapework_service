/* eslint-disable */

import * as functions from "firebase-functions/v1";

// The service account the API gateway (tapework-6sddqqy7.uc.gateway.dev)
// calls functions as. Find it with:
// gcloud api-gateway api-configs describe <config> --api=tapework-api --format="value(gatewayServiceAccount)"
export const GATEWAY_SERVICE_ACCOUNT = "531944033263-compute@developer.gserviceaccount.com";

/**
 * Use instead of `functions` for HTTP functions: only the API gateway may
 * call them. A direct call to a function's own cloudfunctions.net address
 * gets 403, so every request goes through the gateway.
 * Each function still checks the user's Firebase sign-in itself.
 */
export const gatewayOnly = functions.runWith({ invoker: [GATEWAY_SERVICE_ACCOUNT] });
