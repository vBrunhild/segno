/** Stores the pi-durable state of one run in Postgres. Modelled on pi-durable's SqliteStorage. */
import { apply } from "@earendil-works/chord/delta";
import {
  type CommitResult,
  type ConversationId,
  type ConversationQuery,
  type ConversationRecord,
  type Cursor,
  type DocumentAddress,
  type DocumentId,
  type DocumentPoint,
  type DocumentQuery,
  type DocumentRecord,
  type EntryId,
  type EntryQuery,
  type EntryRecord,
  type Id,
  type Page,
  type ScanOrder,
  type Seq,
  type Storage,
  StorageRequestError,
  type StorageWrite,
  type StoredDocument,
  type SubmissionId,
  type SubmissionQuery,
  type SubmissionRecord,
  type TaskId,
  type TaskQuery,
} from "@earendil-works/pi-durable";
import { type ReservedSQL, SQL } from "bun";

type StoredTask = NonNullable<Awaited<ReturnType<Storage["task"]>>>;
type StoredEntry = { readonly entry: EntryRecord; readonly commitSeq: Seq };
type CreateWrite = Extract<StorageWrite, { type: "document.create" }>;
type CopyWrite = Extract<StorageWrite, { type: "document.copy" }>;
type ChangeWrite = Extract<StorageWrite, { type: "document.change" }>;

/** What one batch does to one document. */
type DocumentAction = {
  create?: CreateWrite["record"] | CopyWrite["record"];
  copy?: CopyWrite["source"];
  content?: CreateWrite["content"] | ChangeWrite["content"];
  retire: boolean;
};
type CheckedAction = DocumentAction & { readonly existing?: DocumentRecord };

/** A batch that breaks a rule of the storage contract. Other errors are failures of the database. */
class BatchRefused extends Error {}

/** Another worker holds the lock of this run. */
export class RunLocked extends Error {
  constructor(readonly runId: string) {
    super(`Run ${runId} is locked by another worker`);
  }
}

export class PostgresStorage implements Storage {
  readonly #pool: SQL;
  readonly #connection: ReservedSQL;
  readonly #runId: string;
  #nextId: number;
  #closing: Promise<void> | undefined;
  #lastOperation: Promise<unknown> = Promise.resolve();

  private constructor(
    pool: SQL,
    connection: ReservedSQL,
    runId: string,
    nextId: number,
  ) {
    this.#pool = pool;
    this.#connection = connection;
    this.#runId = runId;
    this.#nextId = nextId;
  }

  /** Locks the run on a connection of its own. All reads and writes use that connection, so a lost lock stops them. */
  static async open(
    options: SQL.Options,
    runId: string,
  ): Promise<PostgresStorage> {
    const pool = new SQL({
      ...options,
      max: 1,
      idleTimeout: 0,
      maxLifetime: 0,
    });
    try {
      const connection = await pool.reserve();
      const [lock] =
        await connection`SELECT pg_try_advisory_lock(hashtextextended(${`runs_v1:${runId}`}, 0)) AS acquired`;
      if (!lock.acquired) throw new RunLocked(runId);
      await connection`INSERT INTO runs_v1.storages VALUES (${runId}, 2, 1) ON CONFLICT DO NOTHING`;
      const [state] =
        await connection`SELECT next_id FROM runs_v1.storages WHERE run_id = ${runId}`;
      return new PostgresStorage(
        pool,
        connection,
        runId,
        Number(state.next_id),
      );
    } catch (error) {
      await pool.close({ timeout: 0 });
      throw error;
    }
  }

