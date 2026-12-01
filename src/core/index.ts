export * from "./types.js";

import { stat } from "node:fs/promises";
import { basename } from "node:path";
import type { AgentKind, AgentRoots, ParsedSession, SearchHit, SessionRef, SessionSource, TimelineEntry } from "./types.js";
import { discoverClaude } from "./adapters/claude.js";
import { discoverCodex, isCodexContextText } from "./adapters/codex.js";
import { discoverCursor, refFromCursorFile } from "./adapters/cursor.js";
import { discoverCopilot } from "./adapters/copilot.js";
import { discoverDsh, discoverDshRef, dshLogVersion, isDshHeader, refFromDshFile, selectDshGenerations } from "./adapters/dsh.js";
import { agyConversationId, discoverAgy, isAgyRow } from "./adapters/agy.js";
import { discoverOrca, discoverOrcaDatabase, isOrcaId, orcaId, ORCA_DATABASE } from "./adapters/orca.js";
import {
  discoverChatGpt,
  isChatGptShareSnapshot,
  isHttpUrl,
  refFromChatGptFile,
  refFromChatGptUrl,
} from "./adapters/chatgpt.js";
import { stringifyInline, timelineEntrySearchText } from "./text.js";
import { parseSession } from "./parse.js";
import { searchRefs, type SearchOptions } from "./search.js";
import { enrichSessionRefs, sortSessionRefs } from "./session-metadata.js";
import { mapConcurrent } from "./concurrency.js";
export { parseSession, searchRefs };
export { computeStats, createDocumentBuilder, documentFromParsed, filterDocumentRole, filterDocumentTurn, projectEntries, DSH_FORMAT_BASIS } from "./normalized.js";
export { validateTimeZone, zonedTime, hourBucket } from "./timezone.js";
export type { SearchOptions, SearchDiagnostic } from "./search.js";
export { sortSessionRefs, filterSessionCwd } from "./session-metadata.js";
import { expandHome, fileStem, parentName, pathExists, readJson, readJsonl, walkFiles } from "./fs.js";
import { deriveProject } from "./project.js";

export { timelineEntrySearchText };
export { deriveProject };

export {
  captureChatGptShare,
  chatGptConversationId,
  chatGptRoot,
  chatGptSnapshotPath,
  isHttpUrl,
  parseChatGptShareUrl,
  type ChatGptShareSnapshot,
} from "./adapters/chatgpt.js";

export const AGENTS: AgentKind[] = ["copilot", "claude", "codex", "chatgpt", "dsh", "cursor", "agy", "orca"];

export async function discoverSessions(agents: AgentKind[] = AGENTS, roots: AgentRoots = {}): Promise<SessionRef[]> {
  const found: SessionRef[] = [];
  if (agents.includes("copilot")) found.push(...(await discoverCopilot(roots.copilot, roots.copilotDb)));
  if (agents.includes("claude")) found.push(...(await discoverClaude(roots.claude)));
  if (agents.includes("codex")) found.push(...(await discoverCodex(roots.codex)));
  if (agents.includes("chatgpt")) found.push(...(await discoverChatGpt(roots.chatgpt)));
  if (agents.includes("dsh")) found.push(...(await discoverDsh(roots.dsh)));
  if (agents.includes("cursor")) found.push(...(await discoverCursor(roots.cursor)));
  if (agents.includes("agy")) found.push(...(await discoverAgy(roots.agy)));
  if (agents.includes("orca")) found.push(...(await discoverOrca(roots.orca)));
  return sortSessionRefs(await enrichSessionRefs(found));
}

export async function findSession(id: string, agents: AgentKind[] = AGENTS, roots: AgentRoots = {}): Promise<SessionRef | undefined> {
  const scope = isOrcaId(id) ? agents.filter(agent => agent === "orca") : agents;
  return findSessionAmong(await discoverSessions(scope, roots), id);
}

export function findSessionAmong(refs: SessionRef[], id: string): SessionRef | undefined {
  if (!id) return undefined;
  const orcaUuid = orcaId(id);
  if (isOrcaId(id)) {
    if (!orcaUuid) return undefined;
    refs = refs.filter(ref => ref.agent === "orca");
    id = orcaUuid;
  }
  // Exact matches take priority across agents and the DSH bare-UUID alias.
  const needles = id.startsWith("session-") ? [id] : [id, `session-${id}`];
  const exact = refs.filter(session => needles.includes(session.id)
    || (session.agent === "orca" && orcaUuid !== undefined && session.id.toLowerCase() === orcaUuid));
  const matches = exact.length ? exact : refs.filter(session => needles.some(needle => session.id.startsWith(needle)));
  if (matches.length > 1) throw new Error(`ambiguous session id: ${id}; use a longer id or --agent/--file`);
  return matches[0];
}

