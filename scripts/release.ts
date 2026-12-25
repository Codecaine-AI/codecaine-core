#!/usr/bin/env bun
/**
 * Core release: publishes Core's public workspace members to npm.
 *
 * A member is public when its package.json has no `"private": true`. Each
 * member repo has one version, shared by every package in it. Publishing
 * sends every public package whose version is not on npm yet, in dependency
 * order, so a change that spans several repos ships in one run.
 *
 * Usage:
 *   bun scripts/release.ts                         # publish unpublished versions
 *   bun scripts/release.ts --dry-run               # npm publish --dry-run instead
 *   bun scripts/release.ts --check                 # show what would publish, and stale dependents
 *   bun scripts/release.ts bump <repo> <level|x.y.z>  # set a repo's version (level: patch, minor, major)
 *
 * Publishing needs `npm login` with publish rights on the @codecaine-ai org.
 * With 2FA on writes, run it in a terminal so npm can prompt for each package.
 *
 * The script rewrites `workspace:*` to `^<current version>` before running
 * `npm publish` and restores each manifest after its publish.
 */


import { copyFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Glob, semver } from "bun";
import { Console, Effect, Schema } from "effect";
import {
  DEP_FIELDS,
  JsonObject,
  Manifest,
  ScriptFailed,
  decodeJson,
  readJson,
  readText,
  runScript,
  spawnInherit,
  spawnOutput,
} from "./lib/run.ts";

const CORE = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const CHECK = args.includes("--check");
const RUNTIME_FIELDS = DEP_FIELDS.filter((f) => f !== "devDependencies");

/** A workspace package: the fields the release reads, its JSON as parsed (the base of the publish manifest), and its file text. */
interface Member {
  readonly name: string;
  readonly repo: string;
  readonly dir: string;
  readonly manifest: Manifest;
  readonly json: Record<string, unknown>;
  readonly raw: string;
}

const fail = (message: string) => new ScriptFailed({ message });

const isJsonObject = Schema.is(JsonObject);

function writeJson(path: string, value: unknown, raw: string) {
  const indent = raw.match(/^\{\n([ \t]+)/)?.[1] ?? "  ";
  writeFileSync(path, JSON.stringify(value, null, indent) + "\n");
}

// Strict SemVer 2.0: no leading zeroes, no empty prerelease identifiers.
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;

const repoOf = (rel: string) => rel.split("/")[0] ?? rel;

const workspaceMembers = Effect.gen(function* () {
  const root = yield* readJson(join(CORE, "package.json"), Manifest);
  const members: Member[] = [];
  for (const pattern of root.workspaces ?? []) {
    // Member repos are separate clones. A missing one would silently drop its packages.
    const repo = repoOf(pattern);
    if (!existsSync(join(CORE, repo))) return yield* fail(`${repo} is missing. Run bun run bootstrap first.`);
    for (const file of new Glob(`${pattern}/package.json`).scanSync({ cwd: CORE, onlyFiles: true })) {
      const rel = file.slice(0, -"/package.json".length);
      const dir = join(CORE, rel);
      const path = join(dir, "package.json");
      const raw = yield* readText(path);
      const manifest = yield* decodeJson(path, raw, Manifest);
      const json = yield* decodeJson(path, raw, JsonObject);
      if (manifest.name === undefined) return yield* fail(`${path} has no name`);
      members.push({ name: manifest.name, repo: repoOf(rel), dir, manifest, json, raw });
    }
  }
  return members;
});

function internalDeps(m: Member, names: ReadonlySet<string>): string[] {
  const deps = new Set<string>();
  for (const field of RUNTIME_FIELDS) {
    for (const dep of Object.keys(m.manifest[field] ?? {})) if (names.has(dep)) deps.add(dep);
  }
  return [...deps];
}

/** Orders members so each one comes after the members it depends on. */
const dependencyOrder = (members: ReadonlyArray<Member>, allNames: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const byName = new Map(members.map((m) => [m.name, m]));
    const ordered: Member[] = [];
    const state = new Map<string, "visiting" | "done">();
    const visit = (m: Member, path: ReadonlyArray<string>): Effect.Effect<void, ScriptFailed> =>
      Effect.gen(function* () {
        if (state.get(m.name) === "done") return;
        if (state.get(m.name) === "visiting") return yield* fail(`dependency cycle: ${[...path, m.name].join(" → ")}`);
        state.set(m.name, "visiting");
        for (const dep of internalDeps(m, allNames)) {
          const target = byName.get(dep);
          if (!target) {
            return yield* fail(`${m.name} is public but depends on private ${dep}. Publish ${dep} too, or drop the dependency.`);
          }
          yield* visit(target, [...path, m.name]);
        }
        state.set(m.name, "done");
        ordered.push(m);
      });
    for (const m of [...members].sort((a, b) => a.name.localeCompare(b.name))) yield* visit(m, []);
    return ordered;
  });

