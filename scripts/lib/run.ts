// The one runner of the Core scripts, and the edges they share: child processes and JSON files.
import { readFileSync } from "node:fs";
import { BunRuntime } from "@effect/platform-bun";
import { Cause, Console, Data, Effect, Schema } from "effect";

/** A script stops with a message for the person who ran it. The runner prints "✗ <message>" to stderr and exits 1. */
export class ScriptFailed extends Data.TaggedError("ScriptFailed")<{ readonly message: string }> {}

/** The script already printed what failed. The runner prints nothing more and exits 1. */
export class ChecksFailed extends Data.TaggedError("ChecksFailed")<{}> {}

/** A child process could not start, such as an executable that is not on PATH. */
export class SpawnFailed extends Data.TaggedError("SpawnFailed")<{ readonly command: string; readonly cause: unknown }> {}

/** A JSON file could not be read, or does not have the expected shape. */
export class JsonFileInvalid extends Data.TaggedError("JsonFileInvalid")<{ readonly path: string; readonly cause: unknown }> {}

const report = (cause: Cause.Cause<unknown>) => {
  if (Cause.hasInterruptsOnly(cause)) return Effect.void;
  const error = Cause.squash(cause);
  if (error instanceof ChecksFailed) return Effect.void;
  if (error instanceof ScriptFailed) return Console.error(`✗ ${error.message}`);
  if (error instanceof SpawnFailed) return Console.error(`✗ ${error.command} could not start: ${String(error.cause)}`);
  if (error instanceof JsonFileInvalid) return Console.error(`✗ ${error.path} is not valid: ${String(error.cause)}`);
  return Console.error(Cause.pretty(cause));
};

/** Runs a script's program as the main fiber: exit 0 on success, 1 on a failure, 130 on Ctrl-C after finalizers run. */
export const runScript = <E>(program: Effect.Effect<void, E>): void =>
  program.pipe(Effect.tapCause(report), BunRuntime.runMain({ disableErrorReporting: true }));

/** What a finished child process printed, and its exit code. */
export interface Output {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const startFailed = (cmd: ReadonlyArray<string>) => (cause: unknown) => new SpawnFailed({ command: cmd[0] ?? "", cause });

/** Runs a command to its end and collects its output. Interrupting the effect kills the child. */
export const spawnOutput = (cmd: ReadonlyArray<string>, cwd?: string): Effect.Effect<Output, SpawnFailed> =>
  Effect.tryPromise({
    try: async (signal) => {
      const proc = Bun.spawn([...cmd], { ...(cwd === undefined ? {} : { cwd }), stdout: "pipe", stderr: "pipe", signal });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { stdout, stderr, exitCode };
    },
    catch: startFailed(cmd),
  });

/** Runs a command on this terminal (stdin, stdout and stderr) and returns its exit code. Interrupting the effect kills the child. */
export const spawnInherit = (cmd: ReadonlyArray<string>, cwd: string): Effect.Effect<number, SpawnFailed> =>
  Effect.tryPromise({
    try: (signal) => Bun.spawn([...cmd], { cwd, stdio: ["inherit", "inherit", "inherit"], signal }).exited,
    catch: startFailed(cmd),
  });

/** Reads a text file. */
export const readText = (path: string): Effect.Effect<string, JsonFileInvalid> =>
  Effect.try({ try: () => readFileSync(path, "utf8"), catch: (cause) => new JsonFileInvalid({ path, cause }) });

/** Decodes the JSON text of the file at `path` with a Schema. */
export const decodeJson = <S extends Schema.Decoder<unknown>>(path: string, text: string, schema: S) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(
    Effect.mapError((cause) => new JsonFileInvalid({ path, cause })),
  );

/** Reads a JSON file and decodes it with a Schema. */
export const readJson = <S extends Schema.Decoder<unknown>>(path: string, schema: S) =>
  readText(path).pipe(Effect.flatMap((text) => decodeJson(path, text, schema)));

/** Any JSON object, with its keys in file order. */
export const JsonObject = Schema.Record(Schema.String, Schema.Unknown);

/** The fields of a package.json that the scripts read. Other fields pass through untouched. */
export const Manifest = Schema.Struct({
  name: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  private: Schema.optional(Schema.Boolean),
  workspaces: Schema.optional(Schema.Array(Schema.String)),
  scripts: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  main: Schema.optional(Schema.String),
  types: Schema.optional(Schema.String),
  bin: Schema.optional(Schema.Unknown),
  exports: Schema.optional(Schema.Unknown),
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  peerDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  optionalDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type Manifest = typeof Manifest.Type;

/** The dependency fields of a manifest. */
export const DEP_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies", "devDependencies"] as const;

/** members.json: the member repos and where bootstrap clones each from. */
export const MemberRepos = Schema.Array(Schema.Struct({ dir: Schema.String, remote: Schema.String }));
