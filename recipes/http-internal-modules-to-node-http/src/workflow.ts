import type { Edit, Range, SgNode, SgRoot } from '@codemod.com/jssg-types/main';
import type Js from '@codemod.com/jssg-types/langs/javascript';
import {
	getNodeImportStatements,
	getNodeImportCalls,
} from '@nodejs/codemod-utils/ast-grep/import-statement';
import { getNodeRequireCalls } from '@nodejs/codemod-utils/ast-grep/require-call';
import { removeLines } from '@nodejs/codemod-utils/ast-grep/remove-lines';

/**
 * Public exports supported by each internal HTTP module under DEP0199.
 */
const MODULE_EXPORTS: Record<string, ReadonlySet<string>> = {
	_http_agent: new Set(['Agent', 'globalAgent']),
	_http_client: new Set(['ClientRequest']),
	_http_incoming: new Set(['IncomingMessage']),
	_http_outgoing: new Set([
		'OutgoingMessage',
		'validateHeaderName',
		'validateHeaderValue',
	]),
	_http_server: new Set(['Server', 'ServerResponse', 'STATUS_CODES']),
};

const TARGET_MODULES = Object.keys(MODULE_EXPORTS);

function getInternalModuleName(specifier: string): string | null {
	const cleaned = specifier.replace(/^node:/, '');
	if (cleaned in MODULE_EXPORTS) {
		return cleaned;
	}
	return null;
}

function warn(root: SgRoot<Js>, node: SgNode<Js>, message: string): void {
	const { start } = node.range();
	console.warn(
		`${root.filename()}:${start.line + 1}:${start.column + 1}: ${message}`,
	);
}

/**
 * `'node:http'`, quoted the same way as `source`, to keep the file's quote style.
 */
function nodeHttpSpecifier(source: SgNode<Js>): string {
	const quote = source.text().startsWith('"') ? '"' : "'";
	return `${quote}node:http${quote}`;
}

/**
 * Whether the string `str` is a module specifier: the source of an import or
 * export statement, or the argument of `require()` or `import()`.
 */
function isModuleSpecifier(str: SgNode<Js>): boolean {
	const parent = str.parent();
	if (!parent) return false;
	if (parent.is('import_statement') || parent.is('export_statement')) {
		return true;
	}
	if (!parent.is('arguments')) return false;

	const fn = parent.parent()?.field('function');
	return (
		!!fn &&
		(fn.is('import') || (fn.is('identifier') && fn.text() === 'require'))
	);
}

/**
 * Whether a destructuring pattern only takes exports in `exports`. A rest
 * element (`...rest`) also takes the other exports, so it never qualifies.
 */
function destructuresOnlyPublicExports(
	pattern: SgNode<Js>,
	exports: ReadonlySet<string>,
): boolean {
	if (pattern.find({ rule: { kind: 'rest_pattern' } })) return false;

	const props = pattern.findAll({
		rule: {
			any: [
				{ kind: 'shorthand_property_identifier_pattern' },
				{ kind: 'pair_pattern' },
			],
		},
	});

	return (
		props.length > 0 &&
		props.every((p) => {
			const key = p.is('pair_pattern')
				? p.field('key')?.text() || ''
				: p.text();
			return exports.has(key);
		})
	);
}

/**
 * Whether the callback of `import('_http_*').then(callback)` only reads
 * exports in `exports` from the module object. The module object must be
 * destructured, or used only as `m.<export>`: any other use, such as passing
 * `m` along or reading an internal export, means the callback may need more
 * than `node:http` provides.
 */
