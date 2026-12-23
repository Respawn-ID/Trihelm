/**
 * Shared pooled runtime base for Trihelm backends.
 *
 * `WorkerPool` owns the battle-tested worker lifecycle: session affinity,
 * single-owner reservations for unbound resumes, waiter hand-off, idle reaping,
 * and terminal disposal. Backends only provide a `createClient` factory and
 * keep their protocol-specific client implementation.
 */

export function createAbortError(message = "Aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Normalizes a concurrency value.
 *
 * Runtime pools (`strict: false`) are intentionally forgiving: invalid or
 * non-positive input falls back to `defaultValue`, fractions are truncated, and
 * the result is clamped to `[min, max]`. Installer flags (`strict: true`) must
 * be exact integers in range and fail loudly otherwise.
 */
function clampConcurrency(value, min, max) {
  let numeric;
  try {
    numeric = Number(value);
  } catch {
    numeric = NaN;
  }
  const base = Number.isFinite(numeric) ? numeric : min;
  return Math.min(Math.max(Math.trunc(base), min), max);
}

function formatConcurrencyValue(raw) {
  try {
    if (typeof raw === "string") return raw;
    if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
    if (typeof raw === "bigint") return `${raw}n`;
    if (typeof raw === "symbol") return String(raw);
    return JSON.stringify(raw) ?? "[unserializable]";
  } catch {
    return `[${typeof raw}]`;
  }
}

export function normalizeConcurrency(
  raw,
  { defaultValue = 3, min = 1, max = 6, strict = false } = {}
) {
  // Defaults are clamped exactly like user-provided values, so callers that
  // configure a narrow range (e.g. min: 4) never silently receive 3.
  if (raw === undefined || raw === null || raw === "") {
    return clampConcurrency(defaultValue, min, max);
  }

  const nonPrimitive =
    typeof raw === "symbol" ||
    typeof raw === "bigint" ||
    (typeof raw === "object" && raw !== null) ||
    typeof raw === "function";

  if (strict === true) {
    let parsed = null;
    if (!nonPrimitive) {
      if (typeof raw === "number") {
        parsed = raw;
      } else if (typeof raw === "string" && /^(?:0|[1-9]\d*)$/.test(raw)) {
        parsed = Number(raw);
      }
    }
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(
        `must be an integer from ${min} to ${max} (received: ${formatConcurrencyValue(raw)})`
      );
    }
    return parsed;
  }

  // Runtime mode must never throw for hostile/non-primitive input
  // (`Number(Symbol())` and `JSON.stringify(2n)` both throw inherently).
  if (nonPrimitive) {
    return clampConcurrency(defaultValue, min, max);
  }

  const numeric = Number(raw);
  const base =
    Number.isFinite(numeric) && numeric > 0 ? numeric : defaultValue;
  return clampConcurrency(base, min, max);
}

export class WorkerPool {
  constructor({
    workerPrefix = "worker",
    label = null,
    sessionOwnerLabel = null,
    createClient,
    maxConcurrency = 3,
    idleTimeoutMs = 600_000,
    boundSessionIdleTimeoutMs = null,
    log = () => {},
  } = {}) {
    if (typeof createClient !== "function") {
      throw new Error("WorkerPool requires a createClient function.");
    }
    this.workerPrefix = workerPrefix;
    this.label = label || `${workerPrefix} pool`;
    this.sessionOwnerLabel = sessionOwnerLabel || this.label;
    this.createClient = createClient;
    this.maxConcurrency = normalizeConcurrency(maxConcurrency);
    this.idleTimeoutMs = Math.max(Number(idleTimeoutMs) || 600_000, 10_000);
    const parsedBoundIdle = Number(boundSessionIdleTimeoutMs);
    this.boundSessionIdleTimeoutMs =
      Number.isFinite(parsedBoundIdle) && parsedBoundIdle > 0
        ? Math.max(parsedBoundIdle, this.idleTimeoutMs)
        : Math.max(this.idleTimeoutMs * 3, 1_800_000);
    this.log = log;

    this.nextWorkerNum = 1;
    this.slots = new Map(); // workerId -> { id, client, busy, lastUsedAt, boundSessions: Set<string> }
    this.sessionToWorker = new Map(); // sessionId -> workerId
    this.pendingSessions = new Map(); // sessionId -> workerId reserved for an unbound resume
    // Independent busy-turn leases. Backend binding maps can be invalidated by
    // a session error or a worker exit while the turn is still winding down;
    // the lease must survive both until `releaseSlot` actually ends the turn.
    this.activeLeases = new Map(); // sessionId -> workerId
    this.waiters = [];
    this.disposed = false;

    this.reaper = setInterval(() => this.reapIdleWorkers(), 60_000);
    if (typeof this.reaper.unref === "function") this.reaper.unref();
  }

