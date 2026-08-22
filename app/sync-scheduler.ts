import {
  abandonDrainLease,
  finishDrainPass,
  renewDrainLease,
  requestDrainLease,
} from "./local-store.ts";
import type { DrainLease } from "./local-store.ts";

export type DrainPassContext = {
  lease: DrainLease;
  /** Renews the durable lease and fences a stale owner after takeover. */
  renew(): Promise<boolean>;
};

type SchedulerOptions = {
  profileId: string;
  runPass(context: DrainPassContext): Promise<void>;
  ownerId?: string;
  leaseMs?: number;
  now?: () => number;
  /** Finite guard for requests continually arriving during a failing drain. */
  maxPasses?: number;
  retryDelayMs?: (failedPasses: number) => number;
  sleep?: (delayMs: number) => Promise<void>;
};

/**
 * A deliberately small drain state machine.
 *
 * idle -> acquiring -> draining -> (rerun | idle)
 *                       | error -> idle
 *
 * Local requests set `rerunRequested`. Requests from another tab set the same
 * pending bit in the durable lease record. Completing a pass consumes that bit
 * atomically, so a request cannot land between "last check" and lease release.
 */
export class SyncDrainScheduler {
  readonly #profileId: string;
  readonly #ownerId: string;
  readonly #leaseMs: number;
  readonly #now: () => number;
  readonly #runPass: SchedulerOptions["runPass"];
  readonly #maxPasses: number;
  readonly #retryDelayMs: (failedPasses: number) => number;
  readonly #sleep: (delayMs: number) => Promise<void>;
  #running: Promise<void> | null = null;
  #rerunRequested = false;

  constructor(options: SchedulerOptions) {
    this.#profileId = options.profileId;
    this.#ownerId = options.ownerId ?? crypto.randomUUID();
    this.#leaseMs = options.leaseMs ?? 60_000;
    this.#now = options.now ?? Date.now;
    this.#runPass = options.runPass;
    this.#maxPasses = options.maxPasses ?? 8;
    if (!Number.isSafeInteger(this.#maxPasses) || this.#maxPasses < 1) {
      throw new Error("maxPasses debe ser un entero positivo");
    }
    this.#retryDelayMs = options.retryDelayMs ?? ((failedPasses) => Math.min(250 * (2 ** (failedPasses - 1)), 4_000));
    this.#sleep = options.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  }

  request(): Promise<void> {
    this.#rerunRequested = true;
    if (this.#running) return this.#running;

    const running = this.#run().finally(() => {
      this.#running = null;
      // No event can interleave between this check and clearing #running. If a
      // request arrived at an await above, the loop consumed it.
      if (this.#rerunRequested) void this.request();
    });
    this.#running = running;
    return running;
  }

  async #run(): Promise<void> {
    let passes = 0;
    while (this.#rerunRequested) {
      this.#rerunRequested = false;
      const lease = await requestDrainLease(
        this.#profileId,
        this.#ownerId,
        this.#leaseMs,
        this.#now(),
      );
      // requestDrainLease durably marks the current owner's pass pending when
      // another tab owns the live lease.
      if (!lease) return;

      try {
        let durableRerun = false;
        do {
          durableRerun = false;
          if (passes >= this.#maxPasses) {
            await abandonDrainLease(lease);
            this.#rerunRequested = false;
            throw new Error(`La sincronización alcanzó el límite finito de ${this.#maxPasses} pasadas`);
          }
          const renewed = await renewDrainLease(lease, this.#leaseMs, this.#now());
          if (!renewed) return;
          passes += 1;
          await this.#runPass({
            lease,
            renew: () => renewDrainLease(lease, this.#leaseMs, this.#now()),
          });
          const completion = await finishDrainPass(lease, this.#leaseMs, this.#now());
          if (completion === "lost") return;
          durableRerun = completion === "rerun";
          // One extra pass satisfies both the durable enqueue bit and a local
          // request that arrived during the same pass.
          if (durableRerun) this.#rerunRequested = false;
        } while (durableRerun);
      } catch (error) {
        const pending = await abandonDrainLease(lease);
        if ((pending || this.#rerunRequested) && passes < this.#maxPasses) {
          this.#rerunRequested = true;
          const delayMs = this.#retryDelayMs(passes);
          if (!Number.isFinite(delayMs) || delayMs < 0) {
            this.#rerunRequested = false;
            throw new Error("El backoff de sincronización debe ser finito y no negativo");
          }
          await this.#sleep(delayMs);
          continue;
        }
        // Prevent finally() from silently starting an unbounded continuation.
        this.#rerunRequested = false;
        throw error;
      }
    }
  }
}
