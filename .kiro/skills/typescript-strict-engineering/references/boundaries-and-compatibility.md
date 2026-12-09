# Typed APIs, trust boundaries and compatibility

Follow the repository's supported TypeScript and Node.js versions over anything here. Version-dependent statements carry the version from which they hold, and the sources are listed at the end with the date they were checked.

## Type-safe API design

**Make states that cannot happen impossible to write.** Use a union of shapes, not a bag of optional fields; see the discriminated-union rule in [type-design.md](type-design.md).

**Accept the widest input the function can handle and return the most specific type it can promise.** A parameter typed `readonly Item[]` accepts both mutable and read-only arrays and states that the function does not modify it. A return type of `Account` is more useful to callers than `Account | undefined` when absence is impossible.

**Prefer an options object to positional flags.** `retry(task, { attempts: 3, jitter: true })` survives a new option; `retry(task, 3, true)` does not, and two booleans in a row get swapped.

**Decide how expected failures are reported, once per codebase.** Returning a discriminated result forces the caller to handle the failure:

```ts
type ParseResult<T> =
  | { ok: true; value: T }
  | { ok: false; issues: readonly string[] };
```

Throwing keeps the happy path short and suits failures the caller cannot handle. Trade-off: result types are verbose and spread through signatures; exceptions are invisible in the type. Follow the convention the repository already has.

**Brand an identifier only where mixing two of them would be a real bug.**

```ts
type AccountId = string & { readonly __brand: 'AccountId' };

function toAccountId(raw: string): AccountId {
  if (!/^acc_[a-z0-9]{12}$/.test(raw)) throw new Error('invalid account id');
  return raw as AccountId;
}
```

The assertion sits inside the one function that validates. Trade-off: every creation point needs that function, and test fixtures get noisier. Worth it for identifiers that cross many layers, not for every string.

**Keep a dependency's types out of your public signatures** unless that package is a peer dependency. Otherwise a consumer's version of it and yours must agree for your declarations to type-check.

**Distinguish a missing property from one set to `undefined` when the difference matters.** `exactOptionalPropertyTypes` (TypeScript 4.4 and later) makes `{ name?: string }` reject an explicit `undefined`, and `noUncheckedIndexedAccess` (4.1 and later) adds `undefined` to indexed reads. Both surface many existing errors when switched on; propose them as their own change, not inside a feature.

## Runtime validation at trust boundaries

Types are erased before the program runs. A type on a value that came from outside is a claim nobody checked. Treat these as `unknown` until validated: request bodies, query strings and headers, environment variables, files, the result of `JSON.parse`, database rows, queue messages, responses from other services, browser storage, and anything a model or a tool produced.

**Define the schema once and derive the static type from it.** The example uses Zod because many TypeScript repositories do; use the library the repository already has, and check its installed version for option names.

```ts
import { z } from 'zod';

const CreateOrder = z.object({
  sku: z.string().min(1).max(64),
  quantity: z.number().int().positive().max(1000),
});

type CreateOrder = z.infer<typeof CreateOrder>;

export function parseCreateOrder(input: unknown): CreateOrder {
  return CreateOrder.parse(input);
}
```

A hand-written `interface CreateOrder` next to a separate validator drifts: one day the interface gains a field the validator does not check. Deriving the type removes that failure.

Rules that go with it:

- Validate once, at the edge, and pass the typed value inward. Inner code should not re-validate, and must not use an assertion in place of validation.
- Put limits in the schema: string length, array length, numeric range. A shape check alone still lets an oversized payload through.
- Decide whether unknown keys are rejected or dropped, and say so in the schema.
- Convert a validation failure into the boundary's error in one place, without echoing secrets or the whole payload back.
- `JSON.parse` returns `any`. Assign its result to `unknown` straight away so nothing uses it before the schema does.
- Validate what you send across a boundary too, when the other side depends on the contract.

Trade-off: parsing costs time on every call and derived types make noisier hovers. Keep validation at boundaries, not in inner loops, and measure before removing it for speed.

With no schema library and no approval to add one, write a small guard that narrows from `unknown` with `typeof`, `Array.isArray` and `in`, and test it with malformed input.

## Public API compatibility

The public API of a TypeScript package is every type and value reachable from its entry points, in the emitted declarations. A change is judged by what it does to code that consumers already wrote.

**Inputs may widen and outputs may narrow. Treat everything else as breaking until shown otherwise.** An input is something consumers construct or pass in. An output is something they receive or read.

