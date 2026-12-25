// Runs the doctor as a child process on a throwaway Core in a temp folder, so no test reads or changes this checkout.
import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A Core with two members: the app canvas/packages/studio depends on sequence/packages/sequence. */
function makeCore(studio: { readonly dependencies?: Record<string, string> } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "doctor-core-")));
  roots.push(root);
  const write = (path: string, content: unknown) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content));
  };
  cpSync(import.meta.dir, join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "node_modules/@codecaine-ai"), { recursive: true });
  // One link for each package, because the doctor follows a linked scope folder but never a linked package.
  const installed = join(import.meta.dir, "../node_modules");
  mkdirSync(join(root, "node_modules/@effect"));
  for (const dep of ["effect", ...readdirSync(join(installed, "@effect")).map((name) => `@effect/${name}`)]) {
    symlinkSync(realpathSync(join(installed, dep)), join(root, "node_modules", dep));
  }
  write("package.json", { name: "core", workspaces: ["canvas/packages/*", "sequence/packages/*"] });
  write("members.json", []);
  write("canvas/packages/studio/package.json", {
    name: "@codecaine-ai/studio",
    dependencies: { "@codecaine-ai/sequence": "workspace:*", ...studio.dependencies },
  });
  write("canvas/packages/studio/vite.config.ts", "export default {};\n");
  write("sequence/packages/sequence/package.json", { name: "@codecaine-ai/sequence" });
  const link = (name: string, dir: string) => symlinkSync(join(root, dir), join(root, "node_modules/@codecaine-ai", name));
  link("studio", "canvas/packages/studio");
  return { root, write, link };
}

/** The lines of one doctor finding: its title line and the indented lines below it. */
function finding(root: string, title: string, ...args: ReadonlyArray<string>): string {
  const run = Bun.spawnSync([process.execPath, join(root, "scripts/doctor.ts"), ...args], { cwd: root });
  const lines = run.stdout.toString().split("\n");
  const start = lines.findIndex((line) => line.slice(2).startsWith(title));
  if (start === -1) throw new Error(`no "${title}" finding in:\n${run.stdout}${run.stderr}`);
  const end = lines.findIndex((line, index) => index > start && !line.startsWith("    "));
  return lines.slice(start, end).join("\n");
}

test("the vite audit fails on a real member copy in Core/node_modules", () => {
  const core = makeCore();
  core.write("node_modules/@codecaine-ai/sequence/package.json", { name: "@codecaine-ai/sequence" });

  const audit = finding(core.root, "Vite prebundle audit");

  expect(audit).toStartWith("✗");
  expect(audit).toContain("real copy: node_modules/@codecaine-ai/sequence");
  expect(audit).toContain('optimizeDeps: { exclude: ["@codecaine-ai/sequence"] }');
});

test("the protocol check flags every git form of a Codecaine repo and no other spec", () => {
  const pins = {
    "git-https": "git+https://github.com/Codecaine-AI/sequence.git#main",
    shorthand: "Codecaine-AI/sequence",
    "github-shorthand": "github:Codecaine-AI/sequence#feat/x",
    https: "https://github.com/Codecaine-AI/sequence.git",
    "https-no-suffix": "https://github.com/Codecaine-AI/sequence",
    scp: "git@github.com:Codecaine-AI/sequence.git#v1",
    ssh: "ssh://git@github.com/Codecaine-AI/sequence.git",
    subfolder: "Codecaine-AI/sequence/packages/sequence",
  };
  const allowed = {
    range: "^1.0.0",
    alias: "npm:@codecaine-ai/sequence@1.0.0",
    tarball: "https://github.com/Codecaine-AI/sequence/releases/download/v1/sequence.tgz",
    "other-owner": "https://github.com/someone/sequence.git",
  };
  const core = makeCore({ dependencies: { ...pins, ...allowed } });
  core.link("sequence", "sequence/packages/sequence");

  const flagged = [...finding(core.root, "Rogue dep protocols").matchAll(/package\.json: "([^"]+)"/g)].map((match) => match[1]);

  expect(flagged).toEqual(Object.keys(pins));
});

test("a consumer that resolves a member to a vendored copy gets the command that fixes it", () => {
  const core = makeCore();
  core.link("sequence", "sequence/packages/sequence");
  core.write("vendored/package.json", { name: "@codecaine-ai/sequence" });
  const nested = join(core.root, "canvas/node_modules/@codecaine-ai/sequence");
  mkdirSync(dirname(nested), { recursive: true });
  symlinkSync(join(core.root, "vendored"), nested);

  const resolution = finding(core.root, "Consumer workspace resolution");

  expect(resolution).toStartWith("✗");
  expect(resolution).toContain(`FIX: rm -rf "${nested}"`);
  expect(resolution).toContain(`(cd "${core.root}" && bun install)`);
});

test("the fix for a node_modules shared with another checkout removes the link, not the other checkout's entry", () => {
  const core = makeCore();
  core.link("sequence", "sequence/packages/sequence");
  core.write("other/node_modules/@codecaine-ai/sequence/package.json", { name: "@codecaine-ai/sequence" });
  const shared = join(core.root, "canvas/node_modules");
  symlinkSync(join(core.root, "other/node_modules"), shared);

  const removals = finding(core.root, "Consumer workspace resolution").match(/rm -rf .*/g);

  expect(removals).toEqual([`rm -rf "${shared}"`]);
});

test("--fix cleans a member but not another checkout inside it", () => {
  const core = makeCore();
  core.link("sequence", "sequence/packages/sequence");
  core.write("canvas/.git/HEAD", "ref: refs/heads/main\n");
  core.write("canvas/.claude/worktrees/task/.git", "gitdir: /elsewhere\n");
  const own = "canvas/node_modules";
  const other = "canvas/.claude/worktrees/task/node_modules";
  for (const dir of [own, other]) {
    core.write(`${dir}/@codecaine-ai/sequence/package.json`, { name: "@codecaine-ai/sequence" });
    core.write(`${dir}/.vite/deps/_metadata.json`, "{}");
  }

  finding(core.root, "Shadowing node_modules", "--fix");

  const left = [own, other].flatMap((dir) =>
    [`${dir}/@codecaine-ai/sequence`, `${dir}/.vite`].filter((path) => existsSync(join(core.root, path))),
  );
  expect(left).toEqual([`${other}/@codecaine-ai/sequence`, `${other}/.vite`]);
});
