import type { Env } from "./env";
import { logFailure, notionClient, retrievePage, sameId, toRow } from "./notion";
import { syncRepoPage } from "./repos";
import { syncSkillPage } from "./skills";
import { syncRow } from "./run";

/** Compares in constant time so response timing never leaks how much of the key matched. */
function sameSecret(given: string | null, expected: string): boolean {
  const a = new TextEncoder().encode(given ?? "");
  const b = new TextEncoder().encode(expected);
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

/** Takes the page id from a Notion button webhook (`data.id`) or a plain `{ "page_id": "..." }` body. */
function pageIdFrom(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const data = "data" in body ? body.data : undefined;
  const id =
    "page_id" in body
      ? body.page_id
      : typeof data === "object" && data !== null && "id" in data
        ? data.id
        : undefined;
  return typeof id === "string" && /^[\da-f-]{32,36}$/i.test(id) ? id : undefined;
}

/**
 * Handles `POST /sync`: syncs the page's data source now instead of waiting for its cron turn.
 *
 * A Repos or Skills row is synced on its own and written before the response, with no change check.
 * An Infra row is checked after the response, because an http check can take 20 s and Notion button webhooks expect a quick answer.
 * Without SYNC_SECRET the route answers 404, so the endpoint is off until you opt in.
 * The parent check stops a valid caller from pointing PARA at another page the connection can see.
 */
export async function handleSync(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  if (!env.SYNC_SECRET) return new Response("Not found", { status: 404 });
  if (!sameSecret(request.headers.get("x-para-key"), env.SYNC_SECRET)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  const pageId = pageIdFrom(await request.json().catch(() => undefined));
  if (!pageId) {
    return Response.json({ error: "Send page_id or a Notion webhook body" }, { status: 400 });
  }
  const found = await retrievePage(notionClient(env), pageId);
  const source = found?.dataSourceId;
  // Repos and Skills rows are written before the response, so the page shows new values as soon as the button finishes.
  const page = found?.page;
  const pageSync = sameId(source, env.REPOS_DATA_SOURCE_ID)
    ? { name: "repos", run: syncRepoPage }
    : sameId(source, env.SKILLS_DATA_SOURCE_ID)
      ? { name: "skills", run: syncSkillPage }
      : undefined;
  if (page && pageSync) {
    const ok = await pageSync.run(env, page).catch((error: unknown) => {
      logFailure(error);
      return undefined;
    });
    if (ok === undefined) return Response.json({ error: "Sync failed" }, { status: 502 });
    if (!ok) return Response.json({ error: "Row has no GitHub source to sync" }, { status: 422 });
    return Response.json({ synced: page.id, source: pageSync.name }, { status: 200 });
  }
  const row = found && sameId(source, env.INFRA_DATA_SOURCE_ID) ? toRow(found.page) : undefined;
  if (!row) return Response.json({ error: "No syncable row with that id" }, { status: 404 });
  ctx.waitUntil(syncRow(env, row));
  return Response.json({ syncing: row.id, provider: row.provider }, { status: 200 });
}
