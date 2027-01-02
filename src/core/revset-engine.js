/**
 * RevsetEngine - Query language for finding changes
 *
 * Implements a simplified revset language for querying the change graph.
 *
 * Parsing pipeline (v1.7): expressions are tokenized and parsed into a small
 * AST via a real recursive-descent / precedence-climbing parser, then
 * evaluated by walking the AST. This replaces an earlier implementation that
 * matched the whole trimmed expression against one big chain of regexes per
 * construct — which could not correctly handle a revset-taking function
 * whose argument was itself a nested function call (e.g. `roots(ancestors(x))`
 * would silently mis-parse), and had no real operator precedence for mixed
 * `&`/`|`/`~` expressions. The AST only covers *structural* parsing (`@`,
 * change-id atoms, the `-`/`+` suffix operators, `..` ranges, function-call
 * boundaries, parenthesized grouping, and `&`/`|`/`~` precedence); the actual
 * per-function semantics (author matching, ancestry walks, date filters,
 * etc.) are unchanged from before and live in the filter/getX helper methods
 * below the parser.
 */

import { JJError } from '../utils/errors.js';

/**
 * @typedef {object} ChangeGraph
 * @property {() => Promise<any>} load
 * @property {() => any[]} getAll
 * @property {(id: string, cache?: object) => Promise<any>} getChange
 * @property {(id: string) => string[]} getParents
 * @property {(id: string) => string[]} getChildren
 * @property {(id: string) => boolean} [isPast] - Whether it is a commit without `fileSnapshot`
 */

/**
 * @typedef {object} WorkingCopy
 * @property {() => string} getCurrentChangeId
 */

// ============================================================================
// Tokenizer
// ============================================================================

/**
 * When a change was committed, in milliseconds. The API records ISO strings;
 * `timestamp` may also be a number of milliseconds.
 *
 * @param {any} change
 * @returns {number} 0 when the change has no committer time
 */
function commitTime(change) {
  return new Date(change.committer?.timestamp || 0).getTime();
}

/**
 * Find the index of the `)` matching the `(` at `openIndex`, respecting
 * nested parentheses and single/double-quoted strings — so a quoted argument
 * containing a literal `(`, `)`, or `,` (e.g. `description("a (b), c")`)
 * doesn't confuse the boundary search.
 *
 * @param {string} source - Full source string
 * @param {number} openIndex - Index of the '(' to match
 * @returns {number} Index of the matching ')'
 */
function findMatchingParen(source, openIndex) {
  let depth = 0;
  /** @type {string|null} */
  let quote = null;
  for (let i = openIndex; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw new JJError('INVALID_REVSET', `Unmatched '(' in revset expression: ${source}`, {
    expression: source,
  });
}

// Characters that terminate a bare (unquoted, unparenthesized) symbol token
// at the top-level expression grammar. Everything else (letters, digits,
// dots, slashes, glob '*'/'?', hyphens WITHIN a symbol like a date, etc.) is
// swallowed into the symbol — hyphens are only split off as MINUS tokens
// when the tokenizer's main loop reaches them directly (i.e. not already
// consumed as part of a preceding symbol scan), matching how change-id/`@`
// suffix operators are recognized without breaking apart tokens that merely
// *contain* a hyphen in the middle (dates are never routed through this
// tokenizer at all — see the note on function argument kinds below).
const SYMBOL_STOP_CHARS = new Set([
  ' ',
  '\t',
  '\n',
  '\r',
  '(',
  ')',
  ',',
  '&',
  '|',
  '~',
  '@',
  '-',
  '+',
]);

/**
 * Tokenize a top-level revset expression (or a nested revset-typed function
 * argument). String-typed function arguments (author patterns, dates,
 * glob patterns, etc.) are never routed through this tokenizer — they are
 * extracted as raw substrings by `findMatchingParen` + `splitTopLevelArgs`,
 * exactly as before, and are only interpreted once evaluateFunctionCall()
 * dispatches on the now-unambiguous function name.
 *
 * @param {string} source
 * @returns {Array<{type: string, value?: string, remote?: string}>}
 */
function tokenize(source) {
  /** @type {Array<any>} */
  const tokens = [];
  let i = 0;
  const n = source.length;
  const isRange = (/** @type {number} */ at) =>
    source.startsWith('..', at) || source.startsWith('::', at);

  // `main@origin`: without a space on either side.
  const readRemote = () => {
    const from = i + 1;
    if (source[i] !== '@' || from >= n || isStop(from)) return;
    const quote = ['"', "'"].includes(source[from]) ? source[from] : null;
    const end = quote ? source.indexOf(quote, from + 1) + 1 : endOfName(from);
    if (end === 0) return;
    const [start, stop] = quote ? [from + 1, end - 1] : [from, end];
    tokens[tokens.length - 1].remote = source.slice(start, stop);
    i = end;
  };
  // A `-` or `+` between two parts of a name belongs to it, as in jj: `a-b`, but not `a-`.
  const isStop = (/** @type {number} */ at) =>
    at >= n || SYMBOL_STOP_CHARS.has(source[at]) || isRange(at);
  const endOfName = (/** @type {number} */ from) => {
    let at = from;
    while (!isStop(at) || (at > from && '-+'.includes(source[at]) && !isStop(at + 1))) at++;
    return at;
  };

  while (i < n) {
    const ch = source[i];

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'LPAREN' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'RPAREN' });
      i++;
      continue;
    }
    if (ch === '&') {
      tokens.push({ type: 'AMP' });
      i++;
      continue;
    }
    if (ch === '|') {
      tokens.push({ type: 'PIPE' });
      i++;
      continue;
    }
    if (ch === '~') {
      tokens.push({ type: 'TILDE' });
      i++;
      continue;
    }
    if (ch === '@') {
      tokens.push({ type: 'AT' });
      i++;
      continue;
    }
    if (ch === '+') {
      tokens.push({ type: 'PLUS' });
      i++;
      continue;
    }
    if (ch === '-') {
      tokens.push({ type: 'MINUS' });
      i++;
      continue;
    }

    if (isRange(i)) {
      tokens.push({ type: 'RANGE', value: source.slice(i, i + 2) });
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      // A name that has other characters than a bare one. As in jj, a backslash escapes the
      // next character between double quotes.
      let value = '';
      let j = i + 1;
      for (; j < n && source[j] !== ch; j++) {
        if (ch === '"' && source[j] === '\\') j++;
        value += source[j] ?? '';
      }
      if (j >= n) {
        throw new JJError('INVALID_REVSET', `Unmatched ${ch} in revset expression: ${source}`, {
          expression: source,
        });
      }
      tokens.push({ type: 'SYMBOL', value });
      i = j + 1;
      readRemote();
      continue;
    }

    // Bare symbol (identifier, hex change id, glob pattern, etc.) — consume until a
    // structural character.
    const j = endOfName(i);
    if (j === i) {
      throw new JJError('INVALID_REVSET', `Unexpected character '${ch}' in revset expression`, {
        expression: source,
      });
    }
    const name = source.slice(i, j);

    if (j < n && source[j] === '(') {
      // Function call: consume the whole balanced (...) group as one token,
      // so nested calls (`roots(ancestors(x))`) are handled correctly no
      // matter how deep, instead of a non-greedy regex truncating at the
      // first ')' it sees.
      const closeIndex = findMatchingParen(source, j);
      tokens.push({ type: 'CALL', name, argsRaw: source.slice(j + 1, closeIndex) });
      i = closeIndex + 1;
    } else {
      tokens.push({ type: 'SYMBOL', value: name });
      i = j;
      readRemote();
    }
  }

  tokens.push({ type: 'EOF' });
  return tokens;
}

// ============================================================================
// Parser (precedence climbing) — produces a small AST
// ============================================================================
//
// Grammar (highest to lowest precedence):
//   primary    := '@' suffix? | SYMBOL suffix? | CALL | '(' union ')'
//   suffix     := ('-' | '+')+                      -- must be homogeneous
//   range      := primary? ('..' | '::') primary? | primary
//   negation   := '~' negation | range
//   intersect  := negation (('&' | '~') negation)*   -- left-assoc, same tier
//   union      := intersect ('|' intersect)*         -- left-assoc, lowest

class RevsetParser {
  /**
   * @param {Array<{type: string, value?: string, remote?: string, name?: string, argsRaw?: string}>} tokens
   * @param {string} source - Original source (for error messages)
   */
  constructor(tokens, source) {
    this.tokens = tokens;
    this.pos = 0;
    this.source = source;
  }

  peek() {
    return this.tokens[this.pos];
  }

  next() {
    return this.tokens[this.pos++];
  }

  /** @param {string} message */
  fail(message) {
    throw new JJError('INVALID_REVSET', message, { expression: this.source });
  }

