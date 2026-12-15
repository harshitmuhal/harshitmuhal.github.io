export class NotesError extends Error {
  constructor(message, code = "UNKNOWN", cause) {
    super(message, { cause });
    this.name = "NotesError";
    this.code = code;
  }
}

export function databaseError(error) {
  // P0001 is already understood by pre-hotfix clients as an actionable conflict.
  if (error.code === "PT409")
    return new NotesError(
      error.message || "This record changed on another device.",
      "P0001",
      error
    );
  if (["PGRST202", "42P01", "42883"].includes(error.code))
    return new NotesError(
      "Notes database upgrade is required. Run notes/supabase-v2.sql before using this version.",
      "SCHEMA",
      error
    );
  return new NotesError(
    error.message || "The database request failed.",
    error.code || "NETWORK",
    error
  );
}
