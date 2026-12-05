import type { Edit, SgNode, SgRoot } from '@codemod.com/jssg-types/main';
import type Js from '@codemod.com/jssg-types/langs/javascript';
import { getModuleDependencies } from '@nodejs/codemod-utils/ast-grep/module-dependencies';
import { resolveBindingPath } from '@nodejs/codemod-utils/ast-grep/resolve-binding-path';

type LegacyKeyApi = {
	name: 'createHmac' | 'createCipheriv' | 'createDecipheriv' | 'sign' | 'verify';
	keyArgIndex: number;
	supportsObjectOverload: boolean;
};

const LEGACY_KEY_APIS: readonly LegacyKeyApi[] = [
	{ name: 'createHmac', keyArgIndex: 1, supportsObjectOverload: false },
	{ name: 'createCipheriv', keyArgIndex: 1, supportsObjectOverload: false },
	{ name: 'createDecipheriv', keyArgIndex: 1, supportsObjectOverload: false },
	{ name: 'sign', keyArgIndex: 2, supportsObjectOverload: true },
	{ name: 'verify', keyArgIndex: 2, supportsObjectOverload: true },
];

type SubtleKeyCreator = {
	method: 'importKey' | 'generateKey' | 'deriveKey';
	extractableArgIndex: number;
};

const SUBTLE_KEY_CREATORS: readonly SubtleKeyCreator[] = [
	{ method: 'importKey', extractableArgIndex: 3 },
	{ method: 'generateKey', extractableArgIndex: 1 },
	{ method: 'deriveKey', extractableArgIndex: 3 },
];

type KeyTarget = {
	edit: Edit;
	identifierNodeId: number;
};

export default function transform(root: SgRoot<Js>): string | null {
	const rootNode = root.root();
	const cryptoStatements = getModuleDependencies(root, 'crypto');

	if (!cryptoStatements.length) {
		return null;
	}

	const subtleReceivers = collectSubtleReceivers(rootNode, cryptoStatements);
	const extractableKeys = collectExtractableKeyNames(
		rootNode,
		subtleReceivers,
	);

	if (!extractableKeys.size) {
		return null;
	}

	const keyObjectInfo = resolveKeyObjectBinding(rootNode, cryptoStatements);
	const targets: KeyTarget[] = [];
	const seenNodeIds = new Set<number>();

	for (const statement of cryptoStatements) {
		for (const api of LEGACY_KEY_APIS) {
			const binding = resolveBindingPath(statement, `$.${api.name}`);
			if (!binding) continue;

			const calls = rootNode.findAll({
				rule: {
					kind: 'call_expression',
					pattern: `${binding}($$$ARGS)`,
				},
			});

			for (const call of calls) {
				const argsContainer = call.find({ rule: { kind: 'arguments' } });
				if (!argsContainer) continue;

				const argNodes = getTopLevelArgNodes(argsContainer);
				const keyArg = argNodes[api.keyArgIndex];
				if (!keyArg) continue;

				if (keyArg.kind() === 'identifier') {
					const name = keyArg.text().trim();
					if (!extractableKeys.has(name) || seenNodeIds.has(keyArg.id())) {
						continue;
					}
					seenNodeIds.add(keyArg.id());
					targets.push({
						edit: keyArg.replace(`${keyObjectInfo.usage}.from(${name})`),
						identifierNodeId: keyArg.id(),
					});
					continue;
				}

				if (api.supportsObjectOverload && keyArg.kind() === 'object') {
					const keyTarget = findObjectKeyTarget(
						keyArg,
						extractableKeys,
						keyObjectInfo.usage,
						seenNodeIds,
					);
					if (keyTarget) {
						targets.push(keyTarget);
					}
				}
			}
		}
	}

	const safeTargets = filterSafeTargets(rootNode, extractableKeys, targets);

	if (!safeTargets.length) {
		return null;
	}

	const edits: Edit[] = safeTargets.map((t) => t.edit);
	if (keyObjectInfo.importEdit) {
		edits.push(keyObjectInfo.importEdit);
	}

	return rootNode.commitEdits(edits);
}

function getTopLevelArgNodes(argsContainer: SgNode<Js>): SgNode<Js>[] {
	return argsContainer
		.children()
		.filter(
			(child) =>
				child.kind() !== '(' &&
				child.kind() !== ')' &&
				child.kind() !== ',' &&
				child.kind() !== 'comment',
		);
}

