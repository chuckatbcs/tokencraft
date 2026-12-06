import { hasIdPrefix } from "./http.js";

export interface InferenceAppAuthorization {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}

export interface InferenceAppExchange {
  clientId: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
}

export interface InferenceAppToken {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  expires_at: string;
  key_id: string;
  client_id: string;
}

function encode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Keep the verifier and state with the initiating client until the callback. */
export async function inferenceAppProof() {
  const random = () => encode(crypto.getRandomValues(new Uint8Array(32)));
  const codeVerifier = random();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
  return { state: random(), codeVerifier, codeChallenge: encode(new Uint8Array(digest)) };
}

export const inferenceDigest = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

export function validateInferenceApp(clientId: string, redirectUri: string) {
  const url = new URL(redirectUri);
  const local = url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname) && url.port;
  if (!hasIdPrefix(clientId, "svc_") || redirectUri.length > 1024 || url.href !== redirectUri
      || (url.protocol !== "https:" && !local) || url.username || url.password || /[?#]/.test(redirectUri)) {
    throw new TypeError("Supply the registered inference app and exact callback URI.");
  }
}