function callbackUsesOnlyPublicExports(
	callback: SgNode<Js>,
	exports: ReadonlySet<string>,
): boolean {
	const param =
		callback.field('parameter') ??
		callback.field('parameters')?.find({
			rule: { any: [{ kind: 'identifier' }, { kind: 'object_pattern' }] },
		});
	if (!param) return false;

	if (param.is('object_pattern')) {
		return destructuresOnlyPublicExports(param, exports);
	}
	if (!param.is('identifier')) return false;

	const body = callback.field('body');
	if (!body) return false;

	const name = param.text();
	const nameRegex = `^${name.replace(/\$/g, '\\$')}$`;

	// `{ m }` passes the whole module object along.
	if (
		body.find({
			rule: { kind: 'shorthand_property_identifier', regex: nameRegex },
		})
	) {
		return false;
	}

	const refs = body.findAll({ rule: { kind: 'identifier', regex: nameRegex } });

	return (
		refs.length > 0 &&
		refs.every((ref) => {
			const parent = ref.parent();
			if (!parent?.is('member_expression')) return false;
			return exports.has(parent.field('property')?.text() ?? '');
		})
	);
}

type SpecifierInfo = {
	node: SgNode<Js>;
	text: string;
	imported: string;
	local: string;
};

type ImportStatementInfo = {
	statement: SgNode<Js>;
	sourceNode: SgNode<Js>;
	rawSource: string;
	internalMod: string;
	supported: SpecifierInfo[];
	unsupported: SpecifierInfo[];
};

/**
 * Handle DEP0199: migrate internal Node.js HTTP modules (_http_*) to node:http.
 */
export default function transform(root: SgRoot<Js>): string | null {
	const rootNode = root.root();
	const edits: Edit[] = [];
	const linesToRemove: Range[] = [];
	const nl = rootNode.text().includes('\r\n') ? '\r\n' : '\n';

	// Warn on excluded modules like _http_common
	const allCommons = rootNode.findAll({
		rule: {
			kind: 'string_fragment',
			regex: '^(node:)?_http_common$',
		},
	});
	for (const frag of allCommons) {
		const str = frag.parent();
		if (!str || !isModuleSpecifier(str)) continue;
		warn(
			root,
			str,
			'_http_common internals such as HTTPParser are excluded from migration to node:http (DEP0199)',
		);
	}

	// 1. Process ESM import statements using getNodeImportStatements utility
	processImportStatements(root, rootNode, edits, linesToRemove, nl);

	// 1.b Process `import type` statements, which getNodeImportStatements skips
	processTypeImports(root, rootNode, edits);

	// 2. Process ESM export statements (re-exports)
	processExportStatements(root, rootNode, edits);

	// 3. Process CommonJS require calls using getNodeRequireCalls utility
	processRequireCalls(root, rootNode, edits, nl);

	// 4. Process dynamic import(...) calls using getNodeImportCalls utility
	processDynamicImports(root, rootNode, edits);

	if (edits.length === 0 && linesToRemove.length === 0) {
		return null;
	}

	const transformed = rootNode.commitEdits(edits);
	if (linesToRemove.length > 0) {
		return removeLines(transformed, linesToRemove);
	}

	return transformed;
}

/**
 * Handle ESM import statements:
 * - Uses getNodeImportStatements from @nodejs/codemod-utils for target and http imports
 * - Replaces specifier with 'node:http' when exports are supported
 * - Consolidates multiple compatible imports targeting 'node:http'
 * - Splits mixed imports (retaining unsupported exports in the internal module)
 * - Skips and reports namespace and unsupported imports
 */
