// Per-address budgets, in this process's memory: the relay keeps nothing
// anywhere else, and a restart that resets them also forgets every session
// they protect. Fixed windows, like the hub's memory limiter.
import type { IncomingMessage } from "node:http";
import { rateLimitAddressKey } from "../../../packages/db/src/rate-limit-key";

type Bucket = { spent: number; resetAt: number };

export class Budgets {
  private readonly buckets = new Map<string, Bucket>();
  private operations = 0;

  /**
   * Spends `amount` of the budget `key` has in a window: true when it fits.
   * A refused spend costs nothing, so one big file refused leaves room for a
   * small one.
   */
  spend(key: string, amount: number, limit: number, windowMs: number, now: number): { allowed: boolean; resetAt: number } {
    if (++this.operations >= 1000) {
      this.operations = 0;
      for (const [name, bucket] of this.buckets) if (bucket.resetAt <= now) this.buckets.delete(name);
    }
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { spent: 0, resetAt: now + windowMs };
      this.buckets.set(key, bucket);
    }
    if (bucket.spent + amount > limit) return { allowed: false, resetAt: bucket.resetAt };
    bucket.spent += amount;
    return { allowed: true, resetAt: bucket.resetAt };
  }

  /** Whether `key` has anything left of `limit`, spending nothing. */
  left(key: string, limit: number, now: number): { allowed: boolean; resetAt: number } {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) return { allowed: true, resetAt: now };
    return { allowed: bucket.spent < limit, resetAt: bucket.resetAt };
  }

  /** Gives back what a spend took, for a file that never came in. */
  refund(key: string, amount: number) {
    const bucket = this.buckets.get(key);
    if (bucket) bucket.spent = Math.max(0, bucket.spent - amount);
  }

  get size() {
    return this.buckets.size;
  }
}

/**
 * The client's address, as cloud/docs/deployment.md has nginx say it: the
 * entry `trustedProxyCount` from the right of X-Forwarded-For, else the
 * socket's own address. IPv6 is counted by its /64 (rateLimitAddressKey).
 */
export function clientKey(req: IncomingMessage, trustedProxyCount: number): string {
  if (trustedProxyCount > 0) {
    const header = req.headers["x-forwarded-for"];
    const chain = (Array.isArray(header) ? header.join(",") : (header ?? ""))
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);
    const address = chain[Math.max(0, chain.length - trustedProxyCount)];
    if (address) return rateLimitAddressKey(address);
  }
  return rateLimitAddressKey(req.socket.remoteAddress || "local");
}
