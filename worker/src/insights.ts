/**
 * User feedback on a scan ("was this prediction right?") and the admin insights
 * (scans per day + feedback summary). Feedback is what the user reports; it is not a
 * verified label and never a thesis metric.
 */
import { ApiError } from "./errors";
import { commitFirestore, getFirestoreStrings, runFirestoreQuery, type GoogleEnv } from "./google";

export type FeedbackVerdict = "correct" | "wrong";
export type ScanFeedback = { verdict: FeedbackVerdict; actualClass: string | null; note: string; at: string };

const NOTE_MAX = 300;
const DAY_MS = 86_400_000;

/** Validates the body of POST /api/scans/:id/feedback. */
export function validateFeedback(body: unknown, classOrder: string[]): Omit<ScanFeedback, "at"> {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  if (b.verdict !== "correct" && b.verdict !== "wrong") {
    throw new ApiError(400, "INVALID_FEEDBACK", "Choose whether the prediction was correct or wrong.");
  }
  let actualClass: string | null = null;
  if (b.verdict === "wrong" && b.actualClass !== undefined && b.actualClass !== null && b.actualClass !== "") {
    if (typeof b.actualClass !== "string" || !(classOrder.includes(b.actualClass) || b.actualClass === "unsure")) {
      throw new ApiError(400, "INVALID_FEEDBACK", `The actual class must be one of: ${[...classOrder, "unsure"].join(", ")}.`);
    }
    actualClass = b.actualClass;
  }
  // Keep line breaks, drop other control characters.
  const note = typeof b.note === "string" ? b.note.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, "").trim().slice(0, NOTE_MAX) : "";
  return { verdict: b.verdict, actualClass, note };
}

/** Saves (or replaces) the owner's feedback on one scan. Only the `feedback` field changes. */
export async function saveScanFeedback(env: GoogleEnv, uid: string, scanId: string, request: Request, classOrder: string[]) {
  const text = await request.text();
  if (text.length > 4096) throw new ApiError(413, "REQUEST_TOO_LARGE", "Feedback is too long.");
  let body: unknown;
  try { body = JSON.parse(text || "{}"); } catch { throw new ApiError(400, "INVALID_JSON", "Request body must be valid JSON."); }
  const input = validateFeedback(body, classOrder);
  const record = await getFirestoreStrings(env, "scans", scanId);
  if (!record || record.userId !== uid) throw new ApiError(404, "SCAN_NOT_FOUND", "This scan was not found in your history.");
  if (input.verdict === "wrong" && input.actualClass && input.actualClass === record.classId) {
    throw new ApiError(400, "INVALID_FEEDBACK", "That is the same class the model predicted. Choose \"Correct\" instead.");
  }
  const feedback: ScanFeedback = { ...input, at: new Date().toISOString() };
  await commitFirestore(env, [{ kind: "set", collection: "scans", id: scanId, data: { feedback }, mask: ["feedback"], exists: true }]);
  return { feedback };
}

function clampInt(raw: string | null, fallback: number, min: number, max: number) {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

/**
 * GET /api/admin/insights?days=14&tzOffset=-360
 * tzOffset is the browser's Date.getTimezoneOffset() (minutes), so days follow the admin's clock.
 */
export async function adminInsights(env: GoogleEnv, url: URL, classOrder: string[], now = Date.now()) {
  const days = clampInt(url.searchParams.get("days"), 14, 7, 60);
  const tz = clampInt(url.searchParams.get("tzOffset"), 0, -840, 840);
  const localDay = (ms: number) => new Date(ms - tz * 60_000).toISOString().slice(0, 10);
  const firstDayStart = Date.parse(`${localDay(now)}T00:00:00Z`) - (days - 1) * DAY_MS; // local midnight, "local as UTC"
  const sinceMs = firstDayStart + tz * 60_000; // the same instant in real UTC
  const limit = 3000;

  const [recent, withFeedback] = await Promise.all([
    runFirestoreQuery(env, {
      from: [{ collectionId: "scans" }],
      select: { fields: [{ fieldPath: "classId" }, { fieldPath: "createdAtMs" }] },
      where: { fieldFilter: { field: { fieldPath: "createdAtMs" }, op: "GREATER_THAN_OR_EQUAL", value: { integerValue: String(sinceMs) } } },
      orderBy: [{ field: { fieldPath: "createdAtMs" }, direction: "DESCENDING" }],
      limit
    }),
    runFirestoreQuery(env, {
      from: [{ collectionId: "scans" }],
      select: { fields: [{ fieldPath: "classId" }, { fieldPath: "feedback" }] },
      where: { fieldFilter: { field: { fieldPath: "feedback.verdict" }, op: "IN", value: { arrayValue: { values: [{ stringValue: "correct" }, { stringValue: "wrong" }] } } } },
      limit: 5000
    })
  ]);

  const zero = () => Object.fromEntries([...classOrder, "other"].map(c => [c, 0])) as Record<string, number>;
  const series = Array.from({ length: days }, (_, i) => ({ date: new Date(firstDayStart + i * DAY_MS).toISOString().slice(0, 10), total: 0, byClass: zero() }));
  const index = new Map(series.map((d, i) => [d.date, i]));
  for (const row of recent) {
    const ms = Number(row.data.createdAtMs);
    const i = Number.isFinite(ms) ? index.get(localDay(ms)) : undefined;
    if (i === undefined) continue;
    const cls = typeof row.data.classId === "string" && classOrder.includes(row.data.classId) ? row.data.classId : "other";
    series[i].total += 1;
    series[i].byClass[cls] += 1;
  }

  const byPredicted = Object.fromEntries(classOrder.map(c => [c, { correct: 0, wrong: 0 }])) as Record<string, { correct: number; wrong: number }>;
  const reportedActual = zero();
  reportedActual.unsure = 0;
  let correct = 0, wrong = 0;
  for (const row of withFeedback) {
    const fb = (row.data.feedback || {}) as Record<string, unknown>;
    const cls = typeof row.data.classId === "string" ? row.data.classId : "";
    if (fb.verdict === "correct") { correct += 1; if (byPredicted[cls]) byPredicted[cls].correct += 1; }
    else if (fb.verdict === "wrong") {
      wrong += 1;
      if (byPredicted[cls]) byPredicted[cls].wrong += 1;
      const actual = typeof fb.actualClass === "string" && fb.actualClass in reportedActual ? fb.actualClass : null;
      if (actual) reportedActual[actual] += 1;
    }
  }
  delete reportedActual.other;

  return {
    days: series,
    rangeTotal: series.reduce((a, d) => a + d.total, 0),
    truncated: recent.length >= limit,
    feedback: { correct, wrong, total: correct + wrong, byPredicted, reportedActual },
    generatedAt: new Date(now).toISOString()
  };
}