function processImportStatements(
	root: SgRoot<Js>,
	_rootNode: SgNode<Js>,
	edits: Edit[],
	linesToRemove: Range[],
	nl: string,
): void {
	const existingHttpStmts = getNodeImportStatements(root, 'http');

	const existingHttpImports = existingHttpStmts.map((stmt) => ({
		statement: stmt,
		namedImports: stmt.find({ rule: { kind: 'named_imports' } }),
	}));

	const internalImports: ImportStatementInfo[] = [];

	for (const mod of TARGET_MODULES) {
		const statements = getNodeImportStatements(root, mod);

		for (const stmt of statements) {
			const sourceNode = stmt.field('source');
			if (!sourceNode) continue;

			const rawSource =
				sourceNode.find({ rule: { kind: 'string_fragment' } })?.text() ?? '';
			const internalMod = getInternalModuleName(rawSource);
			if (!internalMod) continue;

			// Check for namespace import: import * as foo from '_http_*'
			const nsImport = stmt.find({ rule: { kind: 'namespace_import' } });
			if (nsImport) {
				warn(
					root,
					stmt,
					`Namespace import '${nsImport.text()}' from '${rawSource}' is skipped; review manually (DEP0199)`,
				);
				continue;
			}

			const specifiers = stmt.findAll({ rule: { kind: 'import_specifier' } });
			if (specifiers.length === 0) {
				warn(
					root,
					stmt,
					`Import from '${rawSource}' without named specifiers is skipped; review manually (DEP0199)`,
				);
				continue;
			}

			const supported: SpecifierInfo[] = [];
			const unsupported: SpecifierInfo[] = [];

			for (const spec of specifiers) {
				const nameNode = spec.field('name');
				const aliasNode = spec.field('alias');
				const imported = nameNode ? nameNode.text() : spec.text();
				const local = aliasNode ? aliasNode.text() : imported;

				if (MODULE_EXPORTS[internalMod].has(imported)) {
					supported.push({
						node: spec,
						text: spec.text(),
						imported,
						local,
					});
				} else {
					unsupported.push({
						node: spec,
						text: spec.text(),
						imported,
						local,
					});
					warn(
						root,
						spec,
						`Internal-only export '${imported}' from '${rawSource}' cannot be migrated to 'node:http' (DEP0199)`,
					);
				}
			}

			if (supported.length > 0) {
				internalImports.push({
					statement: stmt,
					sourceNode,
					rawSource,
					internalMod,
					supported,
					unsupported,
				});
			}
		}
	}

	if (internalImports.length === 0) return;

	consolidateImports(
		internalImports,
		existingHttpImports[0],
		edits,
		linesToRemove,
		nl,
	);
}

/**
 * Handle `import type { IncomingMessage } from '_http_incoming'`.
 * These only bring in types, so they are not merged with value imports: the
 * source is replaced when every specifier is a public export, and the
 * statement is reported otherwise.
 */
function processTypeImports(
	root: SgRoot<Js>,
	rootNode: SgNode<Js>,
	edits: Edit[],
): void {
	const typeImports = rootNode.findAll({
		rule: { pattern: 'import type $$$IMPORTS from $SOURCE' },
	});

	for (const stmt of typeImports) {
		const sourceNode = stmt.field('source');
		if (!sourceNode) continue;

		const rawSource =
			sourceNode.find({ rule: { kind: 'string_fragment' } })?.text() ?? '';
		const internalMod = getInternalModuleName(rawSource);
		if (!internalMod) continue;

		const specifiers = stmt.findAll({ rule: { kind: 'import_specifier' } });
		const allSupported =
			specifiers.length > 0 &&
			specifiers.every((spec) =>
				MODULE_EXPORTS[internalMod].has(spec.field('name')?.text() ?? ''),
			);

		if (allSupported) {
			edits.push(sourceNode.replace(nodeHttpSpecifier(sourceNode)));
		} else {
			warn(
				root,
				stmt,
				`Type import from '${rawSource}' with internal-only or non-named imports is skipped; review manually (DEP0199)`,
			);
		}
	}
}

