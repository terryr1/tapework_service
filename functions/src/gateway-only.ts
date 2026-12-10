/* eslint-disable */

import * as functions from "firebase-functions/v1";
import { GATEWAY_SERVICE_ACCOUNT } from "./env";

// The service account the API gateway calls functions as (per project, see
// env.ts). Find it with:
// gcloud api-gateway api-configs describe <config> --api=tapework-api --format="value(gatewayServiceAccount)"
export { GATEWAY_SERVICE_ACCOUNT };

/**
 * Use instead of `functions` for HTTP functions: only the API gateway may
 * call them. A direct call to a function's own cloudfunctions.net address
 * gets 403, so every request goes through the gateway.
 * Each function still checks the user's Firebase sign-in itself.
 */
export const gatewayOnly = functions.runWith({ invoker: [GATEWAY_SERVICE_ACCOUNT] });

/**
 * The same, with more time or memory. (Don't call gatewayOnly.runWith: it
 * changes the shared builder, so every function after it would get those
 * settings too.)
 */
export const gatewayOnlyWith = (options: functions.RuntimeOptions) =>
    functions.runWith({ ...options, invoker: [GATEWAY_SERVICE_ACCOUNT] });
