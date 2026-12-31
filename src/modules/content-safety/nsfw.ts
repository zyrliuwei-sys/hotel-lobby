/**
 * NSFW screening via SeeAPI at every step of a generation: the prompt or
 * styling note, uploaded photos, the generated still and the finished video.
 *
 * Off until `seeapi_api_key` is set in admin settings (or when
 * `nsfw_screening_enabled` is 'false'). Once on it is strict: anything that
 * can't be checked is held back, never waved through.
 *
 * @docs https://www.seeapi.com/docs/text-nsfw-filter/text-moderation/
 * @docs https://www.seeapi.com/docs/nsfw-filter-2/image-moderation/
 * @docs https://www.seeapi.com/docs/video-nsfw-filter/video-moderation/
 */

import { SEEAPI_DEFAULT_BASE_URL } from '@/config/seeapi';
import { getUuid } from '@/lib/hash';

export const PROMPT_BLOCKED = 'PROMPT_BLOCKED';
export const PHOTO_BLOCKED = 'PHOTO_BLOCKED';
export const CONTENT_BLOCKED = 'CONTENT_BLOCKED';
export const SAFETY_CHECK_FAILED = 'SAFETY_CHECK_FAILED';

type Configs = Record<string, string>;
/** Ids only — never put prompts, photos or media URLs in the logs. */
type Context = { userId?: string | null; taskId?: string };

const REQUEST_TIMEOUT_MS = 20_000;
/** How long a request waits for the verdict on a prompt or an upload. */
const INPUT_WAIT_MS = 30_000;
const POLL_MS = 1500;
/** Frames sampled across an 8–15 s clip (the API allows 8–32). */
const VIDEO_FRAMES = 16;

type Inference = {
  id?: string;
  status?: string;
  result?: {
    data?: {
      flagged?: boolean;
      // Text: a verdict per category. Images: labels per group.
      categories?: Record<string, string[] | { flagged?: boolean }>;
      output?: {
        sampling_complete?: boolean;
        frames?: { nsfw?: string[]; special?: string[] }[];
      } | null;
      reason?: string;
    };
  } | null;
  error?: { code?: string } | null;
};

class CheckError extends Error {
  constructor(
    message: string,
    /** This check can't produce a verdict any more: start a new one. */
    readonly restart = false
  ) {
    super(message);
  }
}

type Check = { model: string; endpoint: string; input: object };

const textCheck = (text: string): Check => ({
  model: 'text-nsfw-filter',
  endpoint: 'text-moderation',
  input: {
    text,
    threshold: 0.3,
    categories: ['sexual_explicit', 'sexual_suggestive', 'sexual_minors'],
  },
});

const imageCheck = (url: string): Check => ({
  model: 'nsfw-filter-2',
  endpoint: 'image-moderation',
  input: { image_url: url, threshold: 0.5, strict_special_care: true },
});

const videoCheck = (url: string): Check => ({
  model: 'video-nsfw-filter',
  endpoint: 'video-moderation',
  input: {
    video_url: url,
    num_frames: VIDEO_FRAMES,
    strict_special_care: true,
    return_frames: 'none',
  },
});

export function nsfwScreeningEnabled(configs: Configs) {
  return !!configs.seeapi_api_key && configs.nsfw_screening_enabled !== 'false';
}

