import { MongoClient } from "mongodb";
import type { Document, Filter } from "mongodb";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { Store, Table, Tables, UsageCount } from "./types.js";

function byDay(rows: UsageCount[]) {
  const days = new Map<string, Record<string, number>>();
  for (const { day, name, count } of rows) {
    const counts = days.get(day) ?? {};
    counts[name] = count;
    days.set(day, counts);
  }
  return [...days]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, counts]) => ({ day, counts }));
}

export class JsonStore implements Store {
  private rows: Record<Table, Record<string, unknown>> = {
    interviews: {},
    users: {},
    sources: {},
    threads: {},
    sessions: {},
    usage: {},
    code_rounds: {},
    repo_snapshots: {},
    usage_counts: {},
  };
  private queue: Promise<void> = Promise.resolve();
  constructor(private file?: string) {}
  async init() {
    if (this.file) {
      try {
        this.rows = {
          ...this.rows,
          ...JSON.parse(await readFile(this.file, "utf8")),
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      // JSON keeps a date as text.
      for (const row of Object.values(this.rows.repo_snapshots)) {
        const snapshot = row as Tables["repo_snapshots"];
        snapshot.expiresAt = new Date(snapshot.expiresAt);
      }
    }
    return this;
  }
  private async flush() {
    if (!this.file) return;
    const data = JSON.stringify(this.rows);
    const file = this.file;
    this.queue = this.queue.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file + ".tmp", data, { mode: 0o600 });
      await rename(file + ".tmp", file);
    });
    await this.queue;
  }
  async get<K extends Table>(table: K, id: string) {
    return structuredClone((this.rows[table][id] as Tables[K]) ?? null);
  }
  async find<K extends Table>(
    table: K,
    query: Partial<Tables[K]>,
    limit: number,
    offset = 0,
  ) {
    return this.matching(table, query, limit, offset);
  }
  private matching<K extends Table>(
    table: K,
    query: Partial<Tables[K]>,
    limit: number,
    offset: number,
  ) {
    return structuredClone(
      Object.values(this.rows[table])
        .filter((v) =>
          Object.entries(query).every(
            ([k, val]) => (v as Record<string, unknown>)[k] === val,
          ),
        )
        .sort((a, b) =>
          String((b as Record<string, unknown>).createdAt ?? "").localeCompare(
            String((a as Record<string, unknown>).createdAt ?? ""),
          ),
        )
        .slice(offset, offset + limit) as Tables[K][],
    );
  }
  async findFields<K extends Table, F extends keyof Tables[K] & string>(
    table: K,
    query: Partial<Tables[K]>,
    fields: F[],
    limit: number,
  ) {
    return this.matching(table, query, limit, 0).map(
      (row) =>
        Object.fromEntries(fields.map((field) => [field, row[field]])) as Pick<
          Tables[K],
          F
        >,
    );
  }
  async insert<K extends Table>(table: K, value: Tables[K]) {
    if (this.rows[table][value.id]) {
      const error = new Error("Duplicate ID");
      // The newer collections report it as MongoDB does.
      if (["code_rounds", "repo_snapshots", "usage_counts"].includes(table))
        Object.assign(error, { code: 11000 });
      throw error;
    }
    if (table === "code_rounds") {
      const { ownerId, createRequestId } = value as Tables["code_rounds"];
      if (
        (Object.values(this.rows.code_rounds) as Tables["code_rounds"][]).some(
          (row) =>
            row.ownerId === ownerId && row.createRequestId === createRequestId,
        )
      )
        throw Object.assign(new Error("Duplicate request"), { code: 11000 });
    }
    if (
      table === "users" &&
      Object.values(this.rows.users).some(
        (u) =>
          (u as Tables["users"]).email === (value as Tables["users"]).email,
      )
    )
      throw Object.assign(new Error("Duplicate email"), { code: 11000 });
    (this.rows[table] as Record<string, unknown>)[value.id] =
      structuredClone(value);
    await this.flush();
  }
  async update<K extends Table>(
    table: K,
    id: string,
    query: Partial<Tables[K]>,
    patch: Partial<Tables[K]>,
  ) {
    const v = this.rows[table][id] as Tables[K] | undefined;
    if (
      !v ||
      !Object.entries(query).every(
        ([k, val]) => (v as unknown as Record<string, unknown>)[k] === val,
      )
    )
      return false;
    (this.rows[table] as Record<string, unknown>)[id] = {
      ...v,
      ...structuredClone(patch),
    };
    await this.flush();
    return true;
  }
  async remove<K extends Table>(
    table: K,
    id: string,
    query: Partial<Tables[K]>,
  ) {
    const v = await this.get(table, id);
    if (
      !v ||
      !Object.entries(query).every(
        ([k, val]) => (v as unknown as Record<string, unknown>)[k] === val,
      )
    )
      return false;
    delete this.rows[table][id];
    await this.flush();
    return true;
  }
  async reserve(ownerId: string, day: string, limit: number) {
    const id = ownerId + ":" + day;
    const current = this.rows.usage[id] as Tables["usage"] | undefined;
    const count = current?.count ?? 0;
    if (count >= limit) return -1;
    this.rows.usage[id] = { id, ownerId, day, count: count + 1 };
    await this.flush();
    return count + 1;
  }
  // No await between the check and the write, so callers cannot overlap.
  async reserveMany(
    key: string,
    period: string,
    amount: number,
    limit: number,
  ) {
    const id = key + ":" + period;
    const current = this.rows.usage[id] as Tables["usage"] | undefined;
    const count = current?.count ?? 0;
    if (count + amount > limit) return false;
    this.rows.usage[id] = {
      id,
      ownerId: key,
      day: period,
      count: count + amount,
    };
    await this.flush();
    return true;
  }
  async giveBack(key: string, period: string, amount: number) {
    const row = this.rows.usage[key + ":" + period] as
      Tables["usage"] | undefined;
    if (!row) return;
    row.count = Math.max(0, row.count - amount);
    await this.flush();
  }
  async addCounts(day: string, counts: Record<string, number>) {
    for (const [name, by] of Object.entries(counts)) {
      const id = day + ":" + name;
      const row = this.rows.usage_counts[id] as UsageCount | undefined;
      this.rows.usage_counts[id] = {
        id,
        day,
        name,
        count: (row?.count ?? 0) + by,
      };
    }
    await this.flush();
  }
  async countsBetween(from: string, to: string) {
    return byDay(
      (Object.values(this.rows.usage_counts) as UsageCount[]).filter(
        ({ day }) => day >= from && day <= to,
      ),
    );
  }
  async close() {
    await this.queue;
  }
}
export class MongoStore implements Store {
  private client: MongoClient;
  constructor(
    url: string,
    private dbName: string,
  ) {
    this.client = new MongoClient(url, {
      serverSelectionTimeoutMS: 5000,
      maxPoolSize: 10,
    });
  }
  async init() {
    await this.client.connect();
    return this;
  }
  private collection(table: Table) {
    return this.client.db(this.dbName).collection(table);
  }
  async get<K extends Table>(table: K, id: string) {
    return (await this.collection(table).findOne(
      { id },
      { projection: { _id: 0 } },
    )) as Tables[K] | null;
  }
  async find<K extends Table>(
    table: K,
    query: Partial<Tables[K]>,
    limit: number,
    offset = 0,
  ) {
    return (await this.collection(table)
      .find(query as Filter<Document>, { projection: { _id: 0 } })
      .sort({ createdAt: -1, id: 1 })
      .skip(offset)
      .limit(limit)
      .toArray()) as unknown as Tables[K][];
  }
  async findFields<K extends Table, F extends keyof Tables[K] & string>(
    table: K,
    query: Partial<Tables[K]>,
    fields: F[],
    limit: number,
  ) {
    const projection = Object.fromEntries(fields.map((field) => [field, 1]));
    return (await this.collection(table)
      .find(query as Filter<Document>, {
        projection: { ...projection, _id: 0 },
      })
      .sort({ createdAt: -1, id: 1 })
      .limit(limit)
      .toArray()) as unknown as Pick<Tables[K], F>[];
  }
  async insert<K extends Table>(table: K, value: Tables[K]) {
    await this.collection(table).insertOne({ ...value });
  }
  async update<K extends Table>(
    table: K,
    id: string,
    query: Partial<Tables[K]>,
    patch: Partial<Tables[K]>,
  ) {
    const r = await this.collection(table).updateOne(
      { id, ...query },
      { $set: patch },
    );
    return r.matchedCount === 1;
  }
  async remove<K extends Table>(
    table: K,
    id: string,
    query: Partial<Tables[K]>,
  ) {
    return (
      (await this.collection(table).deleteOne({ id, ...query }))
        .deletedCount === 1
    );
  }
  private async usageRow(ownerId: string, day: string) {
    const id = ownerId + ":" + day;
    try {
      await this.collection("usage").updateOne(
        { id },
        { $setOnInsert: { id, ownerId, day, count: 0 } },
        { upsert: true },
      );
    } catch (e) {
      if ((e as { code?: number }).code !== 11000) throw e;
    }
    return id;
  }
  async reserve(ownerId: string, day: string, limit: number) {
    const id = await this.usageRow(ownerId, day);
    const result = await this.collection("usage").findOneAndUpdate(
      { id, count: { $lt: limit } },
      { $inc: { count: 1 } },
      { returnDocument: "after" },
    );
    return (result?.count as number) ?? -1;
  }
  async reserveMany(
    key: string,
    period: string,
    amount: number,
    limit: number,
  ) {
    const id = await this.usageRow(key, period);
    const result = await this.collection("usage").findOneAndUpdate(
      { id, count: { $lte: limit - amount } },
      { $inc: { count: amount } },
    );
    return result !== null;
  }
  async giveBack(key: string, period: string, amount: number) {
    await this.collection("usage").updateOne({ id: key + ":" + period }, [
      { $set: { count: { $max: [0, { $subtract: ["$count", amount] }] } } },
    ]);
  }
  // A row for each name, because a name with a dot cannot be a field name.
  async addCounts(day: string, counts: Record<string, number>) {
    for (const [name, by] of Object.entries(counts)) {
      const id = day + ":" + name;
      const add = () =>
        this.collection("usage_counts").updateOne(
          { id },
          { $inc: { count: by }, $setOnInsert: { id, day, name } },
          { upsert: true },
        );
      try {
        await add();
      } catch (e) {
        // Another caller made the row first.
        if ((e as { code?: number }).code !== 11000) throw e;
        await add();
      }
    }
  }
  async countsBetween(from: string, to: string) {
    return byDay(
      (await this.collection("usage_counts")
        .find({ day: { $gte: from, $lte: to } })
        .toArray()) as unknown as UsageCount[],
    );
  }
  async migrate() {
    const db = this.client.db(this.dbName);
    for (const t of [
      "users",
      "sessions",
      "sources",
      "threads",
      "usage",
      "interviews",
      "code_rounds",
      "repo_snapshots",
      "usage_counts",
    ])
      await db.collection(t).createIndex({ id: 1 }, { unique: true });
    await db.collection("users").createIndex({ email: 1 }, { unique: true });
    await db
      .collection("sessions")
      .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db
      .collection("sources")
      .createIndex({ ownerId: 1, createdAt: -1, id: 1 });
    await db
      .collection("threads")
      .createIndex({ ownerId: 1, createdAt: -1, id: 1 });
    await db
      .collection("usage")
      .createIndex({ ownerId: 1, day: 1 }, { unique: true });
    await db
      .collection("interviews")
      .createIndex({ ownerId: 1, createdAt: -1, id: 1 });
    await db
      .collection("interviews")
      .createIndex({ ownerId: 1, createRequestId: 1 }, { unique: true });
    await db
      .collection("code_rounds")
      .createIndex({ ownerId: 1, createdAt: -1, id: 1 });
    await db
      .collection("code_rounds")
      .createIndex({ ownerId: 1, createRequestId: 1 }, { unique: true });
    await db
      .collection("repo_snapshots")
      .createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db
      .collection("migrations")
      .updateOne(
        { version: 2 },
        { $setOnInsert: { version: 2, appliedAt: new Date() } },
        { upsert: true },
      );
    await db
      .collection("migrations")
      .updateOne(
        { version: 1 },
        { $setOnInsert: { version: 1, appliedAt: new Date() } },
        { upsert: true },
      );
  }
  async close() {
    await this.client.close();
  }
}
