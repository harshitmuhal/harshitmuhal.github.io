import { databaseError, NotesError } from "./errors.js?v=20261218-2";
import { validateContent } from "./content.js?v=20261218-2";
import { traceRequest } from "./request-diagnostics.js?v=20261218-2";

/** The only runtime module allowed to call Supabase database APIs. */
export class SQLRepo {
  constructor(client) {
    this.client = client;
  }

  async rpc(name, parameters) {
    let query = this.client.rpc(name, parameters);
    if (query.abortSignal)
      query = query.abortSignal(AbortSignal.timeout(30000));
    let data, error;
    try {
      ({ data, error } = await traceRequest(name, () => query));
    } catch (caught) {
      throw databaseError(caught);
    }
    if (error) throw databaseError(error);
    return data;
  }

  async initialize() {
    const status = await this.rpc("notes_storage_status");
    if (status.apiVersion !== 2)
      throw new NotesError(
        "Update the Notes SQL migration before signing in.",
        "SCHEMA"
      );
    return this.rpc("notes_initialize");
  }

  async changes(cursor, limit = 200) {
    const page = await this.rpc("notes_get_changes", {
      p_after: cursor,
      p_limit: limit,
    });
    if (
      !page ||
      !Array.isArray(page.changes) ||
      !Number.isSafeInteger(page.cursor) ||
      page.cursor < cursor ||
      typeof page.hasMore !== "boolean" ||
      (page.hasMore && page.cursor === cursor)
    )
      throw new NotesError(
        "Invalid database sync response; cursor was not advanced.",
        "PROTOCOL"
      );
    for (const item of page.changes) {
      if (
        !["folder", "note"].includes(item.kind) ||
        typeof item.id !== "string" ||
        !Number.isSafeInteger(item.revision) ||
        item.revision <= cursor ||
        item.revision > page.cursor
      )
        throw new NotesError(
          "Invalid record in database sync response.",
          "PROTOCOL"
        );
    }
    return page;
  }

  async getNote(id) {
    let query = this.client
      .from("notes")
      .select(
        "id, folder_id, title, body, content, sort_key, updated_at, revision, deleted_at"
      )
      .eq("id", id)
      .is("deleted_at", null)
      .maybeSingle();
    if (query.abortSignal)
      query = query.abortSignal(AbortSignal.timeout(30000));
    let data, error;
    try {
      ({ data, error } = await traceRequest("note.load", () => query));
    } catch (caught) {
      throw databaseError(caught);
    }
    if (error) throw databaseError(error);
    if (!data)
      throw new NotesError(
        "This note was deleted on another device. Sync to update the explorer.",
        "NOT_FOUND"
      );
    if (
      typeof data.body !== "string" ||
      (data.content !== null && !validateContent(data.content))
    )
      throw new NotesError(
        "The note contains unsupported rich-text data. Nothing was overwritten.",
        "CONTENT"
      );
    return {
      kind: "note",
      id: data.id,
      folderId: data.folder_id,
      title: data.title,
      body: data.body,
      content: data.content,
      sortKey: data.sort_key,
      updatedAt: new Date(data.updated_at).toISOString(),
      revision: data.revision,
      deletedAt: data.deleted_at,
      preview: data.body.slice(0, 100),
      characterCount: Array.from(data.body).length,
      loaded: true,
    };
  }

  async apply(operation) {
    const response = await this.rpc("notes_apply", {
      p_operation: {
        id: operation.id,
        kind: operation.kind,
        args: operation.args,
      },
    });
    if (!response || !Array.isArray(response.records))
      throw new NotesError(
        "Invalid save acknowledgement. The durable operation is retained for retry.",
        "PROTOCOL"
      );
    return response;
  }

  search(query, offset = 0) {
    return this.rpc("notes_search", {
      p_query: query,
      p_limit: 100,
      p_offset: offset,
    });
  }
}