export async function searchSessions(query: string, agents: AgentKind[] = AGENTS, roots: AgentRoots = {}, limit = 20, options: SearchOptions = {}): Promise<SearchHit[]> {
  return searchRefs(await discoverSessions(agents, roots), query, limit, options);
}

/** A lightweight per-session summary used by project-grouped listings and index pages. */
export interface SessionSummary {
  ref: SessionRef;
  project: string;
  startedAt?: string;
  updatedAt?: string;
  entryCount: number;
  firstUserMessage?: string;
}

/** Parse a session and reduce it to a {@link SessionSummary} (project, activity, counts). */
export async function summarizeSession(ref: SessionRef): Promise<SessionSummary> {
  const parsed = await parseSession(ref);
  const firstUser = parsed.entries.find((entry) => entry.role === "user" && entry.text.trim() !== "");
  return {
    ref: {
      ...ref,
      cwd: parsed.cwd,
      startedAt: parsed.startedAt,
      updatedAt: parsed.updatedAt,
      title: parsed.title,
      repository: parsed.repository,
      branch: parsed.branch,
      source: parsed.source,
      identity: parsed.identity,
    },
    project: deriveProject(parsed.cwd),
    startedAt: parsed.startedAt,
    updatedAt: parsed.updatedAt,
    entryCount: parsed.entries.length,
    firstUserMessage: firstUser ? firstUser.text.slice(0, 200) : undefined,
  };
}

const COPILOT_TYPES = new Set([
  "session.start", "user.message", "assistant.message", "tool.execution_start",
  "tool.execution_complete", "system.notification", "session.info", "task_complete", "compaction",
]);
const CODEX_TYPES = new Set(["session_meta", "response_item", "turn_context", "event_msg", "compacted"]);
const CLAUDE_TYPES = new Set(["user", "assistant", "system", "ai-title", "summary"]);

/**
 * Guess which agent produced a JSONL session from a sample of its rows.
 * Copilot rows carry a `data` payload and dotted/eventful types; Codex rows
 * carry a `payload`; Claude rows carry a `message` under bare user/assistant
 * types. Returns undefined when nothing matches.
 */
export function detectAgent(rows: unknown[], path?: string): AgentKind | undefined {
  if (isDshHeader(rows[0])) return "dsh";
  // AGY rows are signature-strong (step_index + source + AGY type vocabulary);
  // check them before the weaker payload/shape heuristics.
  if (rows.slice(0, 50).some(isAgyRow)) return "agy";
  let copilot = 0;
  let codex = 0;
  let claude = 0;
  for (const row of rows.slice(0, 50)) {
    if (!row || typeof row !== "object") continue;
    const record = row as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    if ("payload" in record && CODEX_TYPES.has(type)) {
      codex += 1;
    } else if ("data" in record && (type.includes(".") || COPILOT_TYPES.has(type))) {
      copilot += 1;
    } else if (CLAUDE_TYPES.has(type) && ("message" in record || type === "ai-title" || type === "summary")) {
      claude += 1;
    }
  }
  if (copilot === 0 && codex === 0 && claude === 0) {
    return path && basename(path) === "events.jsonl" ? "copilot" : undefined;
  }
  if (copilot >= codex && copilot >= claude) return "copilot";
  if (codex >= claude) return "codex";
  return "claude";
}

function deriveId(path: string, agent: AgentKind, rows: unknown[]): string {
  if (agent === "copilot") {
    for (const row of rows.slice(0, 10)) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      if (record.type !== "session.start") continue;
      const data = (record.data ?? {}) as Record<string, unknown>;
      if (typeof data.sessionId === "string" && data.sessionId) return data.sessionId;
    }
    return basename(path) === "events.jsonl" ? parentName(path) : fileStem(path);
  }
  if (agent === "codex") {
    for (const row of rows.slice(0, 10)) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      if (record.type !== "session_meta") continue;
      const payload = (record.payload ?? {}) as Record<string, unknown>;
      const id = payload.session_id ?? payload.id;
      if (typeof id === "string" && id) return id;
    }
    const name = fileStem(path);
    return name.match(/([0-9a-f]{8}-[0-9a-f-]{27,})$/i)?.[1] ?? name;
  }
  if (agent === "agy") return agyConversationId(path);
  return fileStem(path);
}