  /** @returns {any} */
  parse() {
    const node = this.parseUnion();
    if (this.peek().type !== 'EOF') {
      this.fail(`Invalid revset expression: ${this.source}`);
    }
    return node;
  }

  /** @returns {any} */
  parseUnion() {
    /** @type {any} */
    let node = this.parseIntersect();
    while (this.peek().type === 'PIPE') {
      this.next();
      const right = this.parseIntersect();
      node = { type: 'union', left: node, right };
    }
    return node;
  }

  /** @returns {any} */
  parseIntersect() {
    /** @type {any} */
    let node = this.parseNegation();
    while (this.peek().type === 'AMP' || this.peek().type === 'TILDE') {
      const op = this.next().type === 'AMP' ? 'intersect' : 'difference';
      const right = this.parseNegation();
      node = { type: op, left: node, right };
    }
    return node;
  }

  /** `~x` is all() without x. @returns {any} */
  parseNegation() {
    if (this.peek().type !== 'TILDE') return this.parseRange();
    this.next();
    return { type: 'difference', left: { type: 'all' }, right: this.parseNegation() };
  }

  /** @returns {any} */
  parseRange() {
    const left = this.peek().type === 'RANGE' ? null : this.parsePrimary();
    if (this.peek().type !== 'RANGE') return left;
    const operator = this.next().value;
    const hasRight = ['LPAREN', 'AT', 'CALL', 'SYMBOL'].includes(this.peek().type);
    const right = hasRight ? this.parsePrimary() : null;
    if (this.peek().type === 'RANGE') this.fail(`Invalid revset expression: ${this.source}`);
    return left || right ? { type: 'range', operator, left, right } : { type: 'all' };
  }

  /** Consume a homogeneous run of '-' or '+' tokens, returning its depth (0 if none). */
  parseSuffixDepth() {
    const first = this.peek().type;
    if (first !== 'PLUS' && first !== 'MINUS') return { dir: null, depth: 0 };
    let depth = 0;
    while (this.peek().type === first) {
      this.next();
      depth++;
    }
    // A mixed run (e.g. '-+') is not a valid suffix; only a homogeneous run
    // is consumed above, so if the OPPOSITE token immediately follows, that's
    // invalid syntax (matches the old regex's "all same character" requirement).
    if (this.peek().type === 'PLUS' || this.peek().type === 'MINUS') {
      this.fail(`Invalid revset expression: ${this.source}`);
    }
    return { dir: first === 'PLUS' ? '+' : '-', depth };
  }

  /** @returns {any} */
  parsePrimary() {
    const tok = this.peek();

    if (tok.type === 'LPAREN') {
      this.next();
      /** @type {any} */
      const inner = this.parseUnion();
      if (this.peek().type !== 'RPAREN') {
        this.fail(`Unmatched '(' in revset expression: ${this.source}`);
      }
      this.next();
      return inner;
    }

    if (tok.type === 'AT') {
      this.next();
      const { dir, depth } = this.parseSuffixDepth();
      return { type: 'workingCopy', dir, depth };
    }

    if (tok.type === 'CALL') {
      this.next();
      return { type: 'call', name: tok.name, argsRaw: tok.argsRaw };
    }

    if (tok.type === 'SYMBOL') {
      this.next();
      const value = /** @type {string} */ (tok.value);
      const { dir, depth } = this.parseSuffixDepth();
      return { type: 'symbol', value, remote: tok.remote, dir, depth };
    }

    this.fail(`Invalid revset expression: ${this.source}`);
    // unreachable; keeps TS/control-flow happy
    return /** @type {any} */ (null);
  }
}

export class RevsetEngine {
  /**
   * @param {ChangeGraph} graph - Change graph instance
   * @param {WorkingCopy} workingCopy - Working copy instance
   * @param {any} [userConfig] - User configuration instance (optional)
   * @param {any} [bookmarkStore] - Bookmark store instance (optional, v0.4)
   * @param {any} [tagStore] - Tag store instance (optional, v1.5)
   * @param {any} [oplog] - Operation log instance (optional, issue #48) —
   *   see `_computeHiddenOrphans`'s doc comment for why this is needed.
   */
  constructor(
    graph,
    workingCopy,
    userConfig = null,
    bookmarkStore = null,
    tagStore = null,
    oplog = null
  ) {
    this.graph = graph;
    this.workingCopy = workingCopy;
    this.userConfig = userConfig;
    this.bookmarkStore = bookmarkStore;
    this.tagStore = tagStore;
    this.oplog = oplog;
    /**
     * For `empty()`. createJJ() sets one that compares the files with those of the parents.
     *
     * @type {(change: any) => boolean|Promise<boolean>}
     */
    this.isEmptyChange = (change) => change.tree === '0000000000000000000000000000000000000000';
  }

  /**
   * Evaluate a revset expression
   *
   * @param {string} expression - Revset expression
   * @returns {Promise<Array<string>>} Array of matching change IDs
   */
  async evaluate(expression) {
    const trimmed = expression.trim();
    if (trimmed === '') {
      throw new JJError('INVALID_REVSET', `Invalid revset expression: ${expression}`, {
        expression,
        suggestion: this._suggestion(),
      });
    }

    let ast;
    try {
      ast = new RevsetParser(tokenize(trimmed), trimmed).parse();
    } catch (error) {
      if (error instanceof JJError) {
        // Attach the full suggestion text to the top-level parse failure,
        // matching the previous single-throw-site behavior.
        error.context = error.context || {};
        if (error.code === 'INVALID_REVSET' && !error.context.suggestion) {
          error.context.suggestion = this._suggestion();
          error.suggestion = error.context.suggestion;
        }
      }
      throw error;
    }

    return await this.evaluateAst(ast);
  }

  /**
   * @private
   * @returns {string}
   */
  _suggestion() {
    return 'Use @, @-, @+, the name of a tag or a bookmark, main@origin, bookmark(name), all(), builtin_log(), none(), root(), visible_heads(), ancestors(revset[, depth]), author(name), author_name(x), author_email(x), committer(x), committer_name(x), committer_email(x), subject(pattern), description(text), change_id(prefix), commit_id(prefix), empty(), mine(), merge(), merges(), forks(), signed(), divergent(), file(pattern), roots(revset), heads(revset), parents(revset), children(revset), first_parent(revset), first_ancestors(revset), fork_point(revset), merge_point(revset), exactly(revset, n), present(revset), coalesce(a, b, ...), latest(revset, [count]), tags([pattern]), remote_tags([pattern]), bookmarks([pattern]), last(N[dh]), since(date), between(start, end), descendants(rev[, depth]), common_ancestor(rev1, rev2), range(base..tip), diverge_point(rev1, rev2), connected(revset), operators (x-, x+), ranges (x..y, x::y, each side may be left out), set operations (& | ~), "a quoted name", or a direct change ID (git_refs()/git_head() still work but are deprecated — jj removed them in v0.43; use bookmarks()/tags()/@ instead)';
  }

  /**
   * Evaluate a parsed AST node into an array of change IDs.
   *
   * @param {any} node
   * @returns {Promise<Array<string>>}
   */
  async evaluateAst(node) {
    switch (node.type) {
      case 'union': {
        const [left, right] = await Promise.all([
          this.evaluateAst(node.left),
          this.evaluateAst(node.right),
        ]);
        return Array.from(new Set([...left, ...right]));
      }
      case 'intersect': {
        const [left, right] = await Promise.all([
          this.evaluateAst(node.left),
          this.evaluateAst(node.right),
        ]);
        const rightSet = new Set(right);
        return left.filter((id) => rightSet.has(id));
      }
      case 'difference': {
        const [left, right] = await Promise.all([
          this.evaluateAst(node.left),
          this.evaluateAst(node.right),
        ]);
        const rightSet = new Set(right);
        return left.filter((id) => !rightSet.has(id));
      }
      case 'workingCopy': {
        const workingCopyId = this.workingCopy.getCurrentChangeId();
        return await this.applySuffix([workingCopyId], node.dir, node.depth);
      }
      case 'symbol': {
        if (node.remote !== undefined || !/^[0-9a-f]{32}$/.test(node.value)) {
          const named = await this.findOne(node.value, node.remote);
          if (named) return await this.applySuffix([named], node.dir, node.depth);
          const expression = [node.value, node.remote].filter((part) => part !== undefined);
          throw new JJError(
            'INVALID_REVSET',
            `Invalid revset expression: ${expression.join('@')}`,
            {
              expression: expression.join('@'),
              suggestion: this._suggestion(),
            }
          );
        }
        if (node.depth > 0) {
          // Suffixed change-id form never validated existence of the base id
          // up-front (getParentsOfSet/getChildrenOfSet already no-op on an
          // unknown id), matching the previous implementation.
          return await this.applySuffix([node.value], node.dir, node.depth);
        }
        await this.graph.load();
        const change = await this.graph.getChange(node.value);
        return change ? [node.value] : [];
      }
      case 'range':
        return await this.evalRange(node);
      case 'all':
        return await this.evaluateFunctionCall('all', '');
      case 'call':
        return await this.evaluateFunctionCall(node.name, node.argsRaw);
      default:
        throw new JJError('INVALID_REVSET', `Invalid revset expression`, {
          suggestion: this._suggestion(),
        });
    }
  }

