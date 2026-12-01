# Design: The `|>` pipe operator

| | |
|---|---|
| **Status** | Accepted — ready for implementation |
| **Scope** | `@pro-fa/expreszo` (TypeScript) + `Expreszo` (.NET) |
| **Breaking change** | No |
| **Tracking** | _add issue link_ |

---

## 1. Summary

Add a `|>` pipe operator to the ExpresZo expression language.

```text
items |> filter(x => x.price > 100) |> map(x => x.name) |> join(", ")
```

`a |> f(b)` evaluates as `f(a, b)` — the piped value is inserted as the **first argument** of the
right-hand call (Elixir semantics). The operator is **always on**, ships in `coreParser`/`fullParser`
and in the .NET `CorePreset`, and requires no opt-in.

The implementation adds a real `Binary("|>")` AST node plus an evaluator special-case that
**delegates to the existing call machinery**, so piping inherits function-allow-listing, async
upgrade, recursion limits and cancellation for free.

---

## 2. Motivation

The library already ships the primitives for data transformation — `filter`, `map`, `fold`, `sort`,
`groupBy`, `join`, `pick`, `toUpper`, … — but composing them is inside-out and reads backwards:

```text
join(map(filter(items, x => x.price > 100), x => x.name), ", ")
```

The reader has to scan from the innermost call outward, which is the opposite of the order of
operations. Piping makes the data flow read left-to-right, matching how these expressions are
written and reviewed:

```text
items |> filter(x => x.price > 100) |> map(x => x.name) |> join(", ")
```

A secondary motivation is that every relevant built-in is already **collection-first** — and
`filter`/`map`/`fold`/`find`/`some`/`every` already accept both argument orders for back-compat:

```ts
// packages/expreszo/src/functions/array/operations.ts
// Support both filter(array, fn) and filter(fn, array) for backwards compatibility
export function filter(arg1, arg2) { … }
```

