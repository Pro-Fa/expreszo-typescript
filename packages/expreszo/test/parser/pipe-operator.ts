import { describe, it, expect } from 'vitest';
import { Parser } from '../../index.js';
import { PrattParser } from '../../src/parsing/pratt.js';
import type { Node, Binary, Call } from '../../src/ast/nodes.js';

/**
 * `|>` pipes a value into a callable, Elixir-style:
 *
 *   value |> fn(a, b)   ⟶  fn(value, a, b)
 *   value |> fn         ⟶  fn(value)
 *
 * The operator is the loosest expression operator (below `?:`/`=`, above
 * `or`), so everything to its left becomes the piped value and combining a
 * pipeline with anything else requires parentheses.
 */
describe('pipe operator (|>)', () => {
  const parser = new Parser();

  describe('lexing', () => {
    it('tokenises with and without surrounding whitespace', () => {
      expect(parser.evaluate('9|>sqrt')).toBe(3);
      expect(parser.evaluate('9 |>sqrt')).toBe(3);
      expect(parser.evaluate('9|> sqrt')).toBe(3);
      expect(parser.evaluate('9 |> sqrt')).toBe(3);
    });

    it('leaves | and || untouched', () => {
      expect(parser.evaluate('"a" | "b"')).toBe('ab');
      expect(parser.evaluate('1 < 2 || 3 < 4')).toBe(true);
      expect(parser.evaluate('false || false')).toBe(false);
      expect(parser.evaluate('"x" | "y" | "z"')).toBe('xyz');
    });
  });

  describe('targets', () => {
    it('pipes into a prefix-operator function reference', () => {
      expect(parser.evaluate('9 |> sqrt')).toBe(3);
      expect(parser.evaluate('"abc" |> length')).toBe(3);
    });

    it('pipes into a regular function reference', () => {
      expect(parser.evaluate('[1, 2, 3] |> sum')).toBe(6);
      expect(parser.evaluate('[1, 2, 3] |> count')).toBe(3);
      expect(parser.evaluate('"abc" |> toUpper')).toBe('ABC');
    });

    it('splices the value in front of an existing argument list', () => {
      expect(parser.evaluate('[1, 2, 3] |> filter(x => x > 1)')).toEqual([2, 3]);
      expect(parser.evaluate('"a,b,c" |> split(",")')).toEqual(['a', 'b', 'c']);
      expect(parser.evaluate('[3, 1, 2] |> join("-")')).toBe('3-1-2');
    });

    it('pipes into a lambda', () => {
      expect(parser.evaluate('4 |> (x => x * 2)')).toBe(8);
    });
  });

  describe('chaining', () => {
    it('runs left to right', () => {
      expect(parser.evaluate('[1, 2, 3] |> filter(x => x > 1) |> map(x => x * 2) |> sum')).toBe(10);
    });

    it('chains function references', () => {
      expect(parser.evaluate('"abc" |> toUpper |> length')).toBe(3);
      expect(parser.evaluate('9 |> sqrt |> round')).toBe(3);
    });

    it('preserves precedence inside a call argument', () => {
      expect(parser.evaluate('[1, 2, 3] |> filter(x => x * 2 > 2)')).toEqual([2, 3]);
    });
  });

  describe('precedence', () => {
    it('pipes the whole arithmetic expression on its left', () => {
      expect(parser.evaluate('1 + 2 |> sqrt')).toBeCloseTo(Math.sqrt(3));
      expect(parser.evaluate('2 * 3 |> sqrt')).toBeCloseTo(Math.sqrt(6));
      expect(parser.evaluate('1 + 2 * 3 |> sqrt')).toBeCloseTo(Math.sqrt(7));
    });

    it('pipes the whole logical expression on its left', () => {
      expect(parser.evaluate('true and false |> toJson')).toBe('false');
      expect(parser.evaluate('false or true |> toJson')).toBe('true');
    });

    it('keeps member access and indexing tighter than the pipe', () => {
      expect(parser.evaluate('obj.items |> count', { obj: { items: [1, 2, 3] } })).toBe(3);
      expect(parser.evaluate('rows[0] |> count', { rows: [[1, 2]] })).toBe(2);
    });

    it('binds tighter than assignment', () => {
      expect(parser.evaluate('x = "12" |> toNumber; x')).toBe(12);
      expect(parser.evaluate('items = [1, 2, 3] |> sum; items * 2')).toBe(12);
    });

    it('binds tighter than the ternary operator', () => {
      expect(parser.evaluate('true ? 9 |> sqrt : 0')).toBe(3);
    });
  });

  describe('AST', () => {
    const root = (src: string): Node => PrattParser.parse(parser, src);

    it('parses to Binary("|>") and keeps the target intact', () => {
      const n = root('a |> f(b)') as Binary;
      expect(n.type).toBe('Binary');
      expect(n.op).toBe('|>');
      expect(n.left.type).toBe('Ident');
      expect(n.right.type).toBe('Call');
      expect((n.right as Call).args).toHaveLength(1);
    });

    it('nests left-associatively', () => {
      const n = root('a |> f |> g') as Binary;
      expect(n.op).toBe('|>');
      expect(n.left.type).toBe('Binary');
      expect((n.left as Binary).op).toBe('|>');
      expect(n.right.type).toBe('Ident');
    });

    it('gathers the whole left-hand expression', () => {
      const n = root('a + b |> f') as Binary;
      expect(n.op).toBe('|>');
      expect((n.left as Binary).op).toBe('+');
    });

    it('round-trips through toString', () => {
      expect(parser.parse('a |> f').toString()).toContain('a |> f');
      const src = '[1, 2, 3] |> filter(x => x > 1) |> sum';
      expect(parser.evaluate(parser.parse(src).toString())).toBe(5);
    });

    it('is not constant-folded by simplify', () => {
      expect(parser.parse('2 |> sqrt').simplify().toString()).toContain('|>');
    });
  });

  describe('async', () => {
    const asyncId = async (v: unknown): Promise<unknown> => v;

    it('evaluates piped async functions on the async path', async () => {
      const p = new Parser();
      (p.functions as Record<string, unknown>).asyncId = asyncId;

      // Routes to the async evaluator via the AsyncRequiredError fallback.
      await expect(p.evaluate('42 |> asyncId') as Promise<unknown>).resolves.toBe(42);
      // async-analysis sees asyncId(...) and selects the async path up front.
      await expect(p.evaluate('asyncId(21) |> round') as Promise<unknown>).resolves.toBe(21);
      // Async in the middle of a chain.
      await expect(p.evaluate('[1, 2] |> asyncId |> count') as Promise<unknown>).resolves.toBe(2);
    });
  });

  describe('diagnostics', () => {
    it('requires parentheses when combining a pipeline with a binary operator', () => {
      expect(() => parser.parse('[1, 2, 3] |> count == 3')).toThrow(/Wrap the pipeline in parentheses/);
      expect(() => parser.parse('9 |> sqrt + 1')).toThrow(/Wrap the pipeline in parentheses/);
      expect(parser.evaluate('([1, 2, 3] |> count) == 3')).toBe(true);
      expect(parser.evaluate('(9 |> sqrt) + 1')).toBe(4);
    });

    it('reports an unbound target as a variable error', () => {
      expect(() => parser.evaluate('1 |> nope')).toThrow(/nope/);
    });

    it('reports a non-callable value', () => {
      expect(() => parser.evaluate('1 |> 5')).toThrow(/not a function/);
    });

    it('rejects a missing right-hand side', () => {
      expect(() => parser.parse('1 |>')).toThrow();
      expect(() => parser.parse('|> sqrt')).toThrow();
    });
  });
});
