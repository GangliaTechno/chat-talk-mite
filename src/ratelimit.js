'use strict';

/**
 * In-memory token-bucket limiter keyed by an arbitrary string (IP, socket id).
 * No timers: buckets refill lazily when touched; idle full buckets are pruned.
 */
class RateLimiter {
  constructor({ capacity, perSec }) {
    this.capacity = capacity;
    this.perSec = perSec;
    this.buckets = new Map();
  }

  take(key, cost = 1) {
    const now = Date.now();
    let b = this.buckets.get(key);
    if (!b) {
      b = { tokens: this.capacity, at: now };
      this.buckets.set(key, b);
    } else {
      b.tokens = Math.min(this.capacity, b.tokens + ((now - b.at) / 1000) * this.perSec);
      b.at = now;
    }
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    if (this.buckets.size > 10000) this.prune(now);
    return true;
  }

  prune(now = Date.now()) {
    for (const [key, b] of this.buckets) {
      if (b.tokens + ((now - b.at) / 1000) * this.perSec >= this.capacity) this.buckets.delete(key);
    }
  }

  delete(key) {
    this.buckets.delete(key);
  }
}

module.exports = { RateLimiter };
