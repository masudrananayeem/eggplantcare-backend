/**
 * Admin console → Admins tab: who has the `admin: true` custom claim, grant it by email,
 * take it away. Uses the Identity Toolkit admin REST API with the Worker's service account,
 * which needs the IAM role "Firebase Authentication Admin" (roles/firebaseauth.admin).
 * Every change is written to the Firestore collection `adminEvents`.
 */
import { ApiError } from "./errors";
import { commitFirestore, getAccessToken, googleConfigured, runFirestoreQuery, type GoogleEnv } from "./google";

export type AdminCaller = { uid: string; email: string };
export type AdminAccount = {
  uid: string;
  email: string;
  displayName: string;
  createdAt: string | null;
  lastSignInAt: string | null;
  disabled: boolean;
};
type IdtUser = {
  localId: string;
  email?: string;
  displayName?: string;
  customAttributes?: string;
  createdAt?: string;
  lastLoginAt?: string;
  disabled?: boolean;
};

const IDT = "https://identitytoolkit.googleapis.com/v1/projects";
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
export const PERMISSION_HELP =
  "The Worker's service account is not allowed to manage Firebase users yet. Google Cloud console → IAM → " +
  "edit the Worker's service account (eggplantcare-worker@…) → Add role \"Firebase Authentication Admin\" → Save, wait a minute and try again.";

/** Which account needs the role and where to add it: shown to admins in the setup box. */
export function permissionDetails(env: GoogleEnv): Record<string, string> {
  const projectId = env.FIREBASE_PROJECT_ID || "";
  return {
    serviceAccount: env.FIREBASE_CLIENT_EMAIL || "",
    projectId,
    role: "Firebase Authentication Admin",
    iamUrl: `https://console.cloud.google.com/iam-admin/iam${projectId ? `?project=${encodeURIComponent(projectId)}` : ""}`
  };
}

function requireAuthApi(env: GoogleEnv) {
  if (!googleConfigured(env)) {
    throw new ApiError(503, "DATABASE_NOT_CONFIGURED", "The Worker needs its Firebase service-account secrets before admins can be managed.");
  }
}

async function idt<T>(env: GoogleEnv, path: string, init: RequestInit = {}): Promise<T> {
  const token = await getAccessToken(env);
  const response = await fetch(`${IDT}/${encodeURIComponent(env.FIREBASE_PROJECT_ID)}/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers }
  });
  if (response.status === 401 || response.status === 403) {
    console.error("Identity Toolkit refused the request", response.status);
    throw new ApiError(403, "AUTH_ADMIN_PERMISSION", PERMISSION_HELP, permissionDetails(env));
  }
  if (!response.ok) {
    console.error("Identity Toolkit request failed", response.status, (await response.text()).slice(0, 300));
    throw new ApiError(502, "AUTH_API_FAILED", "Firebase Authentication did not answer. Please try again.");
  }
  return await response.json() as T;
}

function claimsOf(user: IdtUser): Record<string, unknown> {
  if (!user.customAttributes) return {};
  try {
    const parsed = JSON.parse(user.customAttributes);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

function msToIso(value?: string): string | null {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function toAccount(user: IdtUser): AdminAccount {
  return {
    uid: user.localId,
    email: user.email || "",
    displayName: user.displayName || "",
    createdAt: msToIso(user.createdAt),
    lastSignInAt: msToIso(user.lastLoginAt),
    disabled: user.disabled === true
  };
}

/** Every account whose custom claims contain admin: true (pages through up to 10,000 users). */
export async function listAdminAccounts(env: GoogleEnv): Promise<AdminAccount[]> {
  const admins: AdminAccount[] = [];
  let pageToken = "";
  for (let page = 0; page < 20; page++) {
    const query = new URLSearchParams({ maxResults: "500" });
    if (pageToken) query.set("nextPageToken", pageToken);
    const result = await idt<{ users?: IdtUser[]; nextPageToken?: string }>(env, `accounts:batchGet?${query}`);
    for (const u of result.users || []) if (claimsOf(u).admin === true) admins.push(toAccount(u));
    if (!result.nextPageToken || !(result.users || []).length) break;
    pageToken = result.nextPageToken;
  }
  return admins.sort((a, b) => a.email.localeCompare(b.email));
}

async function lookupByEmail(env: GoogleEnv, email: string): Promise<IdtUser | null> {
  const result = await idt<{ users?: IdtUser[] }>(env, "accounts:lookup", { method: "POST", body: JSON.stringify({ email: [email] }) });
  return result.users?.[0] || null;
}

async function lookupByUid(env: GoogleEnv, uid: string): Promise<IdtUser | null> {
  const result = await idt<{ users?: IdtUser[] }>(env, "accounts:lookup", { method: "POST", body: JSON.stringify({ localId: [uid] }) });
  return result.users?.[0] || null;
}

async function recordEvent(env: GoogleEnv, action: "admin.grant" | "admin.revoke", target: AdminAccount, by: AdminCaller) {
  const at = new Date().toISOString();
  const id = `${String(Date.now()).padStart(15, "0")}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await commitFirestore(env, [{ kind: "set", collection: "adminEvents", id, exists: false,
      data: { action, targetUid: target.uid, targetEmail: target.email, by: by.email || by.uid, uid: by.uid, at } }]);
  } catch (error) {
    console.error("Could not write the admin audit event", error); // the claim change itself already happened
  }
}

