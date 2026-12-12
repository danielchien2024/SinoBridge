import { setDefaultResultOrder } from 'node:dns';
import { connect } from 'node:tls';

// TLS only. No WhatsApp login, Gemini requests, API keys or message payloads.
setDefaultResultOrder('ipv6first');
const ipv6Only = process.argv.includes('--ipv6-only');
const hosts = [
  'web.whatsapp.com', 'mmg.whatsapp.net', 'generativelanguage.googleapis.com',
  'storage.googleapis.com', 'monitoring.googleapis.com', 'registry.npmjs.org',
  'nodejs.org', 'deb.debian.org', 'security.debian.org', 'packages.cloud.google.com',
  ...process.argv.slice(2).filter(arg => arg !== '--ipv6-only'),
];

await Promise.all(hosts.map(async host => {
  try {
    const options = { host, servername: host, port: 443, family: ipv6Only ? 6 : 0, timeout: 10_000 };
    const family = await new Promise<string | undefined>((resolve, reject) => {
      const socket = connect(options, () => {
        resolve(socket.remoteFamily);
        socket.end();
      });
      socket.on('timeout', () => socket.destroy(new Error('timeout')));
      socket.on('error', reject);
    });
    console.log(JSON.stringify({ host, family, tls: true }));
  } catch (error) {
    console.error(JSON.stringify({ host, tls: false, error: (error as NodeJS.ErrnoException).code ?? 'timeout' }));
    process.exitCode = 1;
  }
}));
