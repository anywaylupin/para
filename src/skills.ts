import type { Client, PageObjectResponse } from "@notionhq/client";
import type { Env } from "./env";
import { graphql } from "./github";
import { logFailure, notionClient, queryAll, richText, text } from "./notion";
import { throttle } from "./throttle";

/** owner/repo, or a GitHub URL to the repo or to one folder in it (…/tree/<branch>/<path>). */
const GITHUB_SOURCE =
  /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/tree\/([^/]+)\/(.+?))?\/?$/;
const SLUG = /^[\w.-]+$/;

/** Notion writes per run; the rest of the 50 subrequests go to reads and the GitHub query. */
const WRITE_BUDGET = 40;

/** Rows looked up per run. shortcut: more GitHub-sourced rows than this go unchecked; page the lookup if that happens. */
const MAX_ROWS = 50;

/** The manifest each synced Kind keeps in its folder. */
const MANIFEST = { Skill: "SKILL.md", Plugin: ".claude-plugin/plugin.json" } as const;
type Kind = keyof typeof MANIFEST;
const MARKETPLACE = ".claude-plugin/marketplace.json";

interface Target {
  page: PageObjectResponse;
  kind: Kind;
  owner: string;
  repo: string;
  /** Folders that may hold the manifest, best first; "" is the repo root. */
  folders: string[];
  /** Branch named in a /tree/ URL; otherwise the default branch is used. */
  branch?: string;
}

/**
 * Root files or folders that show a repo ships config for an agent; the first matching name wins for each agent.
 *
 * shortcut: root entries only, so a repo that keeps agent config in a subfolder is not detected; add paths here when one turns up.
 */
const AGENT_MARKERS: Record<string, string> = {
  ".claude-plugin": "Claude Code",
  ".claude": "Claude Code",
  "CLAUDE.md": "Claude Code",
  ".codex-plugin": "Codex",
  ".codex": "Codex",
  ".cursor": "Cursor",
  ".cursor-plugin": "Cursor",
  ".cursorrules": "Cursor",
  "gemini-extension.json": "Gemini CLI",
  ".gemini": "Gemini CLI",
  ".windsurf": "Windsurf",
  ".windsurfrules": "Windsurf",
  ".clinerules": "Cline",
  ".opencode": "OpenCode",
  "opencode.json": "OpenCode",
  ".kiro": "Kiro",
};

/** The agents a repo ships config for, in a stable order, from its root entry names. */
export function agentsOf(entries: string[]): string[] {
  return [...new Set(entries.flatMap((name) => AGENT_MARKERS[name] ?? []))].sort();
}

interface FoundRepo {
  url: string;
  owner: { avatarUrl: string };
  homepageUrl: string | null;
  stargazerCount: number;
  defaultBranchRef: { name: string } | null;
  root?: { entries: { name: string }[] } | null;
  m?: { text: string | null } | null;
  [file: `f${number}`]: { text: string | null } | null | undefined;
}

interface Meta {
  name?: string;
  description?: string;
  version?: string;
}

/** Where a row's manifest may be, from its Kind, Source and Slug; undefined for other Kinds or non-GitHub sources. */
export function targetOf(page: PageObjectResponse): Target | undefined {
  const kindProp = page.properties["Kind"];
  const kind = kindProp?.type === "select" ? kindProp.select?.name : undefined;
  if (kind !== "Skill" && kind !== "Plugin") return undefined;
  const match = GITHUB_SOURCE.exec(text(page.properties["Source"]).trim());
  if (!match) return undefined;
  const [, owner = "", repo = "", branch, path] = match;
  if (path) return { page, kind, owner, repo, branch, folders: [path] };
  const slug = text(page.properties["Slug"]).trim();
  if (!SLUG.test(slug)) return { page, kind, owner, repo, folders: [""] };
  const folders =
    kind === "Skill"
      ? [`skills/${slug}`, slug, `.claude/skills/${slug}`]
      : [`plugins/${slug}`, slug, ""];
  return { page, kind, owner, repo, folders };
}

/**
 * Reads name, description and version from SKILL.md frontmatter.
 *
 * Handles plain and quoted single-line values, and folded (>) or literal (|) blocks of indented lines.
 * shortcut: not a full YAML parser; switch to one if skills use anchors, escapes or multi-line quoted strings.
 */