  /**
   * What a name without a function around it stands for, in the order of jj.
   *
   * @param {string} name - A tag, a bookmark, or the beginning of a change or commit ID
   * @param {string} [remote] - Then `name` is a branch there
   * @returns {Promise<string[]>} Change IDs, several for the beginning of more than one
   */
  async findNamed(name, remote) {
    if (remote !== undefined) {
      await this.graph.load();
      await this.bookmarkStore?.load();
      return this.bookmarkStore?.findRemote?.(name, remote) || [];
    }
    if (/^[0-9a-f]{32}$/.test(name)) return [name];
    const tagged = (await this.tagStore?.list())?.find(
      (/** @type {any} */ tag) => tag.name === name
    )?.changeId;
    if (/^[0-9a-f]{32}$/.test(tagged)) return [tagged];
    await this.bookmarkStore?.load();
    const bookmarked = await this.bookmarkStore?.get(name);
    if (bookmarked) return [bookmarked];
    if (name.includes('/')) {
      await this.graph.load();
      const there = this.bookmarkStore?.findRemote?.(name) || [];
      if (there.length > 0) return there;
    }
    if (!/^[0-9a-f]{1,40}$/.test(name)) return [];
    const ids = await this.filterByIdPrefix(name, 'changeId');
    return [...new Set(ids.length > 0 ? ids : await this.filterByIdPrefix(name, 'commitId'))];
  }

  /**
   * @param {string} name
   * @param {string} [remote]
   * @returns {Promise<string|undefined>} The one change of that name
   */
  async findOne(name, remote) {
    const named = await this.findNamed(name, remote);
    if (named.length > 1 && name.includes('/')) {
      throw new JJError('AMBIGUOUS_ID', `"${name}" is a bookmark of ${named.length} remotes`, {
        expression: name,
        matches: named,
        suggestion: 'Write the remote after the name, as in main@origin',
      });
    }
    if (named.length > 1) {
      throw new JJError(
        'AMBIGUOUS_ID',
        `"${name}" is the beginning of ${named.length} IDs: ${named.join(', ')}`,
        { expression: name, matches: named, suggestion: 'Use a longer beginning' }
      );
    }
    return named[0];
  }

  /**
   * Apply a run of '-' (parents) or '+' (children) suffix operators to a seed
   * set, stepping generation-by-generation exactly like the previous
   * `@(-+)$` / `x(-+)$` handling.
   *
   * @param {string[]} seedSet
   * @param {'-'|'+'|null} dir
   * @param {number} depth
   * @returns {Promise<string[]>}
   */
  async applySuffix(seedSet, dir, depth) {
    let currentSet = seedSet;
    for (let i = 0; i < depth; i++) {
      currentSet =
        dir === '-'
          ? await this.getParentsOfSet(currentSet)
          : await this.getChildrenOfSet(currentSet);
      if (currentSet.length === 0) break;
    }
    return currentSet;
  }

  /**
   * As in jj: `x..y` is what is below `y` and not below `x`, and `x::y` what is above `x` and
   * below `y`, with `x` and `y`. Without a side, it is not limited there.
   *
   * @param {{ operator: string, left: any, right: any }} node
   * @returns {Promise<string[]>}
   */
  async evalRange({ operator, left, right }) {
    const side = async (/** @type {any} */ node) => {
      if (!node) return null;
      const ids = await this.evaluateAst(node);
      if (ids.length === 0 && node.type === 'symbol' && node.depth === 0) {
        throw new JJError('INVALID_REVSET', `Invalid range: there is no change ${node.value}`, {
          suggestion: 'Both sides must be valid change IDs or names',
        });
      }
      return ids;
    };
    const from = await side(left);
    const to = await side(right);
    /** @param {string[]} ids @param {(id: string) => Promise<string[]>} reach */
    const reached = async (ids, reach) => {
      /** @type {Set<string>} */
      const found = new Set();
      for (const id of ids) for (const other of [id, ...(await reach(id))]) found.add(other);
      return found;
    };
    const below = (/** @type {string[]} */ ids) => reached(ids, (id) => this.getAncestors(id));

    const inside = [...(to ? await below(to) : await this.evaluateFunctionCall('all', ''))];
    if (!from) return inside;
    if (operator === '..') {
      const outside = await below(from);
      return inside.filter((id) => !outside.has(id));
    }
    const above = await reached(from, (id) => this.getDescendants(id));
    return to ? inside.filter((id) => above.has(id)) : [...above];
  }

