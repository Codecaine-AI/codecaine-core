#!/usr/bin/env bun
/** Bootstrap a fresh Codecaine Core meta-workspace checkout. */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Console, Effect } from "effect";
import { ChecksFailed, MemberRepos, readJson, runScript, spawnInherit, spawnOutput } from "./lib/run.ts";

const CORE = resolve(import.meta.dir, "..");

/**
 * Clones a member with its full history, then its submodules as partial clones. The submodules hold second copies
 * of members, at a pinned commit, so git fetches their old file contents only when a command asks for them.
 * `submodule.active=.` is the setting that `git clone --recurse-submodules` writes.
 */
const cloneMember = (member: { readonly dir: string; readonly remote: string }) =>
  Effect.gen(function* () {
    const clone = yield* spawnOutput(["git", "clone", "-c", "submodule.active=.", member.remote, member.dir], CORE);
    if (clone.exitCode !== 0) return { stdout: clone.stdout.trim(), stderr: clone.stderr.trim(), exitCode: clone.exitCode };
    const submodules = yield* spawnOutput(
      ["git", "submodule", "update", "--init", "--recursive", "--filter=blob:none", "--jobs", "8"],
      join(CORE, member.dir),
    );
    const fix = `FIX: git -C "${join(CORE, member.dir)}" submodule update --init --recursive --force`;
    return {
      stdout: `${clone.stdout}${submodules.stdout}`.trim(),
      stderr: `${clone.stderr}${submodules.stderr}${submodules.exitCode === 0 ? "" : fix}`.trim(),
      exitCode: submodules.exitCode,
    };
  });

const program = Effect.gen(function* () {
  let failed = false;
  const report = (status: "ok" | "fail", title: string, lines: ReadonlyArray<string> = []) =>
    Effect.gen(function* () {
      const symbol = { ok: "✓", fail: "✗" }[status];
      if (status === "fail") failed = true;
      yield* Console.log(`${symbol} ${title}`);
      for (const line of lines) yield* Console.log(`    ${line}`);
    });

  const members = yield* readJson(join(CORE, "members.json"), MemberRepos);
  const missing = members.filter((member) => !existsSync(join(CORE, member.dir, ".git")));

  yield* Console.log(`Core workspace bootstrap — ${CORE}\n`);

  for (const member of members) {
    if (!missing.includes(member)) yield* report("ok", `${member.dir}: present`);
  }

  const clones = yield* Effect.forEach(
    missing,
    (member) => cloneMember(member).pipe(Effect.map((out) => ({ member, ...out }))),
    { concurrency: "unbounded" },
  );

  for (const clone of clones) {
    const output = [clone.stdout, clone.stderr].filter(Boolean);
    if (clone.exitCode === 0) yield* report("ok", `${clone.member.dir}: cloned`, output);
    else yield* report("fail", `${clone.member.dir}: clone failed`, output);
  }

  if (missing.length > 0 || !existsSync(join(CORE, "node_modules"))) {
    const exitCode = yield* spawnInherit(["bun", "install"], CORE);
    if (exitCode === 0) yield* report("ok", "Root install complete");
    else yield* report("fail", `Root install failed (exit ${exitCode})`);
  } else {
    yield* report("ok", "Root install skipped: all members and node_modules are present");
  }

  if (failed) return yield* new ChecksFailed();
});

runScript(program);
