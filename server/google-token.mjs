import fs from 'node:fs';
import path from 'node:path';
import { SECRETS_DIR } from './config.mjs';

// Minted from the refresh token saved by `npm run google-auth`; the Google Workspace MCP
// servers want a short-lived OAuth access token in the Authorization header.
let googleCache = { token: '', expires: 0 };

function readJson(file) {
 if (!fs.existsSync(file)) return null;
 try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
async function withRetry(fn, tries = 3) {
 for (let i = 1; ; i++) {
  try { return await fn(); } catch (err) {
   if (i >= tries || !/fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket/i.test(String(err?.message) + String(err?.cause?.code))) throw err;
   await new Promise((r) => setTimeout(r, 250 * i));
  }
 }
}


export function googleConnected() {
 return Boolean(readJson(path.join(SECRETS_DIR, 'google_token.json'))?.refresh_token);
}

export async function googleAccessToken() {
 if (googleCache.token && googleCache.expires > Date.now() + 60000) return googleCache.token;
 const raw = readJson(path.join(SECRETS_DIR, 'google_client.json'));
 const client = raw?.installed || raw?.web || raw;
 if (!client?.client_id || !client?.client_secret) throw new Error('Google OAuth client missing. Save secrets/google_client.json and run npm run google-auth.');
 const saved = readJson(path.join(SECRETS_DIR, 'google_token.json'));
 if (!saved?.refresh_token) throw new Error('Google account not connected. Run npm run google-auth.');
 const res = await withRetry(() => fetch('https://oauth2.googleapis.com/token', {
 method: 'POST',
 headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
 body: new URLSearchParams({ client_id: client.client_id, client_secret: client.client_secret, refresh_token: saved.refresh_token, grant_type: 'refresh_token' }),
 signal: AbortSignal.timeout(20000)
 }));
 const json = await res.json().catch(() => ({}));
 if (!res.ok || !json.access_token) throw new Error('Google token refresh failed: ' + (json.error_description || json.error || res.status));
 googleCache = { token: json.access_token, expires: Date.now() + (Number(json.expires_in) || 3600) * 1000 };
 fs.writeFileSync(path.join(SECRETS_DIR, 'google_token.json'), JSON.stringify({ ...saved, ...json, refresh_token: saved.refresh_token }, null, 2) + '\n');
 return googleCache.token;
}
