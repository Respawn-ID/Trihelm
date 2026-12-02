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
export function normalizeConcurrency(
  raw,
  { defaultValue = 3, min = 1, max = 6, strict = false } = {}
) {
  if (raw === undefined || raw === null || raw === "") {
    return defaultValue;
  }

  if (strict === true) {
    let parsed = null;
    if (typeof raw === "number") {
      parsed = raw;
    } else if (typeof raw === "string" && /^(?:0|[1-9]\d*)$/.test(raw)) {
      parsed = Number(raw);
    }
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(
        `must be an integer from ${min} to ${max} (received: ${JSON.stringify(raw)})`
      );
    }
    return parsed;
  }

  const numeric = Number(raw);
  const base =
    Number.isFinite(numeric) && numeric > 0 ? numeric : defaultValue;
  const integer = Math.trunc(base);
  return Math.min(Math.max(integer, min), max);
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
      lastUsedAt: Date.now(),
      boundSessions: new Set(),
    };
    this.slots.set(id, slot);
    return slot;
  }

  handleWorkerExit(workerId) {
    const slot = this.slots.get(workerId);
    if (!slot) return;
    for (const sid of slot.boundSessions) {
      if (this.sessionToWorker.get(sid) === workerId) {
        this.sessionToWorker.delete(sid);
      }
    }
    for (const [sid, ownerId] of this.pendingSessions.entries()) {
      if (ownerId === workerId) this.pendingSessions.delete(sid);
    }
    slot.boundSessions.clear();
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

  async acquireSlot(sessionId, signal, onProgress) {
    if (this.disposed) throw this.disposedPoolError();
    if (signal?.aborted) {
      throw createAbortError("Job cancelled");
    }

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
        sessionId
      );
      if (this.disposed) throw this.disposedPoolError();
      return waited;
    };

    // Session affinity: route follow-up turns to the worker that owns the sessionId.
    if (sessionId && this.sessionToWorker.has(sessionId)) {
      const targetId = this.sessionToWorker.get(sessionId);
      const target = this.slots.get(targetId);
      if (target) {
        if (!target.busy) {
          target.busy = true;
          return target;
        }
        return waitOnSlot(target);
      }
      this.sessionToWorker.delete(sessionId);
    }

    // An unbound persisted session is reserved on its first worker immediately,
    // before the backend resume returns. A second concurrent request must queue
    // on that worker rather than spawning a competing resume on worker 2.
    if (sessionId && this.pendingSessions.has(sessionId)) {
      const targetId = this.pendingSessions.get(sessionId);
      const target = this.slots.get(targetId);
      if (target) {
        if (!target.busy) {
          target.busy = true;
          return target;
        }
        return waitOnSlot(target);
      }
      this.pendingSessions.delete(sessionId);
    }

    const reserve = (slot) => {
      slot.busy = true;
      if (sessionId) this.pendingSessions.set(sessionId, slot.id);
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
    const slot = await this.waitForSlot(() => true, signal, sessionId);
    if (this.disposed) {
      this.releaseSlot(slot);
      throw this.disposedPoolError();
    }
    if (sessionId) {
      const owner =
        this.sessionToWorker.get(sessionId) || this.pendingSessions.get(sessionId);
      if (owner && owner !== slot.id) {
        // Another same-session waiter won a different slot in the same tick.
        // Give this slot back and queue on the owner instead.
        this.releaseSlot(slot);
        return this.acquireSlot(sessionId, signal, onProgress);
      }
      this.pendingSessions.set(sessionId, slot.id);
    }
    return slot;
  }

  waitForSlot(predicate, signal, sessionId = null) {
    return new Promise((resolve, reject) => {
      if (this.disposed) {
        reject(this.disposedPoolError());
        return;
      }
      if (signal?.aborted) {
        reject(createAbortError("Job cancelled"));
        return;
      }
      const detach = () => {
        if (signal) signal.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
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
    });
  }

  releaseSlot(slot) {
    if (!slot) return;
    slot.lastUsedAt = Date.now();
    if (this.disposed || !this.slots.has(slot.id)) {
      slot.busy = false;
      return;
    }
    const idx = this.waiters.findIndex((w) => w.predicate(slot));
    if (idx !== -1) {
      const [waiter] = this.waiters.splice(idx, 1);
      if (waiter.sessionId) {
        // Atomically restore ownership before the waiter resumes. Worker exit
        // may have cleared sessionToWorker in the meantime; without this a
        // third concurrent acquireSlot(sessionId) could bind a second worker.
        if (slot.boundSessions.has(waiter.sessionId)) {
          this.sessionToWorker.set(waiter.sessionId, slot.id);
          this.pendingSessions.delete(waiter.sessionId);
        } else {
          this.pendingSessions.set(waiter.sessionId, slot.id);
        }
      }
      waiter.resolve(slot);
      return;
    }
    slot.busy = false;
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
    const slot = await this.acquireSlot(
      requestedSessionId,
      hooks.signal,
      hooks.onProgress
    );
    if (this.disposed) throw this.disposedPoolError();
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
    };
    const invalidateSession = (sid) => {
      if (!sid) return;
      if (this.disposed || !this.slots.has(slot.id)) return;
      slot.boundSessions.delete(sid);
      this.pendingSessions.delete(sid);
      if (this.sessionToWorker.get(sid) === slot.id) {
        this.sessionToWorker.delete(sid);
      }
    };
    try {
      const res = await slot.client.runPrompt(args, {
        ...hooks,
        sessionConfirmed,
        onSessionBound: bindSession,
        onSessionInvalidated: invalidateSession,
      });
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
    if (!slot.busy) {
      slot.busy = true;
    } else {
      slot = await this.waitForSlot((s) => s.id === workerId, null, sessionId);
    }
    try {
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
    const slots = Array.from(this.slots.values());
    this.slots.clear();
    this.sessionToWorker.clear();
    for (const slot of slots) {
      slot.busy = false;
      slot.boundSessions.clear();
      slot.client.dispose();
    }
  }
}
