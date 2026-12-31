/** Compares what the methods return with src/types.d.ts. */

import { fileURLToPath } from 'url';
import ts from 'typescript';

const file = fileURLToPath(new URL('../../src/types.d.ts', import.meta.url));
const { TypeFlags } = ts;
const BUILT_IN = ['Date', 'Map', 'Set', 'Uint8Array', 'Promise'];
/** Records of the library in changes, operations and views, which are not for callers. */
const OF_CHANGE = ['autoCreated', 'gitParents', 'gitTree', 'isMerged', 'importedParents'];
const OF_OPERATION = [
  ...[
    'executables',
    'changeSnapshot',
    'created',
    'createdChanges',
    'eventType',
    'redoChangeSnapshot',
  ],
  ...['redoFileSnapshot', 'redoOf', 'snapshotFormat', 'stateBefore', 'targetOpId', 'undoneOpId'],
];
const OF_VIEW = ['fileSnapshot', 'hiddenChanges', 'tags'];
const isInternal = (key, place) =>
  OF_CHANGE.includes(key) ||
  (/^operations\.(list|show)\(\)(\[\])?$/.test(place) && OF_OPERATION.includes(key)) ||
  (place.endsWith('.view') && OF_VIEW.includes(key));
const nameOf = (value) =>
  value === null
    ? 'null'
    : (value?.constructor?.name ?? typeof value).replace(/^Buffer$/, 'Uint8Array');

/**
 * @returns {{ wrap: (jj: any) => any, differences: Set<string>, called: Set<string>,
 *   methods: Set<string> }} `wrap` gives the same instance, whose results are compared
 */
export function typedResults() {
  const program = ts.createProgram([file], {
    strict: true,
    target: ts.ScriptTarget.ES2022,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    types: [],
  });
  const checker = program.getTypeChecker();
  // Not by name later: TypeScript has `/` in the names on Windows too.
  const source = program.getSourceFile(file);
  const exported = checker.getExportsOfModule(checker.getSymbolAtLocation(source));
  const jjType = checker.getDeclaredTypeOfSymbol(exported.find(({ name }) => name === 'JJ'));
  const typeOf = (symbol) => checker.getNonNullableType(checker.getTypeOfSymbol(symbol));

  /** @returns {string[]} What does not fit */
  const compare = (value, type, place) => {
    const flags = type.getFlags();
    if (flags & (TypeFlags.Any | TypeFlags.Unknown)) return [];
    const isWrong = () => [`${place}: ${nameOf(value)}, but typed ${checker.typeToString(type)}`];
    if (type.isUnion()) {
      const each = type.types.map((one) => compare(value, one, place));
      if (each.some((found) => found.length === 0)) return [];
      const isObject = value !== null && typeof value === 'object';
      const objects = each.filter((_, i) => type.types[i].getFlags() & TypeFlags.Object);
      if (!isObject || objects.length === 0) return isWrong();
      return objects.sort((a, b) => a.length - b.length)[0];
    }
    if (flags & (TypeFlags.Void | TypeFlags.Undefined)) return value === undefined ? [] : isWrong();
    if (flags & TypeFlags.Null) return value === null ? [] : isWrong();
    if (type.isStringLiteral() || type.isNumberLiteral()) {
      return value === type.value ? [] : isWrong();
    }
    if (flags & TypeFlags.BooleanLiteral) {
      return String(value) === checker.typeToString(type) ? [] : isWrong();
    }
    if (flags & TypeFlags.StringLike) return typeof value === 'string' ? [] : isWrong();
    if (flags & TypeFlags.NumberLike) return typeof value === 'number' ? [] : isWrong();
    if (flags & TypeFlags.BooleanLike) return typeof value === 'boolean' ? [] : isWrong();
    if (value === null || typeof value !== 'object') {
      return typeof value === 'function' && type.getCallSignatures().length > 0 ? [] : isWrong();
    }
    if (checker.isArrayType(type)) {
      if (!Array.isArray(value)) return isWrong();
      const [element] = checker.getTypeArguments(type);
      return value.flatMap((one) => compare(one, element, `${place}[]`));
    }
    const builtIn = type.getSymbol()?.name;
    if (BUILT_IN.includes(builtIn)) {
      return nameOf(value) === builtIn ? [] : isWrong();
    }
    if (Array.isArray(value) || BUILT_IN.includes(nameOf(value))) {
      return isWrong();
    }
    const found = [];
    const declared = checker.getPropertiesOfType(type);
    for (const symbol of declared) {
      const isOptional = symbol.flags & ts.SymbolFlags.Optional;
      if (value[symbol.name] === undefined) {
        if (!isOptional) found.push(`${place}.${symbol.name}: only in the types`);
      } else {
        const own = checker.getTypeOfSymbol(symbol);
        found.push(...compare(value[symbol.name], own, `${place}.${symbol.name}`));
      }
    }
    const names = new Set(declared.map(({ name }) => name));
    const index = checker.getIndexTypeOfType(type, ts.IndexKind.String);
    for (const [key, one] of Object.entries(value)) {
      if (names.has(key) || one === undefined) continue;
      if (index) found.push(...compare(one, index, `${place}.*`));
      else if (!isInternal(key, place)) found.push(`${place}.${key}: not in the types`);
    }
    return found;
  };

  const differences = new Set();
  const called = new Set();
  const methods = new Set();
  const wrapAll = (holder, type, above) => {
    const wrapped = Object.create(holder);
    for (const symbol of checker.getPropertiesOfType(type)) {
      const { name } = symbol;
      const isUnstable = symbol.getJsDocTags().some((tag) => tag.name === 'internal');
      const declaredHere = symbol.declarations?.some((one) => one.getSourceFile() === source);
      if (
        isUnstable ||
        !declaredHere ||
        (above === '' && ['branch', 'mergeDrivers'].includes(name))
      )
        continue;
      const signatures = typeOf(symbol).getCallSignatures();
      const full = above + name;
      if (signatures.length === 0) {
        wrapped[name] = wrapAll(holder[name], typeOf(symbol), `${full}.`);
        continue;
      }
      methods.add(full);
      wrapped[name] = async (...args) => {
        const result = await holder[name](...args);
        called.add(full);
        const each = signatures.map((signature) => {
          const returned = signature.getReturnType();
          return compare(result, checker.getAwaitedType(returned) ?? returned, `${full}()`);
        });
        for (const one of each.sort((a, b) => a.length - b.length)[0]) differences.add(one);
        return result;
      };
    }
    return wrapped;
  };
  return { wrap: (jj) => wrapAll(jj, jjType, ''), differences, called, methods };
}