That dual-order tolerance is what lets `items |> filter(pred)` desugar to `filter(items, pred)` and
resolve to the correct overload with no changes to the function bodies. It is the single strongest
argument for first-argument (Elixir) splicing over last-argument (F#) splicing.

---

## 3. Goals and non-goals

### Goals

- Add `|>` with predictable, documented precedence and left associativity.
- Keep `Expression.toString()` round-tripping the pipe form.
- Reuse the existing `Call` evaluation path rather than introducing a second calling convention.
- Ship an equivalent implementation in `expreszo-dotnet`.
- Zero behaviour change for every existing expression. Specifically `a | b` and `a || b` must be
  untouched.

### Non-goals

- Placeholder / implicit-parameter syntax (`items |> filter(_ > 100)`). The design leaves room for
  it but does not implement it.
- Partial application, `|>` over a parameter list (`items |> f(_, 2)`) — future work.
- Method-call shorthand (`items.filter(...)`) — different feature, different scoping rules.
- Removing `|>` from a composed parser. See §9.4.

---

## 4. Language design

### 4.1 Semantics

| Written | Desugars to |
|---|---|
| `x \|> f` | `f(x)` |
| `x \|> f(a, b)` | `f(x, a, b)` |
| `x \|> a.b.c` | `a.b.c(x)` |

The right-hand operand is parsed with a **tight** parser (`parsePostfixExpression` /
`ParsePostfixExpression`), so it grabs exactly one callable target and its argument list — never a
binary expression. Combined with the pipe being the loosest expression operator, this gives a single
teachable rule:

> Everything to the **left** of `|>` becomes the piped value; the **right** must be one callable.
> To combine a pipeline's result with anything else, parenthesise it.

- `a + b |> f` → `(a + b) |> f` — the whole arithmetic expression is piped.
- `a and b |> f` → `(a and b) |> f` — same for logical expressions.
- `x |> f |> g` → `(x |> f) |> g` — natural left-to-right chaining.
- `x |> f + 1` → **parse error**; write `(x |> f) + 1`.
- `x |> f == y` → **parse error**; write `(x |> f) == y`.

The rejected cases are deliberate. The cascade is one-directional, so once `parsePipeExpression`
has returned, a tighter operator to its right can no longer be re-entered. Rather than letting that
surface as a bare `Expected EOF` far from the cause, the parser emits a targeted diagnostic
(`Unexpected '==' after a '|>' pipeline. Wrap the pipeline in parentheses…`). Requiring parentheses
is preferable to silently re-associating the expression.

Because `evalIdent` already resolves unary operators to first-class function values, piping into a
prefix op works with no extra effort:

```text
2 |> sqrt          // 1.4142135623730951
"abc" |> length    // 3
```

### 4.2 Precedence

`|>` slots into the existing cascade **between ternary and `or`**, which is looser than every
arithmetic, comparison and logical operator and tighter than `=` and `?:`:

```text
;  →  =  →  ?:  →  |>  →  or  →  and  →  comparison  →  +-|  →  */%  →  ??/as  →  prefix  →  ^  →  !  →  member
       10     20     25     30      40           50        60       70        80          90      100   110      120
```

`Precedence.Pipe = 25` fills the gap intentionally left between `Ternary: 20` and `Or: 30`
(`operator-descriptor.ts` already documents "precedence numbers are deliberately spaced by 10 to
leave room for user-registered operators").

### 4.3 Associativity

Left. Chains are the primary use case:

```text
a |> f |> g |> h   ===   ((a |> f) |> g) |> h
```

### 4.4 Grammar delta

```ebnf
PipeExpression   ::= OrExpression ( "|>" PostfixExpression )*
PostfixExpression ::= /* existing */
```

`|>` is a new two-character token. It does not conflict with anything: `a |> b`, `a|>b`, `a | >b`
and `a|>=b` are **all current parse errors**, so the token is unclaimed. Longest-match ordering
ensures `|>` wins over `|`, and `||` is unaffected because it is matched on `('|','|')`.

---

## 5. Chosen implementation

### 5.1 Shape

```text
source:  items |> filter(x => x.price > 100)
            │
            ▼
        TokenStream        "items"  "|>"  "filter"  "("  …  ")"
            │
            ▼
        PrattParser        Binary("|>",
                              left  = Ident("items"),
                              right = Call(Ident("filter"), [Lambda]))
            │
            ▼
        Evaluator          left value is evaluated once and wrapped as RawLit,
                           then a synthetic Call node is built and handed to
                           the existing evalCall() — no second calling path.
```

Two properties fall out of this shape:

1. **The AST keeps the operator.** `toString()` prints `(items |> filter(x => …))`, which re-parses.
2. **Evaluation reuses `Call`.** Allow-listing, async upgrade, recursion depth and cancellation all
   behave exactly as they do for a hand-written call.

### 5.2 Why the synthetic-call trick

The tempting shortcut is to evaluate the RHS to a function value and call it:

```ts
const fn = evalNode(node.right, …) as Function;
return fn(leftValue);
```

That is wrong on three counts and must be avoided:

- **Security.** Both implementations gate callees through an allow-list —
  `ExpressionValidator.validateAllowedFunction` in TS, and the reference-identity
  `OperatorTable.CallableImplementations` set in .NET. Calling the delegate directly bypasses it, so
  a function smuggled in via a custom `VariableResolver` or `Scope` binding could be invoked by a
  pipe even though a normal call would reject it.
- **Async.** In TS, `evalCall` converts a thenable into `AsyncRequiredError` so `Expression.evaluate`
  can retry on the async path. A direct call silently leaks a `Promise` into sync code.
- **Recursion limits.** .NET tracks call depth in `EvalCall`; a direct call would sidestep the
  256-deep guard and put the process at risk of an uncatchable `StackOverflowException`.

So both implementations build a synthetic `Call` around the already-evaluated left value:

```ts
// left evaluated exactly once, then frozen as a literal so the callee cannot see it twice
const arg: Node = mkRaw(leftValue, node.left.span);
const call: Call = node.right.type === 'Call'
  ? mkCall(node.right.callee, [arg, ...node.right.args], node.span)
  : mkCall(node.right, [arg], node.span);
return evalCall(call, expr, values, resolver);
```

The "evaluate once" part matters when the left side has side effects:

```text
total = 0 |> toNumber      // the assignment happens once
```

### 5.3 TypeScript file-level changes

| # | File | Change |
|---|---|---|
| 1 | `packages/expreszo/src/parsing/token-stream.ts` | `tryMatchPipeOperator()` gains the `>` branch |
| 2 | `packages/expreszo/src/registry/operator-descriptor.ts` | add `Precedence.Pipe = 25` + doc line |
| 3 | `packages/expreszo/src/parsing/pratt.ts` | new `parsePipeExpression()`; `parseConditionalExpression` calls it instead of `parseOrExpression` |
| 4 | `packages/expreszo/src/operators/binary/utility.ts` | new `pipe(a, fn)` implementation |
| 5 | `packages/expreszo/src/operators/binary/index.ts` | re-export `pipe` |
| 6 | `packages/expreszo/src/registry/presets/core.ts` | `|>` descriptor in `CORE_OPERATORS` |
| 7 | `packages/expreszo/src/parsing/parser.ts` | `binaryOps['|>'] = pipe`; `optionNameMap['|>'] = 'pipe'` |
| 8 | `packages/expreszo/src/eval/sync-evaluator.ts` | `|>` branch in `evalBinary` |
| 9 | `packages/expreszo/src/eval/async-evaluator.ts` | same branch in its `evalBinary` |
| 10 | `packages/expreszo/src/ast/visitors/simplify.ts` | do not constant-fold `|>` |
| 11 | `packages/expreszo/src/ast/visitors/async-analysis.ts` | **no change needed** — the RHS of `x \|> f(a)` is already a `Call` node, so async detection works unchanged |
| 12 | `packages/expreszo/src/language-service/*` | completion + hover + semantic-token entry |
| 13 | `docs/syntax.md`, `docs/quick-reference.md`, `README.md` | document the operator |

Nothing to change in `define-parser.ts`: `kind: 'infix'` already routes the descriptor into
`binaryOps`.

#### Lexer

```ts
private tryMatchPipeOperator(): boolean {
  const next = this.expression.charAt(this.pos + 1);
  if (next === '>') {
    if (!this.isOperatorEnabled('|>')) return false;   // leaves the cursor alone
    this.current = this.newToken(TOP, '|>');
    this.pos++;
  } else if (next === '|') {
    this.current = this.newToken(TOP, '||');
    this.pos++;
  } else {
    this.current = this.newToken(TOP, '|');
  }
  return true;
}
```

The `isOperator()` call site must propagate the new `false` return
(`if (!this.tryMatchPipeOperator()) return false;`), mirroring the `??` branch — otherwise a
disabled `|>` would be mis-tokenised as `|` followed by `>`.

The existing `isOperator()` epilogue then applies `isOperatorEnabled('|>')`, which returns `true`
unless the caller explicitly disables the `pipe` option. Under the "always on" decision nothing does.

#### Parser

```ts
private parseConditionalExpression(): Node {
  let expr = this.parsePipeExpression();          // was parseOrExpression()
  …
}

private parsePipeExpression(): Node {
  let left = this.parseOrExpression();
  while (this.accept(TOP, '|>')) {
    const right = this.parsePostfixExpression();
    left = mkBinary('|>', left, right, spanBetween(left.span.start, right.span.end));
  }
  return left;
}
```

`parsePostfixExpression` was chosen over `parseFactor` deliberately: `parseFactor` treats a leading
identifier that is also a prefix operator (`sin`, `length`, `not`) as a unary whenever a real operand
follows, so `x |> length + 1` would parse as `x |> length(+1)` instead of `(x |> length) + 1`.
`parsePostfixExpression` also correctly handles `x |> obj.method` and `x |> f(a)`, and never consumes
a binary operator.

#### Evaluator

```ts
// sync-evaluator.ts and async-evaluator.ts — inside evalBinary, before the generic tail
if (op === '|>') {
  const leftValue = evalNode(node.left, expr, values, resolver);   // await in the async path
  const arg: Node = mkRaw(leftValue, node.left.span);
  const call: Call = node.right.type === 'Call'
    ? mkCall(node.right.callee, [arg, ...node.right.args], node.span)
    : mkCall(node.right, [arg], node.span);
  return evalCall(call, expr, values, resolver);
}
```

#### Descriptor

```ts
{ symbol: '|>', kind: 'infix', arity: 2, precedence: Precedence.Pipe,
  associativity: 'left', optionName: 'pipe', pure: false, impl: pipe }
```

`pure: false` is deliberate: the pipe's right-hand side is generally a function reference, so the
`simplify` visitor must not attempt to fold it. `simplify.ts` currently folds any `Binary` whose two
operands are both literal, which would call `pipe(value, functionValue)` and throw. The guard is a
single condition:

```ts
if (node.op !== '|>' && isConstLiteral(left) && isConstLiteral(right)) { … }
```

---

## 6. Behavioural interactions

| Feature | Behaviour |
|---|---|
| `toString()` | `(x |> f(a))` — generic `Binary` rendering; re-parses to the same AST. No visitor change. |
| `simplify()` | Structure preserved; pipe subtrees are not folded (see above). LHS/RHS children still simplify. |
| `substitute()` | Works — it is a plain `Binary` with two child nodes. |
| `symbols()` / `variables()` | Works — `get-symbols.ts` walks `left` then `right` for `Binary`. The RHS function name appears as a symbol, which is correct. |
| Async | `x \|> asyncFn(...)` raises `AsyncRequiredError` in the sync evaluator and is retried on the async path. No `async-analysis` change is needed: the RHS is already a `Call` node, so the static pass detects it. |
| `case`/`when` | Works — `when` subjects are parsed as conditional expressions, which include pipes. |
| `in` comparisons | `x |> f in list` is a parse error; write `(x |> f) in list`. |
| Plugins | `|>` is a normal `binaryOps` entry, so `use({ operators: [{ symbol: '|>' }] }, { override: true })` can replace it. |

---

## 7. Alternatives considered

### 7.1 Alternative A — desugar to `Call` at parse time

`l |> f(a)` becomes `Call(f, [l, a])` during parsing; `Binary('|>')` never exists.

- **Pros:** Only two files in each language. No evaluator, visitor, registry or `defineParser`
  change. Inherits async/allow-list/recursion for free because it *is* a `Call`. Fastest possible
  path to a working feature.
- **Cons:** `Expression.toString()` prints `filter(items, (x) => …)`, permanently losing the pipe
  form. That is public API — it feeds the formatter, error messages and the MCP server. The operator
  also cannot appear in the descriptor catalog, cannot be hovered/completed without special-casing,
  and parse errors point at the desugared call span.
- **Verdict:** Rejected as the destination, but used as **step 1 of the rollout** (§10) because it
  produces a testable feature in one commit and validates the lexer and precedence before any
  evaluator work lands.

### 7.2 Alternative C — dedicated `Pipe` AST node

Add `{ type: 'Pipe', value, target, span }` and teach every visitor.

- **Pros:** Cleanest data model. Keeps `Call` pure. Makes a future `_` placeholder trivial, and lets
  a formatter render the pipe without reconstructing it.
- **Cons:** Touches every exhaustive switch: the AST union, all five TS visitors, both evaluators,
  the `OperatorKind` mapping in `defineParser`, and the same set again in .NET (`INodeVisitor`, four
  visitors, `Evaluator`, the pattern-match dispatch). Highest churn, highest risk of a missed
  exhaustive case, for zero user-visible gain over the chosen design.
- **Verdict:** Rejected for now. This is the migration target *if* placeholder syntax is ever
  specified, at which point `Binary` stops being expressive enough.

### 7.3 Alternative D — plain binary impl, function values only

Register `(value, fn) => fn(value)` and change nothing else.

- **Pros:** Three files total.
- **Cons:** `items |> filter(pred)` — the entire motivation — is impossible, because the RHS is a
  call with a missing first argument and the binary implementation only ever receives evaluated
  values. Also bypasses the call allow-list.
- **Verdict:** Rejected. Retained only as the shape of the `binaryOps['|>']` descriptor `impl`, which
  is not on the hot path.

### 7.4 Alternative E — ship as a plugin / companion package

- **Cons:** The lexer has no idea what `|>` is and `OperatorDescriptor` cannot express "operator
  whose right operand is not evaluated normally". The .NET side has no plugin path for operators at
  all — its README lists customising the operator set as out of scope.
- **Verdict:** Not possible without the same core changes, which would make the plugin pointless.

### 7.5 Alternative F — F# argument order (`a |> f(b)` → `f(b, a)`)

- **Cons:** Breaks every string function: `x |> replace('a','b')` would become
  `replace('a','b',x)`, which is wrong for `replace(str, search, replacement)`. It only survives by
  accident on the collection functions because they accept both orders.
- **Verdict:** Rejected.

---

## 8. Error behaviour

| Expression | Expected |
|---|---|
| `x \|> 5` | `FunctionError` / `EvaluationException` raised by the existing callability check, i.e. identical to `5(x)`. |
| `x \|> notAFunction` | `VariableError` for `notAFunction`, surfaced before the callability check (identical to `notAFunction(x)`). |
| `x \|>` | `ParseError`: unexpected token / expected EOF. |
| `\|> f` | `ParseError`: unexpected token. |
| `x \|> f + 1` | `ParseError` naming the offending operator and suggesting parentheses. |
| `x \|> f` with an async callee | Evaluates correctly on the async path. |

Messages must originate from the existing call path so they stay consistent with plain calls. No new
error classes are introduced. Because of that, the "not callable" message will describe `5(x)` rather
than the pipe; a pipe-specific wrapper is a deliberate follow-up, not part of this change.

---

## 9. .NET implementation (`expreszo-dotnet`)

The .NET parser is a line-for-line mirror of the TS one (same cascade, same `Paren` conventions,
same `Paren`-wrapped short-circuit RHS), so the port is mechanical — with one important difference.

### 9.1 Differences from the TS plan

- **No gating.** .NET has no runtime operator disabling (`ParserConfig.IsOperatorEnabled` is
  `_ => true` and `DefaultBinaryOps` only lists *named* operators). There is nothing to wire.
- **No `Precedence` enum.** Precedence is encoded in the method cascade, so inserting
  `ParsePipeExpression` is the whole change.
- **Static analysis is a separate assembly.** `Expreszo.Analysis` needs explicit typing rules; TS's
  equivalent is `language-service/type-check.ts`.

### 9.2 File-level changes

| File | Change |
|---|---|
| `src/Expreszo/Parsing/Tokenizer.cs` | add `('|', '>') => "|>"` to `TryTwoCharOperator` |
| `src/Expreszo/Parsing/PrattParser.cs` | `ParsePipeExpression()`, called from `ParseConditionalExpression`; RHS via `ParsePostfixExpression` |
| `src/Expreszo/Evaluation/Evaluator.cs` | dispatch `\|>` in `EvalBinary`; new `EvalPipe` |
| `src/Expreszo/Ast/Visitors/SimplifyVisitor.cs` | same fold guard |
| `src/Expreszo/Analysis/TypeInference.cs` | result type = RHS return type |
| `src/Expreszo/Analysis/TypeValidator.cs` | LHS type must satisfy the callee's first parameter |
| `src/Expreszo/Analysis/BuiltinMetadata.cs` | operator entry for hover / completion |
| `src/Expreszo.LanguageServer*` | semantic-token classification for the two-char glyph |
| `README.md`, `docs/` | operator count 27 → 28, pipeline section |
| `CHANGELOG.md` | entry |

`Tokenizer.CompoundAmbiguousOps` already contains `'|'`, and `TryTwoCharOperator` runs before
`TryOneCharOperator`, so `|>` wins over `|` with no reordering.

### 9.3 Evaluator

```csharp
private ValueTask<Value> EvalBinary(Binary b, EvalContext ctx)
{
    if (b.Op == "=") return EvalAssignment(b, ctx);
    if (b.Op is "and" or "&&" or "or" or "||") return EvalShortCircuit(b, ctx);
    if (b.Op == "|>") return EvalPipe(b, ctx);                 // new
    return EvalGenericBinary(b, ctx);
}

private async ValueTask<Value> EvalPipe(Binary b, EvalContext ctx)
{
    Value left = await EvalNode(b.Left, ctx).ConfigureAwait(false);

    // Wrap the already-evaluated value so the LHS runs exactly once even when
    // it has side effects. RawLit is already public and already handled by
    // EvalNode, so no new AST node is needed.
    var argNode = new RawLit(left, b.Left.Span);

    // Route through EvalCall, NOT the Value.Function delegate directly: that
    // preserves the CallableImplementations allow-list, the 256-deep call
    // guard, and cancellation-token observation on the pipe path.
    Call call = b.Right switch
    {
        Call c => new Call(c.Callee, c.Args.Insert(0, argNode), b.Span),
        _      => new Call(b.Right, ImmutableArray.Create<Node>(argNode), b.Span),
    };
    return await EvalCall(call, ctx).ConfigureAwait(false);
}
```

`OperatorTable.CallableImplementations` is a **reference-identity** set, which is why `EvalPipe` must
not invoke `Value.Function.Impl` itself. A pipe that did so would let a delegate injected through a
custom `VariableResolver` or `Scope` binding execute even though an ordinary `Call` would reject it —
a direct security regression against the model documented in the .NET README.

`CorePreset` therefore does **not** register an invocable `|>` implementation. The evaluator owns the
operator, which also avoids a `ValueTask` plumbing exercise in a layer that has no access to
`OperatorTable`.

### 9.4 Known limitation (both packages)

`|>` cannot be removed by composing a parser without it. The lexer's enablement predicate only reads
the options bag, and the evaluator special-cases the node before consulting `binaryOps`. This is the
same pre-existing gap that applies to every symbolic operator (`+`, `<`, `??` …): only *named*
operators are checked against the operator table (`TokenStream.isNamedOp`). Closing it is a separate,
broader change — `gate symbolic token emission on symbol ∈ binaryOps` — and is explicitly out of
scope here. Documented so the limitation is a known quantity rather than a surprise.

---

## 10. Rollout

Six commits, each independently reviewable and green.

1. **Lexer + parser, desugar to `Call`.** Token, `Precedence.Pipe`, `parsePipeExpression`, and a
   parser-level rewrite to `Call`. Lands tokenizer and parser tests. Produces a working feature.
   *(Alternative A, deliberately temporary.)*
2. **Flip to a real `Binary("|>")` node + evaluator branches.** The only commit that changes
   runtime behaviour; ~20 lines across two files.
3. **Descriptor, preset, `parser.ts` wiring.** `binaryOps['|>']`, `optionNameMap`, `CORE_OPERATORS`.
4. **Visitor hardening.** `simplify` fold guard. (`async-analysis` needs no change — the RHS is
   already a `Call` node.)
5. **Docs.** `syntax.md`, `quick-reference.md`, root `README.md`, language-service metadata.
6. **`expreszo-dotnet` port**, in the same order.

A separate PR against `expreszo-dotnet` keeps the two changelogs honest; the TS PR should land first
so the language is settled.

---

## 11. Test plan

### Parser / AST

| Expression | Assertion |
|---|---|
| `a \|> f` | `Binary('\|>', Ident(a), Ident(f))` |
| `a \|> f \|> g` | left-associative nesting |
| `a + b \|> f` | LHS is the whole sum |
| `a \|> f + b` | parse error with a parenthesisation hint |
| `a \|> f == b` | parse error with a parenthesisation hint |
| `(a \|> f) + b` | pipe closes before `+` |
| `a \| b` / `a \|\| b` | unchanged (regression guard) |
| `a\|>b` | tokenizes as `\|>` with no whitespace |
| `parse('a \|> f(b)').toString()` | round-trips |

### Evaluation

| Expression | Result |
|---|---|
| `2 \|> sqrt` | `1.414…` |
| `"abc" \|> toUpper` | `"ABC"` |
| `[1,2,3] \|> sum` | `6` |
| `[1,2,3] \|> filter(x => x > 1)` | `[2,3]` |
| `[1,2,3] \|> filter(x => x>1) \|> map(x => x*2) \|> sum` | `10` |
| `"a,b" \|> split(",") \|> length` | `2` |
| `[{n:1},{n:2}] \|> map(o => o.n) \|> join(",")` | `"1,2"` |
| `x = 1 \|> toNumber` | `x === 1`; LHS evaluated once |
| `a = 0; a + 1 \|> sqrt` | sequence semantics preserved |

### Failure and parity

| Case | Expect |
|---|---|
| `x \|> 5` | not-callable error, message mentions `\|>` |
| `x \|> unboundName` | `VariableError` |
| unbound function via `VariableResolver` | rejected identically to a plain call (allow-list parity) |
| async callee via pipe | correct result on the async path |
| `simplify()` over a pipe | no fold, no throw |
| `substitute()` into either side | correct |
| `variables()` / `symbols()` | RHS function name reported |
| `.NET` `x \|> (y => y * 2)` | lambda callee accepted (verifies allow-list handling of lambdas) |
| `.NET` `x \|> toUpper` | accepts `Value.Function` sourced from `UnaryOps` |

Coverage gate is 80% (`yarn coverage`); the new evaluator branches must be hit by both the sync and
async suites.

---

## 12. Resolved decisions

| Question | Decision | Rationale |
|---|---|---|
| Argument order | **First** (Elixir) | Matches collection-first built-ins and string-first `replace`/`slice`/`padLeft`. Last-argument breaks string functions. |
| Availability | **Always on** | No opt-in surface to document, and it keeps the TS and .NET APIs identical — .NET has no operator gating at all. |
| AST representation | **`Binary("|>")`** | Preserves `toString()` round-trip and the descriptor catalog, without the exhaustiveness churn of a new node. |
| RHS parse strength | **Tight** (`parsePostfixExpression`) | Grabs exactly one callable. Means combining a pipeline result needs parentheses — loud, never a silent re-association. |
| Evaluation | **Delegates to `evalCall`** | Inherits allow-listing, async upgrade and recursion limits; avoids a security hole. |

## 13. Open questions

- **Formatter support.** Should the language-service formatter break long pipes onto multiple lines?
  Deferred; not required for the feature.
- **Placeholder syntax.** `items |> filter(_ > 100)` would allow `|>` with a non-call RHS expression.
  Requires a new AST node (Alternative C). Out of scope, but the chosen design does not preclude it.
- **MCP server / playground highlighting.** Both consume the language service; verify the two-char
  glyph renders after the semantic-token entry lands.