function consolidateImports(
	imports: ImportStatementInfo[],
	existingHttp:
		| {
				statement: SgNode<Js>;
				namedImports: SgNode<Js> | null;
		  }
		| undefined,
	edits: Edit[],
	linesToRemove: Range[],
	nl: string,
): void {
	// Case 1: An existing node:http import already exists
	if (existingHttp?.namedImports) {
		const existingNamedText = existingHttp.namedImports.text();
		const existingSpecs = existingNamedText
			.replace(/^\{\s*|\s*\}$/g, '')
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean);

		const specsToAdd: string[] = [];

		for (const imp of imports) {
			for (const sup of imp.supported) {
				if (!existingSpecs.includes(sup.text)) {
					specsToAdd.push(sup.text);
					existingSpecs.push(sup.text);
				}
			}

			if (imp.unsupported.length === 0) {
				linesToRemove.push(imp.statement.range());
			} else {
				const named = imp.statement.find({
					rule: { kind: 'named_imports' },
				});
				if (named) {
					const remaining = imp.unsupported.map((u) => u.text).join(', ');
					edits.push(named.replace(`{ ${remaining} }`));
				}
			}
		}

		if (specsToAdd.length > 0) {
			const allSpecs = [
				...existingNamedText
					.replace(/^\{\s*|\s*\}$/g, '')
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean),
				...specsToAdd,
			].join(', ');

			edits.push(existingHttp.namedImports.replace(`{ ${allSpecs} }`));
		}
		return;
	}

	// Case 2: No pre-existing node:http import, but multiple or single internal imports
	const [first, ...rest] = imports;

	if (rest.length === 0 && first.unsupported.length === 0) {
		edits.push(first.sourceNode.replace(nodeHttpSpecifier(first.sourceNode)));
		return;
	}

	const consolidatedSpecs: string[] = [];
	for (const sup of first.supported) {
		if (!consolidatedSpecs.includes(sup.text)) {
			consolidatedSpecs.push(sup.text);
		}
	}

	for (const rem of rest) {
		for (const sup of rem.supported) {
			if (!consolidatedSpecs.includes(sup.text)) {
				consolidatedSpecs.push(sup.text);
			}
		}

		if (rem.unsupported.length === 0) {
			linesToRemove.push(rem.statement.range());
		} else {
			const named = rem.statement.find({
				rule: { kind: 'named_imports' },
			});
			if (named) {
				const remaining = rem.unsupported.map((u) => u.text).join(', ');
				edits.push(named.replace(`{ ${remaining} }`));
			}
		}
	}

	if (first.unsupported.length === 0) {
		edits.push(first.sourceNode.replace(nodeHttpSpecifier(first.sourceNode)));
		const named = first.statement.find({ rule: { kind: 'named_imports' } });
		if (named) {
			edits.push(named.replace(`{ ${consolidatedSpecs.join(', ')} }`));
		}
	} else {
		const remaining = first.unsupported.map((u) => u.text).join(', ');
		const firstSource = first.sourceNode.text();
		const newStmt = `import { ${remaining} } from ${firstSource};${nl}import { ${consolidatedSpecs.join(', ')} } from ${nodeHttpSpecifier(first.sourceNode)};`;
		edits.push(first.statement.replace(newStmt));
	}
}

/**
 * Handle ESM export statements (re-exports):
 * - export { Server } from '_http_server';
 */
function processExportStatements(
	root: SgRoot<Js>,
	rootNode: SgNode<Js>,
	edits: Edit[],
): void {
	const exportStatements = rootNode.findAll({
		rule: { kind: 'export_statement' },
	});

	for (const stmt of exportStatements) {
		const sourceNode = stmt.field('source');
		if (!sourceNode) continue;

		const rawSource =
			sourceNode.find({ rule: { kind: 'string_fragment' } })?.text() ?? '';
		const internalMod = getInternalModuleName(rawSource);
		if (!internalMod) continue;

		const specifiers = stmt.findAll({ rule: { kind: 'export_specifier' } });
		if (specifiers.length === 0) {
			// `export * from '_http_*'` re-exports internal-only exports too
			warn(
				root,
				stmt,
				`Re-export of every export of '${rawSource}' is skipped; review manually (DEP0199)`,
			);
			continue;
		}

		const supportedNames: string[] = [];
		const unsupportedNames: string[] = [];

		for (const spec of specifiers) {
			const nameNode = spec.field('name');
			const exportedName = nameNode ? nameNode.text() : spec.text();

			if (MODULE_EXPORTS[internalMod].has(exportedName)) {
				supportedNames.push(spec.text());
			} else {
				unsupportedNames.push(spec.text());
				warn(
					root,
					spec,
					`Internal-only export '${exportedName}' from '${rawSource}' cannot be re-exported from 'node:http' (DEP0199)`,
				);
			}
		}

		if (supportedNames.length > 0 && unsupportedNames.length === 0) {
			edits.push(sourceNode.replace(nodeHttpSpecifier(sourceNode)));
		} else if (supportedNames.length > 0 && unsupportedNames.length > 0) {
			warn(
				root,
				stmt,
				`Export statement from '${rawSource}' contains mixed public and internal-only exports; review manually (DEP0199)`,
			);
		}
	}
}