  commit(
    batches: readonly (readonly StorageWrite[])[],
    receive: (index: number, seq: Seq) => void,
  ): Promise<CommitResult> {
    return this.#enqueue(async () => {
      const seqs: Seq[] = [];
      let nextId = this.#nextId;
      let refused: BatchRefused | undefined;
      await this.#connection.begin(async (sql) => {
        const [state] =
          await sql`SELECT next_seq FROM runs_v1.storages WHERE run_id = ${this.#runId}`;
        let nextSeq = Number(state.next_seq);
        for (const writes of batches) {
          try {
            const actions = await this.#check(sql, writes);
            await this.#write(sql, writes, actions, nextSeq as Seq);
          } catch (error) {
            // The checks run before the first write, so a refused batch leaves nothing to roll back.
            if (!(error instanceof BatchRefused)) throw error;
            refused = error;
            break;
          }
          seqs.push(nextSeq as Seq);
          nextSeq++;
          for (const write of writes)
            nextId = Math.max(nextId, (claimOf(write)?.id ?? 0) + 1);
        }
        await sql`UPDATE runs_v1.storages SET next_id = ${nextId}::bigint, next_seq = ${nextSeq}::bigint WHERE run_id = ${this.#runId}`;
      });
      this.#nextId = Math.max(this.#nextId, nextId);
      for (const [index, seq] of seqs.entries()) receive(index, seq);
      return refused === undefined
        ? { kind: "stored", stored: seqs.length }
        : { kind: "refused", stored: seqs.length, refused };
    });
  }

  async mintId<I extends Id<string>>(): Promise<I> {
    this.#assertOpen();
    if (!Number.isSafeInteger(this.#nextId))
      throw new Error("ID space is exhausted");
    return this.#nextId++ as I;
  }

  conversation(id: ConversationId): Promise<ConversationRecord | undefined> {
    return this.#readOne(
      (sql) =>
        sql`SELECT record::text FROM runs_v1.conversations WHERE run_id = ${this.#runId} AND id = ${id}::bigint`,
    );
  }

  scanConversations(
    query: ConversationQuery,
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Page<ConversationRecord, Cursor>> {
    return this.#readPage(
      query.order,
      "ascending",
      limit,
      cursor,
      (sql, scan) => sql`
			SELECT record::text FROM runs_v1.conversations
			WHERE run_id = ${this.#runId} AND id > ${scan.above}::bigint AND id < ${scan.below}::bigint
				AND (${query.ownerConversationId ?? null}::bigint IS NULL OR owner_conversation_id = ${query.ownerConversationId ?? null}::bigint)
				AND (${query.ownerTaskId ?? null}::bigint IS NULL OR owner_task_id = ${query.ownerTaskId ?? null}::bigint)
			ORDER BY id ${scan.direction} LIMIT ${limit + 1}::bigint`,
    );
  }

  entry(id: EntryId, context: unknown): Promise<StoredEntry | undefined>;
  entry(
    conversationId: ConversationId,
    id: EntryId,
    context: unknown,
  ): Promise<StoredEntry | undefined>;
  entry(
    first: EntryId | ConversationId,
    second: unknown,
    third?: unknown,
  ): Promise<StoredEntry | undefined> {
    return this.#enqueue(async () => {
      const sql = this.#connection;
      let rows: { record: string; commit_seq: unknown }[];
      if (third === undefined) {
        rows =
          await sql`SELECT record::text, commit_seq FROM runs_v1.entries WHERE run_id = ${this.#runId} AND id = ${first}::bigint`;
      } else {
        const conversationId = first as ConversationId;
        await this.#assertConversation(sql, conversationId);
        rows = await sql`
					${this.#ancestry(sql, conversationId, undefined)}
					SELECT entry.record::text, entry.commit_seq FROM ancestry JOIN runs_v1.entries AS entry
						ON entry.conversation_id = ancestry.id AND (ancestry.last_entry IS NULL OR entry.id <= ancestry.last_entry)
					WHERE entry.run_id = ${this.#runId} AND entry.id = ${second}::bigint`;
      }
      const row = rows[0];
      return (
        row && {
          entry: JSON.parse(row.record),
          commitSeq: Number(row.commit_seq) as Seq,
        }
      );
    });
  }

  findLatestHeadMarker(
    conversationId: ConversationId,
    atOrBeforeEntryId: EntryId | undefined,
  ) {
    return this.#readOne<EntryRecord & { readonly head: EntryId }>(
      async (sql) => {
        await this.#assertConversation(sql, conversationId);
        return sql`
				${this.#ancestry(sql, conversationId, atOrBeforeEntryId)}
				SELECT entry.record::text FROM ancestry JOIN runs_v1.entries AS entry
					ON entry.conversation_id = ancestry.id AND (ancestry.last_entry IS NULL OR entry.id <= ancestry.last_entry)
				WHERE entry.run_id = ${this.#runId} AND entry.head IS NOT NULL
				ORDER BY entry.id DESC LIMIT 1`;
      },
    );
  }

  scanEntries(
    query: EntryQuery,
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Page<EntryRecord, Cursor>> {
    return this.#readPage(
      query.order,
      "descending",
      limit,
      cursor,
      async (sql, scan) => {
        await this.#assertConversation(sql, query.conversationId);
        return sql`
				${this.#ancestry(sql, query.conversationId, query.maxEntryId)}
				SELECT entry.record::text FROM ancestry JOIN runs_v1.entries AS entry
					ON entry.conversation_id = ancestry.id AND (ancestry.last_entry IS NULL OR entry.id <= ancestry.last_entry)
				WHERE entry.run_id = ${this.#runId} AND entry.id > ${scan.above}::bigint AND entry.id < ${scan.below}::bigint
					AND entry.id >= ${query.minEntryId ?? 0}::bigint
				ORDER BY entry.id ${scan.direction} LIMIT ${limit + 1}::bigint`;
      },
    );
  }

  task(id: TaskId): Promise<StoredTask | undefined> {
    return this.#readOne(
      (sql) =>
        sql`SELECT record::text FROM runs_v1.tasks WHERE run_id = ${this.#runId} AND id = ${id}::bigint`,
    );
  }

  scanTasks(
    query: TaskQuery,
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Page<StoredTask, Cursor>> {
    return this.#readPage(
      query.order,
      "ascending",
      limit,
      cursor,
      (sql, scan) => sql`
			SELECT record::text FROM runs_v1.tasks
			WHERE run_id = ${this.#runId} AND id > ${scan.above}::bigint AND id < ${scan.below}::bigint
				AND (${query.conversationId ?? null}::bigint IS NULL OR conversation_id = ${query.conversationId ?? null}::bigint)
				AND (${query.kind ?? null}::text IS NULL OR kind = ${query.kind ?? null}::text)
				AND (${query.status ?? null}::text IS NULL OR status = ${query.status ?? null}::text)
				AND (${query.abortRequested ?? null}::boolean IS NULL OR abort_requested = ${query.abortRequested ?? null}::boolean)
				AND (${query.background ?? null}::boolean IS NULL OR background = ${query.background ?? null}::boolean)
			ORDER BY id ${scan.direction} LIMIT ${limit + 1}::bigint`,
    );
  }

  submission(id: SubmissionId): Promise<SubmissionRecord | undefined> {
    return this.#readOne(
      (sql) =>
        sql`SELECT record::text FROM runs_v1.submissions WHERE run_id = ${this.#runId} AND id = ${id}::bigint`,
    );
  }

  scanSubmissions(
    query: SubmissionQuery,
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Page<SubmissionRecord, Cursor>> {
    return this.#readPage(
      query.order,
      "ascending",
      limit,
      cursor,
      (sql, scan) => sql`
			SELECT record::text FROM runs_v1.submissions
			WHERE run_id = ${this.#runId} AND id > ${scan.above}::bigint AND id < ${scan.below}::bigint
				AND (${query.conversationId ?? null}::bigint IS NULL OR conversation_id = ${query.conversationId ?? null}::bigint)
				AND (${query.status ?? null}::text IS NULL OR status = ${query.status ?? null}::text)
			ORDER BY id ${scan.direction} LIMIT ${limit + 1}::bigint`,
    );
  }

  submissionByRequest(
    conversationId: ConversationId,
    requestId: string,
  ): Promise<SubmissionRecord | undefined> {
    return this.#readOne(
      (sql) => sql`
			SELECT record::text FROM runs_v1.submissions
			WHERE run_id = ${this.#runId} AND conversation_id = ${conversationId}::bigint AND request_id = ${requestId}::text`,
    );
  }

  findDocument(
    address: DocumentAddress,
    at: DocumentPoint,
  ): Promise<DocumentRecord | undefined> {
    return this.#enqueue(() =>
      this.#findDocument(this.#connection, address, at),
    );
  }

  document(
    id: DocumentId,
    at: DocumentPoint,
  ): Promise<StoredDocument | undefined> {
    return this.#enqueue(() => this.#readDocument(this.#connection, id, at));
  }

  scanDocuments(
    query: DocumentQuery,
    limit: number,
    cursor: Cursor | undefined,
  ): Promise<Page<DocumentRecord, Cursor>> {
    const at = query.at === "current" ? null : query.at;
    return this.#readPage(
      undefined,
      "ascending",
      limit,
      cursor,
      (sql, scan) => sql`
			SELECT record::text FROM runs_v1.documents
			WHERE run_id = ${this.#runId} AND id > ${scan.above}::bigint
				AND scope_kind = ${query.scope.kind}::text AND owner_id = ${ownerOf(query.scope)}::bigint
				AND (${query.kind ?? null}::text IS NULL OR kind = ${query.kind ?? null}::text)
				AND (${at}::bigint IS NULL OR created_at <= ${at}::bigint)
				AND (retired_at IS NULL OR retired_at > ${at}::bigint)
			ORDER BY id LIMIT ${limit + 1}::bigint`,
    );
  }

  close(): Promise<void> {
    this.#closing ??= this.#lastOperation.then(async () => {
      this.#connection.release();
      await this.#pool.close({ timeout: 0 });
    });
    return this.#closing;
  }

  /** Runs operations one after another: they share one connection, so a read must not run inside a commit. */
  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#closing !== undefined)
      return Promise.reject(new Error("PostgresStorage is closed"));
    const result = this.#lastOperation.then(operation);
    this.#lastOperation = result.catch(() => {});
    return result;
  }

  #assertOpen(): void {
    if (this.#closing !== undefined)
      throw new Error("PostgresStorage is closed");
  }

  #readOne<T>(
    select: (sql: SQL) => PromiseLike<{ record: string }[]>,
  ): Promise<T | undefined> {
    return this.#enqueue(async () => {
      const [row] = await select(this.#connection);
      return row && JSON.parse(row.record);
    });
  }

  #readPage<T extends { readonly id: number }>(
    requested: ScanOrder | undefined,
    fallback: ScanOrder,
    limit: number,
    cursor: Cursor | undefined,
    select: (
      sql: SQL,
      scan: { above: number; below: number; direction: SQL.Query<unknown> },
    ) => PromiseLike<{ record: string }[]>,
  ): Promise<Page<T, Cursor>> {
    return this.#enqueue(async () => {
      const sql = this.#connection;
      const { order, after } = scanStart(requested, fallback, cursor);
      const ascending = order === "ascending";
      const rows = await select(sql, {
        above: ascending ? (after ?? -1) : -1,
        below: ascending ? 2 ** 53 : (after ?? 2 ** 53),
        direction: ascending ? sql`ASC` : sql`DESC`,
      });
      const items: T[] = rows
        .slice(0, limit)
        .map((row) => JSON.parse(row.record));
      const last = items.at(-1);
      return rows.length > limit && last !== undefined
        ? { items, next: { after: last.id, order } }
        : { items };
    });
  }

  /** A conversation and its fork sources, each with the last entry that the conversation can see. */
  #ancestry(
    sql: SQL,
    conversationId: ConversationId,
    lastEntry: EntryId | undefined,
  ) {
    return sql`
			WITH RECURSIVE ancestry AS (
				SELECT id, parent_id, parent_at, ${lastEntry ?? null}::bigint AS last_entry
				FROM runs_v1.conversations WHERE run_id = ${this.#runId} AND id = ${conversationId}::bigint
				UNION ALL
				SELECT parent.id, parent.parent_id, parent.parent_at, LEAST(child.last_entry, child.parent_at)
				FROM ancestry AS child JOIN runs_v1.conversations AS parent
					ON parent.run_id = ${this.#runId} AND parent.id = child.parent_id
			)`;
  }

  async #assertConversation(sql: SQL, id: ConversationId): Promise<void> {
    const rows =
      await sql`SELECT 1 FROM runs_v1.conversations WHERE run_id = ${this.#runId} AND id = ${id}::bigint`;
    if (rows.length === 0)
      throw new StorageRequestError(`Unknown conversation: ${id}`);
  }

  async #findDocument(
    sql: SQL,
    address: DocumentAddress,
    point: DocumentPoint,
  ): Promise<DocumentRecord | undefined> {
    const at = point === "current" ? null : point;
    const [row] = await sql`
			SELECT record::text FROM runs_v1.documents
			WHERE run_id = ${this.#runId} AND scope_kind = ${address.scope.kind}::text AND owner_id = ${ownerOf(address.scope)}::bigint
				AND kind = ${address.kind}::text AND key IS NOT DISTINCT FROM ${address.key ?? null}::text
				AND (${at}::bigint IS NULL OR created_at <= ${at}::bigint)
				AND (retired_at IS NULL OR retired_at > ${at}::bigint)
			ORDER BY created_at DESC LIMIT 1`;
    return row && JSON.parse(row.record);
  }

  async #readDocument(
    sql: SQL,
    id: DocumentId,
    at: DocumentPoint,
  ): Promise<StoredDocument | undefined> {
    const [row] =
      await sql`SELECT record::text FROM runs_v1.documents WHERE run_id = ${this.#runId} AND id = ${id}::bigint`;
    if (row === undefined) return undefined;
    const record: DocumentRecord = JSON.parse(row.record);
    if (at !== "current" && isCurrentOnly(record)) {
      throw new StorageRequestError(
        `Document ${id} does not retain historical content`,
      );
    }
    const alive =
      at === "current"
        ? record.retiredAt === undefined
        : record.createdAt <= at &&
          (record.retiredAt === undefined || at < record.retiredAt);
    if (!alive) return undefined;

    const last = at === "current" ? Number.MAX_SAFE_INTEGER : at;
    const [base, ...deltas] = await sql`
			SELECT kind, version, content::text FROM runs_v1.document_revisions
			WHERE run_id = ${this.#runId} AND document_id = ${id}::bigint AND seq <= ${last}::bigint AND seq >= (
				SELECT max(seq) FROM runs_v1.document_revisions
				WHERE run_id = ${this.#runId} AND document_id = ${id}::bigint AND seq <= ${last}::bigint AND kind = 'base'
			)
			ORDER BY seq`;
    if (base === undefined)
      throw new Error(`Document ${id} is missing a required base`);
    let value = JSON.parse(base.content);
    for (const delta of deltas) {
      if (delta.version !== base.version)
        throw new Error(
          `Document ${id} crosses a stored version boundary without a base`,
        );
      value = apply(value, JSON.parse(delta.content));
    }
    return {
      record,
      version: Number(base.version),
      value,
      deltasSinceBase: deltas.length,
    };
  }

  /** Checks one batch against the stored state and returns what it does to each document. */
  async #check(
    sql: SQL,
    writes: readonly StorageWrite[],
  ): Promise<Map<DocumentId, CheckedAction>> {
    await this.#checkIds(sql, writes);
    const actions = documentActions(writes);
    const checked = new Map<DocumentId, CheckedAction>();
    if (actions.size === 0) return checked;

    const rows = await sql`
			SELECT record::text, (
				SELECT version FROM runs_v1.document_revisions AS revision
				WHERE revision.run_id = document.run_id AND revision.document_id = document.id ORDER BY seq DESC LIMIT 1
			) AS version
			FROM runs_v1.documents AS document
			WHERE run_id = ${this.#runId} AND id IN (SELECT value::bigint FROM json_array_elements_text(${JSON.stringify([...actions.keys()])}::text::json))`;
    const stored = new Map<
      DocumentId,
      { record: DocumentRecord; version: number | undefined }
    >();
    for (const row of rows) {
      const record: DocumentRecord = JSON.parse(row.record);
      stored.set(record.id, {
        record,
        version: row.version === null ? undefined : Number(row.version),
      });
    }

    const createdAddresses = new Set<string>();
    for (const [id, action] of actions) {
      const existing = stored.get(id);
      if (action.create === undefined && existing === undefined)
        throw new BatchRefused(`Unknown document: ${id}`);
      if (action.create !== undefined && existing !== undefined)
        throw new BatchRefused(`Document ${id} already exists`);
      if (existing?.record.retiredAt !== undefined)
        throw new BatchRefused(`Document ${id} is retired`);
      if (action.content?.kind === "delta") {
        if (existing?.version === undefined)
          throw new BatchRefused(`Document ${id} delta has no base`);
        if (existing.version !== action.content.version)
          throw new BatchRefused(
            `Document ${id} version transition requires a base`,
          );
      }
      if (action.create !== undefined && !action.retire) {
        const { kind, scope, key } = action.create;
        const address = JSON.stringify([
          kind,
          scope.kind,
          ownerOf(scope),
          key ?? null,
        ]);
        const current = await this.#findDocument(sql, action.create, "current");
        const occupied =
          current !== undefined && !actions.get(current.id)?.retire;
        if (occupied || createdAddresses.has(address))
          throw new BatchRefused(
            "Document address already has a current incarnation",
          );
        createdAddresses.add(address);
      }
      const content =
        action.copy === undefined
          ? action.content
          : await this.#resolveCopy(sql, id, action, actions);
      checked.set(id, { ...action, content, existing: existing?.record });
    }
    return checked;
  }

  async #checkIds(sql: SQL, writes: readonly StorageWrite[]): Promise<void> {
    const claims = writes.map(claimOf).filter((claim) => claim !== undefined);
    if (claims.length === 0) return;
    const rows = await sql`
			SELECT id, record_type FROM runs_v1.record_ids
			WHERE run_id = ${this.#runId} AND id IN (SELECT value::bigint FROM json_array_elements_text(${JSON.stringify(claims.map((claim) => claim.id))}::text::json))`;
    const stored = new Map<number, string>(
      rows.map((row: { id: unknown; record_type: string }) => [
        Number(row.id),
        row.record_type,
      ]),
    );
    const claimed = new Map<number, string>();
    for (const { id, type } of claims) {
      const replaceable = type === "task" || type === "submission";
      const owner = stored.get(id);
      const earlier = claimed.get(id);
      if (owner !== undefined && !(replaceable && owner === type))
        throw new BatchRefused(`ID ${id} already belongs to ${owner}`);
      if (earlier !== undefined && !replaceable)
        throw new BatchRefused(`ID ${id} is written more than once`);
      if (earlier !== undefined && earlier !== type)
        throw new BatchRefused(`ID ${id} is written as two record types`);
      claimed.set(id, type);
    }
  }

  /** Reads the source of a copy as it was before the batch. */
  async #resolveCopy(
    sql: SQL,
    id: DocumentId,
    action: DocumentAction,
    actions: Map<DocumentId, DocumentAction>,
  ): Promise<CreateWrite["content"]> {
    const source = action.copy!;
    const create = action.create!;
    if (actions.has(source.id))
      throw new BatchRefused(
        `Document copy ${id} source is changed in the copy batch`,
      );
    try {
      const stored = await this.#readDocument(sql, source.id, source.at);
      if (stored === undefined)
        throw new BatchRefused(
          `Fork source document ${source.id} cannot be read`,
        );
      const { record } = stored;
      const matches =
        record.scope.kind === "conversation" &&
        create.scope.kind === "conversation" &&
        record.kind === create.kind &&
        record.key === create.key &&
        "history" in record &&
        "history" in create &&
        record.history === create.history &&
        record.fork === create.fork;
      if (!matches)
        throw new BatchRefused(
          `Fork source document ${source.id} does not match the copied record`,
        );
      return { kind: "base", version: stored.version, value: stored.value };
    } catch (error) {
      if (!(
        error instanceof BatchRefused || error instanceof StorageRequestError
      ))
        throw error;
      throw new BatchRefused(`Document copy ${id} was rejected`, {
        cause: error,
      });
    }
  }

  async #write(
    sql: SQL,
    writes: readonly StorageWrite[],
    actions: Map<DocumentId, CheckedAction>,
    seq: Seq,
  ): Promise<void> {
    const recordIds = new Map<number, object>();
    const conversations: object[] = [];
    const entries: object[] = [];
    // A batch can write a task or submission more than once. The last write counts.
    const tasks = new Map<number, object>();
    const submissions = new Map<number, object>();
    for (const write of writes) {
      const claim = claimOf(write);
      if (claim !== undefined)
        recordIds.set(claim.id, { id: claim.id, record_type: claim.type });
      switch (write.type) {
        case "conversation": {
          const { id, parent, owner } = write.value;
          conversations.push({
            id,
            parent_id: parent?.conversationId,
            parent_at: parent?.at,
            owner_conversation_id: owner?.conversationId,
            owner_task_id: owner?.taskId,
            record: JSON.stringify(write.value),
          });
          break;
        }
        case "entry": {
          const { id, conversationId, head } = write.value;
          entries.push({
            id,
            conversation_id: conversationId,
            head,
            commit_seq: seq,
            record: JSON.stringify(write.value),
          });
          break;
        }
        case "task": {
          const {
            id,
            conversationId,
            kind,
            state,
            abortRequested,
            background,
          } = write.value;
          tasks.set(id, {
            id,
            conversation_id: conversationId,
            kind,
            status: state.status,
            abort_requested: Boolean(abortRequested),
            background: Boolean(background),
            record: JSON.stringify(write.value),
          });
          break;
        }
        case "submission": {
          const { id, conversationId, requestId, status } = write.value;
          submissions.set(id, {
            id,
            conversation_id: conversationId,
            request_id: requestId,
            status,
            record: JSON.stringify(write.value),
          });
          break;
        }
      }
    }

    const documents: object[] = [];
    const clearedDocuments: DocumentId[] = [];
    const revisions: object[] = [];
    for (const [id, { create, existing, content, retire }] of actions) {
      const record = {
        ...(create ?? existing),
        ...(create && { createdAt: seq }),
        ...(retire && { retiredAt: seq }),
      } as DocumentRecord;
      if (create !== undefined || retire) {
        documents.push({
          id,
          kind: record.kind,
          key: record.key,
          scope_kind: record.scope.kind,
          owner_id: ownerOf(record.scope),
          created_at: record.createdAt,
          retired_at: record.retiredAt,
          record: JSON.stringify(record),
        });
      }
      const currentOnly = isCurrentOnly(record);
      if (currentOnly && (retire || content?.kind === "base"))
        clearedDocuments.push(id);
      if (content !== undefined && !(currentOnly && retire)) {
        const encoded = JSON.stringify(
          content.kind === "base" ? content.value : content.ops,
        );
        revisions.push({
          document_id: id,
          seq,
          kind: content.kind,
          version: content.version,
          content: encoded,
        });
      }
    }

    // Records travel as JSON strings: json_to_recordset would decode null characters in nested JSON and fail.
    const runId = this.#runId;
    if (recordIds.size > 0)
      await sql`
			INSERT INTO runs_v1.record_ids (run_id, id, record_type)
			SELECT ${runId}, id, record_type
			FROM json_to_recordset(${JSON.stringify([...recordIds.values()])}::text::json) AS row (id bigint, record_type text)
			ON CONFLICT DO NOTHING`;
    if (conversations.length > 0)
      await sql`
			INSERT INTO runs_v1.conversations (run_id, id, parent_id, parent_at, owner_conversation_id, owner_task_id, record)
			SELECT ${runId}, id, parent_id, parent_at, owner_conversation_id, owner_task_id, record::json
			FROM json_to_recordset(${JSON.stringify(conversations)}::text::json)
				AS row (id bigint, parent_id bigint, parent_at bigint, owner_conversation_id bigint, owner_task_id bigint, record text)`;
    if (entries.length > 0)
      await sql`
			INSERT INTO runs_v1.entries (run_id, id, conversation_id, head, commit_seq, record)
			SELECT ${runId}, id, conversation_id, head, commit_seq, record::json
			FROM json_to_recordset(${JSON.stringify(entries)}::text::json)
				AS row (id bigint, conversation_id bigint, head bigint, commit_seq bigint, record text)`;
    if (tasks.size > 0)
      await sql`
			INSERT INTO runs_v1.tasks (run_id, id, conversation_id, kind, status, abort_requested, background, record)
			SELECT ${runId}, id, conversation_id, kind, status, abort_requested, background, record::json
			FROM json_to_recordset(${JSON.stringify([...tasks.values()])}::text::json)
				AS row (id bigint, conversation_id bigint, kind text, status text, abort_requested boolean, background boolean, record text)
			ON CONFLICT (run_id, id) DO UPDATE SET conversation_id = excluded.conversation_id, kind = excluded.kind, status = excluded.status,
				abort_requested = excluded.abort_requested, background = excluded.background, record = excluded.record`;
    if (submissions.size > 0)
      await sql`
			INSERT INTO runs_v1.submissions (run_id, id, conversation_id, request_id, status, record)
			SELECT ${runId}, id, conversation_id, request_id, status, record::json
			FROM json_to_recordset(${JSON.stringify([...submissions.values()])}::text::json)
				AS row (id bigint, conversation_id bigint, request_id text, status text, record text)
			ON CONFLICT (run_id, id) DO UPDATE SET conversation_id = excluded.conversation_id, request_id = excluded.request_id,
				status = excluded.status, record = excluded.record`;
    if (documents.length > 0)
      await sql`
			INSERT INTO runs_v1.documents (run_id, id, kind, key, scope_kind, owner_id, created_at, retired_at, record)
			SELECT ${runId}, id, kind, key, scope_kind, owner_id, created_at, retired_at, record::json
			FROM json_to_recordset(${JSON.stringify(documents)}::text::json)
				AS row (id bigint, kind text, key text, scope_kind text, owner_id bigint, created_at bigint, retired_at bigint, record text)
			ON CONFLICT (run_id, id) DO UPDATE SET retired_at = excluded.retired_at, record = excluded.record`;
    if (clearedDocuments.length > 0)
      await sql`
			DELETE FROM runs_v1.document_revisions
			WHERE run_id = ${runId} AND document_id IN (SELECT value::bigint FROM json_array_elements_text(${JSON.stringify(clearedDocuments)}::text::json))`;
    if (revisions.length > 0)
      await sql`
			INSERT INTO runs_v1.document_revisions (run_id, document_id, seq, kind, version, content)
			SELECT ${runId}, document_id, seq, kind, version, content::json
			FROM json_to_recordset(${JSON.stringify(revisions)}::text::json)
				AS row (document_id bigint, seq bigint, kind text, version bigint, content text)`;
  }
}

