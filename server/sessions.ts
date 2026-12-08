import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DB } from "./db";
import { VoteError } from "./errors";
import { createGroupColumn, cleanColor, importBoard, parseIdeas } from "./ideas";
import { checkDeadline, getSettings, MODES, setSetting, updateSettings, type Method } from "./session";

export const MAX_SESSIONS = 5000;
/** Page background for new polls; the organizer can change it. */
export const DEFAULT_BG = "#fbfafc";
const CODE_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"; // no look-alike characters
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export interface BoardMeta {
  id: string;
  title: string;
  subtitle: string;
  bg: string;
}

const clip = (v: unknown, max: number) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);

/**
 * Create a board. The caller gets the public session code (for the participant link) and a secret admin key
 * (for the organizer link). Only a hash of the admin key is stored.
 */
/** Everything a new poll can be created with. Anything left out takes its usual default. */
export interface CreateInput {
  title?: unknown;
  subtitle?: unknown;
  /** Only "example" (the survey follow-up sample) is understood here. The create screen sends explicit options instead. */
  template?: unknown;
  method?: unknown;
  /** "live" (the default) or "poll". */
  mode?: unknown;
  /** Open polls: epoch ms when it closes by itself. Leave out for no deadline. */
  deadline?: unknown;
  /** Options as strings or { title, summary, details, group, tag, code }. */
  options?: unknown;
  /** Named groups as { name, description, color }. */
  groups?: unknown;
  /** votesPerPerson, namedResults, ideasOpen, ideasPerPerson, autoLock, timerSeconds, shareResults. */
  settings?: unknown;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});

export function createSession(db: DB, input: CreateInput, now = Date.now()): { id: string; adminKey: string } {
  const title = clip(input.title, 100);
  if (!title) throw new VoteError("bad_input", "Please give your poll a title.");
  const mode = input.mode === undefined || input.mode === "" ? "live" : MODES.find((m) => m === input.mode);
  if (!mode) throw new VoteError("bad_input", "Choose whether this is a live session or an open poll.");
  const settings = obj(input.settings);
  // An open poll that lets people add options starts in an "adding ideas" stage. The organizer opens it for voting
  // later and picks the closing time then, so a deadline given here is not used.
  const adding = mode === "poll" && settings.ideasOpen === true;
  return db.transaction(() => {
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    if (n >= MAX_SESSIONS) throw new VoteError("full", "This site is at capacity. Please try again later.");

    let id = "";
    do {
      id = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");
    } while (db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(id));

    const adminKey = randomBytes(24).toString("base64url");
    db.prepare("INSERT INTO sessions (id, admin_hash, title, subtitle, bg, created_at, last_active) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      id, hash(adminKey), title, clip(input.subtitle, 200), DEFAULT_BG, now, now,
    );
    createGroupColumn(db, id);
    if (input.template === "example") {
      const file = path.resolve(import.meta.dirname, "../ideas.example.json");
      importBoard(db, id, parseIdeas("json", fs.readFileSync(file, "utf8")), "append");
    }
    if (Array.isArray(input.options) || Array.isArray(input.groups)) {
      const options = Array.isArray(input.options) ? input.options : [];
      importBoard(db, id, {
        columns: (Array.isArray(input.groups) ? input.groups : []).map((g) => {
          const o = obj(g);
          return { name: o.name, description: o.description, color: o.color };
        }),
        ideas: options.map((x) => {
          if (typeof x === "string") return { title: x };
          const o = obj(x);
          return { column: o.group, title: o.title, summary: o.summary, details: o.details, audience: o.tag ?? o.audience, code: o.code };
        }),
      }, "append");
    }

    // These go through the same checks as the organizer's settings screen.
    updateSettings(db, id, {
      method: input.method === undefined || input.method === "" ? undefined : (input.method as Method),
      votesPerPerson: settings.votesPerPerson as number | undefined,
      namedResults: settings.namedResults as boolean | undefined,
      ideasPerPerson: settings.ideasPerPerson as number | undefined,
      autoLock: settings.autoLock as boolean | undefined,
      ideasOpen: mode === "live" ? (settings.ideasOpen as boolean | undefined) : adding,
      timerSeconds: mode === "live" ? (settings.timerSeconds as number | null | undefined) : undefined,
    }, now);

    if (mode === "poll") {
      const { n: count } = db.prepare("SELECT COUNT(*) AS n FROM ideas WHERE session_id = ?").get(id) as { n: number };
      if (!adding && count < 2) throw new VoteError("bad_input", "An open poll needs at least two options.");
      setSetting(db, id, "mode", "poll");
      if (settings.shareResults === true) setSetting(db, id, "share_results", true);
      if (!adding) {
        if (input.deadline !== undefined && input.deadline !== null && input.deadline !== "") setSetting(db, id, "deadline", checkDeadline(input.deadline, now));
        setSetting(db, id, "phase", "voting"); // an open poll takes votes from the moment it is created
      }
    }
    return { id, adminKey };
  })();
}