  disposedPoolError() {
    const err = new Error(`${this.label} pool has been disposed`);
    err.code = `${String(this.workerPrefix).toUpperCase()}_POOL_DISPOSED`;
    return err;
  }

  createSlot() {
    if (this.disposed) throw this.disposedPoolError();
    const id = `${this.workerPrefix}-${this.nextWorkerNum++}`;
    const client = this.createClient({
      workerId: id,
      onExit: (exitedId) => this.handleWorkerExit(exitedId),
    });
    const slot = {
      id,
      client,
      busy: false,
      activeSessionId: null,
      lastUsedAt: Date.now(),
      boundSessions: new Set(),
      activeSessionIds: new Set(),
    };
    this.slots.set(id, slot);
    return slot;
  }

  handleWorkerExit(workerId) {
    const slot = this.slots.get(workerId);
    if (!slot) return;

    // A busy slot may still have an in-flight turn whose process just died.
    // Backend bindings for that dead process are invalid immediately, but the
    // independent `activeLeases` entry must survive until `releaseSlot` runs;
    // otherwise a concurrent acquire can bind the same session to a second
    // worker while the first turn is still winding down.
    const activeSessionId =
      slot.busy && slot.activeSessionId ? String(slot.activeSessionId) : null;

    // Backend bindings refer to the exited process, so drop ALL of them.
    slot.boundSessions.clear();
    for (const [sid, ownerId] of this.sessionToWorker.entries()) {
      if (ownerId === workerId) this.sessionToWorker.delete(sid);
    }
    for (const [sid, ownerId] of this.pendingSessions.entries()) {
      if (ownerId !== workerId) continue;
      // Keep the reservation that stands in for the busy turn's lease. Every
      // other reservation for this dead worker is stale.
      if (activeSessionId && sid === activeSessionId) continue;
      this.pendingSessions.delete(sid);
    }
    // NOTE: intentionally never touches `this.activeLeases`.
  }

  pickIdleSlot() {
    let best = null;
    for (const slot of this.slots.values()) {
      if (slot.busy) continue;
      if (!best) {
        best = slot;
      } else if (slot.client.isRunning() && !best.client.isRunning()) {
        best = slot;
      } else if (slot.boundSessions.size < best.boundSessions.size) {
        best = slot;
      }
    }
    return best;
  }