/**
 * Handle CommonJS require calls:
 * - Uses getNodeRequireCalls from @nodejs/codemod-utils for target modules
 * - Handles destructuring: const { Server } = require('_http_server');
 * - Handles member expressions: const Server = require('_http_server').Server;
 * - Skips and warns on namespace objects: const agent = require('_http_agent');
 */
function processRequireCalls(
	root: SgRoot<Js>,
	_rootNode: SgNode<Js>,
	edits: Edit[],
	nl: string,
): void {
	for (const mod of TARGET_MODULES) {
		const declarators = getNodeRequireCalls(root, mod);

		for (const declarator of declarators) {
			const value = declarator.field('value');
			if (!value) continue;

			// Member expressions: const Server = require('_http_server').Server;
			if (value.is('member_expression')) {
				const call = value.find({ rule: { kind: 'call_expression' } });
				const stringArg = call?.find({ rule: { kind: 'string' } });
				if (!stringArg) continue;

				const prop = value.field('property');
				const propName = prop?.text() || '';

				if (MODULE_EXPORTS[mod].has(propName)) {
					edits.push(stringArg.replace(nodeHttpSpecifier(stringArg)));
				} else {
					warn(
						root,
						prop || value,
						`Unknown/internal property '${propName}' on '${stringArg.find({ rule: { kind: 'string_fragment' } })?.text() ?? ''}' is skipped; review manually (DEP0199)`,
					);
				}
				continue;
			}

			// Call expressions with destructuring: const { Server } = require('_http_server');
			const call = value.is('call_expression')
				? value
				: value.find({
						rule: {
							kind: 'call_expression',
							has: { field: 'function', regex: '^require$' },
						},
					});
			const stringArg = call?.find({ rule: { kind: 'string' } });
			if (!stringArg) continue;

			const rawSource =
				stringArg.find({ rule: { kind: 'string_fragment' } })?.text() ?? '';
			const namePattern = declarator.field('name');

			if (namePattern?.is('object_pattern')) {
				// `...rest` takes every other export, internal ones included
				if (namePattern.find({ rule: { kind: 'rest_pattern' } })) {
					warn(
						root,
						declarator,
						`Rest element in destructuring from '${rawSource}' is skipped; review manually (DEP0199)`,
					);
					continue;
				}

				const shorthandProps = namePattern.findAll({
					rule: { kind: 'shorthand_property_identifier_pattern' },
				});
				const pairProps = namePattern.findAll({
					rule: { kind: 'pair_pattern' },
				});

				const supportedNames: string[] = [];
				const unsupportedNames: string[] = [];

				for (const sh of shorthandProps) {
					const name = sh.text();
					if (MODULE_EXPORTS[mod].has(name)) {
						supportedNames.push(name);
					} else {
						unsupportedNames.push(name);
						warn(
							root,
							sh,
							`Internal-only export '${name}' from '${rawSource}' cannot be migrated to 'node:http' (DEP0199)`,
						);
					}
				}

				for (const pair of pairProps) {
					const key = pair.field('key')?.text() || '';
					if (MODULE_EXPORTS[mod].has(key)) {
						supportedNames.push(pair.text());
					} else {
						unsupportedNames.push(pair.text());
						warn(
							root,
							pair,
							`Internal-only export '${key}' from '${rawSource}' cannot be migrated to 'node:http' (DEP0199)`,
						);
					}
				}

				if (supportedNames.length > 0 && unsupportedNames.length === 0) {
					edits.push(stringArg.replace(nodeHttpSpecifier(stringArg)));
				} else if (supportedNames.length > 0 && unsupportedNames.length > 0) {
					const declParent = declarator.parent();
					const isDeclaration =
						declParent?.is('lexical_declaration') ||
						declParent?.is('variable_declaration');
					const declaratorCount =
						declParent
							?.children()
							.filter((child) => child.is('variable_declarator')).length ?? 0;

					// Splitting the declaration rewrites all of it, so it must hold
					// only this declarator: other declarators would be lost.
					if (!declParent || !isDeclaration || declaratorCount !== 1) {
						warn(
							root,
							declarator,
							`Destructuring from '${rawSource}' mixes public and internal-only exports in a declaration with several declarators; review manually (DEP0199)`,
						);
						continue;
					}

					// Keep `const`, `let` or `var`, since the bindings may be reassigned.
					const kind = declParent.is('lexical_declaration')
						? (declParent.child(0)?.text() ?? 'const')
						: 'var';
					const newDecl = `${kind} { ${unsupportedNames.join(', ')} } = require(${stringArg.text()});${nl}${kind} { ${supportedNames.join(', ')} } = require(${nodeHttpSpecifier(stringArg)});`;
					edits.push(declParent.replace(newDecl));
				}
				continue;
			}

			// Un-destructured namespace object: const agent = require('_http_agent')
			warn(
				root,
				declarator,
				`Namespace object '${namePattern?.text()}' from '${rawSource}' is skipped; review manually (DEP0199)`,
			);
		}
	}
}

