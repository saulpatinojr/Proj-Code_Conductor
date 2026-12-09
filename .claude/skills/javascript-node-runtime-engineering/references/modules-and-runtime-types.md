# Module systems, and what types do at runtime

Verified on 2026-12-08 against https://nodejs.org/api/packages.html, https://nodejs.org/api/modules.html, https://nodejs.org/api/esm.html, https://nodejs.org/api/typescript.html, https://nodejs.org/api/cli.html and https://nodejs.org/api/errors.html (the `latest` documentation that day described v26), and against the TypeScript sources named beside each statement.

Follow the repository's supported Node.js and TypeScript versions over this reference. Several facts below changed between release lines; check the lowest line the repository supports before relying on one.

## ESM and CommonJS interoperability

### Which system a file uses

| File | Treated as |
|---|---|
| `.mjs`, `.mts` | ES module |
| `.cjs`, `.cts` | CommonJS |
| `.js`, `.ts` with the nearest `package.json` `"type": "module"` | ES module |
| `.js`, `.ts` with `"type": "commonjs"` | CommonJS |
| `.js` with no `type` field | CommonJS, unless syntax detection finds ES module syntax (enabled by default from v22.7.0 and v20.19.0) |

Set `type` explicitly in every package. Relying on syntax detection costs a second parse and behaves differently on older lines.

Never fix one failing import by changing `type`, or the TypeScript `module` setting, for the whole package: it changes how every file is loaded and is a breaking change for consumers.

### Rules that differ between the two

- **File extensions.** In an ES module, a relative specifier needs its extension, and a directory needs its index file spelled out: `./lib/index.js`, not `./lib`. CommonJS `require` resolves both without them.
- **`__dirname` and `require`** do not exist in an ES module. Use `import.meta.dirname` and `import.meta.filename` (from v21.2.0 and v20.11.0; stable from v24.0.0 and v22.16.0), or derive the path from `import.meta.url` on older lines.
- **Importing CommonJS from an ES module.** `module.exports` arrives as the default export. Named imports work only when static analysis of the CommonJS source finds them, which is best-effort. When a named import is reported missing, import the default and read the property from it.
- **Top-level `await`** exists only in ES modules, and it changes who can load the module; see the next rule.

### `require()` of an ES module

| Node.js line | Behaviour |
|---|---|
| Before v20.17.0 and v22.0.0 | Throws `ERR_REQUIRE_ESM`; use dynamic `import()` from CommonJS |
| v20.17.0 to v20.18.x, v22.0.0 to v22.11.x | Works only behind `--experimental-require-module` |
| From v20.19.0, v22.12.0 and v23.0.0 | Works without a flag |
| From v25.4.0 | No longer experimental |

It works only when the module and everything it imports are synchronous. A top-level `await` anywhere in that graph throws `ERR_REQUIRE_ASYNC_MODULE`. The call returns the module namespace object, so a default export is read from its `default` property, unless the module opts into the `'module.exports'` export name (from v23.0.0 and v22.12.0).

Decision: a CommonJS service that must consume an ES-module-only dependency. If every supported line is v20.19.0, v22.12.0 or later and the dependency has no top-level `await`, `require` works and nothing needs restructuring. If an older line is supported, load it with `await import()` inside an async function, and accept that the dependency is then available only after start-up has awaited it. Converting the service to ES modules is a separate, authorised change.

