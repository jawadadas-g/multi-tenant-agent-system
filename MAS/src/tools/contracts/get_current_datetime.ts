import type { ToolContract } from './types';

/** Platform tool: the current wall-clock date/time in an IANA timezone. Read,
 *  cheap, backend-independent. Gives an agent a reliable "now" (models have no
 *  clock and a stale training cutoff), so it must ask rather than guess. */
export const getCurrentDatetimeContract: ToolContract = {
  name: 'get_current_datetime',
  description:
    'Get the current date and time. Use this whenever the task depends on the real "now" — today\'s date, the current year, or the time in a particular place — because you do not otherwise know the current date. Optionally pass an IANA timezone (e.g. "Asia/Riyadh", "Europe/London", "UTC"); if omitted the platform default timezone is used.',
  inputSchema: {
    type: 'object',
    properties: {
      timezone: {
        type: 'string',
        description: 'IANA timezone name, e.g. "Asia/Riyadh", "UTC", "America/New_York". Optional.',
      },
    },
    additionalProperties: false,
  },
  risk: 'read',
  category: 'platform',
  idempotent: true,
};
