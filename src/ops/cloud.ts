import { createHash } from 'node:crypto';
import { createReadStream, openAsBlob } from 'node:fs';

/** Only the VM's attached identity is used. Do not log tokens or request bodies. */
export async function publish(archive?: string, request: typeof fetch = fetch) {
  async function metadata(path: string) {
    const response = await request('http://metadata.google.internal/computeMetadata/v1/' + path, {
      headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error('Metadata HTTP ' + response.status);
    return response;
  }
  const project = (await (await metadata('project/project-id')).text()).trim();
  const { access_token } = await (await metadata('instance/service-accounts/default/token')).json() as { access_token: string };
  const headers = new Headers({ Authorization: 'Bearer ' + access_token });
  let url: string;
  let body: Blob | string;
  if (archive) {
    const hash = createHash('md5');
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    headers.set('Content-MD5', hash.digest('base64'));
    body = await openAsBlob(archive, { type: 'application/gzip' });
    headers.set('x-goog-if-generation-match', '0');
    const name = new Date().toISOString().replaceAll(':', '-');
    url = `https://storage.googleapis.com/${project}-sinobridge/daily/${name}.tar.gz`;
  } else {
    headers.set('Content-Type', 'application/json');
    url = `https://monitoring.googleapis.com/v3/projects/${project}/timeSeries`;
    body = JSON.stringify({ timeSeries: [{
      metric: { type: 'custom.googleapis.com/sinobridge/healthy' },
      resource: { type: 'global', labels: { project_id: project } },
      points: [{ interval: { endTime: new Date().toISOString() }, value: { int64Value: '1' } }],
    }] });
  }
  const result = await request(url, {
    method: archive ? 'PUT' : 'POST', headers, body, redirect: 'error', signal: archive ? undefined : AbortSignal.timeout(15_000),
  });
  if (!result.ok) throw new Error('Cloud HTTP ' + result.status);
}

if (import.meta.main) await publish(process.argv[2]);