  async acquireSlot(sessionId, signal, onProgress, deadlineAt = null) {
    if (this.disposed) throw this.disposedPoolError();
    if (signal?.aborted) {
      throw createAbortError("Job cancelled");
    }

    const sid = sessionId ? String(sessionId) : null;

    const waitOnSlot = async (target) => {
      if (onProgress) {
        onProgress({
          stage: "queued",
          workerId: target.id,
          lastActivity: `Waiting for bound ${this.label} worker ${target.id}`,
        });
      }
      const waited = await this.waitForSlot(
        (slot) => slot.id === target.id,
        signal,
        sid,
        deadlineAt
      );
      if (this.disposed) throw this.disposedPoolError();
      return waited;
    };

    // Session affinity: a session may currently be represented in
    // `activeLeases` (busy turn), `sessionToWorker` (bound), and/or
    // `pendingSessions` (first unbound turn). Consider ALL maps so one can
    // never silently create a second owner. The independent active lease is
    // the strongest signal and is therefore checked first.
    const owners = [];
    if (sid) {
      const leasedId = this.activeLeases.get(sid);
      if (leasedId) {
        const leasedSlot = this.slots.get(leasedId);
        if (leasedSlot) owners.push(leasedSlot);
        else this.activeLeases.delete(sid);
      }
      const boundId = this.sessionToWorker.get(sid);
      if (boundId) {
        const boundSlot = this.slots.get(boundId);
        if (boundSlot && !owners.includes(boundSlot)) owners.push(boundSlot);
        else if (!boundSlot) this.sessionToWorker.delete(sid);
      }
      const pendingId = this.pendingSessions.get(sid);
      if (pendingId) {
        const pendingSlot = this.slots.get(pendingId);
        if (pendingSlot && !owners.includes(pendingSlot)) owners.push(pendingSlot);
        else if (!pendingSlot) this.pendingSessions.delete(sid);
      }
    }

    const queuedForSession = Boolean(
      sid && this.waiters.some((waiter) => waiter.sessionId === sid)
    );

    if (owners.length > 0) {
      // Prefer the slot that is actively leasing this session, then any owner.
      const owner = owners.find((slot) => slot.busy) || owners[0];
      let busyNow = 0;
      for (const s of this.slots.values()) {
        if (s.busy) busyNow += 1;
      }
      if (!owner.busy && !queuedForSession && busyNow < this.maxConcurrency) {
        owner.busy = true;
        owner.activeSessionId = sid;
        this.activeLeases.set(sid, owner.id);
        owner.activeSessionIds.add(sid);
        if (owner.boundSessions.has(sid)) {
          this.pendingSessions.delete(sid);
        } else {
          // An unbound resume reservation is the single source of ownership
          // until the backend reports the confirmed/bound sessionId.
          this.sessionToWorker.delete(sid);
          this.pendingSessions.set(sid, owner.id);
        }
        return owner;
      }
      // Already leased or an older same-session waiter exists: strict FIFO.
      return waitOnSlot(owner);
    }

    // A prior waiter for this same session exists even though no ownership
    // entry survived (e.g. after worker exit). Never jump ahead of it: queue
    // behind the existing waiter instead of grabbing a different idle slot.
    if (sid && queuedForSession) {
      if (onProgress) {
        onProgress({
          stage: "queued",
          lastActivity: `Waiting behind an earlier ${this.label} request for this session`,
        });
      }
      const slot = await this.waitForSlot(() => true, signal, sid, deadlineAt);
      if (this.disposed) {
        this.releaseSlot(slot);
        throw this.disposedPoolError();
      }
      if (sid) {
        slot.activeSessionId = sid;
        this.activeLeases.set(sid, slot.id);
        slot.activeSessionIds.add(sid);
        if (slot.boundSessions.has(sid)) {
          this.sessionToWorker.set(sid, slot.id);
          this.pendingSessions.delete(sid);
        } else {
          this.pendingSessions.set(sid, slot.id);
        }
      }
      return slot;
    }

    const reserve = (slot) => {
      slot.busy = true;
      if (sid) {
        slot.activeSessionId = sid;
        this.activeLeases.set(sid, slot.id);
        slot.activeSessionIds.add(sid);
        this.pendingSessions.set(sid, slot.id);
      }
      return slot;
    };

    const idle = this.pickIdleSlot();
    if (idle) return reserve(idle);

    if (this.slots.size < this.maxConcurrency) {
      return reserve(this.createSlot());
    }

    if (onProgress) {
      onProgress({
        stage: "queued",
        lastActivity: `Waiting for free ${this.label} pool slot (${this.slots.size}/${this.maxConcurrency} busy)`,
      });
    }
    const slot = await this.waitForSlot(() => true, signal, sid, deadlineAt);
    if (this.disposed) {
      this.releaseSlot(slot);
      throw this.disposedPoolError();
    }
    if (sid) {
      // `releaseSlot` reserves ownership atomically before waking us; this is
      // a defensive check for stale/conflicting ownership state.
      const ownersNow = new Set(
        [
          this.activeLeases.get(sid),
          this.sessionToWorker.get(sid),
          this.pendingSessions.get(sid),
        ].filter(Boolean)
      );
      const hasConflictingBusyOwner = Array.from(ownersNow).some((ownerId) => {
        if (ownerId === slot.id) return false;
        const ownerSlot = this.slots.get(ownerId);
        return Boolean(ownerSlot && ownerSlot.busy);
      });
      if (hasConflictingBusyOwner) {
        this.releaseSlot(slot);
        return this.acquireSlot(sid, signal, onProgress, deadlineAt);
      }
      slot.activeSessionId = sid;
      this.activeLeases.set(sid, slot.id);
      slot.activeSessionIds.add(sid);
      if (slot.boundSessions.has(sid)) {
        this.sessionToWorker.set(sid, slot.id);
        this.pendingSessions.delete(sid);
      } else {
        this.pendingSessions.set(sid, slot.id);
      }
    }
    return slot;
  }

