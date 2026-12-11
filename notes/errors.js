export class NotesError extends Error {
  constructor(message, code = "UNKNOWN", cause) {
    super(message, { cause });
    this.name = "NotesError";
    this.code = code;
  }
}

export function databaseError(error) {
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
