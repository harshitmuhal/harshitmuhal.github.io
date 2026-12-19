export class NotesError extends Error {
  constructor(message, code = "UNKNOWN", cause) {
    super(message, { cause });
    this.name = "NotesError";
    this.code = code;
  }
}

export function isTimeoutError(error) {
  const source = error?.cause || error;
  const name = source?.name || "";
  const message = String(source?.message || "");
  return (
    name === "TimeoutError" ||
    name === "AbortError" ||
    /signal timed out|aborted|timeout/i.test(message)
  );
}

export function isTransientNetworkError(error) {
  const code = error?.code || "";
  const name = error?.name || "";
  const message = String(error?.message || "");
  return (
    isTimeoutError(error) ||
    ["NETWORK", "AUTH"].includes(code) ||
    name === "TypeError" ||
    name === "AuthRetryableFetchError" ||
    /failed to fetch|networkerror|load failed|offline/i.test(message)
  );
}

export function friendlyError(error) {
  if (error?.code === "AUTH")
    return "Your sign-in session could not be refreshed. Pending edits remain on this device. Sync will resume after authentication recovers; reload and sign in again if this persists.";
  if (isTimeoutError(error))
    return "The cloud request timed out. Pending edits have not been discarded. Check your connection and retry; background sync will also retry.";
  if (
    error?.code === "NETWORK" ||
    /failed to fetch|networkerror|load failed/i.test(
      String(error?.message || "")
    )
  )
    return "The cloud connection is unavailable. Pending edits have not been discarded. Check your connection and retry.";
  return error?.message || "An unexpected sync error occurred.";
}

export function databaseError(error) {
  if (error.status === 401 || ["PGRST301", "PGRST302"].includes(error.code))
    return new NotesError(
      "Your sign-in session could not be refreshed. Pending edits remain on this device.",
      "AUTH",
      error
    );
  // P0001 is already understood by pre-hotfix clients as an actionable conflict.
  if (error.code === "PT409")
    return new NotesError(
      error.message || "This record changed on another device.",
      "P0001",
      error
    );
  if (["PGRST202", "42P01", "42883"].includes(error.code))
    return new NotesError(
      "Notes database upgrade is required. Run notes/db/supabase-v2.sql before using this version.",
      "SCHEMA",
      error
    );
  if (
    error.code === "42501" &&
    /permission denied for function notes_/i.test(String(error.message || ""))
  )
    return new NotesError(
      "Notes database permissions are unavailable for the authenticated role. Verify the Notes SQL grants before retrying.",
      "SCHEMA",
      error
    );
  if (isTimeoutError(error))
    return new NotesError(friendlyError(error), "NETWORK", error);
  return new NotesError(
    error.message || "The database request failed.",
    error.code || "NETWORK",
    error
  );
}
