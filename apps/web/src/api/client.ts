export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(code);
  }
}

export async function request<Result>(
  path: string,
  method = "GET",
  token?: string,
  body?: object,
): Promise<Result> {
  const response = await fetch(path, {
    method,
    headers: {
      ...(token && { Authorization: "Bearer " + token }),
      ...(body && { "Content-Type": "application/json" }),
      Accept: "application/json",
    },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!response.ok) {
    const fallback = response.status === 503 ? "unavailable" : "request_failed";
    const payload = (await response.json().catch(() => null)) as {
      status?: string;
    } | null;
    const retry = Number(response.headers.get("Retry-After"));
    throw new ApiError(
      response.status,
      payload?.status ?? fallback,
      retry > 0 ? retry : undefined,
    );
  }
  return response.status === 204
    ? (undefined as Result)
    : (response.json() as Promise<Result>);
}

export function problem(error: unknown) {
  if (error instanceof ApiError) {
    return describeFailure(error);
  }
  return "The request couldn’t finish. Try again.";
}

export function describeFailure({
  code,
  retryAfter,
}: {
  code: string;
  retryAfter?: number | undefined;
}) {
  if (code === "rate_limited")
    return retryAfter
      ? `Try again in ${retryAfter} seconds.`
      : "Too many requests. Try again shortly.";
  const errors: Record<string, string> = {
    revision_conflict:
      "This message changed. Review the latest version before trying again.",
    edit_expired: "The 15-minute editing window has closed.",
    chat_unavailable: "This conversation is unavailable.",
    closed: "This room isn’t available.",
    full: "This room is full (5 of 5).",
    locked: "This room is locked by the host.",
    forbidden: "This action is only available to the host.",
    invalid_guest: "That guest has already left.",
    invalid_request: "Check the details and try again.",
    not_found: "You no longer have access to this chat.",
    recipient_not_found: "No one has that display name.",
    ambiguous_name:
      "More than one person matches. Ask them for a more specific display name.",
    unauthorized: "Your access has expired.",
    unavailable: "The service is temporarily unavailable. Try again.",
  };
  return errors[code] ?? "The request couldn’t finish. Try again.";
}
