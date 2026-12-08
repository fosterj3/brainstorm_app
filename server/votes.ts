import { randomUUID } from "node:crypto";
import type { DB } from "./db";
import { deviceFromUserAgent, networkCode, similarNames } from "./people";
import { VoteError } from "./errors";
import { ballotRows, getLimits, incompleteMessage, isComplete, validateBallot, type BallotRow } from "./ballots";
import { cleanIdeaFields, groupColumnId, MAX_IDEAS, type Idea } from "./ideas";
import { getSettings, reconcile, resultsSeen, setSetting } from "./session";

export { VoteError } from "./errors";
export type { VoteErrorCode } from "./errors";
export { getSettings, setSetting } from "./session";
export type { Settings } from "./session";

export const MAX_PARTICIPANTS = 300;

/** What to say when someone tries to vote after voting has closed. */
const lockedMessage = (db: DB, sid: string) => (getSettings(db, sid).mode === "poll" ? "This poll has closed." : "Voting is locked.");

const squash = (v: unknown, max: number) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);

/** What the server knows about a new person's connection. Only a device type and a scrambled network code are kept. */
export interface JoinMeta {
  now?: number;
  ip?: string;
  userAgent?: string;
}

/** The poll's own key for scrambling network addresses, made the first time it is needed. */
function netSalt(db: DB, sid: string): string {
  const row = db.prepare("SELECT value FROM settings WHERE session_id = ? AND key = 'net_salt'").get(sid) as { value: string } | undefined;
  if (row?.value) return row.value;
  const salt = randomUUID();
  setSetting(db, sid, "net_salt", salt);
  return salt;
}

/** Join with a name. A matching token resumes; a taken name without it is rejected. */
export function join(db: DB, sid: string, name: string, token?: string | null, meta: JoinMeta = {}): { token: string; name: string } {
  const clean = squash(name, 60);
  if (!clean) throw new VoteError("name_required", "Please enter your name.");
  const key = clean.toLowerCase();

  if (token) {
    const existing = getParticipant(db, sid, token);
    if (existing) return existing;
  }
  const taken = db.prepare("SELECT 1 FROM participants WHERE session_id = ? AND name_key = ?").get(sid, key);
  if (taken) throw new VoteError("name_taken", "That name is already in use. Add a last initial or similar.");
  const n = (db.prepare("SELECT COUNT(*) AS n FROM participants WHERE session_id = ?").get(sid) as { n: number }).n;
  if (n >= MAX_PARTICIPANTS) throw new VoteError("full", "This poll is full.");

  const created = randomUUID();
  db.prepare("INSERT INTO participants (token, session_id, name, name_key, joined_at, device, net) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    created, sid, clean, key, meta.now ?? Date.now(), deviceFromUserAgent(meta.userAgent), networkCode(meta.ip, netSalt(db, sid)),
  );
  return { token: created, name: clean };
}

export function getParticipant(db: DB, sid: string, token: string | undefined | null) {
  if (!token) return null;
  return (
    (db.prepare("SELECT token, name, submitted FROM participants WHERE token = ? AND session_id = ?").get(token, sid) as
      | { token: string; name: string; submitted: number }
      | undefined) ?? null
  );
}

export function getVotes(db: DB, sid: string, token: string): number[] {
  return (
    db
      .prepare("SELECT v.idea_id FROM votes v JOIN ideas i ON i.id = v.idea_id WHERE v.token = ? AND i.session_id = ? ORDER BY v.idea_id")
      .all(token, sid) as { idea_id: number }[]
  ).map((r) => r.idea_id);
}

/** Vote or un-vote for an option (dot voting). The server enforces phase, lock and cap; repeats are idempotent. */
export function setVote(db: DB, sid: string, token: string, ideaId: number, starred: boolean, now = Date.now()): number[] {
  reconcile(db, sid, now);
  return db.transaction(() => {
    if (!getParticipant(db, sid, token)) throw new VoteError("unknown_participant", "Please rejoin the poll.");
    if (!db.prepare("SELECT 1 FROM ideas WHERE id = ? AND session_id = ?").get(ideaId, sid)) throw new VoteError("unknown_idea", "That option no longer exists.");
    const { votesPerPerson, phase, method } = getSettings(db, sid);
    if (method !== "dots") throw new VoteError("bad_state", "This poll does not use dot voting.");
    if (phase === "setup") throw new VoteError("not_started", "Voting has not started yet.");
    if (phase !== "voting") throw new VoteError("locked", lockedMessage(db, sid));

    const has = !!db.prepare("SELECT 1 FROM votes WHERE token = ? AND idea_id = ?").get(token, ideaId);
    if (starred && !has) {
      const { n } = db.prepare("SELECT COUNT(*) AS n FROM votes WHERE token = ?").get(token) as { n: number };
      if (n >= votesPerPerson) throw new VoteError("cap_reached", `You have used all ${votesPerPerson} votes. Remove one first.`);
      db.prepare("INSERT INTO votes (token, idea_id) VALUES (?, ?)").run(token, ideaId);
    } else if (!starred && has) {
      db.prepare("DELETE FROM votes WHERE token = ? AND idea_id = ?").run(token, ideaId);
    }
    return getVotes(db, sid, token);
  })();
}