async function call(configs: Configs, path: string, init?: RequestInit) {
  // Fixed host, redirects not followed: the key and visitors' content go nowhere else.
  const response = await fetch(`${SEEAPI_DEFAULT_BASE_URL}${path}`, {
    ...init,
    // Workers rejects 'error' before sending. A 3xx is not ok, so it still fails.
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${configs.seeapi_api_key}`,
      'Content-Type': 'application/json',
      ...init?.headers,
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new CheckError(
      `SeeAPI request failed: ${response.status}`,
      response.status === 404 || response.status === 409
    );
  }
  return (await response.json()) as Inference;
}

const isRunning = (task: Inference) =>
  task.status === 'processing' || task.status === 'queued';

/** Labels a finished check raised (empty = passed). Throws without a verdict. */
function verdictLabels(task: Inference, isVideo: boolean): string[] {
  const data = task.result?.data;
  if (task.status !== 'succeeded' || typeof data?.flagged !== 'boolean') {
    throw new CheckError(
      `check ended without a verdict: ${task.error?.code ?? task.status}`,
      true
    );
  }
  if (data.flagged) {
    const labels = [
      ...Object.entries(data.categories ?? {}).flatMap(([name, value]) =>
        Array.isArray(value) ? value : value?.flagged ? [name] : []
      ),
      ...(data.output?.frames ?? []).flatMap((frame) => [
        ...(frame.nsfw ?? []),
        ...(frame.special ?? []),
      ]),
    ];
    return labels.length ? [...new Set(labels)] : [data.reason ?? 'flagged'];
  }
  // A clean verdict on only part of the frames is not a clean video.
  if (isVideo && data.output?.sampling_complete !== true) {
    throw new CheckError('check covered only part of the video', true);
  }
  return [];
}

/** Submit (or resume by id) a check and wait up to `waitMs` for it to finish. */
async function runCheck(
  configs: Configs,
  check: Check,
  options: {
    key: string;
    id?: string;
    waitMs: number;
    onId?: (id: string) => void;
  }
) {
  const deadline = Date.now() + options.waitMs;
  const read = (id: string) =>
    call(configs, `/v1/inferences/${encodeURIComponent(id)}`);
  let task = options.id
    ? await read(options.id)
    : await call(configs, '/v1/inferences', {
        method: 'POST',
        headers: { 'Idempotency-Key': options.key },
        body: JSON.stringify({ ...check, provider: 'seeapi' }),
      });
  const id = options.id ?? task.id;
  if (!id) throw new CheckError('SeeAPI returned no task id', true);
  options.onId?.(id);
  while (isRunning(task) && Date.now() + POLL_MS <= deadline) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    task = await read(id);
  }
  return task;
}

/** Search the logs for "nsfw refused" to follow up by account. */
function logRefusal(what: string, labels: string[], context: Context) {
  console.warn(`[content-safety] nsfw refused: ${what}`, labels, context);
}

/**
 * Screen what a user submitted, before any credits are charged. Returns null
 * when everything passes (or screening is off), otherwise the error code.
 * Photos may be https URLs or JPEG/PNG data URLs.
 */
export async function screenUserInput(
  input: { text?: string; photos?: string[] },
  configs: Configs,
  context: Context
): Promise<
  | typeof PROMPT_BLOCKED
  | typeof PHOTO_BLOCKED
  | typeof SAFETY_CHECK_FAILED
  | null
> {
  if (!nsfwScreeningEnabled(configs)) return null;
  const text = input.text?.trim();
  const run = async (check: Check) => {
    const task = await runCheck(configs, check, {
      key: getUuid(),
      waitMs: INPUT_WAIT_MS,
    });
    if (isRunning(task)) throw new CheckError('check timed out');
    return verdictLabels(task, false);
  };

  const [textResult, ...photoResults] = await Promise.allSettled([
    text ? run(textCheck(text)) : Promise.resolve([]),
    ...(input.photos ?? []).map((photo) => run(imageCheck(photo))),
  ]);
  // A definite refusal wins over another check that couldn't finish.
  if (textResult.status === 'fulfilled' && textResult.value.length) {
    logRefusal('prompt', textResult.value, context);
    return PROMPT_BLOCKED;
  }
  const photoLabels = photoResults.flatMap((result) =>
    result.status === 'fulfilled' ? result.value : []
  );
  if (photoLabels.length) {
    logRefusal('photo', photoLabels, context);
    return PHOTO_BLOCKED;
  }
  const failed = [textResult, ...photoResults].find(
    (result) => result.status === 'rejected'
  );
  if (failed) {
    console.error(
      '[content-safety] input screening unavailable',
      (failed.reason as Error)?.message,
      context
    );
    return SAFETY_CHECK_FAILED;
  }
  return null;
}

/** Progress of a generated file's check, stored with its task between polls. */
export type MediaCheckState = {
  kind: 'image' | 'video';
  attempt: number;
  since: number;
  id?: string;
};

export type MediaVerdict = 'pending' | 'passed' | 'blocked' | 'unavailable';

const MEDIA_MAX_ATTEMPTS = 3;
const MEDIA_TIMEOUT_MS = 15 * 60 * 1000;
const MEDIA_WAIT_MS = { image: 4000, video: 0 };

/**
 * Advance the check of a generated still or video by one poll.
 *
 * `pending`: store `state` and ask again on the next poll. `unavailable`: no
 * verdict for too long — treat it as a failed generation. Safe to call
 * concurrently: the idempotency key makes parallel polls share one check.
 */
export async function checkGeneratedMedia(
  params: {
    kind: MediaCheckState['kind'];
    url: string;
    /** Unique per generated file, e.g. the task id. */
    key: string;
    state?: MediaCheckState | null;
  },
  configs: Configs,
  context: Context
): Promise<{ verdict: MediaVerdict; state: MediaCheckState }> {
  const { kind, url, key } = params;
  const state: MediaCheckState =
    params.state?.kind === kind
      ? { ...params.state }
      : { kind, attempt: 0, since: Date.now() };
  if (!nsfwScreeningEnabled(configs)) return { verdict: 'passed', state };

  try {
    const task = await runCheck(
      configs,
      kind === 'video' ? videoCheck(url) : imageCheck(url),
      {
        key: `${key}-${kind}-${state.attempt}`,
        id: state.id,
        waitMs: MEDIA_WAIT_MS[kind],
        onId: (id) => (state.id = id),
      }
    );
    if (!isRunning(task)) {
      const labels = verdictLabels(task, kind === 'video');
      if (!labels.length) return { verdict: 'passed', state };
      logRefusal(kind, labels, context);
      return { verdict: 'blocked', state };
    }
  } catch (error) {
    console.error(
      '[content-safety] media check will be retried',
      (error as Error)?.message,
      context
    );
    if (error instanceof CheckError && error.restart) {
      state.id = undefined;
      state.attempt++;
    }
  }
  const givenUp =
    state.attempt >= MEDIA_MAX_ATTEMPTS ||
    Date.now() - state.since > MEDIA_TIMEOUT_MS;
  return { verdict: givenUp ? 'unavailable' : 'pending', state };
}