function collectSubtleReceivers(
	rootNode: SgNode<Js>,
	cryptoStatements: SgNode<Js>[],
): Set<string> {
	const receivers = new Set<string>([
		'crypto.subtle',
		'globalThis.crypto.subtle',
	]);

	for (const statement of cryptoStatements) {
		const webcryptoBinding = resolveBindingPath(statement, '$.webcrypto');
		if (webcryptoBinding) {
			receivers.add(`${webcryptoBinding}.subtle`);
		}
		const subtleBinding = resolveBindingPath(statement, '$.subtle');
		if (subtleBinding) {
			receivers.add(subtleBinding);
		}
	}

	// Also support `const { subtle } = webcrypto` / `const { subtle } = crypto`
	const destructured = rootNode.findAll({
		rule: {
			any: [
				{ pattern: 'const { subtle } = $SRC' },
				{ pattern: 'let { subtle } = $SRC' },
				{ pattern: 'var { subtle } = $SRC' },
			],
		},
	});
	for (const decl of destructured) {
		const src = decl.getMatch('SRC')?.text().trim();
		if (
			src &&
			(receivers.has(`${src}.subtle`) ||
				src === 'crypto' ||
				src === 'globalThis.crypto')
		) {
			receivers.add('subtle');
		}
	}

	return receivers;
}

function collectExtractableKeyNames(
	rootNode: SgNode<Js>,
	subtleReceivers: Set<string>,
): Set<string> {
	const candidates = new Set<string>();
	const shadowedOrNonConst = new Set<string>();

	const declarators = rootNode.findAll({
		rule: {
			kind: 'variable_declarator',
		},
	});

	const seenDeclarations = new Set<string>();

	for (const decl of declarators) {
		const nameNode = decl.children()[0];
		if (!nameNode || nameNode.kind() !== 'identifier') continue;

		const varName = nameNode.text().trim();
		if (seenDeclarations.has(varName)) {
			shadowedOrNonConst.add(varName);
		}
		seenDeclarations.add(varName);

		const parentDecl = decl.parent();
		const isConst =
			parentDecl?.kind() === 'lexical_declaration' &&
			parentDecl.text().trimStart().startsWith('const');

		const valueNode = decl.children().at(-1);
		if (!valueNode) continue;

		const matchedCreator = matchExtractableSubtleCall(valueNode, subtleReceivers);
		if (matchedCreator) {
			if (!isConst) {
				shadowedOrNonConst.add(varName);
			} else {
				candidates.add(varName);
			}
		}
	}

	// Exclude reassigned identifiers
	const assignments = rootNode.findAll({
		rule: {
			any: [
				{ kind: 'assignment_expression' },
				{ kind: 'augmented_assignment_expression' },
				{ kind: 'update_expression' },
			],
		},
	});
	for (const node of assignments) {
		const id = node.find({ rule: { kind: 'identifier' } });
		if (id && candidates.has(id.text().trim())) {
			shadowedOrNonConst.add(id.text().trim());
		}
	}

	for (const bad of shadowedOrNonConst) {
		candidates.delete(bad);
	}

	return candidates;
}

function matchExtractableSubtleCall(
	valueNode: SgNode<Js>,
	subtleReceivers: Set<string>,
): boolean {
	const call =
		valueNode.kind() === 'await_expression'
			? valueNode.find({ rule: { kind: 'call_expression' } })
			: valueNode.kind() === 'call_expression'
				? valueNode
				: null;

	if (!call) return false;

	const fnNode = call.children()[0];
	if (!fnNode) return false;
	const fnText = fnNode.text().trim();

	for (const creator of SUBTLE_KEY_CREATORS) {
		for (const receiver of subtleReceivers) {
			if (fnText === `${receiver}.${creator.method}`) {
				const argsContainer = call.find({ rule: { kind: 'arguments' } });
				if (!argsContainer) return false;
				const args = getTopLevelArgNodes(argsContainer);
				const extractableArg = args[creator.extractableArgIndex];
				return (
					extractableArg?.kind() === 'true' &&
					extractableArg.text().trim() === 'true'
				);
			}
		}
	}

	return false;
}

function findObjectKeyTarget(
	objNode: SgNode<Js>,
	extractableKeys: Set<string>,
	keyObjectUsage: string,
	seenNodeIds: Set<number>,
): KeyTarget | null {
	for (const prop of objNode.children()) {
		if (prop.kind() === 'pair') {
			const children = prop.children();
			const propName = children[0]?.text().trim();
			const propVal = children.at(-1);
			if (
				propName === 'key' &&
				propVal?.kind() === 'identifier' &&
				extractableKeys.has(propVal.text().trim()) &&
				!seenNodeIds.has(propVal.id())
			) {
				const name = propVal.text().trim();
				seenNodeIds.add(propVal.id());
				return {
					edit: propVal.replace(`${keyObjectUsage}.from(${name})`),
					identifierNodeId: propVal.id(),
				};
			}
		} else if (prop.kind() === 'shorthand_property_identifier') {
			if (
				prop.text().trim() === 'key' &&
				extractableKeys.has('key') &&
				!seenNodeIds.has(prop.id())
			) {
				seenNodeIds.add(prop.id());
				return {
					edit: prop.replace(`key: ${keyObjectUsage}.from(key)`),
					identifierNodeId: prop.id(),
				};
			}
		}
	}
	return null;
}