/** Replaces every workspace: specifier with a caret range on the dependency's current version. */
const publishManifest = (m: Member, versions: ReadonlyMap<string, string>) =>
  Effect.gen(function* () {
    const manifest: Record<string, unknown> = structuredClone({ ...m.json });
    for (const field of DEP_FIELDS) {
      const deps = manifest[field];
      if (!isJsonObject(deps)) continue;
      const next: Record<string, unknown> = {};
      for (const [dep, spec] of Object.entries(deps)) {
        const version = versions.get(dep);
        if (typeof spec !== "string" || !spec.startsWith("workspace:")) next[dep] = spec;
        else if (field === "devDependencies") continue;
        else if (version !== undefined) next[dep] = `^${version}`;
        else return yield* fail(`${m.name} has ${field}.${dep}: ${spec}, and ${dep} is not public`);
      }
      manifest[field] = next;
    }
    if (JSON.stringify(manifest).includes('"workspace:')) return yield* fail(`${m.name} still has a workspace: specifier`);
    return manifest;
  });

// What npm reads as a local file or folder: a protocol, a path, or the bare name of a tarball.
const LOCAL_SPEC = /^(?:file|link|workspace):|^\.|^~?\/|^[^:]+\.(?:tgz|tar\.gz|tar)$/i;

/** The dependencies of a publish manifest that resolve only inside Core, one line each. */
const localDeps = (m: Member, manifest: Record<string, unknown>) =>
  DEP_FIELDS.flatMap((field) => {
    const deps = manifest[field];
    return Object.entries(isJsonObject(deps) ? deps : {})
      .filter(([, spec]) => typeof spec === "string" && LOCAL_SPEC.test(spec.trim()))
      .map(([dep, spec]) => `${m.name}: ${field}.${dep} is ${spec}`);
  });

/** Reads one field of a published version. Undefined means npm has no such version. Any other error stops the release. */
const npmView = <S extends Schema.Decoder<unknown>>(spec: string, field: string, schema: S) =>
  Effect.gen(function* () {
    const out = yield* spawnOutput(["npm", "view", spec, field, "--json"]);
    if (out.exitCode !== 0) {
      if (/E404/.test(out.stderr + out.stdout)) return undefined;
      return yield* fail(`npm view ${spec} failed:\n${out.stderr.trim() || out.stdout.trim()}`);
    }
    const text = out.stdout.trim();
    if (!text) return undefined;
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
      Effect.mapError((cause) => fail(`npm view ${spec} ${field} printed JSON of an unexpected shape: ${cause.message}`)),
    );
  });

const DependencyRanges = Schema.Record(Schema.String, Schema.String);

/** Published packages whose dependency ranges no longer accept a local version. Each one needs a bump. */
const staleDependents = (
  publicMembers: ReadonlyArray<Member>,
  versions: ReadonlyMap<string, string>,
  published: ReadonlySet<string>,
) =>
  Effect.gen(function* () {
    const stale: string[] = [];
    for (const m of publicMembers) {
      if (!published.has(m.name)) continue;
      for (const field of RUNTIME_FIELDS) {
        const deps = (yield* npmView(`${m.name}@${m.manifest.version}`, field, DependencyRanges)) ?? {};
        for (const [dep, range] of Object.entries(deps)) {
          const local = versions.get(dep);
          if (local && !semver.satisfies(local, range)) {
            stale.push(`${m.name}@${m.manifest.version} needs ${dep} ${range}, and ${dep} is ${local}. Bump ${m.repo}.`);
          }
        }
      }
    }
    return stale;
  });