export function frontmatter(markdown: string): Meta {
  const lines = (/^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)?.[1] ?? "").split(/\r?\n/);
  const field = (key: string) => {
    const at = lines.findIndex((l) => l.startsWith(`${key}:`));
    if (at < 0) return undefined;
    const value = lines[at]?.slice(key.length + 1).trim() ?? "";
    const block = /^([>|])[-+]?$/.exec(value)?.[1];
    if (!block) return value.replace(/^(["'])(.*)\1$/, "$2") || undefined;
    const body: string[] = [];
    for (const line of lines.slice(at + 1)) {
      if (line.trim() && !/^\s/.test(line)) break;
      body.push(line.trim());
    }
    return (
      (block === ">" ? body.join(" ").replace(/\s+/g, " ") : body.join("\n")).trim() || undefined
    );
  };
  return { name: field("name"), description: field("description"), version: field("version") };
}

/** Reads name, description and version from a plugin.json; a malformed file reads as empty. */
export function pluginManifest(json: string): Meta {
  try {
    const { name, description, version } = JSON.parse(json) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    return { name: str(name), description: str(description), version: str(version) };
  } catch {
    return {};
  }
}

function marketplaceName(json: string | null | undefined): string | undefined {
  if (!json) return undefined;
  try {
    const { name } = JSON.parse(json) as { name?: unknown };
    return typeof name === "string" && name.trim() ? name.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** One GraphQL query for every target; each value is a variable, so text typed in Notion cannot change the query. */
async function fetchRepos(token: string, targets: Target[]) {
  const variables: Record<string, unknown> = {};
  const defs: string[] = [];
  const parts: string[] = [];
  targets.forEach((t, i) => {
    const ref = t.branch ?? "HEAD";
    variables[`o${i}`] = t.owner;
    variables[`n${i}`] = t.repo;
    variables[`r${i}`] = `${ref}:`;
    defs.push(`$o${i}: String!`, `$n${i}: String!`, `$r${i}: String!`);
    const files = t.folders.map((folder, j) => {
      variables[`e${i}_${j}`] = `${ref}:${folder ? `${folder}/` : ""}${MANIFEST[t.kind]}`;
      defs.push(`$e${i}_${j}: String!`);
      return `f${j}: object(expression: $e${i}_${j}) { ... on Blob { text } }`;
    });
    if (t.kind === "Plugin") {
      variables[`m${i}`] = `${ref}:${MARKETPLACE}`;
      defs.push(`$m${i}: String!`);
      files.push(`m: object(expression: $m${i}) { ... on Blob { text } }`);
    }
    parts.push(
      `s${i}: repository(owner: $o${i}, name: $n${i}) { url homepageUrl stargazerCount owner { avatarUrl } defaultBranchRef { name } root: object(expression: $r${i}) { ... on Tree { entries { name } } } ${files.join(" ")} }`,
    );
  });
  const data = await graphql<Record<string, FoundRepo | null>>(
    token,
    `query(${defs.join(", ")}) {\n${parts.join("\n")}\n}`,
    variables,
  );
  return targets.map((_, i) => data[`s${i}`] ?? null);
}

type Properties = Parameters<Client["pages"]["update"]>[0]["properties"];

const AVATAR = "https://avatars.githubusercontent.com/";

/**
 * The owner's avatar when the page has no icon or holds an avatar sync set; undefined when the icon is yours or already matches.
 *
 * With force, a sync-owned avatar is rewritten even when it matches.
 */
function skillIcon(page: PageObjectResponse, repo: FoundRepo, force: boolean) {
  const current = page.icon;
  const url = repo.owner.avatarUrl;
  if (current && !(current.type === "external" && current.external.url.startsWith(AVATAR))) {
    return undefined;
  }
  if (!force && current?.type === "external" && current.external.url === url) return undefined;
  return { type: "external" as const, external: { url } };
}

/**
 * The columns to write on a row, or undefined when its manifest is not found.
 *
 * With force, every synced value is written even when it already matches; Slug and Marketplace still fill only when empty,
 * and Agents only when some agent is detected, so values you typed stay.
 */
function skillProperties(
  t: Target,
  repo: FoundRepo | null,
  force: boolean,
): Properties | undefined {
  if (!repo) return undefined;
  const j = t.folders.findIndex((_, k) => repo[`f${k}`]?.text);
  const manifest = repo[`f${j}`]?.text;
  if (j < 0 || !manifest) return undefined;
  const agents = agentsOf(repo.root?.entries.map((e) => e.name) ?? []);
  const meta = t.kind === "Skill" ? frontmatter(manifest) : pluginManifest(manifest);
  const marketplace = t.kind === "Plugin" ? marketplaceName(repo.m?.text) : undefined;

  const props = t.page.properties;
  const properties: Record<string, unknown> = {};
  const setText = (name: string, value: string | undefined, onlyWhenEmpty = false) => {
    if (!value) return;
    const current = text(props[name]).trim();
    if (onlyWhenEmpty ? !current : force || current !== value.slice(0, 2000))
      properties[name] = richText(value);
  };
  setText("Description", meta.description);
  setText("Version", meta.version);
  setText("Slug", meta.name, true);
  setText("Marketplace", marketplace, true);
  if (props["GitHub"]?.type === "url" && (force || props["GitHub"].url !== repo.url)) {
    properties["GitHub"] = { url: repo.url };
  }
  const domain = repo.homepageUrl || null;
  if (props["Domain"]?.type === "url" && (force || props["Domain"].url !== domain)) {
    properties["Domain"] = { url: domain };
  }
  // Only written when some agent is detected, so agents you pick by hand for a bare repo stay.
  const current = props["Agents"]?.type === "multi_select" ? props["Agents"].multi_select : [];
  const have = current.map((o) => o.name).sort();
  if (agents.length > 0 && (force || have.join() !== agents.join())) {
    properties["Agents"] = { multi_select: agents.map((name) => ({ name })) };
  }
  if (
    props["Stars"]?.type === "number" &&
    (force || props["Stars"].number !== repo.stargazerCount)
  ) {
    properties["Stars"] = { number: repo.stargazerCount };
  }
  return properties as Properties;
}

/**
 * Fills Skills rows whose Kind is Skill or Plugin and whose Source points at GitHub.
 *
 * From SKILL.md or .claude-plugin/plugin.json: Description and Version, and Slug when empty.
 * From the repo: GitHub (the repo link), Domain (its homepage), Stars, Agents (from root config files such as .claude-plugin or .codex-plugin),
 * Marketplace for plugins when empty, and the owner's avatar as the page icon unless you picked another icon.
 * A row is written only when one of those values differs.
 */
export async function syncSkills(env: Env): Promise<void> {
  if (!env.SKILLS_DATA_SOURCE_ID) return;
  if (!env.GITHUB_TOKEN) {
    console.error("skills sync skipped: GITHUB_TOKEN is not set");
    return;
  }
  const notion = notionClient(env);
  const targets = (await queryAll(notion, env.SKILLS_DATA_SOURCE_ID))
    .map(targetOf)
    .filter((t): t is Target => t !== undefined)
    .slice(0, MAX_ROWS);
  if (targets.length === 0) return;
  const repos = await fetchRepos(env.GITHUB_TOKEN, targets);

  const write = throttle(334);
  let budget = WRITE_BUDGET;
  for (const [i, t] of targets.entries()) {
    const repo = repos[i] ?? null;
    const properties = skillProperties(t, repo, false);
    if (!repo || !properties) continue;
    const icon = skillIcon(t.page, repo, false);
    if (Object.keys(properties).length === 0 && !icon) continue;
    if (budget-- <= 0) break;
    await write(() =>
      notion.pages.update({ page_id: t.page.id, ...(icon && { icon }), properties }),
    ).catch(logFailure);
  }
}

/**
 * Syncs one Skills row now, for the sync button: writes every synced value without comparing.
 *
 * Returns false when the row is not a GitHub-sourced Skill or Plugin, or its manifest is not found.
 */
export async function syncSkillPage(env: Env, page: PageObjectResponse): Promise<boolean> {
  const target = targetOf(page);
  if (!env.GITHUB_TOKEN || !target) return false;
  const [repo] = await fetchRepos(env.GITHUB_TOKEN, [target]);
  const properties = skillProperties(target, repo ?? null, true);
  if (!repo || !properties) return false;
  const icon = skillIcon(page, repo, true);
  await notionClient(env).pages.update({ page_id: page.id, ...(icon && { icon }), properties });
  return true;
}
