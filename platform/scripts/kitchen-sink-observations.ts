import type { Page } from 'playwright';

/** Observe the rendered app, excluding the unchanged SSR hydration payload. */
export async function waitForRenderedText(
  page: Page,
  text: string,
  present: boolean,
  timeoutMs: number,
): Promise<void> {
  await page.waitForFunction(
    ({ text, present }) => {
      const app = document.getElementById('app');
      return app !== null && app.innerText.includes(text) === present;
    },
    { text, present },
    { timeout: timeoutMs },
  );
}

type PollOptions = {
  timeoutMs: number;
  intervalMs?: number;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
};

export async function resetKitchenSink(
  origin: string,
  headers: Record<string, string>,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<number> {
  const response = await fetcher(`${origin}/api/reset`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) {
    throw new Error(
      `Fixture reset failed (HTTP ${response.status}); check the disposable app's database, KV, and storage bindings before testing.`,
    );
  }
  const body: unknown = await response.json().catch(() => null);
  if (!body || typeof body !== 'object' || !('ok' in body) || body.ok !== true) {
    throw new Error(
      'Fixture reset did not confirm success with ok: true; verify that SMOKE_URL selects the disposable kitchen-sink app.',
    );
  }
  return now();
}

async function pollObservation<T>(
  read: () => Promise<T | null>,
  accepts: (value: T | null, now: number) => boolean,
  description: string,
  options: PollOptions,
): Promise<T> {
  const now = options.now ?? Date.now;
  const wait =
    options.wait ??
    ((milliseconds) =>
      new Promise((resolve) => {
        setTimeout(resolve, milliseconds);
      }));
  const deadline = now() + options.timeoutMs;
  for (;;) {
    const latest = await read();
    if (latest !== null && accepts(latest, now())) {
      return latest;
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(
        `${description} after ${options.timeoutMs}ms (last value: ${JSON.stringify(latest)}).`,
      );
    }
    await wait(Math.min(options.intervalMs ?? 3000, remaining));
  }
}

export function waitForFreshHeartbeat(
  read: () => Promise<string | null>,
  options: PollOptions & { notBefore?: number },
): Promise<string> {
  return pollObservation(
    read,
    (value, now) => {
      const timestamp = value === null ? Number.NaN : Date.parse(value);
      const age = now - timestamp;
      return (
        Number.isFinite(timestamp) &&
        timestamp >= (options.notBefore ?? -Infinity) &&
        age >= -1000 &&
        age < 5 * 60_000
      );
    },
    'No fresh cron heartbeat was observed; check cron registration and dispatch logs, then the fixture KV binding and cron:last-heartbeat key',
    options,
  );
}

export function waitForChangedRender(
  read: () => Promise<string | null>,
  previous: string,
  options: PollOptions,
): Promise<string> {
  return pollObservation(
    read,
    (value) => value !== null && value !== previous && Number.isFinite(Date.parse(value)),
    'The rendered timestamp did not change after revalidation; check the purge outcome, ISR cache configuration, and fixture loader',
    options,
  );
}

export function waitForIsrCacheHit(
  read: () => Promise<string | null>,
  options: PollOptions,
): Promise<string> {
  return pollObservation(
    read,
    (value) => value === 'HIT',
    'No ISR cache hit was observed; check the deployment ISR manifest and dispatch cache configuration',
    options,
  );
}

type AssetObservation = { status: number; cacheControl: string };

/**
 * True for the answer dispatch gives a Worker-first hashed asset that only
 * another recent deployment has. Dispatch reads routing records through a
 * 60-second KV cache, so for about a minute after a deploy a page and its
 * assets can resolve to different deployments. See
 * meta/design-docs/0096-deployment-asset-skew.md.
 */
export function isCrossDeploymentAsset(asset: AssetObservation): boolean {
  const directives = asset.cacheControl
    .toLowerCase()
    .split(',')
    .map((directive) => directive.trim());
  return (
    asset.status === 200 &&
    directives.length === 2 &&
    directives.includes('private') &&
    directives.includes('no-store')
  );
}

/**
 * Load the page and its hashed asset again until the asset comes from the
 * deployment dispatch routes to, and return that answer for the caller to
 * assert. Any other answer returns at once.
 */
export function waitForRoutedAsset<T extends AssetObservation>(
  read: () => Promise<T>,
  options: PollOptions,
): Promise<T> {
  return pollObservation(
    read,
    (asset) => asset !== null && !isCrossDeploymentAsset(asset),
    "The hashed asset still came from another deployment; check that the page's deployment lists it, the project's routing record, and dispatch recent-deployment-asset logs",
    options,
  );
}
