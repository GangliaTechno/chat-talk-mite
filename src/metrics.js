'use strict';
const { createHistogram } = require('node:perf_hooks');

/**
 * Lightweight in-process metrics (no HTTP exposure). Used by the load-test
 * harness to separate server processing time from end-to-end delivery.
 */
class Metrics {
  constructor() {
    this.reset();
  }

  reset() {
    this.processing = createHistogram(); // message:send handler: validate + persist + ack + broadcast
    this.dbWrite = createHistogram(); // SQLite insert only
    this.counters = {
      messages: 0, broadcasts: 0, duplicates: 0, rejected: 0, serverErrors: 0, dbErrors: 0,
      presenceBroadcasts: 0, typingRelayed: 0, typingDropped: 0,
      uploads: 0, uploadsQueued: 0, uploadsRejectedBusy: 0,
    };
  }

  static start() {
    return process.hrtime.bigint();
  }

  record(hist, start) {
    hist.record(Math.max(1, Number(process.hrtime.bigint() - start)));
  }

  error(err) {
    this.counters.serverErrors++;
    if (/SQLITE|database|locked|busy/i.test(String(err && (err.code || err.message)))) this.counters.dbErrors++;
  }

  snapshot() {
    const h = (x) => (x.count === 0 ? { n: 0 } : {
      n: x.count,
      p50: +(x.percentile(50) / 1e6).toFixed(3),
      p95: +(x.percentile(95) / 1e6).toFixed(3),
      p99: +(x.percentile(99) / 1e6).toFixed(3),
      max: +(x.max / 1e6).toFixed(3),
    });
    return { processing: h(this.processing), dbWrite: h(this.dbWrite), counters: { ...this.counters } };
  }
}

module.exports = { Metrics };
