// Runs the release as a child process on a throwaway Core in a temp folder. Its PATH holds only a fake npm that
// records each call, so no test can reach a registry, an npm token or this checkout.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

type Fields = Readonly<Record<string, Readonly<Record<string, string>>>>;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const FAKE_NPM = `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const manifest = args[0] === "publish" ? JSON.parse(readFileSync("package.json", "utf8")) : undefined;
appendFileSync(process.env.NPM_LOG, JSON.stringify({ args, manifest }) + "\\n");
if (args[0] === "view") {
  console.error("npm error code E404");
  process.exit(1);
}
if (args[0] === "pack") console.log(JSON.stringify([{ files: [{ path: "package.json" }] }]));
`;

/** A Core with the public packages a, b (depends on a) and c, none of them on npm. `extra` adds dependency fields. */
function makeCore(extra: { readonly b?: Fields; readonly c?: Fields } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "release-core-")));
  roots.push(root);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  cpSync(import.meta.dir, join(root, "scripts"), { recursive: true });
  const installed = join(import.meta.dir, "../node_modules");
  mkdirSync(join(root, "node_modules/@effect"), { recursive: true });
  for (const dep of ["effect", ...readdirSync(join(installed, "@effect")).map((name) => `@effect/${name}`)]) {
    symlinkSync(realpathSync(join(installed, dep)), join(root, "node_modules", dep));
  }
  write("package.json", JSON.stringify({ name: "core", workspaces: ["kit/packages/*"] }));
  write("kit/LICENSE", "MIT\n");
  const packages = { a: {}, b: { ...extra.b, dependencies: { "@x/a": "workspace:*", ...extra.b?.dependencies } }, c: extra.c ?? {} };
  const manifests = Object.entries(packages).map(([name, fields]) => {
    const path = `kit/packages/${name}/package.json`;
    write(path, JSON.stringify({ name: `@x/${name}`, version: "1.2.3", ...fields }));
    return join(root, path);
  });
  write("bin/npm", FAKE_NPM);
  chmodSync(join(root, "bin/npm"), 0o755);

  const read = () => manifests.map((path) => readFileSync(path, "utf8"));
  const before = read();
  return (...args: ReadonlyArray<string>) => {
    const log = join(root, "npm.log");
    const run = Bun.spawnSync([process.execPath, join(root, "scripts/release.ts"), ...args], {
      cwd: root,
      env: { PATH: join(root, "bin"), HOME: root, TMPDIR: root, NPM_LOG: log },
    });
    const npm: Array<{ args: string[]; manifest?: Record<string, unknown> }> = existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      : [];
    return { exitCode: run.exitCode, stderr: run.stderr.toString(), npm, unchanged: Bun.deepEquals(read(), before) };
  };
}

test.each([
  ["check", ["check"]],
  ["--dryrun", ["--dryrun"]],
  ["--chek", ["--dry-run", "--chek"]],
  ["--dry-run", ["bump", "kit", "patch", "--dry-run"]],
])("an argument the release does not know (%s) stops it before any step", (unknown, args) => {
  const release = makeCore()(...args);

  expect(release.exitCode).toBe(1);
  expect(release.stderr).toContain(`unknown argument: ${unknown}\n`);
  expect(release.npm).toEqual([]);
  expect(release.unchanged).toBe(true);
});

test("a dependency that only Core can resolve stops the release before the first publish", () => {
  const release = makeCore({
    b: {
      dependencies: { file: "file:../../.mirror/ui.tgz", tarball: "vendor/ui.tgz", dot: "../ui" },
      peerDependencies: { link: "link:ui" },
    },
    c: { optionalDependencies: { absolute: "/opt/ui", home: "~/ui" }, devDependencies: { dev: "file:../ui" } },
  })();

  expect(release.exitCode).toBe(1);
  expect(release.npm.filter((call) => call.args[0] === "publish")).toEqual([]);
  expect(release.stderr.split("\n").filter((line) => line.startsWith("  "))).toEqual([
    "  @x/b: dependencies.file is file:../../.mirror/ui.tgz",
    "  @x/b: dependencies.tarball is vendor/ui.tgz",
    "  @x/b: dependencies.dot is ../ui",
    "  @x/b: peerDependencies.link is link:ui",
    "  @x/c: optionalDependencies.absolute is /opt/ui",
    "  @x/c: optionalDependencies.home is ~/ui",
    "  @x/c: devDependencies.dev is file:../ui",
  ]);
});

test("a workspace dependency on a package outside Core stops the release before the first publish", () => {
  const release = makeCore({ c: { dependencies: { "@x/gone": "workspace:*" } } })();

  expect(release.exitCode).toBe(1);
  expect(release.npm.filter((call) => call.args[0] === "publish")).toEqual([]);
  expect(release.stderr).toContain("@x/c has dependencies.@x/gone: workspace:*");
});

test("a release with registry, alias, git and URL dependencies publishes every package in order", () => {
  const portable = {
    range: "~1.2.0",
    any: "*",
    alias: "npm:typescript@5.9.3",
    git: "github:someone/ui#v1",
    url: "https://example.com/ui.tgz",
  };

  const release = makeCore({ c: { dependencies: portable } })("--dry-run");

  expect(release.exitCode).toBe(0);
  const published = release.npm.filter((call) => call.args[0] === "publish");
  expect(published.map((call) => [call.args, call.manifest?.name, call.manifest?.dependencies])).toEqual([
    [["publish", "--dry-run"], "@x/a", undefined],
    [["publish", "--dry-run"], "@x/b", { "@x/a": "^1.2.3" }],
    [["publish", "--dry-run"], "@x/c", portable],
  ]);
  expect(release.unchanged).toBe(true);
});
