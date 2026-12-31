import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import {
  checkGeneratedMedia,
  CONTENT_BLOCKED,
  PHOTO_BLOCKED,
  PROMPT_BLOCKED,
  SAFETY_CHECK_FAILED,
  screenUserInput,
} from '@/modules/content-safety/nsfw';

const configs = { seeapi_api_key: 'test-key' };
const realFetch = globalThis.fetch;
type Call = { method: string; url: string; key?: string; body?: any };
let calls: Call[] = [];

function stub(reply: (call: Call) => { status?: number; body?: unknown }) {
  calls = [];
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const call = {
      method: init.method ?? 'GET',
      url: String(url),
      key: init.headers?.['Idempotency-Key'],
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const { status = 200, body = {} } = reply(call);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

const done = (data: object) => ({
  body: { id: 't1', status: 'succeeded', result: { type: 'json', data } },
});
const clean = done({ flagged: false, categories: {} });
const video = { kind: 'video' as const, url: 'https://x.test/v.mp4', key: 'k' };

test('screening is skipped without a key or when switched off', async () => {
  stub(() => clean);
  assert.equal(await screenUserInput({ text: 'hi' }, {}, {}), null);
  const off = { ...configs, nsfw_screening_enabled: 'false' };
  assert.equal(await screenUserInput({ text: 'hi' }, off, {}), null);
  assert.equal((await checkGeneratedMedia(video, off, {})).verdict, 'passed');
  assert.equal(calls.length, 0);
});

test('prompt and photos are checked with the documented request', async () => {
  stub(() => clean);
  const photos = ['data:image/jpeg;base64,AA', 'data:image/jpeg;base64,BB'];
  assert.equal(
    await screenUserInput({ text: ' hi ', photos }, configs, {}),
    null
  );
  assert.deepEqual(
    calls.map((c) => c.body.model),
    ['text-nsfw-filter', 'nsfw-filter-2', 'nsfw-filter-2']
  );
  assert.equal(calls[0].body.input.text, 'hi');
  assert.equal(calls[1].body.input.image_url, photos[0]);
  assert.ok(calls.every((c) => c.key && c.body.provider === 'seeapi'));
});

test('flagged prompts and photos are refused', async () => {
  stub(() =>
    done({ flagged: true, categories: { sexual_explicit: { flagged: true } } })
  );
  assert.equal(
    await screenUserInput({ text: 'x' }, configs, {}),
    PROMPT_BLOCKED
  );
  stub(() => done({ flagged: true, categories: { nsfw: ['nudity'] } }));
  assert.equal(
    await screenUserInput({ photos: ['https://x.test/a.jpg'] }, configs, {}),
    PHOTO_BLOCKED
  );
});

test('input that cannot be checked is refused, not waved through', async () => {
  for (const reply of [
    { status: 503 },
    { status: 402 },
    { body: { id: 't1', status: 'succeeded', result: null } },
    { body: { id: 't1', status: 'failed', error: { code: 'bad' } } },
  ]) {
    stub(() => reply);
    assert.equal(
      await screenUserInput({ text: 'x' }, configs, {}),
      SAFETY_CHECK_FAILED
    );
  }
});

test('a video check is submitted once, then resumed by id', async () => {
  stub(() => ({ body: { id: 'v1', status: 'processing', result: null } }));
  const first = await checkGeneratedMedia(video, configs, {});
  assert.equal(first.verdict, 'pending');
  assert.equal(first.state.id, 'v1');
  assert.equal(calls[0].key, 'k-video-0');

  stub(() =>
    done({ flagged: false, output: { sampling_complete: true, frames: [] } })
  );
  const next = await checkGeneratedMedia(
    { ...video, state: first.state },
    configs,
    {}
  );
  assert.equal(next.verdict, 'passed');
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url}`),
    ['GET https://api.seeapi.com/v1/inferences/v1']
  );
});

test('flagged and policy-blocked videos are blocked', async () => {
  stub(() =>
    done({ flagged: true, output: null, reason: 'content_policy_blocked' })
  );
  assert.equal(
    (await checkGeneratedMedia(video, configs, {})).verdict,
    'blocked'
  );
  assert.equal(CONTENT_BLOCKED, 'CONTENT_BLOCKED');
});

test('partial sampling restarts and then gives up', async () => {
  stub(() => done({ flagged: false, output: { sampling_complete: false } }));
  let state;
  const verdicts = [];
  for (let i = 0; i < 3; i++) {
    const res = await checkGeneratedMedia({ ...video, state }, configs, {});
    state = res.state;
    verdicts.push(res.verdict);
  }
  assert.deepEqual(verdicts, ['pending', 'pending', 'unavailable']);
  assert.deepEqual(
    calls.map((c) => c.key),
    ['k-video-0', 'k-video-1', 'k-video-2']
  );
});

test('an outage keeps the same check, then times out', async () => {
  stub(() => ({ status: 503 }));
  const { verdict, state } = await checkGeneratedMedia(video, configs, {});
  assert.equal(verdict, 'pending');
  assert.equal(state.attempt, 0);
  const late = { ...state, since: Date.now() - 16 * 60 * 1000 };
  assert.equal(
    (await checkGeneratedMedia({ ...video, state: late }, configs, {})).verdict,
    'unavailable'
  );
});

test('a video never inherits the verdict of the scene check', async () => {
  stub(() => ({ body: { id: 'v2', status: 'queued', result: null } }));
  const state = { kind: 'image' as const, attempt: 0, since: 1, id: 'img' };
  const res = await checkGeneratedMedia({ ...video, state }, configs, {});
  assert.equal(res.verdict, 'pending');
  assert.equal(calls[0].method, 'POST');
});

// Cloudflare Workers rejects this option before sending, which silently broke
// every SeeAPI check in production while Node-based tests kept passing.
test("no server request uses redirect: 'error'", async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const files = (await readdir('src', { recursive: true })).filter((file) =>
    /\.tsx?$/.test(file)
  );
  assert.ok(files.length > 50);
  for (const file of files) {
    assert.doesNotMatch(
      await readFile(`src/${file}`, 'utf8'),
      /redirect:\s*['"]error['"],/,
      file
    );
  }
});