  /**
   * Dispatch a parsed function call (name + raw, unsplit argument string) to
   * its semantic handler. This mirrors the previous per-function branches in
   * `evaluate()` almost verbatim — only how `name`/`argsRaw` were obtained
   * has changed (via the tokenizer/parser above, instead of one regex per
   * function tried against the whole expression).
   *
   * @param {string} name
   * @param {string} argsRaw - Raw text between the call's parentheses
   * @returns {Promise<string[]>}
   */
  async evaluateFunctionCall(name, argsRaw) {
    const raw = argsRaw.trim();
    const unquote = (/** @type {string} */ s) => s.trim().replace(/^['"]|['"]$/g, '');

    switch (name) {
      case 'all': {
        await this.graph.load();
        const allChanges = this.graph.getAll();
        const hidden = await this._computeHiddenOrphans(allChanges);
        return allChanges.filter((c) => !hidden.has(c.changeId)).map((c) => c.changeId);
      }

      // `builtin_log()` (jj v0.44) is the revset the built-in `jj log` uses
      // when no user override is configured. isomorphic-jj's `log()` already
      // defaults to `all()` when no revset is given (see `jj.log()`), so
      // `builtin_log()` is a pure alias for that same default — this lets
      // callers compose it (e.g. `builtin_log() & mine()`) instead of
      // duplicating `all()`.
      case 'builtin_log': {
        await this.graph.load();
        const allChanges = this.graph.getAll();
        const hidden = await this._computeHiddenOrphans(allChanges);
        return allChanges.filter((c) => !hidden.has(c.changeId)).map((c) => c.changeId);
      }

      case 'none':
        return [];

      case 'root': {
        await this.graph.load();
        const allChanges = this.graph.getAll();
        const rootCommits = allChanges.filter((c) => !c.parents || c.parents.length === 0);
        if (rootCommits.length === 0) return [];
        const oldest = rootCommits.sort(
          (a, b) =>
            /** @type {any} */ (new Date(a.timestamp)) - /** @type {any} */ (new Date(b.timestamp))
        )[0];
        return [oldest.changeId];
      }

      case 'visible_heads': {
        await this.graph.load();
        const allChanges = this.graph.getAll();
        const restoreHidden = await this._computeRestoreHidden();
        const visibleChanges = allChanges.filter((c) => !restoreHidden.has(c.changeId));
        const changeIdSet = new Set(visibleChanges.map((c) => c.changeId));
        const hasChildren = new Set();
        for (const change of visibleChanges) {
          if (change.parents) {
            for (const parent of change.parents) {
              if (changeIdSet.has(parent)) hasChildren.add(parent);
            }
          }
        }
        return visibleChanges.filter((c) => !hasChildren.has(c.changeId)).map((c) => c.changeId);
      }

      // `git_refs()` and `git_head()` are deprecated compatibility shims.
      // Upstream jj deprecated both in favor of `bookmarks()`/`tags()` and
      // `@`, then removed them outright in jj v0.43 (revset/template calls
      // to either now error in real jj). isomorphic-jj keeps them working
      // rather than hard-breaking existing callers, but they are no longer
      // advertised in `_suggestion()` — prefer `bookmarks([pattern])` /
      // `tags([pattern])` / `@` instead.
      case 'git_refs': {
        if (!this.bookmarkStore) return [];
        await this.bookmarkStore.load();
        const allBookmarks = /** @type {any[]} */ (await this.bookmarkStore.list());
        return allBookmarks.map((b) => b.changeId);
      }

      case 'git_head': {
        try {
          const currentId = this.workingCopy.getCurrentChangeId();
          return currentId ? [currentId] : [];
        } catch (error) {
          return [];
        }
      }

      case 'visible': {
        await this.graph.load();
        return this.graph
          .getAll()
          .filter((c) => !c.abandoned)
          .map((c) => c.changeId);
      }

      case 'hidden': {
        await this.graph.load();
        return this.graph
          .getAll()
          .filter((c) => c.abandoned === true)
          .map((c) => c.changeId);
      }

      case 'ancestors': {
        const parts = this.splitTopLevelArgs(raw);
        const seeds = await this.resolveArg(parts[0]);
        const depth = parts[1] !== undefined ? parseInt(parts[1].trim(), 10) : undefined;
        const result = new Set();
        for (const seed of seeds) {
          for (const id of await this.getAncestors(seed, depth)) {
            result.add(id);
          }
        }
        return Array.from(result);
      }

      case 'change_id':
        return await this.filterByIdPrefix(unquote(raw), 'changeId');
      case 'commit_id':
        return await this.filterByIdPrefix(unquote(raw), 'commitId');
      case 'subject':
        return await this.filterBySubject(unquote(raw));

      case 'author_name':
        return await this.filterBySignatureField('author', 'name', unquote(raw));
      case 'author_email':
        return await this.filterBySignatureField('author', 'email', unquote(raw));
      case 'committer_name':
        return await this.filterBySignatureField('committer', 'name', unquote(raw));
      case 'committer_email':
        return await this.filterBySignatureField('committer', 'email', unquote(raw));
      case 'committer': {
        const pattern = unquote(raw);
        const byName = await this.filterBySignatureField('committer', 'name', pattern);
        const byEmail = await this.filterBySignatureField('committer', 'email', pattern);
        return Array.from(new Set([...byName, ...byEmail]));
      }

      case 'signed': {
        await this.graph.load();
        return this.graph
          .getAll()
          .filter((c) => c.signed === true || (c.signature && c.signature.status))
          .map((c) => c.changeId);
      }

      case 'divergent': {
        // See issue #32 / converge(): a divergent change has more than one
        // visible commit sharing its changeId (added via
        // ChangeGraph.addDivergentCopy(), which is why counting `changeId`
        // occurrences across getAll() actually finds something now —
        // every other change has exactly one entry here). `c.divergent ===
        // true` also matches directly, since addDivergentCopy() sets that
        // flag on the copy it adds; the count check catches the *primary*
        // copy too (it's never itself flagged, since nothing about IT
        // changed) so both/all copies of a divergent changeId are
        // reported, not just the one(s) added after the first.
        await this.graph.load();
        const all = this.graph.getAll();
        const counts = new Map();
        for (const c of all) {
          counts.set(c.changeId, (counts.get(c.changeId) || 0) + 1);
        }
        const matched = all.filter((c) => c.divergent === true || counts.get(c.changeId) > 1);
        // De-duplicate: multiple copies of the same divergent changeId
        // would otherwise each contribute their own (identical) changeId
        // to the result.
        return Array.from(new Set(matched.map((c) => c.changeId)));
      }

      case 'merges':
      case 'merge':
        return await this.filterMerge();

      case 'forks': {
        await this.graph.load();
        const all = this.graph.getAll();
        return all
          .filter((c) => this.graph.getChildren(c.changeId).length > 1)
          .map((c) => c.changeId);
      }

      case 'remote_tags':
        return await this.filterRemoteTags(raw === '' ? undefined : unquote(raw));

      case 'first_parent': {
        const seeds = await this.resolveArg(raw);
        const parents = new Set();
        for (const seed of seeds) {
          const change = await this.graph.getChange(seed);
          if (change && change.parents && change.parents.length > 0) {
            parents.add(change.parents[0]);
          }
        }
        return Array.from(parents);
      }

      case 'first_ancestors': {
        const seeds = await this.resolveArg(raw);
        const result = new Set();
        for (const seed of seeds) {
          let current = seed;
          while (current) {
            if (result.has(current)) break;
            result.add(current);
            const change = await this.graph.getChange(current);
            current =
              change && change.parents && change.parents.length > 0 ? change.parents[0] : null;
          }
        }
        return Array.from(result);
      }

      case 'fork_point':
        return await this.findForkPoint(await this.resolveArg(raw));
      case 'merge_point':
        return await this.findMergePoint(await this.resolveArg(raw));

      case 'exactly': {
        const parts = this.splitTopLevelArgs(raw);
        if (parts.length !== 2) {
          throw new JJError('INVALID_REVSET', `Invalid revset expression: exactly(${raw})`, {
            suggestion: this._suggestion(),
          });
        }
        const result = await this.evaluate(parts[0].trim());
        const expected = parseInt(parts[1].trim(), 10);
        if (result.length !== expected) {
          throw new JJError(
            'REVSET_EXACTLY_MISMATCH',
            `exactly() expected ${expected} revision(s) but found ${result.length}`,
            { expected, actual: result.length }
          );
        }
        return result;
      }

      case 'present': {
        try {
          return await this.evaluate(raw);
        } catch {
          return [];
        }
      }

      case 'coalesce': {
        for (const part of this.splitTopLevelArgs(raw)) {
          /** @type {string[]} */
          let result = [];
          try {
            result = await this.evaluate(part.trim());
          } catch {
            result = [];
          }
          if (result.length > 0) return result;
        }
        return [];
      }

      case 'author':
        return await this.filterByAuthor(unquote(raw));
      case 'description':
        return await this.filterByDescription(unquote(raw));
      case 'empty':
        return await this.filterEmpty();
      case 'mine':
        return await this.filterMine();
      case 'file':
        return await this.filterByFile(unquote(raw));

      case 'roots':
        return await this.filterRoots(await this.evaluate(raw));
      case 'heads':
        return await this.filterHeads(await this.evaluate(raw));
      case 'parents':
        return await this.getParentsOfSet(await this.evaluate(raw));
      case 'children':
        return await this.getChildrenOfSet(await this.evaluate(raw));

      case 'latest': {
        const parts = this.splitTopLevelArgs(raw);
        const innerResults = await this.evaluate(parts[0]);
        const count = parts[1] !== undefined ? parseInt(parts[1].trim(), 10) : 1;
        return await this.filterLatest(innerResults, count);
      }

      case 'tags':
        return await this.filterTags(raw === '' ? undefined : unquote(raw));
      case 'bookmark': {
        const name = unquote(raw);
        if (!this.bookmarkStore) return [];
        await this.bookmarkStore.load();
        const target = await this.bookmarkStore.get(name);
        return target ? [target] : [];
      }
      case 'bookmarks':
        return await this.filterBookmarks(raw === '' ? undefined : unquote(raw));

      case 'last': {
        const lastMatch = raw.match(/^(\d+)([dh])?$/);
        if (!lastMatch) {
          throw new JJError('INVALID_REVSET', `Invalid revset expression: last(${raw})`, {
            suggestion: this._suggestion(),
          });
        }
        const value = parseInt(lastMatch[1], 10);
        const unit = lastMatch[2];
        return unit ? await this.filterByTimeRange(value, unit) : await this.filterLast(value);
      }

      case 'since': {
        const dateMatch = raw.match(/^[0-9-]+$/);
        if (!dateMatch) {
          throw new JJError('INVALID_REVSET', `Invalid revset expression: since(${raw})`, {
            suggestion: this._suggestion(),
          });
        }
        return await this.filterSince(raw);
      }

      case 'between': {
        const parts = this.splitTopLevelArgs(raw).map((p) => p.trim());
        if (parts.length !== 2 || !/^[0-9-]+$/.test(parts[0]) || !/^[0-9-]+$/.test(parts[1])) {
          throw new JJError('INVALID_REVSET', `Invalid revset expression: between(${raw})`, {
            suggestion: this._suggestion(),
          });
        }
        return await this.filterBetween(parts[0], parts[1]);
      }

      case 'descendants': {
        const parts = this.splitTopLevelArgs(raw).map((p) => p.trim());
        const depth = parts[1] !== undefined ? parseInt(parts[1], 10) : undefined;
        if (/^[0-9a-f]{32}$/.test(parts[0])) {
          return await this.getDescendants(parts[0], depth);
        }
        const found = new Set();
        for (const id of await this.evaluate(parts[0])) {
          for (const descendant of await this.getDescendants(id, depth)) {
            found.add(descendant);
          }
        }
        return Array.from(found);
      }

      case 'common_ancestor': {
        const [rev1, rev2] = await this._twoRevisionArgs(name, raw);
        return await this.findCommonAncestor(rev1, rev2);
      }

      case 'range': {
        const rangeParts = raw.split('..').map((p) => p.trim());
        if (rangeParts.length !== 2 || !rangeParts[0] || !rangeParts[1]) {
          throw new JJError('INVALID_REVSET', `Invalid revset expression: range(${raw})`, {
            suggestion: this._suggestion(),
          });
        }
        const base = await this._singleRevision(name, rangeParts[0]);
        const tip = await this._singleRevision(name, rangeParts[1]);
        return await this.getRange(base, tip);
      }

      case 'diverge_point': {
        const [rev1, rev2] = await this._twoRevisionArgs(name, raw);
        return await this.findDivergePoint(rev1, rev2);
      }

      case 'connected': {
        if (this.splitTopLevelArgs(raw).length === 1) {
          return await this.getConnected(await this.evaluate(raw));
        }
        // An older form, not in jj. It goes with the next major version.
        const [rev1, rev2] = await this._twoRevisionArgs(name, raw);
        return /** @type {any} */ (await this.checkConnected(rev1, rev2));
      }

      case 'conflicted': {
        await this.graph.load();
        return this.graph
          .getAll()
          .filter((c) => c.conflicts && Object.keys(c.conflicts).length > 0)
          .map((c) => c.changeId);
      }

      case 'reachable': {
        const heads = await this.evaluate(raw);
        const reachable = new Set();
        for (const headId of heads) {
          for (const ancestorId of await this.getAncestors(headId)) {
            reachable.add(ancestorId);
          }
        }
        return Array.from(reachable);
      }

      case 'tracked': {
        await this.graph.load();
        return this.graph
          .getAll()
          .filter((c) => c.fileSnapshot && Object.keys(c.fileSnapshot).length > 0)
          .map((c) => c.changeId);
      }

      case 'untracked': {
        await this.graph.load();
        return this.graph
          .getAll()
          .filter((c) => !c.fileSnapshot || Object.keys(c.fileSnapshot).length === 0)
          .map((c) => c.changeId);
      }

      case 'remote_branches': {
        if (!this.bookmarkStore) return [];
        await this.bookmarkStore.load();
        const allBookmarks = /** @type {any[]} */ (await this.bookmarkStore.list());
        let remoteBookmarks = allBookmarks.filter((bookmark) => bookmark.name.includes('/'));
        if (raw !== '') {
          const pattern = unquote(raw);
          remoteBookmarks = remoteBookmarks.filter((bookmark) =>
            this.globMatch(bookmark.name, pattern)
          );
        }
        const targets = new Set();
        for (const bookmark of remoteBookmarks) {
          if (bookmark.changeId) targets.add(bookmark.changeId);
        }
        return Array.from(targets);
      }

      default:
        throw new JJError('INVALID_REVSET', `Invalid revset expression: ${name}(${raw})`, {
          expression: `${name}(${raw})`,
          suggestion: this._suggestion(),
        });
    }
  }

  /**
   * Resolve a function argument that must name exactly one revision: a change
   * ID, or any revset expression with a single result.
   *
   * @private
   * @param {string} name - Function name (for the error message)
   * @param {string} text - Argument text
   * @returns {Promise<string>}
   */
  async _singleRevision(name, text) {
    if (/^[0-9a-f]{32}$/.test(text)) return text;
    const ids = await this.evaluate(text);
    if (ids.length !== 1) {
      throw new JJError(
        'INVALID_REVSET',
        `Invalid revset expression: ${name}() needs "${text}" to be one change, got ${ids.length}`,
        { suggestion: this._suggestion() }
      );
    }
    return ids[0];
  }

  /**
   * Parse exactly two comma-separated revision arguments for functions like
   * common_ancestor/diverge_point/connected.
   *
   * @private
   * @param {string} name - Function name (for the error message)
   * @param {string} raw - Raw argument text
   * @returns {Promise<[string, string]>}
   */
  async _twoRevisionArgs(name, raw) {
    const parts = this.splitTopLevelArgs(raw).map((p) => p.trim());
    if (parts.length !== 2) {
      throw new JJError('INVALID_REVSET', `Invalid revset expression: ${name}(${raw})`, {
        suggestion: this._suggestion(),
      });
    }
    return [await this._singleRevision(name, parts[0]), await this._singleRevision(name, parts[1])];
  }

  /**
   * Get all ancestors of a change (including the change itself)
   *
   * @param {string} changeId - Change ID
   * @param {number} [depth] - Optional depth limit
   * @returns {Promise<Array<string>>} Array of ancestor change IDs
   */
  async getAncestors(changeId, depth = undefined) {
    await this.graph.load();

    const ancestors = [];
    const visited = new Set();
    const queue = [{ id: changeId, level: 0 }];

    while (queue.length > 0) {
      const { id: current, level } = /** @type {{ id: string, level: number }} */ (queue.shift());

      if (visited.has(current)) {
        continue;
      }

      visited.add(current);
      ancestors.push(current);

      // Depth is measured from the seed change. A depth of N includes the seed
      // plus N generations of parents (matching jj's `ancestors(x, depth)`).
      if (depth !== undefined && level >= depth) {
        continue;
      }

      const parents = this.graph.getParents(current);
      for (const parent of parents) {
        queue.push({ id: parent, level: level + 1 });
      }
    }

    return ancestors;
  }

  /**
   * Change IDs that `all()`/`builtin_log()` (and therefore the default
   * `jj.log()`) should exclude — issue #37(b).
   *
   * undo()/redo()/operations.restore() deliberately don't delete a change
   * record for a `new()`/`squash()` that gets reverted — they only un-ref
   * it (restore the working-copy pointer/heads that made it reachable),
   * matching real jj where an unreachable change stays resolvable by its
   * change id (hidden, not gone) until explicitly gc'd — see
   * computeGraphReversal's doc comment in repository.js. But that means
   * the orphaned change record lingers in the graph, and before this fix
   * `all()` (a flat `graph.getAll()`) surfaced it in `log()` right
   * alongside everything still actually reachable.
   *
   * Real jj hides a commit from the default log when it is BOTH:
   *   - unreachable from any visible head (not itself a head, and not an
   *     ancestor of one), AND
   *   - "discardable": empty (no file diff versus its own parent) and
   *     undescribed.
   * Merge commits (2+ parents) are conservatively never treated as
   * "empty" here — real jj's diff-emptiness rule for merges is more
   * involved and isn't needed by anything this package creates today.
   *
   * "Visible head" here deliberately does NOT mean "any change with no
   * children" (that's what the `visible_heads()` revset function computes,
   * structurally, from the raw graph) — an orphan `new()`/`squash()`
   * change that undo() un-referenced has no children EITHER, so it would
   * trivially count as its own head under that definition and never be
   * excludable. Real jj instead tracks an explicit, maintained set of
   * heads in its View (updated as operations run — abandoning/squashing a
   * change removes it, rebasing children onto a new parent removes the
   * old parent, etc.).
   *
   * Issue #48: the working-copy pointer plus every bookmark/tag target,
   * alone, missed a real case this rule needs to cover: `edit()`-ing @ to
   * an OLDER change leaves the change you edited AWAY FROM still fully
   * live (nobody abandoned/squashed/rebased it away) — but it's a
   * DESCENDANT of the new @ (not an ancestor), so it's absent from
   * `reachable` no matter what. If that change also happens to be
   * `autoCreated` (e.g. it came from `new()`) and was never `describe()`d,
   * the `autoCreated ||` branch below — needed for the two undo-artifact
   * cases documented above it — incorrectly swept it up too, hiding a real
   * tip with real work in it. The operation log's `view.heads` (now
   * correctly threaded through via the `oplog` constructor param) is
   * exactly the "explicit, maintained set of heads" real jj's View keeps —
   * every mutating operation records the actual live heads as of right
   * after it ran (see `computeCurrentHeads()` in repository.js), so the
   * latest one is the accurate, low-cost substitute for a full View this
   * package doesn't otherwise maintain.
   *
   * @param {any[]} allChanges - `graph.getAll()`
   * @returns {Promise<Set<string>>} change IDs to exclude
   */
  async _computeHiddenOrphans(allChanges) {
    const restoreHidden = await this._computeRestoreHidden();
    const hidden = await this._computeUnreferencedOrphans(allChanges);
    for (const id of restoreHidden) hidden.add(id);
    return hidden;
  }

  /**
   * Changes hidden by `operations.restore()` (issue #56): the head
   * operation's `view.hiddenChanges`, minus any that the current working
   * copy / bookmarks / tags make reachable again. Deliberately does NOT use
   * the operation log's recorded heads for reachability -- later operations
   * record structural heads, which would include the hidden leaf itself.
   *
   * @returns {Promise<Set<string>>}
   */
  async _computeRestoreHidden() {
    const hidden = new Set();
    if (!this.oplog) return hidden;
    const headOp = await this.oplog.getHeadOperation();
    const listed = (headOp && headOp.view && headOp.view.hiddenChanges) || [];
    if (listed.length === 0) return hidden;

    const roots = new Set([this.workingCopy.getCurrentChangeId()]);
    await this.bookmarkStore.load();
    // Where a remote has a branch does not bring a change back that undo() took away.
    for (const { changeId, commitId } of await this.bookmarkStore.list()) {
      if (!commitId) roots.add(changeId);
    }
    for (const tag of await this.tagStore.list()) roots.add(tag.changeId);
    const reachable = new Set();
    for (const rootId of roots) {
      for (const id of await this.getAncestors(rootId)) reachable.add(id);
    }
    for (const id of listed) {
      if (!reachable.has(id)) hidden.add(id);
    }
    return hidden;
  }

  /**
   * The #37(b)/#43(2)/#48 rule: unreachable, undescribed orphans.
   *
   * @param {any[]} allChanges
   * @returns {Promise<Set<string>>}
   */
  async _computeUnreferencedOrphans(allChanges) {
    const trackedHeads = new Set();
    const there = new Set(allChanges.map((change) => change.changeId));
    try {
      const wcId = this.workingCopy && this.workingCopy.getCurrentChangeId();
      if (wcId) trackedHeads.add(wcId);
    } catch {
      // working copy not loaded/available — fine, just no wc-based root.
    }
    if (this.bookmarkStore) {
      await this.bookmarkStore.load();
      for (const bookmark of await this.bookmarkStore.list()) {
        // A remote can have thousands, and most of their commits are no changes here.
        if (bookmark.commitId && !there.has(bookmark.changeId)) continue;
        if (bookmark && bookmark.changeId) trackedHeads.add(bookmark.changeId);
      }
    }
    if (this.tagStore) {
      for (const tag of await this.tagStore.list()) {
        if (tag && tag.changeId) trackedHeads.add(tag.changeId);
      }
    }
    if (this.oplog) {
      try {
        const headOp = await this.oplog.getHeadOperation();
        if (headOp && headOp.view && Array.isArray(headOp.view.heads)) {
          for (const headId of headOp.view.heads) {
            if (headId) trackedHeads.add(headId);
          }
        }
      } catch {
        // oplog not loaded/available — fine, just no op-based roots.
      }
    }

    const reachable = new Set();
    for (const headId of trackedHeads) {
      for (const id of await this.getAncestors(headId)) {
        reachable.add(id);
      }
    }

    // Sentinel "no message given" descriptions this package itself writes
    // (new()'s '(no description)', squash()'s post-squash working-copy
    // change '(no description set)') are, for visibility purposes, just
    // as undescribed as a genuinely empty/missing description field.
    const UNDESCRIBED = new Set([undefined, null, '', '(no description)', '(no description set)']);

    const byId = new Map(allChanges.map((c) => [c.changeId, c]));
    const isEmpty = (/** @type {any} */ change) => {
      const parents = change.parents || [];
      if (parents.length === 0) {
        return !change.fileSnapshot || Object.keys(change.fileSnapshot).length === 0;
      }
      if (parents.length > 1) return false; // merges: not handled by this rule
      const parent = byId.get(parents[0]);
      const parentSnapshot = (parent && parent.fileSnapshot) || {};
      const ownSnapshot = change.fileSnapshot || {};
      const parentKeys = Object.keys(parentSnapshot);
      const ownKeys = Object.keys(ownSnapshot);
      if (parentKeys.length !== ownKeys.length) return false;
      return parentKeys.every((k) => parentSnapshot[k] === ownSnapshot[k]);
    };

    // issue #43(2): the original #37(b) rule above (unreachable + isEmpty +
    // undescribed) only hides an orphan while it still happens to have
    // zero file diff versus its CURRENT parent. Two real shapes slip past
    // that once undo()/operations.restore() are involved, because both are
    // purely internal rewrite/undo artifacts that were never "empty" in
    // any way a user would recognize — they simply never held real user
    // content of their own, and a later revert of something else can make
    // isEmpty() disagree even though nothing about THIS change changed:
    //
    //   1. squash() creates a fresh empty `@` on top of `dest` when
    //      squashing the working copy. If that squash is later undone,
    //      the fresh `@` becomes unreferenced — but if `dest` itself gets
    //      reverted back to its pre-squash content by the SAME undo,
    //      isEmpty() now compares the orphan's (frozen, post-squash)
    //      fileSnapshot against dest's (reverted, pre-squash) one and
    //      finds a mismatch, even though the orphan is exactly as
    //      "discardable" as it was the instant it was created.
    //   2. new() creates a fresh empty change on top of the previous `@`.
    //      If something writes into it (write()/snapshot()) before an
    //      undo() unwinds back past the new(), the orphan is left with
    //      real file content that no longer matches its parent, even
    //      though the user never gave it a real description.
    //
    // Changes created by squash()/new() are tagged `autoCreated: true` at
    // creation (see squash()/new() in repository.js) specifically so this
    // filter can hide them on that basis alone — still gated on being
    // unreachable and undescribed, so a change the user actually described
    // (or that's still live) is never hidden by this rule.
    const hidden = new Set();
    for (const change of allChanges) {
      if (
        !reachable.has(change.changeId) &&
        !this.graph.isPast?.(change.changeId) &&
        (isEmpty(change) || change.autoCreated) &&
        UNDESCRIBED.has(change.description)
      ) {
        hidden.add(change.changeId);
      }
    }
    return hidden;
  }

  /**
   * Resolve a revset argument to a set of change IDs (v1.5).
   *
   * Accepts a bare 32-hex change ID, a hex prefix, or any nested revset
   * expression. Used by graph functions that take another revset as input.
   *
   * @param {string} arg - Argument expression
   * @returns {Promise<Array<string>>} Change IDs
   */
  async resolveArg(arg) {
    const trimmed = arg.trim();
    if (/^[0-9a-f]{32}$/.test(trimmed)) {
      return [trimmed];
    }
    return await this.evaluate(trimmed);
  }

  /**
   * Split a comma-separated argument list, respecting nested parentheses and
   * quoted strings — so a quoted argument containing a literal comma (e.g.
   * `description("a, b")`) isn't mis-split (v1.7: now quote-aware).
   *
   * @param {string} argString - Raw argument string (without the outer parens)
   * @returns {Array<string>} Individual argument expressions
   */
  splitTopLevelArgs(argString) {
    const args = [];
    let depth = 0;
    /** @type {string|null} */
    let quote = null;
    let current = '';
    for (const ch of argString) {
      if (quote) {
        current += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
        continue;
      }
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        args.push(current);
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim() !== '') args.push(current);
    return args;
  }

  /**
   * Filter changes whose changeId/commitId starts with a hex prefix (v1.5).
   *
   * @param {string} prefix - Hex prefix
   * @param {string} field - 'changeId' or 'commitId'
   * @returns {Promise<Array<string>>} Matching change IDs
   */
  async filterByIdPrefix(prefix, field) {
    await this.graph.load();
    const lower = prefix.toLowerCase();
    return this.graph
      .getAll()
      .filter((c) => (c[field] || '').toLowerCase().startsWith(lower))
      .map((c) => c.changeId);
  }

  /**
   * Filter changes whose subject (first line of the description) matches (v1.5).
   *
   * @param {string} text - Text to match within the subject line
   * @returns {Promise<Array<string>>} Matching change IDs
   */
  async filterBySubject(text) {
    await this.graph.load();
    return this.graph
      .getAll()
      .filter((c) => {
        const subject = (c.description || '').split('\n')[0];
        return subject.includes(text);
      })
      .map((c) => c.changeId);
  }

  /**
   * Filter changes by a signature field (v1.5).
   *
   * @param {string} role - 'author' or 'committer'
   * @param {string} field - 'name' or 'email'
   * @param {string} pattern - Substring to match
   * @returns {Promise<Array<string>>} Matching change IDs
   */
  async filterBySignatureField(role, field, pattern) {
    await this.graph.load();
    return this.graph
      .getAll()
      .filter((c) => c[role] && c[role][field] && c[role][field].includes(pattern))
      .map((c) => c.changeId);
  }

  /**
   * Find the fork point (youngest common ancestor) of a set of changes (v1.5).
   *
   * @param {Array<string>} changeIds - Seed change IDs
   * @returns {Promise<Array<string>>} Fork point (single element array or empty)
   */
  async findForkPoint(changeIds) {
    await this.graph.load();
    if (changeIds.length === 0) return [];

    // Intersect the ancestor sets of every seed.
    /** @type {Set<string> | null} */
    let common = null;
    for (const id of changeIds) {
      const ancestors = /** @type {Set<string>} */ (new Set(await this.getAncestors(id)));
      common =
        common === null
          ? ancestors
          : new Set([.../** @type {Set<string>} */ (common)].filter((a) => ancestors.has(a)));
    }
    if (!common || common.size === 0) return [];

    // Youngest common ancestor: the one that is not an ancestor of any other
    // member of the common set (i.e. a head within the common set).
    return await this.filterHeads(Array.from(common));
  }

  /**
   * Find the merge point (youngest common descendant) of a set of changes (v1.5).
   *
   * @param {Array<string>} changeIds - Seed change IDs
   * @returns {Promise<Array<string>>} Merge point (single element array or empty)
   */
  async findMergePoint(changeIds) {
    await this.graph.load();
    if (changeIds.length === 0) return [];

    /** @type {Set<string>|null} */
    let common = null;
    for (const id of changeIds) {
      const descendants = /** @type {Set<string>} */ (new Set(await this.getDescendants(id)));
      descendants.add(id);
      common =
        common === null
          ? descendants
          : new Set([.../** @type {Set<string>} */ (common)].filter((d) => descendants.has(d)));
    }
    if (!common || common.size === 0) return [];

    // Youngest common descendant: a root within the common set.
    return await this.filterRoots(Array.from(common));
  }

  /**
   * Filter changes by author name (v0.2)
   *
   * @param {string} authorName - Author name to match
   * @returns {Promise<Array<string>>} Array of matching change IDs
   */
  async filterByAuthor(authorName) {
    await this.graph.load();
    const all = this.graph.getAll();

    return all.filter((c) => c.author && c.author.name.includes(authorName)).map((c) => c.changeId);
  }

  /**
   * Filter changes by description text (v0.2)
   *
   * @param {string} text - Text to search for in description
   * @returns {Promise<Array<string>>} Array of matching change IDs
   */
  async filterByDescription(text) {
    await this.graph.load();
    const all = this.graph.getAll();

    return all.filter((c) => c.description && c.description.includes(text)).map((c) => c.changeId);
  }

  /**
   * Changes that do nothing: they have the files of their parents, merged (v0.2)
   *
   * @returns {Promise<Array<string>>} Array of empty change IDs
   */
  async filterEmpty() {
    const empty = [];
    for (const changeId of await this.evaluateFunctionCall('all', '')) {
      if (await this.isEmptyChange(await this.graph.getChange(changeId))) empty.push(changeId);
    }
    return empty;
  }

  /**
   * Filter changes by current user (v0.3.1)
   *
   * @returns {Promise<Array<string>>} Array of change IDs by current user
   */
  async filterMine() {
    await this.graph.load();
    const all = this.graph.getAll();

    if (!this.userConfig) {
      // If no userConfig, return all changes
      return all.map((c) => c.changeId);
    }

    await this.userConfig.load();
    const currentUser = this.userConfig.getUser();

    return all
      .filter(
        (c) =>
          c.author && (c.author.email === currentUser.email || c.author.name === currentUser.name)
      )
      .map((c) => c.changeId);
  }

  /**
   * Filter merge commits (multiple parents) (v0.3.1)
   *
   * @returns {Promise<Array<string>>} Array of merge commit IDs
   */
  async filterMerge() {
    await this.graph.load();
    const all = this.graph.getAll();

    return all.filter((c) => c.parents && c.parents.length > 1).map((c) => c.changeId);
  }

  /**
   * Filter changes touching files matching pattern (v0.3.1)
   *
   * @param {string} pattern - File pattern (glob-style)
   * @returns {Promise<Array<string>>} Array of change IDs
   */
  async filterByFile(pattern) {
    await this.graph.load();
    const all = this.graph.getAll();

    // Simple pattern matching for now (exact match or contains)
    const results = [];
    for (const change of all) {
      if (change.fileSnapshot) {
        const files = Object.keys(change.fileSnapshot);
        const matches = files.some(
          (file) => file === pattern || file.includes(pattern) || this.globMatch(file, pattern)
        );
        if (matches) {
          results.push(change.changeId);
        }
      }
    }

    return results;
  }

  /**
   * Simple glob pattern matching
   *
   * @param {string} str - String to test
   * @param {string} pattern - Glob pattern (* and ? wildcards)
   * @returns {boolean} True if matches
   */
  globMatch(str, pattern) {
    const regexPattern = pattern.replace(/\./g, '\\.').replace(/\*/g, '.*').replace(/\?/g, '.');
    const regex = new RegExp(`^${regexPattern}$`);
    return regex.test(str);
  }

  /**
   * Filter roots - commits not descendants of others in set (v0.4)
   *
   * @param {Array<string>} changeIds - Set of change IDs
   * @returns {Promise<Array<string>>} Change IDs that are roots
   */
  async filterRoots(changeIds) {
    await this.graph.load();

    const roots = [];
    const changeSet = new Set(changeIds);

    for (const changeId of changeIds) {
      // A change is a root if none of its parents are in the set
      const parents = this.graph.getParents(changeId);
      const hasParentInSet = parents.some((p) => changeSet.has(p));

      if (!hasParentInSet) {
        roots.push(changeId);
      }
    }

    return roots;
  }

  /**
   * Filter heads - commits not ancestors of others in set (v0.4)
   *
   * @param {Array<string>} changeIds - Set of change IDs
   * @returns {Promise<Array<string>>} Change IDs that are heads
   */
  async filterHeads(changeIds) {
    await this.graph.load();

    const heads = [];
    const changeSet = new Set(changeIds);

    for (const changeId of changeIds) {
      // A change is a head if it has no children in the set
      const children = this.graph.getChildren(changeId);
      const hasChildInSet = children.some((c) => changeSet.has(c));

      if (!hasChildInSet) {
        heads.push(changeId);
      }
    }

    return heads;
  }

  /**
   * Filter latest N commits by committer timestamp (v0.4)
   *
   * @param {Array<string>} changeIds - Set of change IDs
   * @param {number} count - Number of latest commits to return
   * @returns {Promise<Array<string>>} Latest N change IDs
   */
  async filterLatest(changeIds, count = 1) {
    await this.graph.load();

    const changes = [];
    const cache = {};
    for (const changeId of changeIds) {
      const change = await this.graph.getChange(changeId, cache);
      if (change) {
        changes.push(change);
      }
    }

    // Sort by committer timestamp (descending)
    changes.sort((a, b) => {
      const timeA = a.committer?.timestamp || a.timestamp || 0;
      const timeB = b.committer?.timestamp || b.timestamp || 0;
      return /** @type {any} */ (new Date(timeB)) - /** @type {any} */ (new Date(timeA));
    });

    return changes.slice(0, count).map((c) => c.changeId);
  }

  /**
   * Filter tags matching pattern (v0.4)
   *
   * @param {string} [pattern] - Optional tag name pattern
   * @returns {Promise<Array<string>>} Change IDs pointed to by matching tags
   */
  async filterTags(pattern) {
    if (!this.tagStore) {
      return [];
    }

    await this.tagStore.load();
    // TagStore.list([pattern]) returns [{ name, changeId }] and applies the
    // glob pattern itself when provided.
    const matchingTags = await this.tagStore.list(pattern);

    const targets = new Set();
    for (const tag of matchingTags) {
      if (tag.changeId) {
        targets.add(tag.changeId);
      }
    }
    return Array.from(targets);
  }

  /**
   * Filter remote tags (v1.5 - jj v0.38 remote_tags())
   *
   * Remote tags are stored with a slash-qualified name (e.g. "origin/v1.0").
   *
   * @param {string} [pattern] - Optional tag name pattern
   * @returns {Promise<Array<string>>} Change IDs pointed to by matching remote tags
   */
  async filterRemoteTags(pattern) {
    if (!this.tagStore) {
      return [];
    }

    await this.tagStore.load();
    const allTags = await this.tagStore.list();

    const targets = new Set();
    for (const tag of allTags) {
      if (!tag.name.includes('/')) continue; // only remote-qualified tags
      if (pattern && !this.globMatch(tag.name, pattern)) continue;
      if (tag.changeId) targets.add(tag.changeId);
    }
    return Array.from(targets);
  }

  /**
   * Filter bookmarks matching pattern (v0.4)
   *
   * @param {string} [pattern] - Optional bookmark name pattern (glob-style)
   * @returns {Promise<Array<string>>} Change IDs pointed to by matching bookmarks
   */
  async filterBookmarks(pattern) {
    if (!this.bookmarkStore) {
      // No bookmark store available, return empty
      return [];
    }

    await this.bookmarkStore.load();
    const allBookmarks = await this.bookmarkStore.list();

    const result = [];
    for (const bookmark of allBookmarks) {
      // Only include local bookmarks (not remote)
      if (bookmark.remote) {
        continue;
      }

      // Apply pattern if provided
      if (pattern && !this.globMatch(bookmark.name, pattern)) {
        continue;
      }

      result.push(bookmark.changeId);
    }

    // Return unique changeIds
    return [...new Set(result)];
  }

  /**
   * Filter last N commits by timestamp (v0.5)
   *
   * @param {number} count - Number of commits to return
   * @returns {Promise<Array<string>>} Most recent change IDs
   */
  async filterLast(count) {
    await this.graph.load();
    const all = this.graph.getAll();

    // Sort by committer timestamp (most recent first)
    const sorted = all.sort((a, b) => commitTime(b) - commitTime(a));

    return sorted.slice(0, count).map((c) => c.changeId);
  }

  /**
   * Filter commits within time range (v0.5)
   *
   * @param {number} value - Time value
   * @param {string} unit - Time unit ('d' for days, 'h' for hours)
   * @returns {Promise<Array<string>>} Change IDs within time range
   */
  async filterByTimeRange(value, unit) {
    await this.graph.load();
    const all = this.graph.getAll();

    const now = Date.now();
    let milliseconds;

    if (unit === 'd') {
      milliseconds = value * 24 * 60 * 60 * 1000; // days to ms
    } else if (unit === 'h') {
      milliseconds = value * 60 * 60 * 1000; // hours to ms
    } else {
      throw new JJError('INVALID_TIME_UNIT', `Invalid time unit: ${unit}`, { unit });
    }

    const cutoffTime = now - milliseconds;

    return all
      .filter((c) => {
        const timestamp = commitTime(c);
        return timestamp >= cutoffTime;
      })
      .map((c) => c.changeId);
  }

  /**
   * Filter commits since a date (v0.5)
   *
   * @param {string} dateStr - ISO date string (YYYY-MM-DD)
   * @returns {Promise<Array<string>>} Change IDs since date
   */
  async filterSince(dateStr) {
    await this.graph.load();
    const all = this.graph.getAll();

    const sinceTime = new Date(dateStr).getTime();

    return all
      .filter((c) => {
        const timestamp = commitTime(c);
        return timestamp >= sinceTime;
      })
      .map((c) => c.changeId);
  }

  /**
   * Filter commits between two dates (v0.5)
   *
   * @param {string} startDateStr - ISO date string (YYYY-MM-DD)
   * @param {string} endDateStr - ISO date string (YYYY-MM-DD)
   * @returns {Promise<Array<string>>} Change IDs between dates
   */
  async filterBetween(startDateStr, endDateStr) {
    await this.graph.load();
    const all = this.graph.getAll();

    const startTime = new Date(startDateStr).getTime();
    const endTime = new Date(endDateStr).getTime();

    return all
      .filter((c) => {
        const timestamp = commitTime(c);
        return timestamp >= startTime && timestamp <= endTime;
      })
      .map((c) => c.changeId);
  }

  /**
   * Get all descendants of a change (v0.5)
   *
   * @param {string} changeId - Change ID
   * @param {number} [depth] - Optional depth limit
   * @returns {Promise<Array<string>>} Array of descendant change IDs
   */
  async getDescendants(changeId, depth = undefined) {
    await this.graph.load();

    const descendants = [];
    const visited = new Set();
    const queue = [{ id: changeId, level: 0 }];

    while (queue.length > 0) {
      const { id: current, level } = /** @type {{ id: string, level: number }} */ (queue.shift());

      if (visited.has(current)) {
        continue;
      }

      visited.add(current);

      // Don't include the starting change itself
      if (current !== changeId) {
        descendants.push(current);
      }

      // Check depth limit
      if (depth !== undefined && level >= depth) {
        continue;
      }

      const children = this.graph.getChildren(current);
      for (const child of children) {
        queue.push({ id: child, level: level + 1 });
      }
    }

    return descendants;
  }

  /**
   * Find common ancestor of two revisions (v0.5)
   *
   * @param {string} rev1 - First revision
   * @param {string} rev2 - Second revision
   * @returns {Promise<Array<string>>} Common ancestor (single element array or empty)
   */
  async findCommonAncestor(rev1, rev2) {
    await this.graph.load();

    // Get all ancestors of both revisions
    const ancestors1 = new Set(await this.getAncestors(rev1));
    const ancestors2 = await this.getAncestors(rev2);

    // Find first common ancestor
    for (const ancestor of ancestors2) {
      if (ancestors1.has(ancestor)) {
        return [ancestor];
      }
    }

    return []; // No common ancestor
  }

  /**
   * Get commits in range (base..tip) (v0.5)
   *
   * @param {string} base - Base revision
   * @param {string} tip - Tip revision
   * @returns {Promise<Array<string>>} Commits in range (excluding base)
   */
  async getRange(base, tip) {
    await this.graph.load();

    const tipAncestors = new Set(await this.getAncestors(tip));
    const baseAncestors = new Set(await this.getAncestors(base));

    // Commits in range are ancestors of tip but not ancestors of base
    const range = [];
    for (const ancestor of tipAncestors) {
      if (!baseAncestors.has(ancestor)) {
        range.push(ancestor);
      }
    }

    return range;
  }

  /**
   * Find divergence point of two revisions (v0.5)
   *
   * @param {string} rev1 - First revision
   * @param {string} rev2 - Second revision
   * @returns {Promise<Array<string>>} Divergence point (same as common ancestor)
   */
  async findDivergePoint(rev1, rev2) {
    // Divergence point is the same as common ancestor
    return await this.findCommonAncestor(rev1, rev2);
  }

  /**
   * `connected(x)` of jj, which is `x::x`: the changes of a set, and those between them.
   *
   * @param {Array<string>} changeIds
   * @returns {Promise<Array<string>>}
   */
  async getConnected(changeIds) {
    await this.graph.load();
    /** @type {Map<string, string[]>} */
    const children = new Map(changeIds.map((id) => [id, []]));
    // What is above a member, and below another one.
    for (const [id] of children) {
      for (const parent of this.graph.getParents(id)) {
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent)?.push(id);
      }
    }
    const connected = new Set(changeIds);
    for (const id of connected) {
      for (const child of children.get(id) || []) connected.add(child);
    }
    return [...connected];
  }

  /**
   * Check if two revisions are connected (v0.5)
   *
   * @param {string} rev1 - First revision
   * @param {string} rev2 - Second revision
   * @returns {Promise<Array<boolean>>} Single element array with boolean result
   */
  async checkConnected(rev1, rev2) {
    await this.graph.load();

    // Check if rev2 is reachable from rev1
    const descendants = new Set(await this.getDescendants(rev1));
    const isDescendant = descendants.has(rev2);

    if (isDescendant) {
      return [true];
    }

    // Check if rev1 is reachable from rev2
    const ancestors = new Set(await this.getAncestors(rev2));
    const isAncestor = ancestors.has(rev1);

    return [isAncestor];
  }

  /**
   * Get direct parents of all commits in a set (v1.0)
   *
   * @param {Array<string>} changeIds - Array of change IDs
   * @returns {Promise<Array<string>>} Array of parent change IDs (deduplicated)
   */
  async getParentsOfSet(changeIds) {
    await this.graph.load();

    const parents = new Set();
    const cache = {};

    for (const changeId of changeIds) {
      const change = await this.graph.getChange(changeId, cache);
      if (change && change.parents) {
        for (const parent of change.parents) {
          parents.add(parent);
        }
      }
    }

    return Array.from(parents);
  }

  /**
   * Get direct children of all commits in a set (v1.0)
   *
   * @param {Array<string>} changeIds - Array of change IDs
   * @returns {Promise<Array<string>>} Array of child change IDs (deduplicated)
   */
  async getChildrenOfSet(changeIds) {
    await this.graph.load();

    const children = new Set();
    const changeIdSet = new Set(changeIds);

    // Get all changes and check if their parents include any from our set
    const allChanges = this.graph.getAll();
    for (const change of allChanges) {
      if (change.parents && change.parents.some((/** @type {string} */ p) => changeIdSet.has(p))) {
        children.add(change.changeId);
      }
    }

    return Array.from(children);
  }

  /**
   * Evaluate a bare set-operation expression directly (kept for backward
   * compatibility — evaluate() now handles `&`/`|`/`~` as part of normal
   * parsing/precedence, so this is a thin wrapper that still enforces the
   * "must contain an operator" contract for direct callers.
   *
   * @param {string} expression - Expression expected to contain a set operator
   * @returns {Promise<Array<string>>} Result of the set operation
   */
  async evaluateSetOperation(expression) {
    const tokens = tokenize(expression.trim());
    const hasOperator = tokens.some(
      (t) => t.type === 'AMP' || t.type === 'PIPE' || t.type === 'TILDE'
    );
    if (!hasOperator) {
      throw new JJError('INVALID_SET_OPERATION', `Invalid set operation: ${expression}`, {
        expression,
      });
    }
    return await this.evaluate(expression);
  }
}
