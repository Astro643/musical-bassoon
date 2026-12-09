// Postgres-backed SandboxGate: same interface as sandbox-gate.ts, but holders, waiters' fairness order and
// idle/max-hold expiry live in the database, so any number of Render instances share one slot budget.
// A transaction-scoped advisory lock serializes grant decisions per gate (safe under PgBouncer transaction
// pooling because the lock dies with the transaction). Expiry is lazy: stale rows are deleted on the next
// acquire/touch instead of by in-process timers, so a crashed instance cannot leak a slot.
import { sql } from "remix/data-table"
import { db, select } from "./db.ts"
import type { GateOptions } from "./sandbox-gate.ts"

export interface DbGateOptions extends GateOptions {
  // Namespaces the rows so several gates could share the tables; today only "steel" exists.
  gate?: string
}

const POLL_MS = 300

export class DbSandboxGate {
  private opts: DbGateOptions
  private waiting = 0 // local waiters only; remote instances poll the same tables

  constructor(opts: DbGateOptions) {
    this.opts = opts
  }

  private get gate() {
    return this.opts.gate ?? "steel"
  }

  async snapshot() {
    const rows = await select<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM gate_holders WHERE gate = ${this.gate}`,
    ).catch(() => [{ n: -1 }])
    return { active: rows[0]?.n ?? 0, waiting: this.waiting }
  }

  // Resolves true when the run holds a slot, false when it waited too long. Polls the tables so waiters on
  // different instances all compete for the same freed slots.
  async acquire(runId: string, userId: string): Promise<boolean> {
    const deadline = Date.now() + this.opts.maxWaitMs
    for (;;) {
      if (await this.tryAcquire(runId, userId)) return true
      if (Date.now() >= deadline) return false
      this.waiting++
      try {
        // A waiter is exactly the "others are waiting" condition the in-memory gate uses for max-hold eviction.
        await this.evictOverHeld().catch(() => {})
        await new Promise((resolve) => setTimeout(resolve, POLL_MS))
      } finally {
        this.waiting--
      }
    }
  }

  private async tryAcquire(runId: string, userId: string): Promise<boolean> {
    const gate = this.gate
    const idleSecs = this.opts.idleMs / 1000
    const evicted: string[] = []
    const granted = await db.transaction(async (tx) => {
      await tx.exec(sql`SELECT pg_advisory_xact_lock(hashtext(${"gate:" + gate}))`)
      // Lazy expiry: idle holders give their slot up; busy ones (mid-command) are never evicted.
      const expired = (await tx.exec(sql`
        DELETE FROM gate_holders
        WHERE gate = ${gate} AND NOT busy AND last_touch < now() - make_interval(secs => ${idleSecs})
        RETURNING run_id
      `)) as { rows?: { run_id: string }[] }
      for (const row of expired.rows ?? []) evicted.push(row.run_id)
      // A run that already holds a slot just refreshes it.
      const held = (await tx.exec(sql`
        UPDATE gate_holders SET last_touch = now(), user_id = ${userId}
        WHERE gate = ${gate} AND run_id = ${runId}
        RETURNING run_id
      `)) as { rows?: unknown[] }
      if ((held.rows ?? []).length > 0) return true
      const counted = (await tx.exec(sql`
        SELECT count(*)::int AS n FROM gate_holders WHERE gate = ${gate}
      `)) as { rows?: { n: number }[] }
      if ((counted.rows?.[0]?.n ?? 0) >= this.opts.slots) return false
      await tx.exec(sql`
        INSERT INTO gate_holders (gate, run_id, user_id) VALUES (${gate}, ${runId}, ${userId})
      `)
      // Fairness order: each grant bumps the person's turn so the least-recently-served user wins next time.
      await tx.exec(sql`
        INSERT INTO gate_served (gate, user_id, turn) VALUES (${gate}, ${userId}, 1)
        ON CONFLICT (gate, user_id) DO UPDATE SET turn = gate_served.turn + 1
      `)
      return true
    })
    // Teardown runs outside the transaction; on this instance it releases the Steel session when the
    // expired run happens to live here, and is a no-op everywhere else.
    for (const id of evicted) void Promise.resolve(this.opts.evict(id)).catch(() => {})
    return granted
  }

  // Under contention, the longest-held slot is handed to waiters — the DB equivalent of the in-memory
  // max-hold eviction, triggered by a polling waiter rather than a timer.
  private async evictOverHeld() {
    const gate = this.gate
    const maxHoldSecs = this.opts.maxHoldMs / 1000
    const evicted = await db.transaction(async (tx) => {
      await tx.exec(sql`SELECT pg_advisory_xact_lock(hashtext(${"gate:" + gate}))`)
      const counted = (await tx.exec(sql`
        SELECT count(*)::int AS n FROM gate_holders WHERE gate = ${gate}
      `)) as { rows?: { n: number }[] }
      if ((counted.rows?.[0]?.n ?? 0) < this.opts.slots) return [] as string[]
      const rows = (await tx.exec(sql`
        DELETE FROM gate_holders
        WHERE gate = ${gate}
          AND ctid = (
            SELECT ctid FROM gate_holders
            WHERE gate = ${gate} AND NOT busy AND since < now() - make_interval(secs => ${maxHoldSecs})
            ORDER BY since ASC LIMIT 1
          )
        RETURNING run_id
      `)) as { rows?: { run_id: string }[] }
      return (rows.rows ?? []).map((row) => row.run_id)
    })
    for (const id of evicted) void Promise.resolve(this.opts.evict(id)).catch(() => {})
  }

  // Callers fire these without awaiting (a dropped touch must never crash the run), so failures
  // degrade to the safe answer: not held / no-op.
  async touch(runId: string): Promise<boolean> {
    try {
      const rows = (await db.exec(sql`
        UPDATE gate_holders SET last_touch = now()
        WHERE gate = ${this.gate} AND run_id = ${runId}
        RETURNING run_id
      `)) as { rows?: unknown[] }
      return (rows.rows ?? []).length > 0
    } catch {
      return false
    }
  }

  async beginActivity(runId: string) {
    await db.exec(sql`
      UPDATE gate_holders SET busy = true WHERE gate = ${this.gate} AND run_id = ${runId}
    `).catch(() => {})
  }

  async endActivity(runId: string) {
    await db.exec(sql`
      UPDATE gate_holders SET busy = false, last_touch = now() WHERE gate = ${this.gate} AND run_id = ${runId}
    `).catch(() => {})
  }

  async release(runId: string) {
    await db.exec(sql`
      DELETE FROM gate_holders WHERE gate = ${this.gate} AND run_id = ${runId}
    `).catch(() => {})
  }
}
