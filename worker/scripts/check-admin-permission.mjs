// Checks whether the Worker's service account may manage Firebase users (Admins tab).
// Run by `python laptop.py check-admins` and `python laptop.py deploy`; the credentials come
// from worker/.dev.vars through environment variables and are never printed.
import { importPKCS8, SignJWT } from "jose";

const email = process.env.EC_CLIENT_EMAIL || "";
const rawKey = process.env.EC_PRIVATE_KEY || "";
const projectId = process.env.EC_PROJECT_ID || "";

function done(result) {
  console.log(JSON.stringify({ serviceAccount: email, projectId, ...result }));
}

if (!email || !rawKey || !projectId) {
  done({ ok: false, status: 0, reason: "missing-credentials" });
  process.exit(0);
}

try {
  const key = await importPKCS8(rawKey.replace(/\\n/g, "\n"), "RS256");
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({ scope: "https://www.googleapis.com/auth/identitytoolkit" })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(email)
    .setAudience("https://oauth2.googleapis.com/token")
    .setIssuedAt(now)
    .setExpirationTime(now + 600)
    .sign(key);
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion })
  });
  if (!tokenResponse.ok) {
    done({ ok: false, status: tokenResponse.status, reason: "token" });
    process.exit(0);
  }
  const { access_token: accessToken } = await tokenResponse.json();
  const response = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/accounts:batchGet?maxResults=1`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  done({ ok: response.ok, status: response.status, reason: response.ok ? "allowed" : "denied" });
} catch (error) {
  done({ ok: false, status: 0, reason: `error: ${error instanceof Error ? error.name : "unknown"}` });
}
