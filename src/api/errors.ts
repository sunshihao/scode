import Anthropic from "@anthropic-ai/sdk";

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return error instanceof Anthropic.APIUserAbortError;
}

/** Errors where switching to a fallback model can help. */
export function isOverloadedError(error: unknown): boolean {
  if (!(error instanceof Anthropic.APIError)) return false;
  return error.status === 529 || error.status === 503 || error.status === 502;
}

export function isPromptTooLongError(error: unknown): boolean {
  if (error instanceof Anthropic.ContentTooLargeError) return true;
  if (
    error instanceof Anthropic.BadRequestError &&
    /prompt is too long|prompt too long|context length/i.test(
      error.apiMessage ?? error.message,
    )
  ) {
    return true;
  }
  return false;
}

export function formatApiError(error: unknown): string {
  if (error instanceof Anthropic.CredentialsError) {
    return (
      "No Anthropic credentials were found. Set ANTHROPIC_API_KEY (or " +
      "ANTHROPIC_AUTH_TOKEN), then try again."
    );
  }
  if (error instanceof Anthropic.APIUserAbortError) {
    return "Request was cancelled.";
  }
  if (error instanceof Anthropic.AuthenticationError) {
    return (
      "Authentication failed (401). Check ANTHROPIC_API_KEY / " +
      "ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL."
    );
  }
  if (error instanceof Anthropic.RateLimitError) {
    return "Rate limited (429). Wait a moment and try again.";
  }
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return "The request timed out. Check your network or increase the timeout.";
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return `Could not reach the Anthropic API: ${error.message}`;
  }
  if (error instanceof Anthropic.APIError) {
    const status = error.status !== undefined ? `HTTP ${error.status}` : "API error";
    const type = error.type ? ` (${error.type})` : "";
    return `${status}${type}: ${error.apiMessage ?? error.message}`;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}
