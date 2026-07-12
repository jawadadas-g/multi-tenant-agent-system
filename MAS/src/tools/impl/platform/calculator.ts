/**
 * calculator — evaluate a math expression with a HARDENED mathjs instance.
 *
 * SECURITY (follows the mathjs "security" guidance): a raw `math.evaluate` can
 * be coerced into reaching JavaScript (e.g. via `import`, `createUnit`, or the
 * function/parse machinery). We therefore:
 *   1. capture the real `evaluate` reference BEFORE hardening, then
 *   2. `import({...}, { override: true })` STUBS over every function that can
 *      reach JS or the surrounding runtime — import, createUnit, evaluate,
 *      parse, simplify, derivative, resolve — so an expression that calls any of
 *      them throws instead of executing. mathjs additionally blocks access to
 *      `constructor`/`__proto__`/`prototype`, so `x.constructor(...)` escapes
 *      also throw.
 *   3. cap the expression length (2000 chars) and wrap evaluation in try/catch,
 *      returning a STRUCTURED error result (never a throw) for anything the
 *      hardened evaluator rejects.
 * Results are serialised with `math.format`, which handles numbers, bignumbers,
 * fractions, units, matrices, and complex values uniformly.
 *
 * Backend-independent platform tool; activity-side only.
 */
import { create, all } from 'mathjs';
import type { ToolImpl } from '../../types';

const MAX_EXPRESSION_LENGTH = 2000;

const math = create(all);
// Capture the genuine evaluator, then disable everything that can reach JS.
const safeEvaluate = math.evaluate;
math.import(
  {
    import: function () {
      throw new Error('Function "import" is disabled.');
    },
    createUnit: function () {
      throw new Error('Function "createUnit" is disabled.');
    },
    evaluate: function () {
      throw new Error('Function "evaluate" is disabled.');
    },
    parse: function () {
      throw new Error('Function "parse" is disabled.');
    },
    simplify: function () {
      throw new Error('Function "simplify" is disabled.');
    },
    derivative: function () {
      throw new Error('Function "derivative" is disabled.');
    },
    resolve: function () {
      throw new Error('Function "resolve" is disabled.');
    },
  },
  { override: true },
);

export const calculator: ToolImpl = async (input) => {
  const expression = typeof input.expression === 'string' ? input.expression : '';
  if (!expression.trim()) {
    return JSON.stringify({ error: 'No expression provided. Pass a non-empty "expression" string.' });
  }
  if (expression.length > MAX_EXPRESSION_LENGTH) {
    return JSON.stringify({
      error: `Expression is too long (${expression.length} chars; max ${MAX_EXPRESSION_LENGTH}). Break it into smaller steps.`,
    });
  }

  try {
    const result = safeEvaluate(expression);
    return JSON.stringify({ expression, result: math.format(result, { precision: 14 }) });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return JSON.stringify({ error: `Could not evaluate expression: ${message}` });
  }
};
