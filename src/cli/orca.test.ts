import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { findSessionAmong, parseSession } from "../core/index.js";
import { ORCA_DATABASE } from "../core/adapters/orca.js";
import { buildProgram } from "./program.js";

const SESSION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CREATED_AT = Date.UTC(2026, 0, 2);
const message = (role: string, text: string) => ({ kind: "message", role, blocks: [{ type: "text", text }] });

let root: string;
let path: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "asmgr-orca-test-"));
  path = join(root, ORCA_DATABASE);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA synchronous = OFF;
      BEGIN;
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, epoch TEXT, last_activity_at INTEGER);
      CREATE TABLE journal_items (
        session_id TEXT, epoch TEXT, item_id TEXT, revision INTEGER, kind TEXT, message_role TEXT,
        payload_json TEXT, hidden INTEGER, root INTEGER, subagent_row INTEGER,
        sequence INTEGER, sequence_index INTEGER, ordinal INTEGER
      );
      CREATE TABLE journal_text_tail (session_id TEXT, epoch TEXT, item_id TEXT, seq INTEGER, text TEXT);
    `);
    const insertRecord = db.prepare("INSERT INTO agent_session_records VALUES (?, ?)");
    insertRecord.run(SESSION, JSON.stringify({
      createdAt: CREATED_AT, updatedAt: CREATED_AT, conversationName: "Sample chat",
      accountHome: { path: "SYNTHETIC_ACCOUNT_LOCATION" },
      providerHandleChain: [{ handle: { token: "SYNTHETIC_PRIVATE_FIELD" } }],
    }));
    insertRecord.run(OTHER, JSON.stringify({ createdAt: CREATED_AT - 30_000 }));
    db.prepare("INSERT INTO journal_chat_state VALUES (?, ?, ?)").run(SESSION, "epoch-new", CREATED_AT + 25_000);
    const insertItem = db.prepare("INSERT INTO journal_items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    let ordinal = 0;
    function add(
      id: string, sequence: number, body: { kind: string; role?: string; [field: string]: unknown }, options: {
        index?: number; hidden?: number; root?: number; subagent?: number; epoch?: string; session?: string;
      } = {},
    ) {
      insertItem.run(
        options.session ?? SESSION, options.epoch ?? "epoch-new", id, sequence, body.kind, body.role ?? null,
        JSON.stringify({ body, observedAt: CREATED_AT + sequence * 1000, private: "SYNTHETIC_PRIVATE_FIELD" }),
        options.hidden ?? 0, options.root ?? 1, options.subagent ?? 0, sequence, options.index ?? 0, ordinal++,
      );
    }
    const tool = { kind: "tool-call", name: "demo tool", callId: "demo-1", state: "completed", input: { value: 42 },
      output: { head: "TOOL OUTPUT", truncated: false } };
    // Out-of-order insertion proves ordering follows the replay cursor.
    add("final", 6, message("assistant", "Here is the result"));
    add("tool", 4, tool);
    add("prompt", 1, message("user", "Inspect the example."));
    add("status", 5, { kind: "status", text: "STATUS TEXT" });
    add("thought", 4, message("reasoning", "PRIVATE REASONING"), { index: 1 });
    add("draft", 2, message("assistant", "I am checking."));
    add("hidden", 3, message("assistant", "HIDDEN ENTRY"), { hidden: 1 });
    add("old", 3, message("assistant", "STALE EPOCH"), { epoch: "epoch-old" });
    add("subagent", 3, message("assistant", "NESTED ENTRY"), { root: 0, subagent: 1 });
    add("other", 3, message("assistant", "OTHER SESSION"), { session: OTHER });
    add("unknown", 7, { kind: "SYNTHETIC_PRIVATE_FIELD" });
    const insertTail = db.prepare("INSERT INTO journal_text_tail VALUES (?, ?, ?, ?, ?)");
    insertTail.run(SESSION, "epoch-new", "final", 8, "!");
    insertTail.run(SESSION, "epoch-new", "final", 7, " in full");
    insertTail.run(SESSION, "epoch-new", "final", 6, "STALE TAIL");
    db.exec("COMMIT");
  } finally {
    db.close();
  }
});

async function run(...args: string[]): Promise<string> {
  let output = "";
  const log = vi.spyOn(console, "log").mockImplementation((...parts) => { output += parts.join(" ") + "\n"; });
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += chunk.toString(); return true; });
  try {
    await buildProgram().exitOverride().parseAsync(args, { from: "user" });
  } finally {
    stdout.mockRestore();
    log.mockRestore();
  }
  return output;
}

describe("Orca Chat journal", () => {
  it("lists both sessions from the root, ordered by session activity, and reads an explicit database", async () => {
    const output = await run("list", "--agent", "orca", "--orca-root", root, "--format", "json");
    const refs = JSON.parse(output);
    expect(refs.map(({ id }: { id: string }) => id)).toEqual([SESSION, OTHER]);
    expect(refs[0]).toMatchObject({ path, agent: "orca", title: "Sample chat", updatedAt: new Date(CREATED_AT + 25_000).toISOString() });
    expect(JSON.parse(await run("list", "--file", path, "--format", "json"))).toEqual(refs);
    expect(output).not.toMatch(/SYNTHETIC_(PRIVATE|ACCOUNT)/);
    expect(await run("list", "--agent", "orca", "--orca-root", join(root, "missing"), "--format", "json")).toBe("[]\n");
    expect((await parseSession(refs[1])).entries).toEqual([]);
  });

  it("resolves both UUID forms and keeps all assistant prose in dialogue", async () => {
    const opts = ["--orca-root", root, "--format", "dialogue"];
    const dialogue = await run("show", SESSION.toUpperCase(), "--agent", "orca", ...opts);
    expect(await run("show", `orca_session_id:${SESSION}`, ...opts)).toBe(dialogue);
    expect(await run("show", `orca_session_id:${SESSION}`, "--file", path, "--format", "dialogue")).toBe(dialogue);
    expect(dialogue).toMatch(/Inspect the example\.[\s\S]*I am checking\.[\s\S]*Here is the result in full!/);
    expect(dialogue).not.toMatch(/TOOL OUTPUT|PRIVATE REASONING|STATUS TEXT|HIDDEN ENTRY|STALE EPOCH|NESTED ENTRY|OTHER SESSION|STALE TAIL/);
    expect(dialogue.match(/^## \d+\. (\w+)\//gm)).toHaveLength(3);
    await expect(run("show", "orca_session_id:invalid", ...opts)).rejects.toThrow("session not found");
  });

  it("scopes a prefixed ID to Orca and preserves ambiguity of bare IDs", () => {
    const orca = { agent: "orca", id: SESSION, path } as const;
    const sameId = { agent: "codex", id: SESSION, path: "other.jsonl" } as const;
    expect(findSessionAmong([sameId, orca], `orca_session_id:${SESSION}`)).toBe(orca);
    expect(findSessionAmong([sameId], `orca_session_id:${SESSION}`)).toBeUndefined();
    expect(() => findSessionAmong([sameId, orca], SESSION)).toThrow(/ambiguous session id/);
  });

  it("supports searching the visible transcript by qualified session ID", async () => {
    const output = await run("search", "result in full", "--agent", "orca", "--orca-root", root,
      "--session", `orca_session_id:${SESSION}`, "--no-cache");
    expect(output).toContain("Here is the result in full!");
    expect(output).toContain("assistant/message");
  });

  it("preserves full-view roles and tool details without exposing opaque record and item fields", async () => {
    const full = await run("show", SESSION, "--agent", "orca", "--orca-root", root, "--format", "json");
    const session = JSON.parse(full);
    expect(session.source).toMatchObject({ kind: "orca-journal", lossy: true });
    expect(session.diagnostics).toMatchObject({ handled: 6, unknown: 1 });
    expect(session.entries.map(({ role }: { role: string }) => role)).toEqual(["user", "assistant", "tool", "reasoning", "event", "assistant"]);
    expect(session.entries[2].tool).toMatchObject({
      name: "demo tool", callId: "demo-1", arguments: { value: 42 }, result: { type: "success", log: "TOOL OUTPUT" },
    });
    expect(full).not.toMatch(/SYNTHETIC_(PRIVATE|ACCOUNT)|HIDDEN ENTRY|STALE EPOCH|NESTED ENTRY|OTHER SESSION|STALE TAIL/);
  });
});
