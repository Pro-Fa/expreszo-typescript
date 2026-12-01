/**
 * Asynchronous AST evaluator. Phase 3 split: this path handles every
 * expression whose `async-analysis` result was `true`, or any sync-path
 * evaluation that raised `AsyncRequiredError` at a `Call` boundary.
 *
 * Uses `async`/`await` throughout, so promise propagation is handled by
 * the language runtime instead of the Phase-2 `then` / `thenAll` helpers.
 * Short-circuit operators (`and`, `or`, ternary `?:`) still evaluate only
 * the selected branch, exactly like the sync path.
 */
import type {
  Node,
  ArrayLit,
  ObjectLit,
  Ident,
  Member,
  Unary,
  Binary,
  Ternary,
  Call,
  Lambda,
  FunctionDef,
  Case,
  Sequence
} from '../ast/nodes.js';
import { mkCall, mkRaw } from '../ast/nodes.js';
import type { Expression } from '../core/expression.js';
import type {
  Value,
  Values,
  VariableResolveResult,
  VariableResolver
} from '../types/values.js';
import { VariableError } from '../types/errors.js';
import { ExpressionValidator } from '../validation/expression-validator.js';
import { assignOwnProperties } from '../utils/own-property.js';

/** Counter for generating unique keys for inline-defined functions. */
let inlineFunctionCounter = 0;

export async function evaluateAstAsync(
  root: Node,
  expr: Expression,
  values: Values,
  resolver?: VariableResolver
): Promise<Value> {
  const result = await evalNode(root, expr, values, resolver);
  return result === 0 ? 0 : result;
}

async function evalNode(
  node: Node,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  switch (node.type) {
    case 'NumberLit':    return node.value;
    case 'StringLit':    return node.value;
    case 'BoolLit':      return node.value;
    case 'NullLit':      return null;
    case 'UndefinedLit': return undefined;
    case 'RawLit':       return node.value as Value;
    case 'Paren':        return evalNode(node.inner, expr, values, resolver);
    case 'Sequence':     return evalSequence(node, expr, values, resolver);
    case 'ArrayLit':     return evalArray(node, expr, values, resolver);
    case 'ObjectLit':    return evalObject(node, expr, values, resolver);
    case 'Ident':        return evalIdent(node, expr, values, resolver);
    case 'NameRef':      return node.name;
    case 'Member':       return evalMember(node, expr, values, resolver);
    case 'Unary':        return evalUnary(node, expr, values, resolver);
    case 'Binary':       return evalBinary(node, expr, values, resolver);
    case 'Ternary':      return evalTernary(node, expr, values, resolver);
    case 'Call':         return evalCall(node, expr, values, resolver);
    case 'Lambda':       return evalLambda(node, expr, values, resolver);
    case 'FunctionDef':  return evalFunctionDef(node, expr, values, resolver);
    case 'Case':         return evalCase(node, expr, values, resolver);
    default: {
      const exhaustive: never = node;
      throw new Error('async evaluator: unhandled node kind ' + String((exhaustive as Node).type));
    }
  }
}

async function evalSequence(
  node: Sequence,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  const stmts = node.statements;
  if (stmts.length === 0) return undefined;
  let last: Value = undefined;
  for (const stmt of stmts) {
    last = await evalNode(stmt, expr, values, resolver);
  }
  return last;
}

async function evalArray(
  node: ArrayLit,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  const result: Value[] = [];
  for (const el of node.elements) {
    if (el.type === 'ArraySpread') {
      const arr = await evalNode(el.argument, expr, values, resolver);
      if (!Array.isArray(arr)) {
        throw new Error(`Spread in array literal expects an array, got ${typeof arr}. Example: [...myArray, 4]`);
      }
      result.push(...(arr as Value[]));
    } else {
      result.push(await evalNode(el, expr, values, resolver));
    }
  }
  return result;
}

