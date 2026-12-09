# Type design decisions

Each rule states a decision, shows it on a small example, and names what the choice costs. Follow the repository's supported TypeScript version over anything here; version notes and their sources are in [boundaries-and-compatibility.md](boundaries-and-compatibility.md).

## Generics

**A type parameter earns its cost when it links two positions.** It links an argument to the return type, or one argument to another. A parameter that appears once links nothing: it is the constraint type with a longer error message.

```ts
// Used once: T adds nothing over its constraint.
declare function logAll<T extends { id: string }>(items: T[]): void;

// Same contract, shorter signature, clearer errors.
declare function logAll(items: readonly { id: string }[]): void;

// Earns its cost: the property type flows from the arguments to the result.
function pluck<T, K extends keyof T>(items: readonly T[], key: K): T[K][] {
  return items.map((item) => item[key]);
}
```

Trade-off: every parameter is something a reader must resolve in their head and the compiler must infer at each call. The typescript-eslint rule `no-unnecessary-type-parameters` reports parameters used once, where the repository enables it.

**Constrain a parameter to what the body uses, no more.** `K extends keyof T` lets the body index `T`; `T extends object` when the body only needs an object. An unconstrained `T` that the body then asserts into a shape is a hidden assertion.

**A parameter that appears only in the return type is an assertion the caller writes.** `declare function parseJson<T>(text: string): T` checks nothing: `parseJson<User>(text)` compiles for any text. Return `unknown` and validate, or take a schema argument so that `T` is inferred from a value that does the checking.

**Stop inference where it should not happen.** When one argument should decide `T` and another should only be checked against it, wrap the second in `NoInfer<T>` (TypeScript 5.4 and later). To keep literal types of an argument without asking callers for `as const`, use a `const` type parameter (5.0 and later) with a `readonly` constraint. With a mutable constraint such as `string[]`, TypeScript 5.0 to 5.2 fall back to the constraint, as the 5.0 release notes describe, and 5.3 and later infer a mutable tuple of literals. That change is https://github.com/microsoft/TypeScript/pull/55229, merged on 2023-08-26; its merge commit is in the `v5.3.2` tag and not in `v5.2.2` (repository history checked on 2026-12-08), and the 5.3 release notes do not mention it. A `readonly` constraint gives the same result on every version.

## Conditional types

**Use a conditional type when the output type really is a function of the input type and simpler tools do not express it.** Try these first: an indexed lookup, or two or three overloads.

```ts
interface ResultByKind {
  user: { id: string; email: string };
  order: { id: string; total: number };
}

// A lookup type: no conditional needed, and the error for a wrong kind names the valid keys.
declare function load<K extends keyof ResultByKind>(kind: K): Promise<ResultByKind[K]>;
```

A conditional type is the right tool for unwrapping, where no lookup exists:

```ts
type ElementOf<T> = T extends readonly (infer E)[] ? E : never;
type A = ElementOf<string[]>;            // string
type B = ElementOf<string[] | number[]>; // string | number
```

**Know when it distributes.** A conditional type whose checked type is a bare type parameter is applied to each member of a union separately. Wrap both sides in a tuple to test the union as a whole.

```ts
type ToArray<T> = T extends unknown ? T[] : never;
type C = ToArray<string | number>;       // string[] | number[]

type ToArrayWhole<T> = [T] extends [unknown] ? T[] : never;
type D = ToArrayWhole<string | number>;  // (string | number)[]
```

The same rule explains a common surprise: `T extends never ? X : Y` with `T` as `never` gives `never`, because there are no members to distribute over. Test for `never` with `[T] extends [never]`.

Trade-off: inside a generic function body a conditional type on an unresolved parameter stays unevaluated, so the implementation usually cannot satisfy it without an assertion. Errors mentioning a nested conditional are hard to read, and deep recursion can end in "Type instantiation is excessively deep and possibly infinite". Keep conditional types in named aliases with a comment giving an input and its result.

## Mapped types

**Derive a type from its source so the two cannot drift.** A hand-copied "update" shape goes stale the day a field is added.

```ts
interface Account { id: string; email: string; displayName: string }

type AccountPatch = Partial<Omit<Account, 'id'>>;
```

**Use a mapped type over a union's discriminant to force one entry per variant.**

```ts
type AppEvent =
  | { type: 'created'; id: string }
  | { type: 'deleted'; id: string; reason: string };

type Handlers = {
  [K in AppEvent['type']]: (event: Extract<AppEvent, { type: K }>) => void;
};
```

Adding a variant to `AppEvent` now fails to compile wherever a `Handlers` object lacks the new key.

A mapped type of the form `{ [K in keyof T]: ... }` keeps each property's optional and `readonly` modifiers; `-?` and `-readonly` remove them, and an `as` clause renames or filters keys.

Trade-off: editor hovers show the expanded result, not the intent, so name the alias well. Recursive mapped types such as a deep partial are slow to check and accept shapes nobody intended; at a public boundary prefer an explicit named type.

## Discriminated unions and exhaustive checks

**Model a closed set of states as a union with a literal discriminant, not as one object with optional fields.** The optional-field version permits states that cannot happen, such as a queued job with an error.

