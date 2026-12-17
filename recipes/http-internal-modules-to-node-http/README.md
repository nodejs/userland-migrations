---
authors: vishalrajofficial
---

# DEP0199: `_http_*` Internal Modules to `node:http`

Rewrites imports of the internal `_http_agent`, `_http_client`, `_http_incoming`, `_http_outgoing` and `_http_server` modules (with or without the `node:` prefix) to import the same exports from the public `node:http` module. Handles ESM named imports, `import type`, re-exports, CommonJS destructuring and property access, and dynamic `import()`, keeps local aliases, and merges the migrated specifiers into an existing `node:http` import. See [DEP0199](https://nodejs.org/api/deprecations.html#DEP0199).

## Usage

Run this codemod with:

```sh
npx codemod @nodejs/http-internal-modules-to-node-http
```

## Examples

### ESM named imports

Imports are merged into one `node:http` import, and aliases are kept:

```diff
-import { Agent as CustomAgent } from '_http_agent';
-import { ServerResponse as Res, STATUS_CODES } from '_http_server';
+import { Agent as CustomAgent, ServerResponse as Res, STATUS_CODES } from 'node:http';
```

### CommonJS `require`

```diff
-const { Agent: HttpAgent } = require('_http_agent');
-const { Server, STATUS_CODES } = require('node:_http_server');
-const globalAgent = require('node:_http_agent').globalAgent;
+const { Agent: HttpAgent } = require('node:http');
+const { Server, STATUS_CODES } = require('node:http');
+const globalAgent = require('node:http').globalAgent;
```

### Public and internal-only exports in one import

The internal-only export stays on the internal module, and the declaration kind is kept:

```diff
-let { Agent, _private } = require('_http_agent');
+let { _private } = require('_http_agent');
+let { Agent } = require('node:http');
 Agent = null;
```

### Dynamic `import()`

```diff
-const { Server } = await import('_http_server');
-import('_http_agent').then((m) => new m.Agent());
+const { Server } = await import('node:http');
+import('node:http').then((m) => new m.Agent());
```

## Notes

The public exports that are migrated are:

| Module           | Exports                                                     |
| ---------------- | ----------------------------------------------------------- |
| `_http_agent`    | `Agent`, `globalAgent`                                      |
| `_http_client`   | `ClientRequest`                                             |
| `_http_incoming` | `IncomingMessage`                                           |
| `_http_outgoing` | `OutgoingMessage`, `validateHeaderName`, `validateHeaderValue` |
| `_http_server`   | `Server`, `ServerResponse`, `STATUS_CODES`                  |

### Limitations

The codemod leaves the following unchanged and prints a warning with the file and line, so you can migrate them by hand:

- `_http_common` and its internals, such as `HTTPParser`, which `node:http` does not expose.
- Namespace imports (`import * as server from '_http_server'`), `export *` re-exports, and modules assigned to a variable (`const agent = require('_http_agent')`).
- Destructuring with a rest element (`...rest`), and mixed public and internal-only destructuring in a declaration with several declarators.
- `import().then()` callbacks that use the module object in any way other than reading public exports from it.
- Re-exports and `import type` statements that mix public and internal-only exports.
