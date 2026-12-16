import { it, expect, vi } from 'vitest';
import { webhook } from '../src/github/webhook';
import { MemoryService } from '../src/memory/service';
import { Objects, Versions, ID } from './fakes';
import { makeContext } from '../src/memory/parser';
const config = { owner: 'owner', repo: 'memory', branch: 'main', secret: 'webhook-test-secret' };
async function request(payload: unknown, valid = true) {
  const body = JSON.stringify(payload), encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(config.secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const signature = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(body)))]
    .map(b => b.toString(16).padStart(2, '0')).join('');
  return new Request('https://memory.test/webhooks/github', {
    method: 'POST', body, headers: { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': 'sha256=' + (valid ? signature : '0'.repeat(64)) },
  });
}
it('rejects bad signatures and ignores other repositories/branches', async () => {
  const versions = new Versions(), service = new MemoryService(new Objects(), versions);
  const payload = { repository: { full_name: 'owner/memory' }, ref: 'refs/heads/main' };
  await expect(webhook(await request(payload, false), service, config)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  for (const p of [{ ...payload, ref: 'refs/heads/other' }, { ...payload, repository: { full_name: 'other/repo' } }]) {
    expect(await (await webhook(await request(p), service, config)).json()).toMatchObject({ status: 'ignored' });
  }
  expect(versions.reads).toBe(0);
});
it('old and duplicate pushes publish current HEAD without making commits', async () => {
  const versions = new Versions(), objects = new Objects(), service = new MemoryService(objects, versions);
  versions.state.files['works/infra/network/CONTEXT.md'] = {
    content: makeContext({ id: ID, path: 'works/infra/network', title: 'Latest', aliases: [], tags: [], status: 'active' }, ''), revision: 'latest',
  };
  const push = async () => webhook(await request({ repository: { full_name: 'owner/memory' }, ref: 'refs/heads/main', after: 'historical' }), service, config);
  expect(await (await push()).json()).toMatchObject({ status: 'reconciled' });
  const before = structuredClone(objects.data), reads = versions.reads;
  const put = vi.spyOn(objects, 'put'), cas = vi.spyOn(objects, 'compareAndSwap');
  expect(await (await push()).json()).toMatchObject({ status: 'up_to_date' });
  expect(versions.reads).toBe(reads); expect(objects.data).toEqual(before);
  expect(put).not.toHaveBeenCalled(); expect(cas).not.toHaveBeenCalled();
  expect((await service.listMemories()).topics[0].title).toBe('Latest');
  expect(versions.commits).toBe(0);
  expect(await objects.get('_current.json')).not.toBeNull();
});
it('acknowledges a valid push with 202 and reconciles in the deferred task', async () => {
  const versions = new Versions(), objects = new Objects(), service = new MemoryService(objects, versions);
  const tasks: Promise<unknown>[] = [];
  const response = await webhook(await request({ repository: { full_name: 'owner/memory' }, ref: 'refs/heads/main' }),
    service, config, task => { tasks.push(task); });
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({ status: 'accepted' });
  expect(await tasks[0]).toMatchObject({ status: 'reconciled' });
  const ignored = await webhook(await request({ repository: { full_name: 'owner/memory' }, ref: 'refs/heads/other' }),
    service, config, task => { tasks.push(task); });
  expect(ignored.status).toBe(200); expect(tasks).toHaveLength(1);
});
