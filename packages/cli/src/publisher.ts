/**
 * The client half of the publish protocol (docs/publisher.md): a server keeps
 * the builds and serves the manifest, and jetbridge only uploads.
 *
 * The bytes go straight to the upload URLs the server hands back, so a 100 MB
 * .ipa never passes through the server that issued them.
 */
import { z } from 'zod';
import type { Boundary, HttpResponse } from './boundary.js';
import { envRefName, type OtaConfig, type OtaPublisherConfig } from './config.js';
import { fail } from './project.js';

/** What the server is told about a build. It ignores fields it does not know. */
export interface PublishedRecord {
  buildId: string;
  appName: string;
  bundleId: string;
  version: string;
  build: string;
  versionTag: string;
  variantBadge: string;
  branch: string;
  commit: string;
  dirty: boolean;
  builtAt: string;
  ipaSizeBytes: number;
  /** The full commit, so a server can find the pull request that carries it. Empty outside git. */
  commitSha: string;
  /** `host/owner/name`, from the configured remote. Empty when there is none. */
  repository: string;
  /** `ota.exportMethod`. An `app-store` build installs on no device. */
  method: OtaConfig['exportMethod'];
}

const uploadSchema = z.object({
  url: z.string().url(),
  headers: z.record(z.string(), z.string()).default({}),
});

const startSchema = z.object({
  id: z.string().min(1),
  ipaUpload: uploadSchema,
  iconUpload: uploadSchema.optional(),
  completeUrl: z.string().url(),
});

const doneSchema = z.object({
  id: z.string().min(1).optional(),
  installUrl: z.string().url(),
  manifestUrl: z.string().url(),
  indexUrl: z.string().url(),
  builds: z.number().int().nonnegative().optional(),
});

/** An App Store build has no manifest to fetch, so a server may return no URLs. */
const appStoreDoneSchema = doneSchema.extend({
  installUrl: z.string().url().optional(),
  manifestUrl: z.string().url().optional(),
  indexUrl: z.string().url().optional(),
});

export interface PublishOutcome {
  id: string;
  /** Empty only for an App Store build. */
  installUrl: string;
  manifestUrl: string;
  indexUrl: string;
  builds?: number;
}

/** A large .ipa on a slow uplink is minutes, not the default seconds. */
const UPLOAD_TIMEOUT_MS = 30 * 60 * 1000;

export function publisherToken(boundary: Boundary, publisher: OtaPublisherConfig): string {
  const name = envRefName(publisher.token);
  const token = boundary.env(name)?.trim();
  if (!token) {
    fail(
      `the publisher token is not set: ${name}.\n` +
        '  Export it in this shell, or point ota.publisher.token at the variable you already use.',
    );
  }
  return token;
}

async function expectOk(response: HttpResponse, what: string): Promise<void> {
  if (response.ok) return;
  const body = await response.text().catch(() => '');
  let message = body.trim().slice(0, 500);
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === 'string') message = parsed.error;
  } catch {
    // Not JSON: the raw text is the most useful thing to show.
  }
  fail(`${what} failed: HTTP ${response.status}${message ? ` — ${message}` : ''}`);
}

async function parsed<T>(response: HttpResponse, schema: z.ZodType<T>, what: string): Promise<T> {
  const result = schema.safeParse(await response.json().catch(() => null));
  if (!result.success) {
    fail(`${what} returned a response this version of jetbridge does not understand.`);
  }
  return result.data;
}

export async function publishToServer(
  boundary: Boundary,
  publisher: OtaPublisherConfig,
  build: { record: PublishedRecord; ipa: Uint8Array; icon?: Uint8Array },
): Promise<PublishOutcome> {
  const auth = {
    authorization: `Bearer ${publisherToken(boundary, publisher)}`,
    'content-type': 'application/json',
  };

  const started = await boundary.http({
    method: 'POST',
    url: publisher.url,
    headers: auth,
    body: JSON.stringify({ record: build.record, icon: Boolean(build.icon) }),
  });
  await expectOk(started, `POST ${publisher.url}`);
  const plan = await parsed(started, startSchema, publisher.url);

  const put = async (upload: z.infer<typeof uploadSchema>, body: Uint8Array, what: string) =>
    expectOk(
      await boundary.http({
        method: 'PUT',
        url: upload.url,
        headers: upload.headers,
        body,
        timeoutMs: UPLOAD_TIMEOUT_MS,
      }),
      `uploading the ${what}`,
    );
  await put(plan.ipaUpload, build.ipa, '.ipa');
  if (build.icon && plan.iconUpload) await put(plan.iconUpload, build.icon, 'icon');

  const completed = await boundary.http({
    method: 'POST',
    url: plan.completeUrl,
    headers: auth,
    body: '{}',
  });
  await expectOk(completed, `POST ${plan.completeUrl}`);
  const schema = build.record.method === 'app-store' ? appStoreDoneSchema : doneSchema;
  const done = await parsed(completed, schema, plan.completeUrl);
  return {
    id: done.id ?? plan.id,
    installUrl: done.installUrl ?? '',
    manifestUrl: done.manifestUrl ?? '',
    indexUrl: done.indexUrl ?? '',
    ...(done.builds === undefined ? {} : { builds: done.builds }),
  };
}