/** Build a SessionRef from an explicit JSONL or ChatGPT snapshot file. */
export async function refFromFile(path: string, agentOverride?: AgentKind): Promise<SessionRef> {
  const abs = expandHome(path);
  if (agentOverride === "orca" || basename(abs) === ORCA_DATABASE) {
    const refs = await refsFromOrcaFile(abs, agentOverride);
    if (refs.length !== 1) throw new Error(`Orca journal has ${refs.length} sessions; select an id with show --file <path> <session-id>`);
    return refs[0];
  }
  if (agentOverride === "cursor" || abs.endsWith(".db")) {
    if (agentOverride && agentOverride !== "cursor") throw new Error(`Cursor SQLite source does not match --agent ${agentOverride}: ${path}`);
    const cursorRef = await refFromCursorFile(abs);
    if (!cursorRef) throw new Error(`unsupported Cursor Agent SQLite source: ${path}`);
    return cursorRef;
  }
  if (agentOverride === "dsh" || abs.endsWith(".jsonl.zstd")) {
    if (agentOverride && agentOverride !== "dsh") throw new Error(`DSH 压缩日志与 --agent ${agentOverride} 不匹配：${path}`);
    return refFromDshFile(abs);
  }
  let document: unknown;
  let isJsonDocument = false;
  if (!abs.endsWith(".jsonl")) {
    try {
      document = await readJson(abs);
      isJsonDocument = true;
    } catch {
      // Non-standard JSONL filenames still fall through to row-based detection.
    }
  }
  if (isJsonDocument) {
    if (isChatGptShareSnapshot(document)) {
      if (agentOverride && agentOverride !== "chatgpt") {
        throw new Error(`该文件包含 ChatGPT 会话数据，与 --agent ${agentOverride} 不匹配：${path}`);
      }
      return refFromChatGptFile(abs);
    }
    const detected = detectAgent([document], abs);
    if (!detected || detected === "chatgpt") {
      throw new Error(`不支持的 JSON 会话格式：${path}`);
    }
    if (detected === "dsh") {
      if (agentOverride) throw new Error(`DSH 日志与 --agent ${agentOverride} 不匹配：${path}`);
      return refFromDshFile(abs);
    }
    const agent = agentOverride ?? detected;
    if (agent === "chatgpt") {
      throw new Error(`该文件包含 ${detected} 会话数据，与 --agent chatgpt 不匹配：${path}`);
    }
    return { agent, id: deriveId(abs, agent, [document]), path: abs };
  }
  if (agentOverride === "chatgpt" || abs.endsWith(".chatgpt-share.json")) {
    return refFromChatGptFile(abs);
  }
  const rows = await readJsonl(abs, 50);
  if (isDshHeader(rows[0])) {
    if (agentOverride) throw new Error(`DSH 日志与 --agent ${agentOverride} 不匹配：${path}`);
    return refFromDshFile(abs);
  }
  const agent = agentOverride ?? detectAgent(rows, abs);
  if (!agent) throw new Error(`不支持的会话文件格式：${path}`);
  if (agent === "chatgpt") return refFromChatGptFile(abs);
  return { agent, id: deriveId(abs, agent, rows), path: abs };
}

function refsFromOrcaFile(path: string, agentOverride?: AgentKind): Promise<SessionRef[]> {
  if (agentOverride && agentOverride !== "orca") throw new Error(`Orca journal does not match --agent ${agentOverride}: ${path}`);
  return discoverOrcaDatabase(path);
}

export function refFromUrl(value: string): SessionRef {
  if (!isHttpUrl(value)) throw new Error(`无效的 URL：${value}`);
  return refFromChatGptUrl(value);
}

/**
 * Discover sessions from an explicit filesystem path outside the live agent
 * homes: one supported session file, or a directory walked for `*.jsonl` and
 * `*.chatgpt-share.json` files (e.g. a restored backup cache). Each file's
 * agent is auto-detected unless `agentOverride` is set.
 */
