import { resolve6 } from 'node:dns/promises';
import { connect } from 'node:tls';

// TLS only. No WhatsApp login, Gemini requests, API keys or message payloads.
const hosts = [
  'web.whatsapp.com', 'mmg.whatsapp.net', 'generativelanguage.googleapis.com',
  'storage.googleapis.com', 'monitoring.googleapis.com', 'registry.npmjs.org',
  'nodejs.org', 'deb.debian.org', 'security.debian.org', 'packages.cloud.google.com',
  ...process.argv.slice(2),
];

await Promise.all(hosts.map(async host => {
  try {
    const addresses = await resolve6(host);
    await new Promise<void>((resolve, reject) => {
      const socket = connect({ host: addresses[0]!, port: 443, servername: host, timeout: 10_000 }, () => {
        socket.end();
        resolve();
      });
      socket.on('timeout', () => socket.destroy(new Error('timeout')));
      socket.on('error', reject);
    });
    console.log(JSON.stringify({ host, aaaa: addresses.length, tls6: true }));
  } catch (error) {
    console.error(JSON.stringify({ host, tls6: false, error: (error as NodeJS.ErrnoException).code ?? 'timeout' }));
    process.exitCode = 1;
  }
}));
