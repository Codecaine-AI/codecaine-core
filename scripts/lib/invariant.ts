// The local copy of @codecaine/invariant (plan question Q3). A link to stack-port
// breaks outside the codebases folder layout, so the repo keeps this copy. It is
// the only module where the gate allows a throw.
import { Data } from "effect"

/** A state the code makes impossible was reached: a programmer error, never a user error. */
export class InvariantViolation extends Data.Error<{ readonly message: string }> {}

/**
 * Asserts a state the code makes impossible. When the condition is false it
 * throws an InvariantViolation. Inside an Effect (Effect.gen, Effect.fn,
 * Effect.sync) the throw becomes a defect, the same as Effect.die. Never use
 * it for anything a user, an input, the network or a file can cause.
 */
export function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InvariantViolation({ message })
}