/** The record ID that a write claims, if any. */
function claimOf(
  write: StorageWrite,
): { readonly id: number; readonly type: string } | undefined {
  switch (write.type) {
    case "conversation":
    case "entry":
    case "task":
    case "submission":
      return { id: write.value.id, type: write.type };
    case "document.create":
    case "document.copy":
      return { id: write.record.id, type: "document" };
    case "document.change":
    case "document.retire":
      return undefined;
  }
}

function documentActions(
  writes: readonly StorageWrite[],
): Map<DocumentId, DocumentAction> {
  const actions = new Map<DocumentId, DocumentAction>();
  const actionOf = (id: DocumentId): DocumentAction => {
    const action = actions.get(id) ?? { retire: false };
    actions.set(id, action);
    return action;
  };
  const setContent = (
    id: DocumentId,
    command: Partial<DocumentAction>,
  ): void => {
    const action = actionOf(id);
    if (action.content !== undefined || action.copy !== undefined)
      throw new BatchRefused(
        `Document ${id} has more than one content command`,
      );
    Object.assign(action, command);
  };
  for (const write of writes) {
    switch (write.type) {
      case "document.create":
        setContent(write.record.id, {
          create: write.record,
          content: write.content,
        });
        break;
      case "document.copy":
        setContent(write.record.id, {
          create: write.record,
          copy: write.source,
        });
        break;
      case "document.change":
        setContent(write.id, { content: write.content });
        break;
      case "document.retire": {
        const action = actionOf(write.id);
        if (action.retire)
          throw new BatchRefused(
            `Document ${write.id} is retired more than once`,
          );
        action.retire = true;
        break;
      }
    }
  }
  return actions;
}

