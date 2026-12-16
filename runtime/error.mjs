export class AdminError extends Error {
  constructor(status, code, message, retryAfter) {
    super(message);
    if (status === 429 && Number.isSafeInteger(retryAfter) && retryAfter >= 0) this.retryAfter = retryAfter;
    this.status = status;
    this.code = code;
  }
}