function filterSafeTargets(
	rootNode: SgNode<Js>,
	extractableKeys: Set<string>,
	targets: KeyTarget[],
): KeyTarget[] {
	const safeTargetIds = new Set(targets.map((t) => t.identifierNodeId));
	const unsafeBindings = new Set<string>();

	const allCalls = rootNode.findAll({
		rule: {
			kind: 'call_expression',
		},
	});

	for (const call of allCalls) {
		const argsContainer = call.find({ rule: { kind: 'arguments' } });
		if (!argsContainer) continue;

		const ids = argsContainer.findAll({ rule: { kind: 'identifier' } });
		for (const id of ids) {
			const name = id.text().trim();
			if (extractableKeys.has(name) && !safeTargetIds.has(id.id())) {
				const callText = call.text();
				if (!callText.includes(`.from(${name})`)) {
					unsafeBindings.add(name);
				}
			}
		}
	}

	const validNames = new Set<string>();
	for (const name of extractableKeys) {
		if (!unsafeBindings.has(name)) {
			validNames.add(name);
		}
	}

	const allIds = rootNode.findAll({ rule: { kind: 'identifier' } });
	const nodeIdToName = new Map<number, string>();
	for (const id of allIds) {
		nodeIdToName.set(id.id(), id.text().trim());
	}

	return targets.filter((t) => {
		const name = nodeIdToName.get(t.identifierNodeId);
		return name !== undefined && validNames.has(name);
	});
}

function resolveKeyObjectBinding(
	rootNode: SgNode<Js>,
	cryptoStatements: SgNode<Js>[],
): { usage: string; importEdit: Edit | null } {
	for (const stmt of cryptoStatements) {
		const existing = resolveBindingPath(stmt, '$.KeyObject');
		if (existing) {
			return { usage: existing, importEdit: null };
		}
	}

	 	const allIds = new Set(
 		rootNode
			
			.findAll({
				rule: {
					any: [{ kind: 'identifier' }, { kind: 'type_identifier' }],
				},
			})
 			.map((n) => n.text().trim()),
 	);
	let localName = 'KeyObject';
	if (allIds.has(localName)) {
		let index = 1;
		while (allIds.has(`CryptoKeyObject${index === 1 ? '' : index}`)) {
			index += 1;
		}
		localName = `CryptoKeyObject${index === 1 ? '' : index}`;
	}

	const firstStmt = cryptoStatements[0];
	const specifierText =
		localName === 'KeyObject' ? 'KeyObject' : `KeyObject as ${localName}`;

	// ESM named import: `import { ... } from 'node:crypto'`
	if (firstStmt.kind() === 'import_statement') {
		const namedImports = firstStmt.find({ rule: { kind: 'named_imports' } });
		if (namedImports) {
			const updated = namedImports
				.text()
				.replace(/\s*\}\s*$/, `, ${specifierText} }`)
				.replace(/\{\s*,/, '{ ');
			return {
				usage: localName,
				importEdit: namedImports.replace(updated),
			};
		}

		const source = firstStmt.find({ rule: { kind: 'string' } });
		const sourceText = source?.text() ?? "'node:crypto'";
		return {
			usage: localName,
			importEdit: firstStmt.replace(
				`${firstStmt.text()}\nimport { ${specifierText} } from ${sourceText};`,
			),
		};
	}

	// CommonJS destructured require: `const { ... } = require('node:crypto')`
	const cjsPattern = firstStmt.find({ rule: { kind: 'object_pattern' } });
	if (cjsPattern) {
		const cjsSpec =
			localName === 'KeyObject' ? 'KeyObject' : `KeyObject: ${localName}`;
		const updated = cjsPattern.text().replace(/\s*\}\s*$/, `, ${cjsSpec} }`);
		return {
			usage: localName,
			importEdit: cjsPattern.replace(updated),
		};
	}

	// CommonJS namespace require: `const crypto = require('node:crypto')`
	const nsDeclarator =
		firstStmt.kind() === 'variable_declarator'
			? firstStmt
			: firstStmt.find({ rule: { kind: 'variable_declarator' } });
	const nsName = nsDeclarator?.children()[0]?.text().trim();
	if (nsName) {
		return { usage: `${nsName}.KeyObject`, importEdit: null };
	}

	return { usage: localName, importEdit: null };
}