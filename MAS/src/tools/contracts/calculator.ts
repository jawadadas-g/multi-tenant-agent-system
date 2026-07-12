import type { ToolContract } from './types';

/** Platform tool: evaluate a math expression with a HARDENED mathjs instance
 *  (import/createUnit/evaluate/parse/... disabled; see the impl). Read, cheap,
 *  backend-independent. Exists so the agent never does load-bearing arithmetic
 *  in its head. */
export const calculatorContract: ToolContract = {
  name: 'calculator',
  description:
    'Evaluate a mathematical expression and return the result. Use this for ANY arithmetic that matters — percentages, totals, ratios, unit conversions — rather than computing it yourself. Supports the usual operators (+ - * / ^ %), parentheses, and common functions (sqrt, round, min, max, abs, log, ...). Example expressions: "0.125 * 8440", "12.5% * 8440", "sqrt(144) + 10".',
  inputSchema: {
    type: 'object',
    properties: {
      expression: {
        type: 'string',
        description: 'The mathematical expression to evaluate, e.g. "0.125 * 8440".',
      },
    },
    required: ['expression'],
    additionalProperties: false,
  },
  risk: 'read',
  category: 'platform',
  idempotent: true,
};
