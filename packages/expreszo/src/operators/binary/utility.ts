/**
 * Binary utility operators
 * Handles special operations: concat, setVar, arrayIndexOrProperty, coalesce, as
 */

import { AccessError } from '../../types/errors.js';
import { isValueArray, isValueObject } from '../../types/type-guards.js';
import { DANGEROUS_PROPERTIES } from '../../validation/constants.js';

export function concat(a: any, b: any): any[] | string | undefined {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.concat(b);
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return a + b;
  }
  if (typeof a === 'string' || typeof b === 'string') {
    return String(a) + String(b);
  }
  return undefined;
}

export function concatLegacy(a: any, b: any): any[] | string | undefined {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.concat(b);
  } else if (typeof a === 'string' && typeof b === 'string') {
    return '' + a + b;
  } else {
    return undefined;
  }
}

export function setVar(name: string, value: any, variables: Record<string, any> | undefined): any {
  if (DANGEROUS_PROPERTIES.has(name)) {
    throw new AccessError(
      'Prototype access detected in assignment',
      { propertyName: name }
    );
  }
  if (variables) {
    variables[name] = value;
  }

  return value;
}

export function arrayIndexOrProperty(parent: any, index: number | string | undefined): any {
  if (parent === undefined || index === undefined) {
    return undefined;
  }

  if (typeof index !== 'number' && typeof index !== 'string') {
    return undefined;
  }

  if (typeof index === 'string' && DANGEROUS_PROPERTIES.has(index)) {
    throw new AccessError(
      'Prototype access detected in bracket expression',
      { propertyName: index }
    );
  }

  // When parent is array and index is not a round number: Throw error.
  if (Array.isArray(parent) && !Number.isInteger(index)) {
    throw new Error(`Array can only be indexed with integers, got ${index}. Use round() or floor() to convert: array[floor(index)]`);
  }

  return parent[index];
}

export function coalesce(a: any, b: any): any {
  if (a === undefined || a === null) return b;
  if (a === '') return b;
  if (typeof a === 'number' && (a === Infinity || a === -Infinity || Number.isNaN(a))) return b;
  if (isValueArray(a) && a.length === 0) return b;
  if (isValueObject(a) && Object.keys(a).length === 0) return b;
  return a;
}

export function asOperator(a: any, b: string | undefined): any {
  if (a === undefined || b === undefined) {
    return undefined;
  }

  if (typeof b === 'string') {
    switch (b.toLowerCase()) {
      case 'boolean':
        return Boolean(a);
      case 'int':
      case 'integer':
        return Math.round(Number(a));
      case 'number':
        return Number(a);
    }
  }

  throw new Error(`Cannot convert to unknown type '${b}'. Supported types: 'number', 'int'/'integer', 'boolean'. Example: "3.14" as "number"`);
}

/**
 * Descriptor implementation for `|>`.
 *
 * The evaluators special-case the operator so the right-hand side's argument
 * list can be spliced and the call can be routed through the allow-listed call
 * path. This function is the fallback for callers that dispatch through
 * `binaryOps` directly (e.g. `simplify`), and therefore only supports a
 * function-valued right operand.
 */
export function pipe(value: any, fn: any): any {
  if (typeof fn !== 'function') {
    throw new Error(`The '|>' operator expects a function on the right-hand side, got ${typeof fn}. Example: items |> filter(x => x > 1)`);
  }
  return fn(value);
}