export async function recentAdminEvents(env: GoogleEnv, limit = 20) {
  try {
    const rows = await runFirestoreQuery(env, {
      from: [{ collectionId: "adminEvents" }],
      orderBy: [{ field: { fieldPath: "at" }, direction: "DESCENDING" }, { field: { fieldPath: "__name__" }, direction: "DESCENDING" }],
      limit
    });
    return rows.map(r => ({ id: r.id, action: String(r.data.action || ""), targetEmail: String(r.data.targetEmail || ""),
      by: String(r.data.by || ""), at: String(r.data.at || "") }));
  } catch { return []; }
}

/** GET /api/admin/admins */
export async function adminListAdmins(env: GoogleEnv, caller: AdminCaller) {
  requireAuthApi(env);
  const [admins, events] = await Promise.all([listAdminAccounts(env), recentAdminEvents(env)]);
  return { admins, events, me: caller.uid };
}

/** POST /api/admin/admins  { email } */
export async function adminGrant(request: Request, env: GoogleEnv, caller: AdminCaller) {
  requireAuthApi(env);
  const body = await request.json().catch(() => null) as { email?: unknown } | null;
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL.test(email) || email.length > 254) throw new ApiError(400, "INVALID_EMAIL", "Enter a valid email address.");
  const user = await lookupByEmail(env, email);
  if (!user) {
    throw new ApiError(404, "USER_NOT_FOUND", "No account uses this email yet. Ask the person to sign up in the web app first, then add them here.");
  }
  if (user.disabled) throw new ApiError(409, "USER_DISABLED", "This account is disabled in Firebase Authentication.");
  const account = toAccount(user);
  const claims = claimsOf(user);
  if (claims.admin === true) return { admin: account, alreadyAdmin: true };
  await idt(env, "accounts:update", { method: "POST", body: JSON.stringify({ localId: user.localId, customAttributes: JSON.stringify({ ...claims, admin: true }) }) });
  await recordEvent(env, "admin.grant", account, caller);
  return { admin: account, alreadyAdmin: false };
}

/** DELETE /api/admin/admins/:uid */
export async function adminRevoke(env: GoogleEnv, caller: AdminCaller, uid: string) {
  requireAuthApi(env);
  if (uid === caller.uid) {
    throw new ApiError(400, "CANNOT_REMOVE_SELF", "You cannot remove your own admin access. Ask another admin to do it.");
  }
  const user = await lookupByUid(env, uid);
  if (!user || claimsOf(user).admin !== true) throw new ApiError(404, "NOT_AN_ADMIN", "This account is not an admin.");
  const admins = await listAdminAccounts(env);
  if (admins.length <= 1) throw new ApiError(409, "LAST_ADMIN", "At least one admin must remain.");
  const { admin: _removed, ...rest } = claimsOf(user);
  void _removed;
  await idt(env, "accounts:update", {
    method: "POST",
    // validSince ends that account's current sessions, so the old token cannot be refreshed.
    body: JSON.stringify({ localId: uid, customAttributes: JSON.stringify(rest), validSince: String(Math.floor(Date.now() / 1000)) })
  });
  const account = toAccount(user);
  await recordEvent(env, "admin.revoke", account, caller);
  return { removed: true, admin: account };
}