export function getBoardMeta(db: DB, sid: string): BoardMeta | null {
  return (db.prepare("SELECT id, title, subtitle, bg FROM sessions WHERE id = ?").get(sid) as BoardMeta | undefined) ?? null;
}

export function verifyAdmin(db: DB, sid: string, key: string | undefined | null): boolean {
  if (!key) return false;
  const row = db.prepare("SELECT admin_hash FROM sessions WHERE id = ?").get(sid) as { admin_hash: string } | undefined;
  if (!row) return false;
  const a = Buffer.from(hash(key));
  const b = Buffer.from(row.admin_hash);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function updateBoardMeta(db: DB, sid: string, patch: { title?: string; subtitle?: string; bg?: string }) {
  db.transaction(() => {
    const cur = getBoardMeta(db, sid);
    if (!cur) throw new VoteError("unknown_session", "That poll no longer exists.");
    const title = patch.title === undefined ? cur.title : clip(patch.title, 100);
    if (!title) throw new VoteError("bad_input", "The title cannot be empty.");
    const subtitle = patch.subtitle === undefined ? cur.subtitle : clip(patch.subtitle, 200);
    const bg = patch.bg === undefined ? cur.bg : cleanColor(patch.bg);
    db.prepare("UPDATE sessions SET title = ?, subtitle = ?, bg = ? WHERE id = ?").run(title, subtitle, bg, sid);
  })();
}

export interface BoardSummary {
  id: string;
  title: string;
  phase: string;
  mode: string;
  /** Epoch ms when an open poll closes, or null. */
  deadline: number | null;
  ideas: number;
  joined: number;
  submitted: number;
  createdAt: number;
  lastActive: number;
}

/** A short status line for the organizer's "your polls" list. Headcounts only. */
export function getSummary(db: DB, sid: string): BoardSummary | null {
  const meta = db.prepare("SELECT id, title, created_at AS createdAt, last_active AS lastActive FROM sessions WHERE id = ?").get(sid) as
    | { id: string; title: string; createdAt: number; lastActive: number }
    | undefined;
  if (!meta) return null;
  const n = (sql: string) => (db.prepare(sql).get(sid) as { n: number }).n;
  const phase = (db.prepare("SELECT value FROM settings WHERE session_id = ? AND key = 'phase'").get(sid) as { value: string } | undefined)?.value ?? "setup";
  const s = getSettings(db, sid);
  return {
    ...meta,
    phase,
    mode: s.mode,
    deadline: s.deadline,
    ideas: n("SELECT COUNT(*) AS n FROM ideas WHERE session_id = ?"),
    joined: n("SELECT COUNT(*) AS n FROM participants WHERE session_id = ?"),
    submitted: n("SELECT COUNT(*) AS n FROM participants WHERE session_id = ? AND submitted = 1"),
  };
}

/** Permanently delete a poll with its groups, options, people and votes. */
export function deleteSession(db: DB, sid: string): boolean {
  return db.prepare("DELETE FROM sessions WHERE id = ?").run(sid).changes > 0;
}

export function touch(db: DB, sid: string, now = Date.now()) {
  db.prepare("UPDATE sessions SET last_active = ? WHERE id = ?").run(now, sid);
}

/** Delete sessions nobody has used for a while, with everything in them. Returns how many were removed. */
export function purgeIdle(db: DB, now: number, maxIdleMs: number): number {
  return db.prepare("DELETE FROM sessions WHERE last_active < ?").run(now - maxIdleMs).changes;
}

/** Polls with a closing time stored, so their expiry can be re-armed after a restart. */
export function sessionsWithDeadline(db: DB): string[] {
  return (db.prepare("SELECT DISTINCT session_id FROM settings WHERE key = 'deadline' AND value != ''").all() as { session_id: string }[]).map((r) => r.session_id);
}

export function sessionsWithRunningTimer(db: DB): string[] {
  return (db.prepare("SELECT session_id FROM settings WHERE key = 'timer_state' AND value = 'running'").all() as { session_id: string }[]).map((r) => r.session_id);
}
