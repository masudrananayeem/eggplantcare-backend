/** An error whose status, code and message are safe to return to the browser. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    /** Optional non-secret facts for the browser (e.g. which service account needs a role). */
    public readonly details?: Record<string, string>
  ) {
    super(message);
    this.name = "ApiError";
  }
}
