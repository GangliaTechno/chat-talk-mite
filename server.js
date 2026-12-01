'use strict';
const os = require('node:os');
require('express'); // framework marker for Vercel Express entrypoint detection
const { createChatServer } = require('./src/app');

async function main() {
  const chat = createChatServer();
  const { port } = await chat.listen();
  const { host } = chat.config;
  const lan = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) lan.push(`http://${a.address}:${port}`);
  }
  console.log('\n  Chat demo is running (unauthenticated — trusted networks only)\n');
  console.log(`  Local:    http://localhost:${port}`);
  if (host === '0.0.0.0' || host === '::') {
    for (const url of lan) console.log(`  Network:  ${url}`);
    if (!lan.length) console.log('  Network:  no LAN interface found');
  } else {
    console.log(`  Network:  disabled (bound to ${host}). Start with HOST=0.0.0.0 (or "npm run lan") to share on Wi-Fi.`);
  }
  console.log(`  Data:     ${chat.config.dataDir}  (${chat.store.count()} messages stored)\n`);

  let stopping = false;
  const stop = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`\n${signal} received, shutting down…`);
    const force = setTimeout(() => process.exit(1), 5000);
    force.unref();
    await chat.close();
    process.exit(0);
  };
  process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err && err.message));
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
}

if (process.env.VERCEL) {
  module.exports = createChatServer().server;
} else if (require.main === module) {
  main().catch((err) => {
    console.error(err.code === 'EADDRINUSE' ? `Port already in use: ${err.message}` : err);
    process.exit(1);
  });
}