| Change to an exported type or declaration | Breaking? | Why |
|---|---|---|
| Remove or rename an export, or a subpath in `exports` | Yes | Imports stop resolving |
| Add a required property to a type consumers construct, or a required parameter | Yes | Existing calls no longer type-check |
| Add an optional property to a type consumers construct | Usually no | Existing objects still fit |
| Widen a return type, for example `string` to `string \| undefined` | Yes | Consumers must handle a case they did not have |
| Narrow an accepted parameter type | Yes | Some existing arguments are rejected |
| Add a member to a union or enum that consumers receive | Yes for anyone who switches exhaustively | Their `never` check fails, or their runtime default branch runs |
| Make an output property optional | Yes | Unconditional reads stop compiling |
| Make an input property `readonly` | Usually no | `readonly` does not affect assignability, so existing arguments still fit; only code that mutates a value annotated with the type stops compiling |
| Change the number, order, constraint or default of type parameters | Yes | Explicit type arguments and inference both change |
| Replace a class with an interface or a type alias | Yes | The runtime value, `instanceof` and `new` disappear |
| Replace an `enum` with a union of literals | Yes | The runtime object and its member names disappear |
| Use newer syntax in emitted declarations | Yes for consumers on an older compiler | Their compiler cannot parse the file |
| Change module format, the `exports` map or the `types` condition | Yes | Resolution differs by consumer and by module setting |
| Add a new export or a new optional parameter at the end | Usually no | Check for name clashes with consumers' wildcard re-exports |

How to check, in order of strength:

1. Emit declarations before and after the change and compare them. Use the repository's API report tool if it has one.
2. Compile a small consumer fixture, or the repository's type tests, against the new declarations.
3. Check each supported TypeScript version in the repository's matrix when declarations use newer syntax.

A consumer with `skipLibCheck` enabled will not see errors inside your declaration files, so a clean consumer build does not prove the declarations are sound. TypeScript itself does not follow semantic versioning, so a compiler upgrade can change what type-checks; treat it as a change to test, not a routine bump.

## Suppressions

A compiler error is information. Fix the type, the code or the data.

- Never use `any`, a double assertion or a `// @ts-ignore` comment to make an error go away. `@ts-ignore` keeps hiding the line after the original problem is fixed and hides new errors on the same line.
- Do not exclude a file from type-checking, add `// @ts-nocheck`, or lower a strictness option to get a change through.
- Where a suppression is truly needed, such as a defect in a dependency's types, use `// @ts-expect-error` with the reason and a link to the report. It fails the build once the error is gone, so it cannot outlive its cause.
- List every suppression added in the completion report.

## Version notes

Verified on 2026-12-08 against the sources below. `latest` on npm was TypeScript 7.0.2 that day.

| Fact | Holds from | Source |
|---|---|---|
| `noUncheckedIndexedAccess`; `--generateTrace` | 4.1 | https://www.typescriptlang.org/tsconfig/ |
| `useUnknownInCatchVariables`, part of `strict`; `exactOptionalPropertyTypes` | 4.4 | https://www.typescriptlang.org/tsconfig/ |
| `satisfies`; `in` narrows unlisted properties to `Record<key, unknown>` | 4.9 | https://www.typescriptlang.org/docs/handbook/release-notes/typescript-4-9.html |
| `const` type parameters; `verbatimModuleSyntax` | 5.0 | https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-0.html |
| `using` and `await using` declarations | 5.2 | https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-2.html |
| `NoInfer<T>` | 5.4 | https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-4.html |
| Inferred type predicates; `isolatedDeclarations` | 5.5 | https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-5.html |
| `erasableSyntaxOnly`; `--module node18`; `require()` of ES modules accepted under `--module nodenext` | 5.8 | https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-8.html |
| `strict` defaults to `true`; `module` defaults to `esnext`; `types` defaults to `[]`; `rootDir` defaults to the `tsconfig.json` folder; `target: es5`, `baseUrl`, `moduleResolution: node10` and `esModuleInterop: false` deprecated | 6.0 | https://www.typescriptlang.org/docs/handbook/release-notes/typescript-6-0.html |
| The options deprecated in 6.0 are hard errors; the compiler is a native port with no programmatic API in 7.0, so tools that need the API run beside it on 6.0 | 7.0 | https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/ |

The advice on interfaces, return annotations and named types for type-check speed comes from https://github.com/microsoft/TypeScript/wiki/Performance, read on 2026-12-08. The typescript-eslint rule names used in this skill were checked against https://typescript-eslint.io/rules/ on the same day.

Not verified here: the behaviour of any particular schema library version, and how each bundler or transpiler treats the options above. Check the repository's installed versions.