const bump = (repo: string, to: string, members: ReadonlyArray<Member>) =>
  Effect.gen(function* () {
    const inRepo = members.filter((m) => m.repo === repo);
    const first = inRepo.find((m) => m.manifest.private !== true) ?? inRepo[0];
    if (first === undefined) return yield* fail(`no workspace members in ${repo}`);
    const current = first.manifest.version;
    if (current === undefined) return yield* fail(`${first.name} has no version`);
    const [major = Number.NaN, minor = Number.NaN, patch = Number.NaN] = current.split(/[.-]/).map(Number);
    const next =
      to === "major" ? `${major + 1}.0.0`
      : to === "minor" ? `${major}.${minor + 1}.0`
      : to === "patch" ? `${major}.${minor}.${patch + 1}`
      : to;
    if (!SEMVER.test(next)) return yield* fail(`not a semver version or level: ${to}`);
    // Every package in the repo shares the repo's version, plus the repo root manifest when it is not a member.
    const paths = inRepo.map((m) => join(m.dir, "package.json"));
    const rootManifest = join(CORE, repo, "package.json");
    if (existsSync(rootManifest) && !paths.includes(rootManifest)) paths.push(rootManifest);
    // Edit only the version line, so the rest of each manifest keeps its formatting.
    const edits: Array<readonly [string, string]> = [];
    for (const path of paths) {
      const raw = yield* readText(path);
      if (!/"version":\s*"[^"]*"/.test(raw)) return yield* fail(`${path} has no version field`);
      edits.push([path, raw.replace(/"version":\s*"[^"]*"/, `"version": "${next}"`)]);
    }
    yield* Effect.try({
      try: () => {
        for (const [path, text] of edits) writeFileSync(path, text);
      },
      catch: (cause) => fail(`could not write the new versions: ${String(cause)}`),
    });
    yield* Console.log(`${repo}: ${current} → ${next} in ${paths.length} manifests. Commit them in ${repo}, then run bun run release.`);
  });

const PackDryRun = Schema.Array(Schema.Struct({ files: Schema.Array(Schema.Struct({ path: Schema.String })) }));

/** Entry points (main, types, bin, exports) that the package's `files` list leaves out of the tarball. */
const missingEntryPoints = (m: Member) =>
  Effect.gen(function* () {
    const out = yield* spawnOutput(["npm", "pack", "--dry-run", "--json"], m.dir);
    if (out.exitCode !== 0) return yield* fail(`npm pack failed for ${m.name}:\n${out.stderr.trim()}`);
    // A prepack script (design-system's build) prints to stdout before npm's JSON.
    const json = out.stdout.slice(out.stdout.search(/^\[/m));
    const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PackDryRun))(json).pipe(
      Effect.mapError((cause) => fail(`npm pack --dry-run for ${m.name} printed JSON of an unexpected shape: ${cause.message}`)),
    );
    const packed = (report[0]?.files ?? []).map((f) => f.path);
    const flat = (e: unknown): string[] =>
      typeof e === "string" ? [e] : e && typeof e === "object" ? Object.values(e).flatMap(flat) : [];
    const { main, types, bin, exports } = m.manifest;
    const targets = [main, types, ...flat(bin), ...flat(exports)]
      .filter((t): t is string => Boolean(t))
      .map((t) => t.replace(/^\.\//, ""));
    const missing = targets.filter((t) =>
      t.includes("*") ? !packed.some((f) => f.startsWith(t.split("*")[0] ?? t)) : !packed.includes(t),
    );
    return [...new Set(missing)];
  });

// npm ships a LICENSE and a README only from the package folder. A package
// without its own gets a copy of its repo's file for the publish.
const repoCopies = (m: Member) =>
  Effect.gen(function* () {
    const copies: string[] = [];
    for (const file of ["LICENSE", "README.md"]) {
      if (existsSync(join(m.dir, file))) continue;
      if (existsSync(join(CORE, m.repo, file))) copies.push(file);
      else if (file === "LICENSE") return yield* fail(`${m.name} has no LICENSE, and neither does ${m.repo}. Add one before publishing.`);
    }
    return copies;
  });

/**
 * Publishes one package with its publish manifest and repo copies in place.
 * The original manifest comes back and the copies go when npm exits, fails or
 * is interrupted (Ctrl-C).
 */
const publishOne = (m: Member, versions: ReadonlyMap<string, string>) =>
  Effect.gen(function* () {
    const manifest = yield* publishManifest(m, versions);
    const copies = yield* repoCopies(m);
    const restore = () => {
      writeFileSync(join(m.dir, "package.json"), m.raw);
      for (const file of copies) rmSync(join(m.dir, file), { force: true });
    };
    // A prerelease goes to the "next" tag, so it never becomes the default install.
    const tag = m.manifest.version?.includes("-") ? ["--tag", "next"] : [];
    const code = yield* Effect.acquireUseRelease(
      Effect.try({
        try: () => {
          writeJson(join(m.dir, "package.json"), manifest, m.raw);
          for (const file of copies) copyFileSync(join(CORE, m.repo, file), join(m.dir, file));
        },
        catch: (cause) => {
          restore();
          return fail(`could not prepare ${m.name} for publish: ${String(cause)}`);
        },
      }),
      () => spawnInherit(["npm", "publish", ...tag, ...(DRY_RUN ? ["--dry-run"] : [])], m.dir),
      () => Effect.sync(restore),
    );
    if (code !== 0) return yield* fail(`npm publish failed for ${m.name}. Fix it, then run the same command again.`);
  });

// ---------------------------------------------------------------------------

const program = Effect.gen(function* () {
  // The default mode publishes, so a mistyped mode or flag must not fall through to it.
  const unknown = args[0] === "bump" ? args[3] : args.find((arg) => arg !== "--dry-run" && arg !== "--check");
  if (unknown !== undefined) {
    return yield* fail(`unknown argument: ${unknown}\nusage: bun scripts/release.ts [--dry-run | --check | bump <repo> <patch|minor|major|x.y.z>]`);
  }

  const members = yield* workspaceMembers;

  if (args[0] === "bump") {
    const [, repo, to] = args;
    if (!repo || !to) return yield* fail("usage: bun scripts/release.ts bump <repo> <patch|minor|major|x.y.z>");
    return yield* bump(repo, to, members);
  }

  const allNames = new Set(members.map((m) => m.name));
  const publicMembers = yield* dependencyOrder(
    members.filter((m) => m.manifest.private !== true),
    allNames,
  );
  const versions = new Map<string, string>();
  for (const m of publicMembers) if (m.manifest.version !== undefined) versions.set(m.name, m.manifest.version);
  if (!publicMembers.length) return yield* fail("no public packages found. Run bun run bootstrap, or check the private flags.");
  for (const m of publicMembers) {
    if (!SEMVER.test(m.manifest.version ?? "")) return yield* fail(`${m.name} has an invalid version: ${m.manifest.version}`);
  }

  const published = new Set<string>();
  for (const m of publicMembers) {
    if ((yield* npmView(`${m.name}@${m.manifest.version}`, "version", Schema.String)) === m.manifest.version) published.add(m.name);
  }
  const toPublish = publicMembers.filter((m) => !published.has(m.name));
  const stale = yield* staleDependents(publicMembers, versions, published);

  yield* Console.log(`${publicMembers.length} public packages, in publish order:`);
  for (const m of publicMembers) {
    yield* Console.log(`  ${published.has(m.name) ? "on npm " : "publish"}  ${m.name}@${m.manifest.version}`);
  }
  for (const line of stale) yield* Console.log(`⚠ ${line}`);
  if (CHECK) return;
  if (stale.length) return yield* fail("bump the repos above first, so every published range accepts the local versions");
  if (!toPublish.length) {
    yield* Console.log("Nothing to publish. Bump a repo with: bun run release bump <repo> <patch|minor|major>");
    return;
  }

  const local: string[] = [];
  for (const m of toPublish) local.push(...localDeps(m, yield* publishManifest(m, versions)));
  if (local.length) {
    return yield* fail(`nothing was published. These dependencies resolve only inside Core:\n${local.map((line) => `  ${line}`).join("\n")}`);
  }

  for (const m of toPublish) {
    const missing = yield* missingEntryPoints(m);
    if (missing.length) return yield* fail(`${m.name} exports files its "files" list leaves out: ${missing.join(", ")}`);
  }
  for (const m of toPublish) yield* repoCopies(m);

  let count = 0;
  for (const m of toPublish) {
    yield* publishOne(m, versions);
    count++;
    yield* Console.log(`✓ ${m.name}@${m.manifest.version}${DRY_RUN ? " (dry run)" : ""}`);
  }
  yield* Console.log(`\n${count} published${DRY_RUN ? " (dry run)" : ""}.`);
});

runScript(program);