TypeScript accepts `require()` of ES modules under `--module nodenext` from 5.8 and rejects it under `--module node18` (https://www.typescriptlang.org/docs/handbook/release-notes/typescript-5-8.html).

### `exports` and its conditions

- `exports` (from v12.7.0) defines the package's public entry points and hides everything else. Adding it to a package that had none stops deep imports from working, which is a breaking change.
- Node.js matches conditions in the order the keys are written, so order is part of the contract: within each condition put `"types"` first and `"default"` last.
- Conditions Node.js implements: `"node-addons"`, `"node"`, `"import"`, `"require"`, `"module-sync"` and `"default"`. `"import"` and `"require"` are mutually exclusive. `"module-sync"` matches either loader and expects an ES module without top-level `await`. `"types"`, `"browser"`, `"development"` and `"production"` are community conditions that tools read and Node.js ignores by default.

```json
{
  "type": "module",
  "exports": {
    ".": {
      "import": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
      "require": { "types": "./dist/index.d.cts", "default": "./dist/index.cjs" }
    },
    "./package.json": "./package.json"
  }
}
```

A declaration file describes one module format. A package that ships both formats with a single `.d.ts` can type-check for one kind of consumer and fail at runtime for the other; so the example nests a `"types"` entry under each of `"import"` and `"require"`, with `.d.ts` for the ES module build and `.d.cts` for the CommonJS build.

### Dual-package hazard

A package that ships a CommonJS build and an ES module build can be loaded twice in one process: once by an `import` and once by a `require`, possibly from different dependencies. The two copies do not share state. A registry, cache or singleton exists twice, and `instanceof` fails for an object created by the other copy. The Node.js documentation warns that using the `"import"` and `"require"` conditions together "can lead to some hazards" and refers to https://github.com/nodejs/package-examples for the patterns.

Ways out, with their cost:

| Approach | Cost |
|---|---|
| Ship one format. An ES-module-only package can be loaded by `require` on the lines in the table above when it has no top-level `await` | Consumers on older lines need dynamic `import()` |
| Keep the implementation in CommonJS and add a thin ES module wrapper that re-exports it | Named exports must be listed by hand |
| Ship both builds but keep all state in one file that both import | The stateful file must stay in one format |

## Runtime and compile time

**Types are erased.** After compilation or stripping, no annotation, interface, type alias or generic exists. Consequences that cause real defects:

- An annotation does not check a value. Data from outside has whatever shape it arrived with; validate it, as typescript-strict-engineering describes.
- An `as` assertion converts nothing. `value as number` on a string is still a string at runtime.
- An interface cannot be tested with `instanceof`, and a type parameter cannot be inspected. Runtime dispatch needs a runtime value such as a discriminant property.
- Overloads share one implementation, which must check its arguments itself.
- `target` and `lib` declare what the code may use. They add no polyfill. A `lib` entry for an API the runtime lacks compiles and then fails when called.

**Some TypeScript syntax is not erasable: it produces JavaScript.** `enum` declarations, namespaces that contain runtime code, parameter properties in constructors, and `import x = require()` or `export =` all emit code. `erasableSyntaxOnly` (TypeScript 5.8 and later) reports these, and angle-bracket assertions, as errors (https://www.typescriptlang.org/tsconfig/erasableSyntaxOnly.html).

Decision: a new set of named constants in a codebase that runs under type stripping, or wants to. Use a constant object and a derived union, which is plain JavaScript plus an erasable type:

```ts
export const Role = { Admin: 'admin', Member: 'member' } as const;
export type Role = (typeof Role)[keyof typeof Role];
```

Trade-off: an `enum` gives a distinct named type and existing code may rely on its runtime object. Do not convert an exported `enum` as a side effect of another task; that is a breaking change for consumers.

**Type-only imports must say so.** With `verbatimModuleSyntax` (TypeScript 5.0 and later) and under Node.js type stripping, an import without the `type` modifier stays in the output as a real import. If the name was only a type, the load fails or pulls in a module for no reason, sometimes creating an import cycle. Write `import type { Order } from './order.ts'`, or `import { load, type Order } from './order.ts'`.

### Node.js type stripping

Source: https://nodejs.org/api/typescript.html

| Fact | Holds from |
|---|---|
| Added behind `--experimental-strip-types` | v22.6.0 |
| Enabled by default | v23.6.0 and v22.18.0 |
| Stable | v25.2.0 and v24.12.0 |
| `--experimental-transform-types` available | v22.7.0, removed in v26.0.0 |
| Disabled with `--no-strip-types` | renamed to this in v25.2.0 and v24.12.0 |

What it does and does not do:

- It replaces type syntax with whitespace and performs no type checking. A type-check command is still a separate, required step.
- It ignores `tsconfig.json`. `paths` aliases are not resolved, and newer JavaScript syntax is not converted for older runtimes.
- It runs only erasable syntax. An `enum` or a parameter property is rejected, with `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` from v23.7.0 and v22.14.0.
- Extensions are mandatory and name the real file: `import './util.ts'`. `allowImportingTsExtensions` lets `tsc` accept that, and `rewriteRelativeImportExtensions` (TypeScript 5.7 and later) rewrites it to `.js` on emit.
- `.tsx` files are not supported.
- It refuses files under `node_modules`, so packages are still published as JavaScript with declarations. An experimental flag from v26.14.0 relaxes this for private workspace packages only.

The documentation recommends TypeScript 5.8 or later with `erasableSyntaxOnly`, `verbatimModuleSyntax`, `rewriteRelativeImportExtensions`, `module: nodenext` and `target: esnext` for code run this way.

Other single-file transpilers behave the same way in the respects that matter: they strip types file by file and verify nothing. `isolatedModules` makes the compiler report code such a tool cannot handle.

### Compiler and runtime settings that must agree

- TypeScript's `module` setting describes the loader. `node16`, `node18`, `node20` and `nodenext` apply Node.js rules, including mandatory extensions. `bundler` resolution is for code a bundler will process; code type-checked that way and then run directly by Node.js can compile and still fail to resolve at runtime.
- The major version of `@types/node` should match the lowest supported Node.js line, so that the compiler rejects APIs that line lacks.
- When a build step emits JavaScript, `--enable-source-maps` (stable from v15.11.0 and v14.18.0) maps stack traces back to the TypeScript source. Stripped files need no source map, because positions are preserved.
- TypeScript 6.0 changed several defaults, among them `strict: true`, `module: esnext`, `types: []` and `rootDir` as the `tsconfig.json` folder, and TypeScript 7.0 turns the options deprecated in 6.0 into errors (https://www.typescriptlang.org/docs/handbook/release-notes/typescript-6-0.html, https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/). A `tsconfig` that relied on an old default behaves differently after the upgrade, so state the options the build depends on.

## Not verified here

How individual bundlers, test runners and transpilers resolve `exports` conditions and handle the options above; the behaviour of runtimes other than Node.js; and JSON module import syntax on each release line. Check the tool's own documentation for the version the repository pins.