/** One person's ballot as a map from option id to value (1 per dot, or a rank, score or points). */
export function getBallot(db: DB, sid: string, token: string): Record<number, number> {
  return Object.fromEntries(ballotRows(db, sid, token).map((r: BallotRow) => [r.ideaId, r.value]));
}

/**
 * Replace a person's whole ballot (rank, score and points polls). The server checks the method's rules, the phase
 * and that every option belongs to this poll. An empty ballot clears it. If an edit leaves a submitted ballot
 * unfinished, the "submitted" mark is removed so the organizer's count stays honest.
 */
export function setBallot(db: DB, sid: string, token: string, values: unknown, now = Date.now()) {
  reconcile(db, sid, now);
  return db.transaction(() => {
    if (!getParticipant(db, sid, token)) throw new VoteError("unknown_participant", "Please rejoin the poll.");
    const { phase, method } = getSettings(db, sid);
    if (phase === "setup") throw new VoteError("not_started", "Voting has not started yet.");
    if (phase !== "voting") throw new VoteError("locked", lockedMessage(db, sid));
    const limits = getLimits(db, sid);
    const rows = validateBallot(method, values, limits);

    const own = db.prepare("SELECT 1 FROM ideas WHERE id = ? AND session_id = ?");
    for (const r of rows) if (!own.get(r.ideaId, sid)) throw new VoteError("unknown_idea", "That option no longer exists.");

    db.prepare("DELETE FROM votes WHERE token = ? AND idea_id IN (SELECT id FROM ideas WHERE session_id = ?)").run(token, sid);
    const insert = db.prepare("INSERT INTO votes (token, idea_id, value) VALUES (?, ?, ?)");
    for (const r of rows) insert.run(token, r.ideaId, r.value);

    let submitted = !!(db.prepare("SELECT submitted FROM participants WHERE token = ?").get(token) as { submitted: number }).submitted;
    if (submitted && !isComplete(method, rows, limits)) {
      db.prepare("UPDATE participants SET submitted = 0, submitted_at = NULL WHERE token = ?").run(token);
      submitted = false;
    }
    return { votes: getVotes(db, sid, token), ballot: getBallot(db, sid, token), submitted };
  })();
}

/** Mark "I'm done". Edits stay possible until the organizer locks; this only feeds the organizer's count. */
export function setSubmitted(db: DB, sid: string, token: string, submitted: boolean, now = Date.now()): boolean {
  reconcile(db, sid, now);
  return db.transaction(() => {
    if (!getParticipant(db, sid, token)) throw new VoteError("unknown_participant", "Please rejoin the poll.");
    const { phase, method } = getSettings(db, sid);
    if (phase === "setup") throw new VoteError("not_started", "Voting has not started yet.");
    if (phase !== "voting") throw new VoteError("locked", lockedMessage(db, sid));
    const limits = getLimits(db, sid);
    if (submitted && !isComplete(method, ballotRows(db, sid, token), limits)) throw new VoteError("nothing_to_submit", incompleteMessage(method, limits));
    db.prepare("UPDATE participants SET submitted = ?, submitted_at = ? WHERE token = ?").run(submitted ? 1 : 0, submitted ? now : null, token);
    return submitted;
  })();
}

/** Headcounts only. Never what anyone picked. */
export function getCounts(db: DB, sid: string) {
  const joined = (db.prepare("SELECT COUNT(*) AS n FROM participants WHERE session_id = ?").get(sid) as { n: number }).n;
  const submitted = (db.prepare("SELECT COUNT(*) AS n FROM participants WHERE session_id = ? AND submitted = 1").get(sid) as { n: number }).n;
  return { joined, submitted };
}

/** Names of participants who have not pressed Submit. Names only, never what anyone picked. */
export function getPending(db: DB, sid: string): string[] {
  return (db.prepare("SELECT name FROM participants WHERE session_id = ? AND submitted = 0 ORDER BY name COLLATE NOCASE").all(sid) as { name: string }[]).map((r) => r.name);
}

