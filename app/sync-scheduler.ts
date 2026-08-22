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
  #running: Promise<void> | null = null;
  #rerunRequested = false;

  constructor(options: SchedulerOptions) {
    this.#profileId = options.profileId;
    this.#ownerId = options.ownerId ?? crypto.randomUUID();
    this.#leaseMs = options.leaseMs ?? 60_000;
    this.#now = options.now ?? Date.now;
    this.#runPass = options.runPass;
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
          const renewed = await renewDrainLease(lease, this.#leaseMs, this.#now());
          if (!renewed) return;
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
        if (pending || this.#rerunRequested) {
          this.#rerunRequested = true;
          continue;
        }
        throw error;
      }
    }
  }
}