async function evalObject(
  node: ObjectLit,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  const obj: Record<string, Value> = {};
  for (const entry of node.properties) {
    if ('type' in entry && (entry as any).type === 'ObjectSpread') {
      const s = entry as import('../ast/nodes.js').ObjectSpread;
      const spread = await evalNode(s.argument, expr, values, resolver);
      if (spread === null || typeof spread !== 'object' || Array.isArray(spread)) {
        throw new Error(`Spread in object literal expects an object, got ${typeof spread}. Example: {...myObj, key: value}`);
      }
      assignOwnProperties(obj, spread as Record<string, Value>);
    } else {
      const prop = entry as import('../ast/nodes.js').ObjectProperty;
      ExpressionValidator.validateMemberAccess(prop.key, expr.toString());
      obj[prop.key] = await evalNode(prop.value, expr, values, resolver);
    }
  }
  return obj as Value;
}

function evalIdent(
  node: Ident,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Value {
  const name = node.name;
  ExpressionValidator.validateVariableName(name, expr.toString());

  if (name in expr.functions) {
    return expr.functions[name] as unknown as Value;
  }
  if (name in expr.unaryOps && expr.parser.isOperatorEnabled(name)) {
    return expr.unaryOps[name] as unknown as Value;
  }
  if (name in values) {
    const variableValue = values[name];
    ExpressionValidator.validateAllowedFunction(variableValue, expr.functions, expr.toString());
    return variableValue;
  }

  let resolved: VariableResolveResult | undefined;
  if (resolver) resolved = resolver(name);
  if (resolved === undefined) resolved = expr.parser.resolve(name);

  if (resolved && typeof resolved === 'object') {
    if ('alias' in resolved && typeof resolved.alias === 'string') {
      if (resolved.alias in values) {
        const aliasValue = values[resolved.alias];
        ExpressionValidator.validateAllowedFunction(aliasValue, expr.functions, expr.toString());
        return aliasValue;
      }
    } else if ('value' in resolved) {
      const resolvedValue = resolved.value;
      ExpressionValidator.validateAllowedFunction(resolvedValue, expr.functions, expr.toString());
      return resolvedValue;
    }
  }

  throw new VariableError(name, { expression: expr.toString() });
}

async function evalMember(
  node: Member,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  const parent = await evalNode(node.object, expr, values, resolver);
  ExpressionValidator.validateMemberAccess(node.property, expr.toString());
  const memberValue =
    parent === undefined || parent === null
      ? undefined
      : (parent as Record<string, unknown>)[node.property];
  ExpressionValidator.validateAllowedFunction(memberValue, expr.functions, expr.toString());
  return memberValue as Value;
}

async function evalUnary(
  node: Unary,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  const fn = expr.unaryOps[node.op];
  const operand = await evalNode(node.operand, expr, values, resolver);
  return fn(operand) as Value;
}

async function evalBinary(
  node: Binary,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  const op = node.op;

  if (op === 'and') {
    const leftValue = await evalNode(node.left, expr, values, resolver);
    if (!leftValue) return false;
    return !!(await evalNode(node.right, expr, values, resolver));
  }

  if (op === 'or') {
    const leftValue = await evalNode(node.left, expr, values, resolver);
    if (leftValue) return true;
    return !!(await evalNode(node.right, expr, values, resolver));
  }

  if (op === '=') {
    if (node.left.type !== 'NameRef') {
      throw new Error('async evaluator: assignment LHS must be a NameRef, got ' + node.left.type);
    }
    const name = node.left.name;
    const fn = expr.binaryOps['='];
    const rightValue = await evalNode(node.right, expr, values, resolver);
    return (fn as unknown as (a: string, b: Value, c: Values) => Value)(name, rightValue, values);
  }

  if (op === '|>') {
    // Reuse the call machinery (allow-list, async, recursion limits) instead
    // of invoking the target directly; the left value is frozen as a RawLit so
    // it evaluates exactly once.
    const leftValue = await evalNode(node.left, expr, values, resolver);
    const arg: Node = mkRaw(leftValue, node.left.span);
    const call: Call = node.right.type === 'Call'
      ? mkCall(node.right.callee, [arg, ...node.right.args], node.span)
      : mkCall(node.right, [arg], node.span);
    return evalCall(call, expr, values, resolver);
  }

  const fn = expr.binaryOps[op];
  const leftValue = await evalNode(node.left, expr, values, resolver);
  const rightValue = await evalNode(node.right, expr, values, resolver);
  return fn(leftValue, rightValue) as Value;
}

async function evalTernary(
  node: Ternary,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  if (node.op === '?') {
    const cond = await evalNode(node.a, expr, values, resolver);
    return cond
      ? evalNode(node.b, expr, values, resolver)
      : evalNode(node.c, expr, values, resolver);
  }
  const fn = expr.ternaryOps[node.op];
  const a = await evalNode(node.a, expr, values, resolver);
  const b = await evalNode(node.b, expr, values, resolver);
  const c = await evalNode(node.c, expr, values, resolver);
  return (fn as unknown as (a: Value, b: Value, c: Value) => Value)(a, b, c);
}

async function evalCall(
  node: Call,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  // Lazy if(): only evaluate the matching branch
  if (
    !expr.legacy &&
    node.callee.type === 'Ident' &&
    node.callee.name === 'if' &&
    node.args.length === 3
  ) {
    const cond = await evalNode(node.args[0], expr, values, resolver);
    return cond
      ? evalNode(node.args[1], expr, values, resolver)
      : evalNode(node.args[2], expr, values, resolver);
  }

  // Lazy isUndefined(x): an unbound `x` is treated as undefined, not an error,
  // so the function can be used as a guard (`isUndefined(x) ? fallback : x`).
  if (
    !expr.legacy &&
    node.callee.type === 'Ident' &&
    node.callee.name === 'isUndefined' &&
    node.args.length === 1
  ) {
    let argValue: Value;
    try {
      argValue = await evalNode(node.args[0], expr, values, resolver);
    } catch (err) {
      if (!(err instanceof VariableError)) throw err;
      argValue = undefined;
    }
    return argValue === undefined;
  }

  const callee = await evalNode(node.callee, expr, values, resolver);
  const args = await Promise.all(
    node.args.map((arg) => evalNode(arg, expr, values, resolver))
  );
  ExpressionValidator.validateFunctionCall(callee, String(callee), expr.toString());
  ExpressionValidator.validateAllowedFunction(callee, expr.functions, expr.toString());
  return (callee as (...a: Value[]) => Value | Promise<Value>).apply(undefined, args);
}

function evalLambda(
  node: Lambda,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Value {
  const params = node.params;
  const body = node.body;
  const capturedValues = values;
  const arrowFunction = function (...functionArguments: Value[]): Promise<Value> {
    const localScope: Values = Object.create(capturedValues);
    for (let i = 0; i < params.length; i++) {
      localScope[params[i]] = functionArguments[i];
    }
    return evalNode(body, expr, localScope, resolver);
  };
  Object.defineProperty(arrowFunction, 'name', { value: '(arrow)', writable: false });
  const uniqueKey = `__inline_fn_${inlineFunctionCounter++}__`;
  expr.functions[uniqueKey] = arrowFunction as unknown as Expression['functions'][string];
  return arrowFunction as unknown as Value;
}

function evalFunctionDef(
  node: FunctionDef,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Value {
  const params = node.params;
  const body = node.body;
  const name = node.name;
  const capturedValues = values;
  const userDefinedFunction = function (...functionArguments: Value[]): Promise<Value> {
    const localScope: Values = Object.create(capturedValues);
    for (let i = 0; i < params.length; i++) {
      localScope[params[i]] = functionArguments[i];
    }
    return evalNode(body, expr, localScope, resolver);
  };
  Object.defineProperty(userDefinedFunction, 'name', { value: name, writable: false });
  const uniqueKey = `__inline_fn_${inlineFunctionCounter++}__`;
  expr.functions[uniqueKey] = userDefinedFunction as unknown as Expression['functions'][string];
  values[name] = userDefinedFunction as unknown as Value;
  return userDefinedFunction as unknown as Value;
}

async function evalCase(
  node: Case,
  expr: Expression,
  values: Values,
  resolver: VariableResolver | undefined
): Promise<Value> {
  const hasSubject = !!node.subject;
  const subject = node.subject ? await evalNode(node.subject, expr, values, resolver) : undefined;
  for (const arm of node.arms) {
    const whenValue = await evalNode(arm.when, expr, values, resolver);
    let matches: boolean;
    if (hasSubject) {
      const eq = expr.binaryOps['=='];
      matches = !!(eq as unknown as (a: Value, b: Value) => boolean)(whenValue, subject);
    } else {
      matches = !!whenValue;
    }
    if (matches) return evalNode(arm.then, expr, values, resolver);
  }
  if (node.else) return evalNode(node.else, expr, values, resolver);
  return undefined;
}