export interface Person {
  name: string;
  submitted: boolean;
  /** When they joined, or null for people who joined before this was recorded. */
  joinedAt: number | null;
  /** When they last pressed Submit, or null if they have not (or joined before this was recorded). */
  submittedAt: number | null;
  /** Milliseconds from joining to submitting. */
  tookMs: number | null;
  /** A general device type such as "Chrome on Windows", or "" if unknown. */
  device: string;
  /** Other people who connected from the same network, and people whose names look like theirs. Hints, not proof. */
  sameNetwork: string[];
  similarNames: string[];
}

/**
 * Everyone who joined, for the organizer only: names, whether and when they submitted, a device type, and who else
 * looks like the same person (same network, similar name). Never what anyone picked, and never an address.
 */
export function listPeople(db: DB, sid: string): Person[] {
  const rows = db
    .prepare("SELECT name, submitted, joined_at AS joinedAt, submitted_at AS submittedAt, device, net FROM participants WHERE session_id = ? ORDER BY name COLLATE NOCASE")
    .all(sid) as { name: string; submitted: number; joinedAt: number | null; submittedAt: number | null; device: string; net: string }[];
  return rows.map((r) => {
    const others = rows.filter((o) => o !== r);
    const submittedAt = r.submitted ? r.submittedAt : null;
    return {
      name: r.name,
      submitted: !!r.submitted,
      joinedAt: r.joinedAt,
      submittedAt,
      tookMs: submittedAt !== null && r.joinedAt !== null ? Math.max(0, submittedAt - r.joinedAt) : null,
      device: r.device,
      sameNetwork: r.net ? others.filter((o) => o.net === r.net).map((o) => o.name) : [],
      similarNames: others.filter((o) => similarNames(r.name, o.name)).map((o) => o.name),
    };
  });
}

/**
 * Whether removing one person's votes could reveal what they picked. In a poll with anonymous results that have already
 * been shown, the totals would drop by exactly that person's votes, so the organizer could work out their picks. Removal
 * is still possible (the organizer decides), but the server insists on an explicit acknowledgment, and the panel warns
 * first. Clearing everything never reveals anything, so it never needs one.
 */
export function removalRisk(db: DB, sid: string): { risky: boolean; warning: string } {
  const s = getSettings(db, sid);
  if (s.namedResults || !resultsSeen(db, sid)) return { risky: false, warning: "" };
  return {
    risky: true,
    warning: "This poll shows anonymous results, and they have already been shown. If you remove someone and then look at the results again, the difference shows what that person picked.",
  };
}

/**
 * Remove one person and everything they voted. Their name is free to use again. Options they suggested stay. When that
 * could reveal what they picked (see removalRisk), the caller must pass `acknowledged`.
 */
export function removeParticipant(db: DB, sid: string, name: string, acknowledged = false): void {
  db.transaction(() => {
    const key = squash(name, 60).toLowerCase();
    const row = db.prepare("SELECT token FROM participants WHERE session_id = ? AND name_key = ?").get(sid, key) as { token: string } | undefined;
    if (!row) throw new VoteError("unknown_participant", "That person is not in this poll.");
    const risk = removalRisk(db, sid);
    if (risk.risky && !acknowledged) throw new VoteError("bad_state", `${risk.warning} Confirm to remove them anyway.`);
    db.prepare("DELETE FROM participants WHERE token = ? AND session_id = ?").run(row.token, sid); // their votes go with them
  })();
}

/**
 * Remove every response: all participants and all their votes (and any votes restored from a CSV). The poll, its options,
 * settings and phase stay as they are, so the organizer can start collecting again on the same link. People who had the
 * poll open are asked to join again. Returns how many people were removed.
 */
export function clearResponses(db: DB, sid: string): number {
  return db.transaction(() => {
    const n = (db.prepare("SELECT COUNT(*) AS n FROM participants WHERE session_id = ?").get(sid) as { n: number }).n;
    db.prepare("DELETE FROM participants WHERE session_id = ?").run(sid); // votes are removed with them
    db.prepare("UPDATE ideas SET restored_stars = 0, restored_voters = NULL WHERE session_id = ?").run(sid);
    setSetting(db, sid, "results_seen", false); // nothing left to reveal, so removing people is safe again
    return n;
  })();
}

export function getPendingTokens(db: DB, sid: string): string[] {
  return (db.prepare("SELECT token FROM participants WHERE session_id = ? AND submitted = 0").all(sid) as { token: string }[]).map((r) => r.token);
}

