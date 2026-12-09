import type { WAMessage } from 'baileys';
import type { Clock } from '../app/ports.ts';
import { systemClock } from '../app/ports.ts';

interface CacheEntry {
  msg: WAMessage;
  expiresAt: number;
}

/**
 * Bounded, TTL-evicted in-memory cache of raw Baileys messages awaiting media download
 * or quoted-reply context. Keeps zero audio files on disk.
 */
export class InMemoryMediaCache {
  private readonly map = new Map<string, CacheEntry>();
  private readonly maxItems: number;
  private readonly ttlMs: number;
  private readonly clock: Clock;

  constructor(opts: { maxItems: number; ttlMs: number; clock?: Clock }) {
    this.maxItems = opts.maxItems;
    this.ttlMs = opts.ttlMs;
    this.clock = opts.clock ?? systemClock;
  }

  put(ref: string, msg: WAMessage): void {
    const now = this.clock.now();
    this.prune(now);
    if (this.map.has(ref)) this.map.delete(ref);
    while (this.map.size >= this.maxItems) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    this.map.set(ref, { msg, expiresAt: now + this.ttlMs });
  }

  get(ref: string): WAMessage | null {
    const entry = this.map.get(ref);
    if (!entry) return null;
    if (entry.expiresAt <= this.clock.now()) {
      this.map.delete(ref);
      return null;
    }
    return entry.msg;
  }

  take(ref: string): WAMessage | null {
    const msg = this.get(ref);
    if (msg) this.map.delete(ref);
    return msg;
  }

  delete(ref: string): void {
    this.map.delete(ref);
  }

  size(): number {
    this.prune(this.clock.now());
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  private prune(now: number): void {
    for (const [k, v] of this.map) {
      if (v.expiresAt <= now) this.map.delete(k);
    }
  }
}