export async function discoverPath(path: string, agentOverride?: AgentKind): Promise<SessionRef[]> {
  const abs = expandHome(path);
  if (!(await pathExists(abs))) throw new Error(`path not found: ${path}`);
  const info = await stat(abs);
  if (info.isFile()) {
    const refs = agentOverride === "orca" || basename(abs) === ORCA_DATABASE
      ? await refsFromOrcaFile(abs, agentOverride)
      : [await refFromFile(abs, agentOverride)];
    return sortSessionRefs(await enrichSessionRefs(refs));
  }
  if (agentOverride === "orca") return sortSessionRefs(await enrichSessionRefs(await discoverOrca(abs)));
  const files = selectDshGenerations(await walkFiles(
    abs,
    // `history.jsonl` is the Antigravity per-home conversation index, not a
    // session transcript — restored AGY homes carry it next to brain/, and a
    // directory walk must not fail on it.
    (candidate) => (basename(candidate) !== "history.jsonl")
      && ([ORCA_DATABASE, "store.db"].includes(basename(candidate)) || candidate.endsWith(".jsonl") || candidate.endsWith(".chatgpt-share.json"))
      || (candidate.endsWith(".jsonl.zstd") && dshLogVersion(candidate) !== undefined),
  ));
  const refs = await mapConcurrent(files, 8, async file => {
    if (basename(file) === ORCA_DATABASE) return refsFromOrcaFile(file, agentOverride);
    return [dshLogVersion(file) !== undefined && (!agentOverride || agentOverride === "dsh")
      ? await discoverDshRef(file) : await refFromFile(file, agentOverride)];
  });
  return sortSessionRefs(await enrichSessionRefs(refs.flat()));
}

/**
 * Human-readable caveat shown whenever a parsed session came from a lossy
 * source (Copilot's `db-turns` fallback): only user/assistant text survives, so
 * tool calls and ask_user decisions are gone. Shared verbatim by the text,
 * dialogue, Markdown, and HTML renderers so the warning reads identically
 * across every output.
 */
export const LOSSY_SOURCE_WARNING =
  "数据源回退到 db.turns (fallback) —— 交互式用户决策与工具条目在此模式下不可恢复";

export function lossySourceWarning(source: SessionSource | undefined): string | undefined {
  if (!source || (!source.lossy && source.kind !== "db-turns")) return undefined;
  return source.warning ?? LOSSY_SOURCE_WARNING;
}

export function sessionToText(session: ParsedSession): string {
  return renderSessionText(session, session.entries);
}

export function sessionToDialogue(session: ParsedSession): string {
  // Filter by normalized role so the spine works across adapters: Copilot uses
  // kind "message", Claude "text", Codex "message"/"compacted". Any user or
  // assistant entry is dialogue. Codex's synthetic user context and regular
  // tool/reasoning/event rows drop out. Compaction recaps are kept explicitly.
  const entries = session.entries.filter((entry) =>
    !entry.tool && entry.role !== "tool" && (
      session.agent !== "codex" || !isInjectedUserContext(session.agent, entry)
    ) && (
      entry.role === "user"
      || entry.role === "assistant"
      || entry.kind === "compaction"
      || entry.kind === "compacted"));
  return renderSessionText(session, entries, false);
}

/** Bodies only — no session header, entry indices, timestamps, or titles. */
export function sessionToPlain(session: ParsedSession, entries: TimelineEntry[] = session.entries): string {
  const bodies = entries.map((entry) => timelineEntryToText(entry));
  return bodies.length ? `${bodies.join("\n\n")}\n` : "";
}

/**
 * True for user-role entries that carry injected context instead of a human
 * prompt. Claude marks its injections with row flags; DSH keeps named
 * non-user producers out of user entries already, and Copilot/ChatGPT user
 * messages are human input by construction.
 */
export function isInjectedUserContext(agent: AgentKind, entry: TimelineEntry): boolean {
  if (entry.role !== "user") return false;
  if (agent === "codex") {
    return typeof entry.data?.injectedContext === "boolean" ? entry.data.injectedContext : isCodexContextText(entry.text);
  }
  if (agent === "claude") {
    return entry.data?.isMeta === true || entry.data?.isCompactSummary === true;
  }
  return false;
}

/** A human prompt: the entry that opens a conversation turn. */
export function isHumanPrompt(agent: AgentKind, entry: TimelineEntry): boolean {
  if (entry.role !== "user") return false;
  // Decisions/answers (ask_user and friends) stay inside the turn that asked.
  if (entry.kind !== "message" && entry.kind !== "text") return false;
  if (!entry.text.trim()) return false;
  return !isInjectedUserContext(agent, entry);
}

export interface TurnWindow {
  /** 1-based turn number. */
  turn: number;
  /** Human turns counted over the full timeline. */
  totalTurns: number;
  /** Inclusive first timeline index of the window. */
  start: number;
  /** Timeline index one past the window's last entry (exclusive). */
  end: number;
}

/**
 * Locate the Nth human turn over the FULL timeline (before any --role filter)
 * so turn numbering stays stable under role filtering.
 */