/**
 * Handle dynamic import(...) calls:
 * - Uses getNodeImportCalls from @nodejs/codemod-utils for target modules
 * - Handles: const { Server } = await import('_http_server');
 * - Handles: import('_http_server').then(m => m.createServer);
 */
function processDynamicImports(
	root: SgRoot<Js>,
	rootNode: SgNode<Js>,
	edits: Edit[],
): void {
	for (const mod of TARGET_MODULES) {
		const declarators = getNodeImportCalls(root, mod);

		for (const declarator of declarators) {
			// `.then(...)` chains are handled below
			if (!declarator.is('variable_declarator')) continue;

			const name = declarator.field('name');
			const stringArg = declarator.find({ rule: { kind: 'string' } });
			if (!name || !stringArg) continue;

			if (
				name.is('object_pattern') &&
				destructuresOnlyPublicExports(name, MODULE_EXPORTS[mod])
			) {
				edits.push(stringArg.replace(nodeHttpSpecifier(stringArg)));
			} else {
				warn(
					root,
					declarator,
					`Dynamic import of '${stringArg.find({ rule: { kind: 'string_fragment' } })?.text() ?? mod}' that is not destructured into public exports only is skipped; review manually (DEP0199)`,
				);
			}
		}
	}

	// Chained .then(...) calls: import('_http_*').then(...)
	const thenImports = rootNode.findAll({
		rule: {
			kind: 'call_expression',
			all: [
				{
					has: {
						field: 'function',
						kind: 'member_expression',
						has: { field: 'property', regex: '^then$' },
					},
				},
			],
		},
	});

	for (const thenCall of thenImports) {
		const memberFn = thenCall.field('function');
		const objectCall = memberFn?.field('object');
		if (!objectCall?.is('call_expression')) continue;

		const importFn = objectCall.field('function');
		if (!importFn?.is('import')) continue;

		const stringArg = objectCall
			.field('arguments')
			?.find({ rule: { kind: 'string' } });
		if (!stringArg) continue;

		const rawSource =
			stringArg.find({ rule: { kind: 'string_fragment' } })?.text() ?? '';
		const internalMod = getInternalModuleName(rawSource);
		if (!internalMod) continue;

		const callback = thenCall.field('arguments')?.child(1);
		const isSupported =
			!!callback &&
			(callback.is('arrow_function') || callback.is('function_expression')) &&
			callbackUsesOnlyPublicExports(callback, MODULE_EXPORTS[internalMod]);

		if (isSupported) {
			edits.push(stringArg.replace(nodeHttpSpecifier(stringArg)));
		} else {
			warn(
				root,
				thenCall,
				`Dynamic import of '${rawSource}' without verified public exports is skipped; review manually (DEP0199)`,
			);
		}
	}
}