export function countIdeasBy(db: DB, sid: string, token: string): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM ideas WHERE session_id = ? AND author_token = ?").get(sid, token) as { n: number }).n;
}

/** The ids of the options this person added. Only ever sent back to that same person. */
export function myIdeaIds(db: DB, sid: string, token: string): number[] {
  return (db.prepare("SELECT id FROM ideas WHERE session_id = ? AND author_token = ? ORDER BY id").all(sid, token) as { id: number }[]).map((r) => r.id);
}

/** Checks that this person may still change or remove this option: it is theirs, and voting has not started. */
function ownIdeaOrThrow(db: DB, sid: string, token: string, id: number) {
  if (!getParticipant(db, sid, token)) throw new VoteError("unknown_participant", "Please rejoin the poll.");
  const { phase, ideasOpen } = getSettings(db, sid);
  if (phase !== "setup" || !ideasOpen) throw new VoteError("ideas_closed", "Options can only be changed before voting starts.");
  const row = db.prepare("SELECT id FROM ideas WHERE id = ? AND session_id = ? AND author_token = ?").get(id, sid, token);
  if (!row) throw new VoteError("not_yours", "You can only change options you added yourself.");
}

/** A participant changes the title or description of an option they added (setup phase only). */
export function editOwnIdea(db: DB, sid: string, token: string, id: number, input: { title?: string; summary?: string }, now = Date.now()): Idea {
  reconcile(db, sid, now);
  return db.transaction(() => {
    ownIdeaOrThrow(db, sid, token, id);
    const f = cleanIdeaFields({ title: input.title, summary: input.summary });
    db.prepare("UPDATE ideas SET title = ?, summary = ? WHERE id = ? AND session_id = ?").run(f.title, f.summary, id, sid);
    const cur = db.prepare("SELECT column_id AS columnId FROM ideas WHERE id = ?").get(id) as { columnId: number };
    return { id, columnId: cur.columnId, code: "", audience: "", title: f.title, summary: f.summary, details: "" };
  })();
}

/** A participant removes an option they added (setup phase only). Any picks on it go with it. */
export function deleteOwnIdea(db: DB, sid: string, token: string, id: number, now = Date.now()) {
  reconcile(db, sid, now);
  db.transaction(() => {
    ownIdeaOrThrow(db, sid, token, id);
    db.prepare("DELETE FROM ideas WHERE id = ? AND session_id = ?").run(id, sid);
  })();
}

/**
 * A participant suggests an option (setup phase only). It lands in the group they chose, or in the poll's ungrouped
 * section when they chose none. The group must belong to this poll. The author is stored but never shown to participants.
 */
export function addIdea(db: DB, sid: string, token: string, input: { title?: string; summary?: string; columnId?: number }, now = Date.now()): Idea {
  reconcile(db, sid, now);
  return db.transaction(() => {
    if (!getParticipant(db, sid, token)) throw new VoteError("unknown_participant", "Please rejoin the poll.");
    const { phase, ideasOpen, ideasPerPerson } = getSettings(db, sid);
    if (phase !== "setup" || !ideasOpen) throw new VoteError("ideas_closed", "New options are closed.");
    if (countIdeasBy(db, sid, token) >= ideasPerPerson) {
      throw new VoteError("idea_limit", `You have added the most options allowed (${ideasPerPerson}).`);
    }
    const total = (db.prepare("SELECT COUNT(*) AS n FROM ideas WHERE session_id = ?").get(sid) as { n: number }).n;
    if (total >= MAX_IDEAS) throw new VoteError("full", "This poll has reached its option limit.");
    const f = cleanIdeaFields({ title: input.title, summary: input.summary });
    let columnId: number;
    if (input.columnId === undefined || input.columnId === null) columnId = groupColumnId(db, sid);
    else {
      const col = db.prepare("SELECT id FROM columns WHERE id = ? AND session_id = ?").get(input.columnId, sid) as { id: number } | undefined;
      if (!col) throw new VoteError("unknown_column", "That group is not in this poll.");
      columnId = col.id;
    }
    const id = Number(
      db
        .prepare("INSERT INTO ideas (session_id, column_id, code, audience, title, summary, details, author_token) VALUES (?, ?, '', '', ?, ?, '', ?)")
        .run(sid, columnId, f.title, f.summary, token).lastInsertRowid,
    );
    return { id, columnId, code: "", audience: "", title: f.title, summary: f.summary, details: "" };
  })();
}