export function turnWindow(agent: AgentKind, entries: TimelineEntry[], turn: number): TurnWindow {
  if (!Number.isSafeInteger(turn) || turn < 1) throw new RangeError(`turn must be a positive integer, got ${turn}`);
  const starters = entries.filter((entry) => isHumanPrompt(agent, entry));
  if (turn > starters.length) {
    throw new RangeError(`--turn ${turn}: session has ${starters.length} user turn${starters.length === 1 ? "" : "s"}`);
  }
  const last = entries.at(-1);
  return {
    turn,
    totalTurns: starters.length,
    start: starters[turn - 1].index,
    end: turn < starters.length ? starters[turn].index : (last ? last.index + 1 : 0),
  };
}

/** Entries of one turn: the window minus injected-context user entries. */
export function selectTurnEntries(agent: AgentKind, entries: TimelineEntry[], turn: number): { entries: TimelineEntry[]; window: TurnWindow } {
  const window = turnWindow(agent, entries, turn);
  return {
    entries: entries.filter((entry) =>
      entry.index >= window.start && entry.index < window.end && !isInjectedUserContext(agent, entry)),
    window,
  };
}

function renderSessionText(session: ParsedSession, entries: TimelineEntry[], includeEntryTitles = true): string {
  const warning = lossySourceWarning(session.source);
  const header = [
    `session: ${session.id}`,
    `agent: ${session.agent}`,
    session.cwd ? `cwd: ${session.cwd}` : undefined,
    session.startedAt ? `started: ${session.startedAt}` : undefined,
    warning ? `warning: ${warning}` : undefined,
    "",
  ].filter((line) => line !== undefined).join("\n");
  const body = entries.map((entry) => {
    const time = entry.timestamp ? ` ${entry.timestamp}` : "";
    const title = includeEntryTitles && entry.title ? ` ${entry.title}` : "";
    return `## ${entry.index + 1}. ${entry.role}/${entry.kind}${title}${time}\n\n${timelineEntryToText(entry)}`;
  }).join("\n\n");
  return `${header}${body}\n`;
}

function timelineEntryToText(entry: TimelineEntry): string {
  if (entry.kind === "decision") {
    const question = entry.title?.trim();
    const prefix = question ? `Q: ${question}\nA: ` : "";
    return prefix && !entry.text.startsWith(`Q: ${question}\n`) ? `${prefix}${entry.text}` : entry.text;
  }

  if (entry.tool) {
    const lines = [`tool: ${entry.tool.name ?? "(unnamed)"}`];
    if (entry.tool.arguments !== undefined) lines.push(`args: ${stringifyInline(entry.tool.arguments)}`);
    if (entry.tool.intentionSummary) lines.push(`intention: ${entry.tool.intentionSummary}`);
    if (entry.tool.partialOutput) lines.push(`partial-output:\n${entry.tool.partialOutput}`);
    lines.push(`result: ${entry.tool.result?.type ?? "pending"}`);
    if (entry.tool.result?.log) lines.push(`log:\n${entry.tool.result.log}`);
    return lines.join("\n");
  }

  const data = entry.data ?? {};
  const stats: string[] = [];
  let text = entry.text;

  if (entry.kind === "subagent") {
    stats.push(`name: ${stringifyInline(entry.title ?? data.agentDisplayName ?? data.agentName ?? "(unnamed)")}`);
    if (data.model !== undefined) stats.push(`model: ${stringifyInline(data.model)}`);
    if (data.failed !== undefined) stats.push(`failed: ${stringifyInline(data.failed)}`);
  } else if (entry.kind === "skill") {
    stats.push(`name: ${stringifyInline(entry.title ?? data.name ?? "(unnamed)")}`);
    if (data.source !== undefined) stats.push(`source: ${stringifyInline(data.source)}`);
    if (data.trigger !== undefined) stats.push(`trigger: ${stringifyInline(data.trigger)}`);
  } else if (entry.kind === "plan") {
    if (data.operation !== undefined) stats.push(`operation: ${stringifyInline(data.operation)}`);
  } else if (entry.kind === "compaction") {
    if (data.preTokens !== undefined) stats.push(`tokens: ${stringifyInline(data.preTokens)}`);
    if (data.preMessages !== undefined) stats.push(`messages: ${stringifyInline(data.preMessages)}`);
    if (data.durationMs !== undefined) stats.push(`duration-ms: ${stringifyInline(data.durationMs)}`);
    if (text) stats.push(`summary:\n${text}`);
    text = "";
  }

  if (text) stats.push(text);
  return stats.join("\n");
}
