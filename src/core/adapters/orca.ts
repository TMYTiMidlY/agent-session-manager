import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ParsedSession, SessionRef, SessionSource, TimelineEntry, ToolResultKind } from "../types.js";
import { expandHome, pathExists } from "../fs.js";
import { withReadOnlyDatabase } from "../sqlite-readonly.js";

export const ORCA_DATABASE = "agent-session-domain.db";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ID_PREFIX = "orca_session_id:";

export function isOrcaId(value: string): boolean {
  return value.toLowerCase().startsWith(ID_PREFIX);
}

export function orcaId(value: string): string | undefined {
  const id = isOrcaId(value) ? value.slice(ID_PREFIX.length) : value;
  return UUID.test(id) ? id.toLowerCase() : undefined;
}

function defaultOrcaRoot(): string {
  if (process.env.ORCA_USER_DATA_PATH) return process.env.ORCA_USER_DATA_PATH;
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "orca");
  if (process.platform === "win32") return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "orca");
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "orca");
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function json(value: unknown): Record<string, unknown> {
  try {
    return typeof value === "string" ? record(JSON.parse(value)) : {};
  } catch {
    return {};
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function iso(value: unknown): string | undefined {
  return typeof value === "number" && value > 0 && value <= 8.64e15 ? new Date(value).toISOString() : undefined;
}

// Select only the fields used by asmgr; session records also hold private
// runtime, account, provider-handle and last-turn data.
const SESSIONS = `
  SELECT r.session_id, s.epoch, s.last_activity_at,
    CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.createdAt') END AS created_at,
    CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.updatedAt') END AS updated_at,
    CASE WHEN json_valid(r.record_json) THEN json_extract(r.record_json, '$.conversationName') END AS title
  FROM agent_session_records r LEFT JOIN journal_chat_state s ON s.session_id = r.session_id
`;

function sessionRef(path: string, row: Record<string, unknown>): SessionRef | undefined {
  const id = str(row.session_id);
  if (!id || !UUID.test(id)) return undefined;
  return {
    agent: "orca", id, path,
    title: str(row.title),
    startedAt: iso(row.created_at),
    updatedAt: iso(Math.max(Number(row.updated_at) || 0, Number(row.last_activity_at) || 0)),
    identity: { role: "unknown" },
  };
}

export function discoverOrcaDatabase(path: string): Promise<SessionRef[]> {
  return withReadOnlyDatabase(path, db => db.prepare(SESSIONS).all().flatMap(value => {
    const ref = sessionRef(path, record(value));
    return ref ? [ref] : [];
  }));
}

export async function discoverOrca(root?: string): Promise<SessionRef[]> {
  const path = resolve(expandHome(root ?? defaultOrcaRoot()), ORCA_DATABASE);
  return await pathExists(path) ? discoverOrcaDatabase(path) : [];
}

const EVENT_KINDS = new Set([
  "turn", "status", "approval", "question", "agent-handoff", "agent-start",
  "automation-saved", "tool-added", "wait-ended", "automation-run-not-started",
]);

const NATIVE_ROLES = ["user", "assistant", "reasoning", "tool", "system"] as const;
const TOOL_STATES: ReadonlyMap<string, ToolResultKind> = new Map([
  ["running", "pending"], ["completed", "success"], ["failed", "failure"],
]);

function projectItem(body: Record<string, unknown>, tail: string, chargeLoss: () => void): Omit<TimelineEntry, "index"> | undefined {
  const kind = str(body.kind);
  if (kind === "message") {
    const role = NATIVE_ROLES.find(role => role === body.role);
    if (!role || !Array.isArray(body.blocks)) return undefined;
    const blocks = body.blocks.map(record);
    const text = blocks.flatMap(block => block.type === "text" && typeof block.text === "string" ? [block.text] : []);
    if (text.length !== blocks.length) chargeLoss();
    if (tail && blocks.length === 1 && text.length === 1 && (role === "assistant" || role === "reasoning")) text[0] += tail;
    return {
      role, kind: role === "reasoning" ? "thinking" : "message",
      rawType: `message/${role}`, text: text.join("\n"),
    };
  }
  if (kind === "tool-call") {
    const output = record(body.output);
    // An inline preview can be all that remains of an older or running tool.
    if (output.truncated === true || output.stored) chargeLoss();
    const log = str(output.head);
    const name = str(body.name);
    const state = TOOL_STATES.get(str(body.state) ?? "");
    return {
      role: "tool", kind: "tool_use", rawType: kind, title: name, text: "",
      tool: {
        name, callId: str(body.callId), arguments: body.input,
        ...(state ? { result: { type: state, log } } : { partialOutput: log }),
      },
    };
  }
  if (kind === "diff") {
    const patch = record(body.patch);
    if (patch.truncated === true || patch.stored) chargeLoss();
    return { role: "tool", kind: "diff", rawType: kind, title: str(body.path), text: str(patch.head) ?? "" };
  }
  if (kind && EVENT_KINDS.has(kind)) {
    return { role: "event", kind, rawType: kind, text: str(body.text) ?? str(body.question) ?? str(body.title) ?? "" };
  }
}

export function parseOrca(ref: SessionRef): Promise<ParsedSession> {
  return withReadOnlyDatabase(ref.path, db => {
    const metadata = record(db.prepare(`${SESSIONS} WHERE r.session_id = ?`).get(ref.id));
    const live = sessionRef(ref.path, metadata);
    if (!live) throw new Error(`Orca session missing from journal: ${ref.id}`);
    const entries: TimelineEntry[] = [];
    const diagnostics = { handled: 0, ignored: 0, unknown: 0, unknownTypes: [] as string[] };
    let omissions = 0;
    const chargeLoss = () => { omissions++; };
    if (typeof metadata.epoch === "string") {
      const tailTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='journal_text_tail'").get();
      const tail = tailTable ? db.prepare(`
        SELECT text FROM journal_text_tail WHERE session_id = ? AND epoch = ? AND item_id = ? AND seq > ? ORDER BY seq
      `) : undefined;
      const rows = db.prepare(`
        SELECT item_id, revision, kind, message_role, payload_json
        FROM journal_items
        WHERE session_id = ? AND epoch = ? AND hidden = 0 AND root = 1 AND subagent_row = 0
        ORDER BY sequence, sequence_index, ordinal
      `).all(ref.id, metadata.epoch);
      for (const value of rows) {
        const row = record(value);
        const item = json(row.payload_json);
        const body = record(item.body);
        const continuation = tail && row.kind === "message" && (row.message_role === "assistant" || row.message_role === "reasoning")
          ? tail.all(ref.id, metadata.epoch, row.item_id, row.revision).map(part => str(record(part).text) ?? "").join("")
          : "";
        const entry = projectItem(body, continuation, chargeLoss);
        if (!entry) {
          diagnostics.unknown++;
          // Report shape only. Malformed kinds are untrusted data.
          if (!diagnostics.unknownTypes.length) diagnostics.unknownTypes.push("unrecognized journal item");
          continue;
        }
        entries.push({ index: entries.length, timestamp: iso(item.observedAt), ...entry });
        diagnostics.handled++;
      }
    }
    const warnings = [
      ...(omissions ? [`${omissions} Orca items contain non-text blocks or partial tool/diff output`] : []),
      ...(diagnostics.unknown ? [`${diagnostics.unknown} Orca items could not be interpreted`] : []),
    ];
    const source: SessionSource = {
      kind: "orca-journal", path: ref.path, lossy: warnings.length > 0,
      ...(warnings.length ? { warning: warnings.join("; ") } : {}),
      notices: ["Current Orca journal epoch, visible top-level items only. Workspace cwd and provider token usage are unavailable in this projection."],
    };
    return { ...ref, ...live, entries, diagnostics, source };
  });
}