```ts
type Job =
  | { status: 'queued' }
  | { status: 'running'; startedAt: Date }
  | { status: 'failed'; error: Error };

function describe(job: Job): string {
  switch (job.status) {
    case 'queued':
      return 'waiting';
    case 'running':
      return `running since ${job.startedAt.toISOString()}`;
    case 'failed':
      return job.error.message;
    default: {
      const unreachable: never = job;
      throw new Error(`unhandled job status: ${JSON.stringify(unreachable)}`);
    }
  }
}
```

The `never` assignment turns a forgotten variant into a compile error at this function. The `throw` stays because data from outside can hold a status the types do not list. Where the repository enables it, the typescript-eslint rule `switch-exhaustiveness-check` reports the same omission.

Trade-off: every consumer that switches exhaustively must change when a variant is added, which is the point inside a codebase and a breaking change for an exported union. See the compatibility rules.

## Narrowing

**Prefer narrowing the compiler can verify.** `typeof`, `instanceof`, equality with a literal, a discriminant check and `in` are checked by the compiler. A type predicate and a type assertion are trusted, not checked.

**A type predicate is a promise in both directions.** `x is T` tells the compiler that `x` is `T` when the function returns true, and that `x` is not `T` when it returns false. A predicate that returns false for some `T` values gives wrong types in the `else` branch:

```ts
function isNonEmpty(value: string | undefined): value is string {
  return value !== undefined && value.length > 0;
}

declare const input: string | undefined;
if (!isNonEmpty(input)) {
  // The compiler now treats input as undefined, but it can be '' at runtime.
}
```

Fix it by making the predicate exact, here `value is string` with only the `undefined` test, and checking emptiness separately. The body of a predicate is never checked against its claim, so keep predicates small and test both outcomes. From TypeScript 5.5 the compiler infers a predicate for a function with no return annotation, one `return` and a boolean refinement of its parameter, so `items.filter((x) => x !== undefined)` narrows without a hand-written predicate; a truthiness test such as `(x) => !!x` on `number | undefined` is rightly not inferred, because false does not rule out `0`.

**`in` tests presence, not type.** `'name' in value` narrows a union to the members that declare `name`. When no member declares it, TypeScript 4.9 and later intersect the type with `Record<'name', unknown>`, so the property is `unknown` and still has to be narrowed. `in` is also true for inherited properties.

**Use `satisfies` to check a value against a type without widening it.**

```ts
const retryPolicy = {
  read: { attempts: 3, backoffMs: 100 },
  write: { attempts: 1, backoffMs: 0 },
} satisfies Record<'read' | 'write', { attempts: number; backoffMs: number }>;
```

A missing or misspelt key is an error, and `retryPolicy.read` keeps its own shape. An annotation would also check it but would widen the value to the annotated type. An `as` assertion would check much less. `satisfies` needs TypeScript 4.9 or later.

**Treat `as` and the non-null `!` as unchecked claims.** Each one is a place where the program can be wrong while compiling. Use one only where the compiler cannot know a fact that the surrounding code guarantees, put it next to that guarantee, and prefer a narrowing check that would throw. A double assertion through `unknown` to an unrelated type needs a written reason, and is not acceptable as a way to get past an error.

## Inference and annotations

**Let inference work inside a module; annotate at the exported boundary.** Locals, callback parameters and private helpers read better inferred, and an annotation there can only repeat or widen the type. Exported functions get annotated parameters and return types.

```ts
// Without a return annotation, a careless edit to the body silently changes the
// public type, and the error appears in some distant caller.
export function findAccount(id: string): Account | undefined {
  return accounts.get(id);
}
```

The annotation pins the contract, puts the error in the function that broke it, keeps private types out of the emitted declaration, and reduces what the compiler must compute for importers. `isolatedDeclarations` (TypeScript 5.5 and later) enforces it for exports.

Do not annotate where it loses information: `const mode: string = 'strict'` discards the literal type that `const mode = 'strict'` keeps.

## Advanced or simple

Advanced types pay for themselves when:

- they remove a runtime failure callers would otherwise hit, such as a handler missing for a new event;
- they derive one type from another, so a change in the source reaches every dependent type;
- many call sites share the benefit.

Simpler types are preferable when:

- the type-level code is longer or harder to follow than the runtime code it protects;
- one or two call sites use it, where an overload or a plain union says the same thing;
- the error for a wrong call is unreadable. Test this: write the wrong call and read the message a teammate would get;
- type-check time rises. Measure with `tsc --extendedDiagnostics` before and after, and use `tsc --generateTrace` to find the expensive types. The TypeScript team's performance notes advise interfaces with `extends` over intersections for object composition, return-type annotations, and naming complex types so the compiler can cache them.

Keep a type-level test beside any non-trivial type: an assignment that must compile and a line marked `// @ts-expect-error` that must not. That comment belongs in such tests and beside a reported compiler defect, with a reason; it is not a way to ship code that does not type-check.

## Sources

Version statements in this file were verified on 2026-12-08 against the TypeScript release notes: https://www.typescriptlang.org/docs/handbook/release-notes/typescript-4-9.html (`satisfies`, `in` narrowing), https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-0.html (`const` type parameters), https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-4.html (`NoInfer`) and https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-5.html (inferred type predicates, `isolatedDeclarations`).

Not verified here: the exact wording of compiler error messages in each version, and the availability of each typescript-eslint rule in the repository's installed plugin version.
