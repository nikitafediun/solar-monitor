/**
 * Member access: the owner creates single-use invite links, approves each
 * person who used one, and can list and remove members at any time.
 *
 * - The owner is the TELEGRAM_ALLOWED_CHAT_ID secret; it is never stored in
 *   D1 and cannot be removed from the bot.
 * - The code in a link is 16 random bytes. Only its SHA-256 is stored, so a
 *   copy of the database does not contain working links.
 * - Using a link is one atomic UPDATE: two people racing for the same link
 *   cannot both get it.
 * - No activity is recorded (no "last seen"): only who has access.
 */
export const INVITE_TTL_SECONDS = 24 * 3600;

export type Role = "owner" | "active" | "pending";

export interface Member {
  userId: number;
  name: string;
  username: string | null;
  status: "pending" | "active";
  inviteId: string | null;
  addedAt: number;
}

export interface Invite {
  id: string;
  createdAt: number;
  expiresAt: number;
}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function hashCode(code: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code))));
}

/** A code fits Telegram's /start parameter: [A-Za-z0-9_-], at most 64 chars. */
export const isInviteCode = (s: string) => /^[A-Za-z0-9_-]{16,64}$/.test(s);

/** New single-use invite. Returns the code (goes into the link, not stored) and a short public id. */
export async function createInvite(db: D1Database, now: number): Promise<{ id: string; code: string; expiresAt: number }> {
  const code = base64url(crypto.getRandomValues(new Uint8Array(16)));
  const id = hex(crypto.getRandomValues(new Uint8Array(3)));
  const expiresAt = now + INVITE_TTL_SECONDS;
  await db
    .prepare("INSERT INTO invites (id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(id, await hashCode(code), now, expiresAt)
    .run();
  return { id, code, expiresAt };
}

export interface Joiner {
  userId: number;
  name: string;
  username: string | null;
}

/**
 * Use an invite code. On success the person is stored as "pending" (the owner
 * still has to approve). Returns the invite id, or null for a wrong, used,
 * revoked or expired code.
 */
export async function consumeInvite(db: D1Database, code: string, who: Joiner, now: number): Promise<string | null> {
  if (!isInviteCode(code)) return null;
  const row = await db
    .prepare(
      "UPDATE invites SET used_by = ? WHERE token_hash = ? AND used_by IS NULL AND revoked = 0 AND expires_at > ? RETURNING id",
    )
    .bind(who.userId, await hashCode(code), now)
    .first<{ id: string }>();
  if (!row) return null;
  // an existing member keeps their status; a new one waits for the owner
  await db
    .prepare(
      `INSERT INTO members (user_id, name, username, status, invite_id, added_at) VALUES (?, ?, ?, 'pending', ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
    )
    .bind(who.userId, who.name.slice(0, 64), who.username?.slice(0, 64) ?? null, row.id, now)
    .run();
  return row.id;
}

export async function roleOf(db: D1Database, userId: number, ownerId: number): Promise<Role | null> {
  if (userId === ownerId) return "owner";
  const row = await db.prepare("SELECT status FROM members WHERE user_id = ?").bind(userId).first<{ status: Role }>();
  return row?.status ?? null;
}

export async function getMember(db: D1Database, userId: number): Promise<Member | null> {
  const r = await db.prepare("SELECT * FROM members WHERE user_id = ?").bind(userId).first<Record<string, unknown>>();
  return r ? toMember(r) : null;
}

/** pending -> active. False if there was no pending request. */
export async function approveMember(db: D1Database, userId: number): Promise<boolean> {
  const res = await db.prepare("UPDATE members SET status = 'active' WHERE user_id = ? AND status = 'pending'").bind(userId).run();
  return res.meta.changes === 1;
}

/** Removes a member or a pending request. Takes effect on their next message or dashboard refresh. */
export async function removeMember(db: D1Database, userId: number): Promise<boolean> {
  const res = await db.prepare("DELETE FROM members WHERE user_id = ?").bind(userId).run();
  return res.meta.changes === 1;
}

export async function listMembers(db: D1Database): Promise<Member[]> {
  const { results } = await db.prepare("SELECT * FROM members ORDER BY added_at").all<Record<string, unknown>>();
  return results.map(toMember);
}

export async function activeMemberIds(db: D1Database): Promise<number[]> {
  const { results } = await db.prepare("SELECT user_id FROM members WHERE status = 'active'").all<{ user_id: number }>();
  return results.map((r) => r.user_id);
}

/** Invites that can still be used. */
export async function openInvites(db: D1Database, now: number): Promise<Invite[]> {
  const { results } = await db
    .prepare(
      "SELECT id, created_at, expires_at FROM invites WHERE used_by IS NULL AND revoked = 0 AND expires_at > ? ORDER BY created_at",
    )
    .bind(now)
    .all<{ id: string; created_at: number; expires_at: number }>();
  return results.map((r) => ({ id: r.id, createdAt: r.created_at, expiresAt: r.expires_at }));
}

export async function revokeInvite(db: D1Database, id: string): Promise<boolean> {
  const res = await db.prepare("UPDATE invites SET revoked = 1 WHERE id = ? AND used_by IS NULL AND revoked = 0").bind(id).run();
  return res.meta.changes === 1;
}

function toMember(r: Record<string, unknown>): Member {
  return {
    userId: Number(r["user_id"]),
    name: String(r["name"] ?? ""),
    username: (r["username"] as string | null) ?? null,
    status: r["status"] as Member["status"],
    inviteId: (r["invite_id"] as string | null) ?? null,
    addedAt: Number(r["added_at"]),
  };
}