  waitForSlot(predicate, signal, sessionId = null, deadlineAt = null) {
    return new Promise((resolve, reject) => {
      if (this.disposed) {
        reject(this.disposedPoolError());
        return;
      }
      if (signal?.aborted) {
        reject(createAbortError("Job cancelled"));
        return;
      }
      const queueStart = Date.now();
      let deadlineTimer = null;
      const removeWaiter = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
      };
      const detach = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
        if (deadlineTimer) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
      };
      const onAbort = () => {
        removeWaiter();
        detach();
        reject(createAbortError("Job cancelled"));
      };
      const waiter = {
        predicate,
        sessionId: sessionId ? String(sessionId) : null,
        resolve: (slot) => {
          detach();
          resolve(slot);
        },
        reject: (err) => {
          detach();
          reject(err);
        },
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
      // Admission deadline while queued: the waiter leaves the queue the
      // moment the deadline expires, without waiting for the occupying turn to
      // release its slot.
      if (Number.isFinite(deadlineAt)) {
        const waitMs = Math.max(0, deadlineAt - Date.now());
        deadlineTimer = setTimeout(() => {
          if (this.waiters.indexOf(waiter) === -1) return;
          removeWaiter();
          detach();
          const err = new Error(`${this.label} timed out while queued`);
          err.timedOut = true;
          err.queueWaitMs = Math.max(0, Date.now() - queueStart);
          reject(err);
        }, waitMs);
      }
    });
  }

  releaseSlot(slot) {
    if (!slot) return;
    slot.lastUsedAt = Date.now();
    const leasedSessionId = slot.activeSessionId
      ? String(slot.activeSessionId)
      : null;
    slot.activeSessionId = null;

    // End the busy leases held by this turn, but only where this slot is still
    // the recorded owner. A lease may already have been transferred by an
    // atomic waiter handoff.
    const clearSlotLeases = () => {
      if (!slot.activeSessionIds) return;
      for (const sid of Array.from(slot.activeSessionIds)) {
        if (this.activeLeases.get(sid) === slot.id) {
          this.activeLeases.delete(sid);
        }
      }
      slot.activeSessionIds.clear();
    };

    if (this.disposed || !this.slots.has(slot.id)) {
      slot.busy = false;
      clearSlotLeases();
      return;
    }

    // A process that died mid-turn must not hand its stale backend bindings to
    // a queued same-session waiter. Purge them BEFORE scanning waiters so the
    // handed-off turn observes sessionConfirmed === false, never `true` from a
    // dead process.
    let clientAlive = true;
    try {
      clientAlive = Boolean(slot.client?.isRunning?.());
    } catch {
      clientAlive = false;
    }
    if (!clientAlive) {
      slot.boundSessions.clear();
      for (const [sid, ownerId] of this.sessionToWorker.entries()) {
        if (ownerId === slot.id) this.sessionToWorker.delete(sid);
      }
    }

    // Only the earliest queued waiter for a given sessionId may take a slot.
    // This keeps same-session handoffs strictly FIFO even when several turns
    // were queued behind one busy worker.
    const headWaiterBySession = new Map();
    for (const waiter of this.waiters) {
      if (waiter.sessionId && !headWaiterBySession.has(waiter.sessionId)) {
        headWaiterBySession.set(waiter.sessionId, waiter);
      }
    }

    let chosenIndex = -1;
    for (let i = 0; i < this.waiters.length; i += 1) {
      const waiter = this.waiters[i];
      if (!waiter.predicate(slot)) continue;
      if (waiter.sessionId) {
        if (headWaiterBySession.get(waiter.sessionId) !== waiter) continue;
        // Eligibility + ownership reservation must be one atomic check: no
        // waiter may take this slot while another busy slot owns the session.
        // Inspect ALL ownership maps so a conflict in any one blocks it.
        const ownerIds = new Set(
          [
            this.activeLeases.get(waiter.sessionId),
            this.sessionToWorker.get(waiter.sessionId),
            this.pendingSessions.get(waiter.sessionId),
          ].filter(Boolean)
        );
        let ownedByAnotherBusySlot = false;
        for (const ownerId of ownerIds) {
          if (ownerId === slot.id) continue;
          const ownerSlot = this.slots.get(ownerId);
          if (ownerSlot && ownerSlot.busy) {
            ownedByAnotherBusySlot = true;
            break;
          }
        }
        if (ownedByAnotherBusySlot) continue;
      }
      chosenIndex = i;
      break;
    }

    let otherBusySlots = 0;
    for (const s of this.slots.values()) {
      if (s.id !== slot.id && s.busy) otherBusySlots += 1;
    }

    if (otherBusySlots >= this.maxConcurrency) {
      // Concurrency cap was lowered while slots were busy: do NOT hand off this
      // slot to a waiter while other busy workers already saturate the new cap.
      slot.busy = false;
      clearSlotLeases();
      if (typeof this.retireExcessIdleSlots === "function") {
        this.retireExcessIdleSlots();
      }
      return;
    }

    if (chosenIndex !== -1) {
      const [waiter] = this.waiters.splice(chosenIndex, 1);
      // Atomically retire this slot's old leases and install the waiter's
      // lease before its continuation can run.
      clearSlotLeases();
      slot.busy = true;
      if (waiter.sessionId) {
        slot.activeSessionId = waiter.sessionId;
        this.activeLeases.set(waiter.sessionId, slot.id);
        slot.activeSessionIds.add(waiter.sessionId);
        const boundHere =
          slot.boundSessions.has(waiter.sessionId) ||
          this.sessionToWorker.get(waiter.sessionId) === slot.id;
        if (boundHere) {
          slot.boundSessions.add(waiter.sessionId);
          this.sessionToWorker.set(waiter.sessionId, slot.id);
          this.pendingSessions.delete(waiter.sessionId);
        } else {
          // The slot may have had its boundSessions cleared by a worker exit.
          // Drop any stale other-slot binding and reserve this session here
          // before the waiter resumes.
          if (
            this.sessionToWorker.has(waiter.sessionId) &&
            this.sessionToWorker.get(waiter.sessionId) !== slot.id
          ) {
            this.sessionToWorker.delete(waiter.sessionId);
          }
          this.pendingSessions.set(waiter.sessionId, slot.id);
        }
      }
      waiter.resolve(slot);
      return;
    }

    slot.busy = false;
    clearSlotLeases();
    if (leasedSessionId) {
      if (this.pendingSessions.get(leasedSessionId) === slot.id) {
        this.pendingSessions.delete(leasedSessionId);
      }
    }
  }

  reapIdleWorkers(now = Date.now()) {
    for (const [id, slot] of this.slots.entries()) {
      if (slot.busy) continue;
      const idleMs = now - slot.lastUsedAt;
      if (slot.boundSessions.size === 0) {
        if (this.slots.size <= 1) continue;
        if (idleMs >= this.idleTimeoutMs) {
          this.log(`[${id}] Reaping idle ${this.label} worker`);
          slot.client.dispose();
          this.slots.delete(id);
        }
      } else if (idleMs >= this.boundSessionIdleTimeoutMs) {
        this.log(
          `[${id}] Reaping stale bound ${this.label} worker (${slot.boundSessions.size} idle session(s))`
        );
        this.handleWorkerExit(id);
        slot.client.dispose();
        if (this.slots.size > 1) {
          this.slots.delete(id);
        }
      }
    }
  }

  async runPrompt(args, hooks = {}) {
    if (this.disposed) throw this.disposedPoolError();
    const requestedSessionId = args?.sessionId ? String(args.sessionId) : null;
    // Admission deadline: time spent waiting for a slot counts against the
    // caller's overall budget, so a turn that only reaches a worker after the
    // deadline must fail without ever launching the backend prompt.
    const queueStart = Date.now();
    const slot = await this.acquireSlot(
      requestedSessionId,
      hooks.signal,
      hooks.onProgress,
      hooks.deadlineAt
    );
    const queueWaitMs = Math.max(0, Date.now() - queueStart);
    if (this.disposed) {
      this.releaseSlot(slot);
      throw this.disposedPoolError();
    }
    const sessionConfirmed = Boolean(
      requestedSessionId &&
        slot.boundSessions.has(requestedSessionId) &&
        this.sessionToWorker.get(requestedSessionId) === slot.id
    );
    const bindSession = (sid) => {
      if (!sid) return;
      if (this.disposed || !this.slots.has(slot.id)) return;
      if (requestedSessionId && requestedSessionId !== sid) {
        this.pendingSessions.delete(requestedSessionId);
      }
      this.pendingSessions.delete(sid);
      slot.boundSessions.add(sid);
      this.sessionToWorker.set(sid, slot.id);
      // A session discovered mid-turn (no requestedSessionId) is leased for
      // the duration of the busy turn too.
      slot.activeSessionId = sid;
      this.activeLeases.set(sid, slot.id);
      slot.activeSessionIds.add(sid);
    };
    const invalidateSession = (sid) => {
      if (!sid) return;
      if (this.disposed || !this.slots.has(slot.id)) return;
      // Only backend bindings are invalidated. The independent active lease
      // survives until `releaseSlot` ends the turn, so a concurrent acquire
      // can never double-lease this session.
      slot.boundSessions.delete(sid);
      if (this.sessionToWorker.get(sid) === slot.id) {
        this.sessionToWorker.delete(sid);
      }
    };
    try {
      if (Number.isFinite(hooks.deadlineAt) && Date.now() >= hooks.deadlineAt) {
        // The `finally` below releases the slot; the backend prompt is never
        // launched for an already-expired admission deadline.
        const err = new Error(
          `${this.label} timed out while queued after ${queueWaitMs}ms`
        );
        err.timedOut = true;
        err.queueWaitMs = queueWaitMs;
        throw err;
      }
      // Admission succeeded: this is the last point before the backend prompt
      // starts, so callers capture any pre-execution state (e.g. a git
      // snapshot for scope auditing) here rather than before queueing, when a
      // queued turn would otherwise attribute another turn's edits to itself.
      if (typeof hooks.onBeforeExecute === "function") {
        await hooks.onBeforeExecute({ slot, queueWaitMs });
        if (this.disposed) {
          throw this.disposedPoolError();
        }
        if (hooks.signal?.aborted) {
          throw createAbortError("Job cancelled");
        }
      }
      // `onBeforeExecute` is pool-level admission plumbing; backends never see it.
      const { onBeforeExecute, ...backendHooks } = hooks;
      const res = await slot.client.runPrompt(args, {
        ...backendHooks,
        queueWaitMs,
        sessionConfirmed,
        onSessionBound: bindSession,
        onSessionInvalidated: invalidateSession,
      });
      if (res && typeof res === "object") {
        res.queueWaitMs = queueWaitMs;
      }
      if (res?.sessionId) {
        bindSession(res.sessionId);
      }
      return res;
    } finally {
      if (requestedSessionId && this.pendingSessions.get(requestedSessionId) === slot.id) {
        this.pendingSessions.delete(requestedSessionId);
      }
      this.releaseSlot(slot);
    }
  }

  async closeSession(sessionId) {
    if (this.disposed) throw this.disposedPoolError();
    if (!sessionId || typeof sessionId !== "string") {
      throw new Error("`sessionId` (string) is required.");
    }
    const workerId = this.sessionToWorker.get(sessionId);
    let slot = workerId ? this.slots.get(workerId) : null;
    if (!slot) {
      return {
        closed: false,
        sessionId,
        reason: `No active ${this.sessionOwnerLabel} worker holds this sessionId.`,
      };
    }
    try {
      if (slot.busy) {
        slot = await this.waitForSlot((s) => s.id === workerId, null, sessionId);
        // `releaseSlot` can hand us a slot in the same synchronous turn that
        // `dispose()` clears the pool. Re-check liveness before touching the
        // backend so a disposed pool never issues one last closeSession RPC.
        if (this.disposed || this.slots.get(slot.id) !== slot) {
          throw createAbortError(
            `${this.label} pool was disposed before closeSession could run`
          );
        }
      } else {
        slot.busy = true;
      }
      const res = await slot.client.closeSession(sessionId);
      slot.boundSessions.delete(sessionId);
      this.pendingSessions.delete(sessionId);
      if (this.sessionToWorker.get(sessionId) === slot.id) {
        this.sessionToWorker.delete(sessionId);
      }
      return res;
    } finally {
      this.releaseSlot(slot);
    }
  }

  getPoolStats() {
    let busyWorkers = 0;
    let runningWorkers = 0;
    for (const slot of this.slots.values()) {
      if (slot.busy) busyWorkers += 1;
      if (slot.client.isRunning()) runningWorkers += 1;
    }
    return {
      maxConcurrency: this.maxConcurrency,
      activeWorkers: this.slots.size,
      runningWorkers,
      busyWorkers,
      queuedWaiters: this.waiters.length,
      boundSessions: this.sessionToWorker.size,
    };
  }

  async ensurePrimaryHandshake() {
    if (this.disposed) throw this.disposedPoolError();
    let slot = this.slots.values().next().value;
    if (!slot) slot = this.createSlot();
    return slot.client.ensureStarted();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    clearInterval(this.reaper);
    const err = this.disposedPoolError();
    const waiters = this.waiters.splice(0);
    for (const waiter of waiters) {
      try {
        waiter.reject(err);
      } catch {}
    }
    this.pendingSessions.clear();
    this.activeLeases.clear();
    const slots = Array.from(this.slots.values());
    this.slots.clear();
    this.sessionToWorker.clear();
    for (const slot of slots) {
      slot.busy = false;
      slot.activeSessionId = null;
      slot.boundSessions.clear();
      if (slot.activeSessionIds) slot.activeSessionIds.clear();
      slot.client.dispose();
    }
  }
}