function ownerOf(scope: DocumentRecord["scope"]): number {
  switch (scope.kind) {
    case "session":
      return 0;
    case "conversation":
      return scope.conversationId;
    case "task":
      return scope.taskId;
  }
}

/** Whether a document keeps only its current state, not its history. */
function isCurrentOnly(record: DocumentRecord): boolean {
  return (
    record.scope.kind !== "conversation" ||
    ("history" in record && record.history === "latest")
  );
}

function scanStart(
  requested: ScanOrder | undefined,
  fallback: ScanOrder,
  cursor: Cursor | undefined,
): { order: ScanOrder; after?: number } {
  if (requested !== undefined && !isScanOrder(requested))
    throw new StorageRequestError(`Invalid scan order: ${String(requested)}`);
  if (cursor === undefined) return { order: requested ?? fallback };
  const { after, order = fallback } = cursor;
  if (
    typeof after !== "number" ||
    !Number.isSafeInteger(after) ||
    !isScanOrder(order)
  )
    throw new StorageRequestError("Invalid storage cursor");
  if (requested !== undefined && requested !== order) {
    throw new StorageRequestError(
      `The cursor continues a ${order} scan; the query asks for ${requested}`,
    );
  }
  return { order, after };
}

function isScanOrder(value: unknown): value is ScanOrder {
  return value === "ascending" || value === "descending";
}
